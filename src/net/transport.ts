import Peer, { type DataConnection } from 'peerjs';
import mqtt, { type MqttClient } from 'mqtt';
import type { ConnectionStatus, NetMessage, PlayerRole, TransportKind } from '../types/game';

interface Envelope {
  id: string;
  from: PlayerRole;
  payload: NetMessage;
}

export interface TransportCallbacks {
  onStatus: (status: ConnectionStatus, kind: TransportKind, detail?: string) => void;
  onMessage: (msg: NetMessage) => void;
}

const ROOM_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const PEER_PREFIX = 'futaridraw-v1-';
const MQTT_BROKERS = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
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
 * Hybrid zero-config 2-player transport:
 * - Primary: WebRTC DataChannel via PeerJS (direct low-latency P2P)
 * - Automatic Fallback: MQTT over TLS WebSocket (works reliably behind 4G/5G carrier CGNAT)
 * - Local: Single-device pass-and-play mode
 */
export class RoomTransport {
  private role: PlayerRole = 'host';
  private roomCode = '';
  private callbacks: TransportCallbacks;

  private peer: Peer | null = null;
  private conn: DataConnection | null = null;
  private mqttClient: MqttClient | null = null;

  private activeKind: TransportKind = 'p2p';
  private status: ConnectionStatus = 'idle';
  private destroyed = false;
  private fallbackTimer: number | null = null;
  private relayHandshakeTimer: number | null = null;
  private seenIds = new Set<string>();
  private pendingHello: NetMessage | null = null;

  constructor(callbacks: TransportCallbacks) {
    this.callbacks = callbacks;
  }

  public getKind(): TransportKind {
    return this.activeKind;
  }

  public getStatus(): ConnectionStatus {
    return this.status;
  }

  private setStatus(status: ConnectionStatus, kind: TransportKind, detail?: string) {
    if (this.destroyed) return;
    this.status = status;
    this.activeKind = kind;
    this.callbacks.onStatus(status, kind, detail);
  }

  private handleEnvelope(env: Envelope, via: TransportKind) {
    if (this.destroyed) return;
    if (!env || !env.id || !env.payload) return;
    if (env.from === this.role) return; // Ignore own echoed messages on relay
    if (this.seenIds.has(env.id)) return;

    this.seenIds.add(env.id);
    if (this.seenIds.size > 800) {
      const first = this.seenIds.values().next().value;
      if (first) this.seenIds.delete(first);
    }

    // If we received a valid message from the peer over relay while not yet connected via P2P, promote relay!
    if (via === 'relay' && (!this.conn || !this.conn.open)) {
      if (this.status !== 'connected' || this.activeKind !== 'relay') {
        this.clearFallbackTimer();
        this.setStatus('connected', 'relay', 'スマホ回線対応リレーで接続中');
      }
    }

    if (env.payload.type === 'PING') {
      this.send({ type: 'PONG', ts: env.payload.ts });
      return;
    }
    if (env.payload.type === 'PONG') {
      return;
    }

    this.callbacks.onMessage(env.payload);
  }

  private clearFallbackTimer() {
    if (this.fallbackTimer !== null) {
      window.clearTimeout(this.fallbackTimer);
      this.fallbackTimer = null;
    }
    if (this.relayHandshakeTimer !== null) {
      window.clearInterval(this.relayHandshakeTimer);
      this.relayHandshakeTimer = null;
    }
  }

  /** Start a single-device pass-and-play session */
  public startLocal() {
    this.disconnect();
    this.destroyed = false;
    this.role = 'host';
    this.roomCode = 'LOCAL';
    this.setStatus('connected', 'local', '1台で交互プレイ中');
  }

