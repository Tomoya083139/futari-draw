import mqtt, { type IClientOptions, type MqttClient } from 'mqtt';
import type { ConnectionStatus, NetMessage, TransportKind } from '../types/game';

interface DirectEnvelope {
  t: 'm';
  id: string;
  sid: string; // Unique per-tab sender clientId (never drops peer even if both joined as guests!)
  payload: NetMessage;
}

interface ChunkEnvelope {
  t: 'c';
  id: string;
  sid: string;
  idx: number;
  total: number;
  d: string;
}

type WirePacket = DirectEnvelope | ChunkEnvelope;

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
const CHUNK_SIZE = 10000;

const RELAY_BROKERS: BrokerConfig[] = [
  {
    name: 'shiftr-443',
    url: 'wss://public.cloud.shiftr.io',
    options: { username: 'public', password: 'public' },
  },
  {
    name: 'hivemq',
    url: 'wss://broker.hivemq.com:8884/mqtt',
  },
  {
    name: 'emqx',
    url: 'wss://broker.emqx.io:8084/mqtt',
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
 * - Uses unique per-tab `clientId` (eliminates host/guest role-collision deadlocks)
 * - Connects simultaneously to Port-443 Shiftr + HiveMQ + EMQX
 * - Broadcasts continuous PRESENCE while in lobby so either player can join/reload/switch apps in any order
 * - Auto-chunks large drawing images (>10KB) and reassembles cleanly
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
    { total: number; parts: (string | undefined)[]; createdAt: number }
  >();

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
    return `futaridraw/v3/${this.roomCode}`;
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
    if (this.seenIds.size > 1200) {
      const first = this.seenIds.values().next().value;
      if (first) this.seenIds.delete(first);
    }
    return true;
  }

  private handleIncomingPacket(packet: WirePacket) {
    if (this.destroyed || !packet || !packet.id || !packet.sid) return;
    if (packet.sid === this.clientId) return; // Ignore ONLY our own exact tab echo!

    if (packet.t === 'c') {
      if (this.seenIds.has(packet.id)) return;
      let buf = this.chunkBuffers.get(packet.id);
      if (!buf) {
        buf = { total: packet.total, parts: new Array(packet.total), createdAt: Date.now() };
        this.chunkBuffers.set(packet.id, buf);
      }
      if (packet.idx >= 0 && packet.idx < buf.total) {
        buf.parts[packet.idx] = packet.d;
      }
      if (this.chunkBuffers.size > 24) {
        const now = Date.now();
        for (const [k, v] of this.chunkBuffers.entries()) {
          if (now - v.createdAt > 30000) this.chunkBuffers.delete(k);
        }
      }
      if (buf.parts.every((p) => typeof p === 'string')) {
        const fullJson = buf.parts.join('');
        this.chunkBuffers.delete(packet.id);
        try {
          const payload = JSON.parse(fullJson) as NetMessage;
          this.dispatchPayload(packet.id, packet.sid, payload);
        } catch {
          // ignore malformed reassembled json
        }
      }
      return;
    }

    if (packet.t === 'm' && packet.payload) {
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

  /** Force reconnect all dead sockets (e.g., returning from LINE on iOS/Android) */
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
    }

    if (this.presenceMessage) {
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

  /** Connect symmetrically to a room code (works identically whether creating or joining!) */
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

    // Broadcast PRESENCE every 1.8s until paired, and every 5s while in lobby to recover from any reload/blink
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
          clientId: `fd3_${this.clientId.slice(-8)}_${Math.random().toString(36).slice(2, 6)}`,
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

            // Immediately announce presence on this broker!
            if (this.presenceMessage) {
              this.publishToClient(client, this.presenceMessage);
            }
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

  private encodePackets(payload: NetMessage): string[] {
    const id = makeMsgId();
    const payloadStr = JSON.stringify(payload);

    if (payloadStr.length <= CHUNK_SIZE) {
      const env: DirectEnvelope = { t: 'm', id, sid: this.clientId, payload };
      return [JSON.stringify(env)];
    }

    const total = Math.ceil(payloadStr.length / CHUNK_SIZE);
    const packets: string[] = [];
    for (let idx = 0; idx < total; idx++) {
      const env: ChunkEnvelope = {
        t: 'c',
        id,
        sid: this.clientId,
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
    const topic = this.getTopic();
    const encoded = this.encodePackets(payload);
    for (const raw of encoded) {
      try {
        client.publish(topic, raw, { qos: 0 });
      } catch {
        // ignore
      }
    }
  }

  public send(payload: NetMessage) {
    if (this.destroyed || this.activeKind === 'local') return;
    const topic = this.getTopic();
    const encoded = this.encodePackets(payload);

    for (const client of this.clients) {
      if (!client.connected) continue;
      for (const raw of encoded) {
        try {
          client.publish(topic, raw, { qos: 0 });
        } catch {
          // ignore
        }
      }
    }
  }

  public disconnect() {
    this.destroyed = true;
    this.paired = false;
    this.stopTimers();
    this.detachLifecycleListeners();
    this.teardownClients();
    this.seenIds.clear();
    this.chunkBuffers.clear();
  }
}
