import mqtt, { type IClientOptions, type MqttClient } from 'mqtt';
import type { ConnectionStatus, NetMessage, PlayerRole, TransportKind } from '../types/game';

interface DirectEnvelope {
  t: 'm';
  id: string;
  from: PlayerRole;
  payload: NetMessage;
}

interface ChunkEnvelope {
  t: 'c';
  id: string;
  from: PlayerRole;
  idx: number;
  total: number;
  d: string;
}

type WirePacket = DirectEnvelope | ChunkEnvelope;

export interface TransportCallbacks {
  onStatus: (status: ConnectionStatus, kind: TransportKind, detail?: string) => void;
  onMessage: (msg: NetMessage) => void;
}

interface BrokerConfig {
  name: string;
  url: string;
  options?: Partial<IClientOptions>;
}

const ROOM_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CHUNK_SIZE = 10000;

// All 3 brokers connect in parallel so 5G/4G carriers & LINE in-app browser
// (port 443 shiftr.io) and standard Wi-Fi (HiveMQ / EMQX) ALWAYS intersect!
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

function makeMsgId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * High-reliability multi-broker parallel WSS relay transport:
 * - Connects simultaneously to Port-443 Shiftr + HiveMQ + EMQX
 * - Deduplicates messages strictly by msgId
 * - Auto-chunks large drawing images (>10KB) and reassembles cleanly
 * - Survives mobile app switching (LINE -> Chrome/Safari) via visibilitychange/online auto-recovery
 */
export class RoomTransport {
  private role: PlayerRole = 'host';
  private roomCode = '';
  private callbacks: TransportCallbacks;

  private clients: MqttClient[] = [];
  private connectedBrokers = new Set<string>();

  private activeKind: TransportKind = 'relay';
  private status: ConnectionStatus = 'idle';
  private destroyed = false;
  private peerSeen = false;

  private handshakeTimer: number | null = null;
  private keepaliveTimer: number | null = null;
  private pendingHello: NetMessage | null = null;

  private seenIds = new Set<string>();
  private chunkBuffers = new Map<string, { total: number; parts: (string | undefined)[]; createdAt: number }>();

  private boundVisibilityHandler: (() => void) | null = null;
  private boundOnlineHandler: (() => void) | null = null;

  constructor(callbacks: TransportCallbacks) {
    this.callbacks = callbacks;
  }

  public getKind(): TransportKind {
    return this.activeKind;
  }

  public getStatus(): ConnectionStatus {
    return this.status;
  }

  private getTopic(): string {
    return `futaridraw/v2/${this.roomCode}`;
  }

  private setStatus(status: ConnectionStatus, kind: TransportKind, detail?: string) {
    if (this.destroyed) return;
    this.status = status;
    this.activeKind = kind;
    this.callbacks.onStatus(status, kind, detail);
  }

  private updateWaitingStatus() {
    if (this.destroyed || this.activeKind === 'local' || this.peerSeen) return;
    const count = this.connectedBrokers.size;
    if (count > 0) {
      if (this.role === 'host') {
        this.setStatus('waiting', 'relay', `じゅんびOK（${count}回線）`);
      } else {
        this.setStatus('connecting', 'relay', `へやをさがしています...（${count}回線）`);
      }
    } else {
      this.setStatus('connecting', 'relay', 'サーバーに接続中...');
    }
  }

  private markSeen(id: string): boolean {
    if (this.seenIds.has(id)) return false;
    this.seenIds.add(id);
    if (this.seenIds.size > 1000) {
      const first = this.seenIds.values().next().value;
      if (first) this.seenIds.delete(first);
    }
    return true;
  }