  /** Host a new 2-player online room */
  public hostRoom(roomCode: string, helloMessage: NetMessage) {
    this.disconnect();
    this.destroyed = false;
    this.role = 'host';
    this.roomCode = roomCode.toUpperCase();
    this.pendingHello = helloMessage;
    this.setStatus('connecting', 'p2p', 'ルームを準備中...');

    // Start silent relay listener in parallel so mobile-carrier guests can always reach host
    this.connectMqttRelay(0);

    try {
      const peer = new Peer(`${PEER_PREFIX}${this.roomCode}`, {
        debug: 0,
        config: {
          iceServers: [
            { urls: 'stun:stun.l.google.com:19302' },
            { urls: 'stun:stun1.l.google.com:19302' },
            { urls: 'stun:stun.cloudflare.com:3478' },
          ],
        },
      });
      this.peer = peer;

      peer.on('open', () => {
        if (this.destroyed) return;
        if (this.status !== 'connected') {
          this.setStatus('waiting', 'p2p', '相手の参加を待っています...');
        }
      });

      peer.on('connection', (connection) => {
        if (this.destroyed) return;
        if (this.conn && this.conn.open) {
          this.conn.close();
        }
        this.conn = connection;
        this.attachPeerConnection(connection);
      });

      peer.on('error', (err) => {
        if (this.destroyed) return;
        // Even if PeerJS signaling fails, relay keeps working seamlessly!
        if (this.mqttClient?.connected) {
          if (this.status !== 'connected') {
            this.setStatus('waiting', 'relay', 'リレー回線で待機中...');
          }
        } else {
          this.setStatus('waiting', 'relay', `リレー接続へ切替中 (${err.type})`);
        }
      });
    } catch {
      this.setStatus('waiting', 'relay', 'リレー回線で待機中...');
    }
  }

  /** Join an existing 2-player online room as Guest */
  public joinRoom(roomCode: string, helloMessage: NetMessage, forceRelay = false) {
    this.disconnect();
    this.destroyed = false;
    this.role = 'guest';
    this.roomCode = roomCode.toUpperCase();
    this.pendingHello = helloMessage;

    if (forceRelay) {
      this.activateGuestRelay();
      return;
    }

    this.setStatus('connecting', 'p2p', 'P2Pでルームに接続中...');

    // Automatic CGNAT fallback if P2P hasn't opened within 4.5s
    this.fallbackTimer = window.setTimeout(() => {
      if (this.destroyed) return;
      if (this.status !== 'connected') {
        this.activateGuestRelay();
      }
    }, 4500);

    try {
      const peer = new Peer({
        debug: 0,
        config: {
          iceServers: [
            { urls: 'stun:stun.l.google.com:19302' },
            { urls: 'stun:stun1.l.google.com:19302' },
            { urls: 'stun:stun.cloudflare.com:3478' },
          ],
        },
      });
      this.peer = peer;

      peer.on('open', () => {
        if (this.destroyed) return;
        const conn = peer.connect(`${PEER_PREFIX}${this.roomCode}`, {
          reliable: true,
        });
        this.conn = conn;
        this.attachPeerConnection(conn);
      });

      peer.on('error', () => {
        if (this.destroyed) return;
        if (this.status !== 'connected') {
          this.activateGuestRelay();
        }
      });
    } catch {
      this.activateGuestRelay();
    }
  }

  private attachPeerConnection(connection: DataConnection) {
    connection.on('open', () => {
      if (this.destroyed) return;
      this.clearFallbackTimer();
      this.setStatus('connected', 'p2p', 'ダイレクトP2P接続中');
      if (this.pendingHello) {
        this.send(this.pendingHello);
      }
    });

    connection.on('data', (raw) => {
      if (typeof raw === 'string') {
        try {
          this.handleEnvelope(JSON.parse(raw) as Envelope, 'p2p');
        } catch {
          // ignore malformed packet
        }
      } else if (raw && typeof raw === 'object') {
        this.handleEnvelope(raw as Envelope, 'p2p');
      }
    });

    connection.on('close', () => {
      if (this.destroyed) return;
      // If relay is still active, don't drop immediately; otherwise report disconnected
      if (this.activeKind === 'p2p') {
        this.setStatus('disconnected', 'p2p', '相手との接続が切れました');
      }
    });

    connection.on('error', () => {
      if (this.destroyed) return;
      if (this.role === 'guest' && this.status !== 'connected') {
        this.activateGuestRelay();
      }
    });
  }

