import mqtt, { type IClientOptions, type MqttClient } from 'mqtt';
import type { ConnectionStatus, NetMessage, TransportKind } from '../types/game';

interface DirectEnvelope {
  t: 'm';
  id: string;
  sid: string; // Unique per-tab sender clientId
  rel?: 1;
  payload: NetMessage;
}

interface ChunkEnvelope {
  t: 'c';
  id: string;
  sid: string;
  rel?: 1;
  idx: number;
  total: number;
  d: string;
}

interface AckEnvelope {
  t: 'a';
  id: string;
  sid: string;
}

type WirePacket = DirectEnvelope | ChunkEnvelope | AckEnvelope;

interface PendingReliable {
  id: string;
  packets: string[];
  attempts: number;
  timer: number | null;
}

export interface TransportCallbacks {
  onStatus: (status: ConnectionStatus, kind: TransportKind, detail?: string) => void;
  onMessage: (msg: NetMessage, senderId: string) => void;
}

interface BrokerConfig {
  name: string;
  url: string;
  options?: Partial<IClientOptions>;
}

const ROOM_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CHUNK_SIZE = 4000;
const CHUNK_PACE_MS = 80;
const RELIABLE_RETRY_MS = 2400;
const RELIABLE_MAX_ATTEMPTS = 25;

const RELAY_BROKERS: BrokerConfig[] = [
  {
    name: 'hivemq',
    url: 'wss://broker.hivemq.com:8884/mqtt',
  },
  {
    name: 'emqx',
    url: 'wss://broker.emqx.io:8084/mqtt',
  },
  {
    name: 'shiftr-443',
    url: 'wss://public.cloud.shiftr.io',
    options: { username: 'public', password: 'public' },
  },
];

export function generateRoomCode(): string {
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += ROOM_CHARS[Math.floor(Math.random() * ROOM_CHARS.length)];
  }
  return code;
}