  private handleIncomingPacket(packet: WirePacket) {
    if (this.destroyed || !packet || !packet.id) return;
    if (packet.from === this.role) return; // ignore own echo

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
      // Clean stale partial chunks older than 30s
      if (this.chunkBuffers.size > 20) {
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
          this.dispatchPayload(packet.id, payload);
        } catch {
          // ignore malformed reassembled json
        }
      }
      return;
    }

    if (packet.t === 'm' && packet.payload) {
      this.dispatchPayload(packet.id, packet.payload);
    }
  }

  private dispatchPayload(id: string, payload: NetMessage) {
    if (!this.markSeen(id)) return;

    if (payload.type === 'PING') {
      // Host beacons PING while waiting -> Guest immediately responds with HELLO!
      if (this.role === 'guest' && !this.peerSeen && this.pendingHello) {
        this.send(this.pendingHello);
      } else {
        this.send({ type: 'PONG', ts: payload.ts });
      }
      return;
    }

    if (payload.type === 'PONG') {
      return;
    }

    if (!this.peerSeen) {
      this.peerSeen = true;
      this.stopHandshakeLoop();
      this.setStatus('connected', 'relay', 'つながった');
    }

    this.callbacks.onMessage(payload);
  }

  private stopTimers() {
    this.stopHandshakeLoop();
    if (this.keepaliveTimer !== null) {
      window.clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
  }

  private stopHandshakeLoop() {
    if (this.handshakeTimer !== null) {
      window.clearInterval(this.handshakeTimer);
      this.handshakeTimer = null;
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

    const anyAlive = this.clients.some((c) => c.connected);
    if (!anyAlive) {
      this.connectAllBrokers();
    } else {
      // Re-subscribe cleanly & nudge peer
      const topic = this.getTopic();
      for (const client of this.clients) {
        if (client.connected) {
          client.subscribe(topic, { qos: 0 });
        }
      }
    }

    if (!this.peerSeen) {
      if (this.role === 'guest' && this.pendingHello) {
        this.send(this.pendingHello);
      } else if (this.role === 'host') {
        this.send({ type: 'PING', ts: Date.now() });
      }
    }
  }

  public startLocal() {
    this.disconnect();
    this.destroyed = false;
    this.role = 'host';
    this.roomCode = 'LOCAL';
    this.peerSeen = true;
    this.setStatus('connected', 'local', '1台モード');
  }

  public hostRoom(roomCode: string, helloMessage: NetMessage) {
    this.disconnect();
    this.destroyed = false;
    this.role = 'host';
    this.roomCode = roomCode.toUpperCase();
    this.pendingHello = helloMessage;
    this.peerSeen = false;
    this.setStatus('connecting', 'relay', 'サーバーに接続中...');

    this.attachLifecycleListeners();
    this.connectAllBrokers();
    this.startHandshakeAndKeepalive();
  }

  public joinRoom(roomCode: string, helloMessage: NetMessage) {
    this.disconnect();
    this.destroyed = false;
    this.role = 'guest';
    this.roomCode = roomCode.toUpperCase();
    this.pendingHello = helloMessage;
    this.peerSeen = false;
    this.setStatus('connecting', 'relay', 'へやに接続中...');

    this.attachLifecycleListeners();
    this.connectAllBrokers();
    this.startHandshakeAndKeepalive();
  }

  private startHandshakeAndKeepalive() {
    this.stopTimers();

    // Repeat handshake every 1.8s until peer connects!
    this.handshakeTimer = window.setInterval(() => {
      if (this.destroyed || this.peerSeen) {
        this.stopHandshakeLoop();
        return;
      }
      if (this.role === 'guest' && this.pendingHello) {
        this.send(this.pendingHello);
      } else if (this.role === 'host') {
        // Host beacons PING so any Guest that joined while Host was in LINE immediately replies HELLO
        this.send({ type: 'PING', ts: Date.now() });
      }
    }, 1800);

    // Periodic keepalive so mobile NAT / WebSocket proxies don't idle-close the socket
    this.keepaliveTimer = window.setInterval(() => {
      if (this.destroyed) return;
      if (this.connectedBrokers.size === 0) {
        this.connectAllBrokers();
      } else {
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
          clientId: `fd2_${this.role}_${Math.random().toString(36).slice(2, 10)}`,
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

            // Immediately fire handshake on this newly-connected broker!
            if (!this.peerSeen) {
              if (this.role === 'guest' && this.pendingHello) {
                this.publishToClient(client, this.pendingHello);
              } else if (this.role === 'host') {
                this.publishToClient(client, { type: 'PING', ts: Date.now() });
              }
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
      const env: DirectEnvelope = { t: 'm', id, from: this.role, payload };
      return [JSON.stringify(env)];
    }

    const total = Math.ceil(payloadStr.length / CHUNK_SIZE);
    const packets: string[] = [];
    for (let idx = 0; idx < total; idx++) {
      const env: ChunkEnvelope = {
        t: 'c',
        id,
        from: this.role,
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
    this.peerSeen = false;
    this.stopTimers();
    this.detachLifecycleListeners();
    this.teardownClients();
    this.seenIds.clear();
    this.chunkBuffers.clear();
  }
}