  private activateGuestRelay() {
    if (this.destroyed) return;
    this.clearFallbackTimer();
    this.setStatus('connecting', 'relay', 'スマホ回線対応リレーで接続中...');
    this.connectMqttRelay(0);
  }

  private connectMqttRelay(brokerIndex: number) {
    if (this.destroyed || brokerIndex >= MQTT_BROKERS.length) return;
    if (this.mqttClient) {
      try {
        this.mqttClient.end(true);
      } catch {
        // ignore
      }
      this.mqttClient = null;
    }

    const topic = `futaridraw/v1/${this.roomCode}/msg`;
    const brokerUrl = MQTT_BROKERS[brokerIndex];

    try {
      const client = mqtt.connect(brokerUrl, {
        clientId: `fd_${this.role}_${Math.random().toString(36).slice(2, 10)}`,
        clean: true,
        connectTimeout: 5000,
        reconnectPeriod: 3000,
      });
      this.mqttClient = client;

      client.on('connect', () => {
        if (this.destroyed) return;
        client.subscribe(topic, { qos: 0 }, (err) => {
          if (err || this.destroyed) return;

          if (this.role === 'host') {
            if (this.status === 'connecting') {
              this.setStatus('waiting', 'relay', '相手の参加を待っています...');
            }
          } else if (this.role === 'guest' && (!this.conn || !this.conn.open)) {
            this.activeKind = 'relay';
            // Send HELLO and retry every 1.5s until host replies with ROOM_SYNC
            const sendHello = () => {
              if (this.destroyed || this.status === 'connected') {
                if (this.relayHandshakeTimer !== null) {
                  window.clearInterval(this.relayHandshakeTimer);
                  this.relayHandshakeTimer = null;
                }
                return;
              }
              if (this.pendingHello) {
                this.publishMqtt(this.pendingHello);
              }
            };
            sendHello();
            this.relayHandshakeTimer = window.setInterval(sendHello, 1500);
          }
        });
      });

      client.on('message', (_topic, payload) => {
        try {
          const text = new TextDecoder().decode(payload);
          const env = JSON.parse(text) as Envelope;
          this.handleEnvelope(env, 'relay');
        } catch {
          // ignore
        }
      });

      client.on('error', () => {
        if (this.destroyed) return;
        if (!client.connected && brokerIndex + 1 < MQTT_BROKERS.length) {
          this.connectMqttRelay(brokerIndex + 1);
        }
      });
    } catch {
      if (brokerIndex + 1 < MQTT_BROKERS.length) {
        this.connectMqttRelay(brokerIndex + 1);
      }
    }
  }

  private publishMqtt(payload: NetMessage) {
    if (!this.mqttClient || !this.mqttClient.connected) return;
    const topic = `futaridraw/v1/${this.roomCode}/msg`;
    const env: Envelope = {
      id: makeMsgId(),
      from: this.role,
      payload,
    };
    this.mqttClient.publish(topic, JSON.stringify(env), { qos: 0 });
  }

  public send(payload: NetMessage) {
    if (this.destroyed || this.activeKind === 'local') return;

    const env: Envelope = {
      id: makeMsgId(),
      from: this.role,
      payload,
    };

    if (this.activeKind === 'p2p' && this.conn && this.conn.open) {
      try {
        this.conn.send(env);
        return;
      } catch {
        // Fallback to MQTT if P2P send fails
      }
    }

    if (this.mqttClient && this.mqttClient.connected) {
      const topic = `futaridraw/v1/${this.roomCode}/msg`;
      this.mqttClient.publish(topic, JSON.stringify(env), { qos: 0 });
    }
  }

  public disconnect() {
    this.destroyed = true;
    this.clearFallbackTimer();
    this.seenIds.clear();

    if (this.conn) {
      try {
        this.conn.close();
      } catch {
        // ignore
      }
      this.conn = null;
    }
    if (this.peer) {
      try {
        this.peer.destroy();
      } catch {
        // ignore
      }
      this.peer = null;
    }
    if (this.mqttClient) {
      try {
        this.mqttClient.end(true);
      } catch {
        // ignore
      }
      this.mqttClient = null;
    }
  }
}