export function generateClientId(): string {
  return `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function makeMsgId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Symmetric multi-broker parallel WSS relay transport:
 * - Connects simultaneously to HiveMQ + EMQX + Port-443 Shiftr
 * - Uses unique per-tab `clientId` for deadlock-free room pairing
 * - `sendReliable()` paces 4KB chunks (80ms apart) and retries every 2.4s until peer ACK arrives
 * - `send()` stays fire-and-forget for high-frequency PRESENCE / PING / live STROKE_* packets
 */
export class RoomTransport {
  public readonly clientId: string;
  private roomCode = '';
  private callbacks: TransportCallbacks;

  private clients: MqttClient[] = [];
  private connectedBrokers = new Set<string>();

  private activeKind: TransportKind = 'relay';
  private status: ConnectionStatus = 'idle';
  private destroyed = false;
  private paired = false;
  private inLobby = true;

  private presenceMessage: NetMessage | null = null;
  private presenceTimer: number | null = null;
  private keepaliveTimer: number | null = null;

  private seenIds = new Set<string>();
  private chunkBuffers = new Map<
    string,
    { total: number; parts: (string | undefined)[]; createdAt: number; rel?: 1 }
  >();
  private pendingReliable = new Map<string, PendingReliable>();
  private paceTimers = new Set<number>();

  private boundVisibilityHandler: (() => void) | null = null;
  private boundOnlineHandler: (() => void) | null = null;

  constructor(callbacks: TransportCallbacks, clientId?: string) {
    this.callbacks = callbacks;
    this.clientId = clientId || generateClientId();
  }

  public getKind(): TransportKind {
    return this.activeKind;
  }

  public getStatus(): ConnectionStatus {
    return this.status;
  }

  public setInLobby(inLobby: boolean) {
    this.inLobby = inLobby;
  }

  public setPaired(paired: boolean) {
    this.paired = paired;
    if (paired) {
      this.setStatus('connected', this.activeKind, 'つながった');
    } else {
      this.updateWaitingStatus();
    }
  }

  private getTopic(): string {
    return `futaridraw/v4/${this.roomCode}`;
  }

  private setStatus(status: ConnectionStatus, kind: TransportKind, detail?: string) {
    if (this.destroyed) return;
    this.status = status;
    this.activeKind = kind;
    this.callbacks.onStatus(status, kind, detail);
  }

  private updateWaitingStatus() {
    if (this.destroyed || this.activeKind === 'local' || this.paired) return;
    const count = this.connectedBrokers.size;
    if (count > 0) {
      this.setStatus('waiting', 'relay', `じゅんびOK（${count}回線）`);
    } else {
      this.setStatus('connecting', 'relay', 'サーバーに接続中...');
    }
  }

  private markSeen(id: string): boolean {
    if (this.seenIds.has(id)) return false;
    this.seenIds.add(id);
    if (this.seenIds.size > 1500) {
      const first = this.seenIds.values().next().value;
      if (first) this.seenIds.delete(first);
    }
    return true;
  }

  private sendAck(id: string) {
    if (this.destroyed || this.activeKind === 'local') return;
    const topic = this.getTopic();
    const env: AckEnvelope = { t: 'a', id, sid: this.clientId };
    const raw = JSON.stringify(env);
    for (const client of this.clients) {
      if (!client.connected) continue;
      try {
        client.publish(topic, raw, { qos: 0 });
      } catch {
        // ignore
      }
    }
  }

  private clearPendingAck(id: string) {
    const entry = this.pendingReliable.get(id);
    if (!entry) return;
    if (entry.timer !== null) {
      window.clearTimeout(entry.timer);
      entry.timer = null;
    }
    this.pendingReliable.delete(id);
  }

  private clearAllReliable() {
    for (const entry of this.pendingReliable.values()) {
      if (entry.timer !== null) {
        window.clearTimeout(entry.timer);
      }
    }
    this.pendingReliable.clear();
    for (const t of this.paceTimers) {
      window.clearTimeout(t);
    }
    this.paceTimers.clear();
  }

  private publishPacketsPaced(packets: string[], targetClients?: MqttClient[]) {
    if (this.destroyed || this.activeKind === 'local') return;
    const topic = this.getTopic();
    const list = targetClients ?? this.clients;

    packets.forEach((raw, idx) => {
      const sendNow = () => {
        if (this.destroyed) return;
        for (const client of list) {
          if (!client.connected) continue;
          try {
            client.publish(topic, raw, { qos: 0 });
          } catch {
            // ignore
          }
        }
      };

      if (idx === 0) {
        sendNow();
      } else {
        const timer = window.setTimeout(() => {
          this.paceTimers.delete(timer);
          sendNow();
        }, idx * CHUNK_PACE_MS);
        this.paceTimers.add(timer);
      }
    });
  }

  private flushPendingReliable(targetClients?: MqttClient[]) {
    if (this.destroyed || this.activeKind === 'local') return;
    for (const entry of this.pendingReliable.values()) {
      this.publishPacketsPaced(entry.packets, targetClients);
    }
  }

  private handleIncomingPacket(packet: WirePacket) {
    if (this.destroyed || !packet || !packet.id || !packet.sid) return;
    if (packet.sid === this.clientId) return; // Ignore ONLY our own exact tab echo

    if (packet.t === 'a') {
      this.clearPendingAck(packet.id);
      return;
    }

    if (packet.t === 'c') {
      if (this.seenIds.has(packet.id)) {
        if (packet.rel === 1 && (packet.idx === 0 || packet.idx === packet.total - 1)) {
          this.sendAck(packet.id);
        }
        return;
      }

      let buf = this.chunkBuffers.get(packet.id);
      if (!buf) {
        buf = {
          total: packet.total,
          parts: new Array<string | undefined>(packet.total).fill(undefined),
          createdAt: Date.now(),
          rel: packet.rel,
        };
        this.chunkBuffers.set(packet.id, buf);
      }
      if (packet.idx >= 0 && packet.idx < buf.total) {
        buf.parts[packet.idx] = packet.d;
      }
      if (packet.rel === 1) {
        buf.rel = 1;
      }
      if (this.chunkBuffers.size > 32) {
        const now = Date.now();
        for (const [k, v] of this.chunkBuffers.entries()) {
          if (now - v.createdAt > 45000) this.chunkBuffers.delete(k);
        }
      }
      let complete = buf.parts.length === buf.total;
      if (complete) {
        for (let i = 0; i < buf.total; i++) {
          if (typeof buf.parts[i] !== 'string') {
            complete = false;
            break;
          }
        }
      }
      if (complete) {
        const fullJson = buf.parts.join('');
        const isReliable = buf.rel === 1;
        this.chunkBuffers.delete(packet.id);
        try {
          const payload = JSON.parse(fullJson) as NetMessage;
          if (isReliable) {
            this.sendAck(packet.id);
          }
          this.dispatchPayload(packet.id, packet.sid, payload);
        } catch {
          // Do not ACK corrupted assembly so sender retries cleanly
        }
      }
      return;
    }

    if (packet.t === 'm' && packet.payload) {
      if (packet.rel === 1) {
        this.sendAck(packet.id);
      }
      this.dispatchPayload(packet.id, packet.sid, packet.payload);
    }
  }

  private dispatchPayload(id: string, senderId: string, payload: NetMessage) {
    if (!this.markSeen(id)) return;

    if (payload.type === 'PING') {
      if (this.inLobby && this.presenceMessage) {
        this.send(this.presenceMessage);
      } else {
        this.send({ type: 'PONG', ts: payload.ts });
      }
      return;
    }

    if (payload.type === 'PONG') {
      return;
    }

    this.callbacks.onMessage(payload, senderId);
  }

  private stopTimers() {
    if (this.presenceTimer !== null) {
      window.clearInterval(this.presenceTimer);
      this.presenceTimer = null;
    }
    if (this.keepaliveTimer !== null) {
      window.clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
  }

  private attachLifecycleListeners() {
    this.detachLifecycleListeners();

    this.boundVisibilityHandler = () => {
      if (document.visibilityState === 'visible') {
        this.recoverAfterResume();
      }
    };
    this.boundOnlineHandler = () => {
      this.recoverAfterResume();
    };

    document.addEventListener('visibilitychange', this.boundVisibilityHandler);
    window.addEventListener('online', this.boundOnlineHandler);
  }

  private detachLifecycleListeners() {
    if (this.boundVisibilityHandler) {
      document.removeEventListener('visibilitychange', this.boundVisibilityHandler);
      this.boundVisibilityHandler = null;
    }
    if (this.boundOnlineHandler) {
      window.removeEventListener('online', this.boundOnlineHandler);
      this.boundOnlineHandler = null;
    }
  }

  /** Force reconnect dead sockets and re-flush unACKed reliable messages */
  public recoverAfterResume() {
    if (this.destroyed || this.activeKind === 'local' || !this.roomCode) return;

    const aliveCount = this.clients.filter((c) => c.connected).length;
    if (aliveCount === 0) {
      this.connectAllBrokers();
    } else {
      const topic = this.getTopic();
      for (const client of this.clients) {
        if (client.connected) {
          client.subscribe(topic, { qos: 0 });
        }
      }
      this.flushPendingReliable();
    }

    if (this.inLobby && this.presenceMessage) {
      this.send(this.presenceMessage);
    }
  }

  public startLocal() {
    this.disconnect();
    this.destroyed = false;
    this.roomCode = 'LOCAL';
    this.paired = true;
    this.setStatus('connected', 'local', '1台モード');
  }

  public connectRoom(roomCode: string, presence: NetMessage) {
    this.disconnect();
    this.destroyed = false;
    this.roomCode = roomCode.toUpperCase();
    this.presenceMessage = presence;
    this.paired = false;
    this.inLobby = true;
    this.setStatus('connecting', 'relay', 'サーバーに接続中...');

    this.attachLifecycleListeners();
    this.connectAllBrokers();
    this.startPresenceAndKeepalive();
  }

  public updatePresence(presence: NetMessage) {
    this.presenceMessage = presence;
    if (!this.destroyed && this.activeKind !== 'local') {
      this.send(presence);
    }
  }

  private startPresenceAndKeepalive() {
    this.stopTimers();

    let tick = 0;
    this.presenceTimer = window.setInterval(() => {
      if (this.destroyed || !this.inLobby || !this.presenceMessage) return;
      tick++;
      if (!this.paired || tick % 3 === 0) {
        this.send(this.presenceMessage);
      }
    }, 1800);

    this.keepaliveTimer = window.setInterval(() => {
      if (this.destroyed) return;
      if (this.connectedBrokers.size === 0) {
        this.connectAllBrokers();
      } else if (!this.inLobby) {
        this.send({ type: 'PING', ts: Date.now() });
      }
    }, 10000);
  }

  private teardownClients() {
    this.connectedBrokers.clear();
    for (const c of this.clients) {
      try {
        c.removeAllListeners();
        c.end(true);
      } catch {
        // ignore
      }
    }
    this.clients = [];
  }

  private connectAllBrokers() {
    if (this.destroyed) return;
    this.teardownClients();

    const topic = this.getTopic();

    for (const broker of RELAY_BROKERS) {
      try {
        const client = mqtt.connect(broker.url, {
          ...broker.options,
          clientId: `fd4_${this.clientId.slice(-8)}_${Math.random().toString(36).slice(2, 6)}`,
          clean: true,
          keepalive: 25,
          connectTimeout: 6000,
          reconnectPeriod: 2500,
        });

        client.on('connect', () => {
          if (this.destroyed) {
            try {
              client.end(true);
            } catch {
              // ignore
            }
            return;
          }
          this.connectedBrokers.add(broker.name);
          client.subscribe(topic, { qos: 0 }, (err) => {
            if (err || this.destroyed) return;
            this.updateWaitingStatus();

            if (this.inLobby && this.presenceMessage) {
              this.publishToClient(client, this.presenceMessage);
            }
            // Re-flush any unACKed reliable messages on this freshly connected broker
            this.flushPendingReliable([client]);
          });
        });

        client.on('message', (_topic, payload) => {
          if (this.destroyed) return;
          try {
            const text = new TextDecoder().decode(payload);
            const packet = JSON.parse(text) as WirePacket;
            this.handleIncomingPacket(packet);
          } catch {
            // ignore malformed payload
          }
        });

        client.on('close', () => {
          this.connectedBrokers.delete(broker.name);
          this.updateWaitingStatus();
        });

        client.on('offline', () => {
          this.connectedBrokers.delete(broker.name);
          this.updateWaitingStatus();
        });

        client.on('error', () => {
          this.connectedBrokers.delete(broker.name);
        });

        this.clients.push(client);
      } catch {
        // Ignore individual broker init failure; other brokers cover it
      }
    }
  }

  private encodePackets(payload: NetMessage, id: string, reliable: boolean): string[] {
    const payloadStr = JSON.stringify(payload);
    const rel = reliable ? (1 as const) : undefined;

    if (payloadStr.length <= CHUNK_SIZE) {
      const env: DirectEnvelope = {
        t: 'm',
        id,
        sid: this.clientId,
        ...(rel ? { rel } : {}),
        payload,
      };
      return [JSON.stringify(env)];
    }

    const total = Math.ceil(payloadStr.length / CHUNK_SIZE);
    const packets: string[] = [];
    for (let idx = 0; idx < total; idx++) {
      const env: ChunkEnvelope = {
        t: 'c',
        id,
        sid: this.clientId,
        ...(rel ? { rel } : {}),
        idx,
        total,
        d: payloadStr.slice(idx * CHUNK_SIZE, (idx + 1) * CHUNK_SIZE),
      };
      packets.push(JSON.stringify(env));
    }
    return packets;
  }

  private publishToClient(client: MqttClient, payload: NetMessage) {
    if (!client.connected) return;
    const packets = this.encodePackets(payload, makeMsgId(), false);
    this.publishPacketsPaced(packets, [client]);
  }

  /** Fast fire-and-forget send for PRESENCE, PING, PONG, and live stroke streaming */
  public send(payload: NetMessage) {
    if (this.destroyed || this.activeKind === 'local') return;
    const packets = this.encodePackets(payload, makeMsgId(), false);
    this.publishPacketsPaced(packets);
  }

  /** Guaranteed delivery send with paced 4KB chunking and ACK/retry loop */
  public sendReliable(payload: NetMessage) {
    if (this.destroyed || this.activeKind === 'local') return;
    const id = makeMsgId();
    const packets = this.encodePackets(payload, id, true);

    const entry: PendingReliable = {
      id,
      packets,
      attempts: 0,
      timer: null,
    };
    this.pendingReliable.set(id, entry);

    const attemptSend = () => {
      if (this.destroyed || !this.pendingReliable.has(id)) return;
      entry.attempts++;
      this.publishPacketsPaced(entry.packets);

      if (entry.attempts < RELIABLE_MAX_ATTEMPTS) {
        entry.timer = window.setTimeout(attemptSend, RELIABLE_RETRY_MS);
      } else {
        this.pendingReliable.delete(id);
      }
    };

    attemptSend();
  }

  public disconnect() {
    this.destroyed = true;
    this.paired = false;
    this.stopTimers();
    this.clearAllReliable();
    this.detachLifecycleListeners();
    this.teardownClients();
    this.seenIds.clear();
    this.chunkBuffers.clear();
  }
}
