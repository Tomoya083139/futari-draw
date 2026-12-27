import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  Copy,
  LogOut,
  Palette,
  Play,
  RefreshCw,
  Share2,
  Smartphone,
  Users,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { RoomTransport, generateClientId, generateRoomCode } from './net/transport';
import { AVATAR_COLORS, HALF_THEMES, SHIRITORI_STARTERS } from './data/prompts';
import { sfx } from './audio/sfx';
import { ShiritoriMode } from './modes/ShiritoriMode';
import { GuessMode } from './modes/GuessMode';
import { HalfMode } from './modes/HalfMode';
import type {
  ConnectionStatus,
  GameMode,
  NetMessage,
  PlayerInfo,
  PlayerRole,
  RoomSettings,
  SplitOrientation,
  TimerOption,
} from './types/game';

type ScreenView = 'home' | 'lobby' | 'playing';

const DEFAULT_SETTINGS: RoomSettings = {
  mode: 'shiritori',
  timerSeconds: 60,
  shiritoriTurns: 6,
  guessRounds: 4,
  halfOrientation: 'vertical',
};

/** Normalize full-width Japanese keyboard alphanumerics & uppercase room code */
function normalizeRoomCode(raw: string): string {
  return raw
    .replace(/[Ａ-Ｚａ-ｚ０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 6);
}

function getUrlParams(): { inviteCode: string; hostCode: string } {
  try {
    const params = new URLSearchParams(window.location.search);
    return {
      inviteCode: normalizeRoomCode(params.get('room') || ''),
      hostCode: normalizeRoomCode(params.get('host') || ''),
    };
  } catch {
    return { inviteCode: '', hostCode: '' };
  }
}

function getSavedName(fallback: string): string {
  try {
    return localStorage.getItem('futari-draw-name') || fallback;
  } catch {
    return fallback;
  }
}

interface PresenceIdentity {
  clientId: string;
  name: string;
  avatarColor: string;
  createdRoom: boolean;
}

/** Deterministic host election: identical outcome on both devices with zero race conditions */
function electHostClientId(a: PresenceIdentity, b: PresenceIdentity): string {
  if (a.createdRoom && !b.createdRoom) return a.clientId;
  if (!a.createdRoom && b.createdRoom) return b.clientId;
  return a.clientId < b.clientId ? a.clientId : b.clientId;
}

export default function App() {
  const transportRef = useRef<RoomTransport | null>(null);
  const myClientIdRef = useRef<string>(generateClientId());
  const initialParams = useRef(getUrlParams());

  const [view, setView] = useState<ScreenView>('home');
  const [muted, setMuted] = useState<boolean>(() => sfx.isMuted());
  const [toast, setToast] = useState<string>('');

  const [inviteCode, setInviteCode] = useState<string>(initialParams.current.inviteCode);
  const [myName, setMyName] = useState<string>(() =>
    getSavedName(initialParams.current.inviteCode ? 'プレイヤー2' : 'プレイヤー1')
  );
  const [partnerLocalName, setPartnerLocalName] = useState<string>('プレイヤー2');
  const [joinCodeInput, setJoinCodeInput] = useState<string>(initialParams.current.inviteCode);

  // Room & Network State
  const [roomCode, setRoomCode] = useState<string>('');
  const [myRole, setMyRole] = useState<PlayerRole>('host');
  const [isLocal, setIsLocal] = useState<boolean>(false);
  const [connStatus, setConnStatus] = useState<ConnectionStatus>('idle');
  const [connDetail, setConnDetail] = useState<string>('');
  const [copied, setCopied] = useState<boolean>(false);

  const [host, setHost] = useState<PlayerInfo>({
    role: 'host',
    name: 'プレイヤー1',
    avatarColor: AVATAR_COLORS[0],
    ready: true,
  });
  const [guest, setGuest] = useState<PlayerInfo | null>(null);
  const [settings, setSettings] = useState<RoomSettings>(DEFAULT_SETTINGS);

  // Active Match Metadata
  const [matchKey, setMatchKey] = useState<number>(1);
  const [matchSeed, setMatchSeed] = useState<number>(1);
  const [shiritoriFirstWord, setShiritoriFirstWord] = useState<string>('りんご');
  const [halfInitialTheme, setHalfInitialTheme] = useState<string>(HALF_THEMES[0].theme);
  const [halfHostSide, setHalfHostSide] = useState<'first' | 'second'>('first');

  // Synchronous event bus (never drops concurrent messages from React batching!)
  const messageListenersRef = useRef<Set<(msg: NetMessage) => void>>(new Set());
  const pendingModeMessagesRef = useRef<NetMessage[]>([]);

  const subscribeMessage = useCallback((listener: (msg: NetMessage) => void) => {
    messageListenersRef.current.add(listener);
    if (pendingModeMessagesRef.current.length > 0) {
      const queued = pendingModeMessagesRef.current.splice(0, pendingModeMessagesRef.current.length);
      for (const m of queued) {
        listener(m);
      }
    }
    return () => {
      messageListenersRef.current.delete(listener);
    };
  }, []);

  // Refs for latest values inside transport callbacks
  const myPresenceRef = useRef<PresenceIdentity>({
    clientId: myClientIdRef.current,
    name: 'プレイヤー1',
    avatarColor: AVATAR_COLORS[0],
    createdRoom: true,
  });
  const peerClientIdRef = useRef<string | null>(null);
  const hostRef = useRef(host);
  const guestRef = useRef(guest);
  const settingsRef = useRef(settings);
  const myRoleRef = useRef(myRole);
  hostRef.current = host;
  guestRef.current = guest;
  settingsRef.current = settings;
  myRoleRef.current = myRole;

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => {
      setToast((curr) => (curr === msg ? '' : curr));
    }, 2400);
  }, []);

  useEffect(() => {
    try {
      if (myName.trim()) localStorage.setItem('futari-draw-name', myName.trim());
    } catch {
      // ignore
    }
  }, [myName]);

  useEffect(() => {
    transportRef.current?.setInLobby(view === 'lobby');
  }, [view]);

  const send = useCallback((msg: NetMessage) => {
    transportRef.current?.send(msg);
  }, []);

  const sendReliable = useCallback((msg: NetMessage) => {
    transportRef.current?.sendReliable(msg);
  }, []);

  const handleIncoming = useCallback(
    (msg: NetMessage) => {
      if (msg.type === 'PRESENCE') {
        const me = myPresenceRef.current;
        const peer: PresenceIdentity = {
          clientId: msg.clientId,
          name: msg.name || 'あいて',
          avatarColor: msg.avatarColor || AVATAR_COLORS[1],
          createdRoom: msg.createdRoom,
        };

        const electedHostId = electHostClientId(me, peer);
        const amHost = electedHostId === me.clientId;
        const newRole: PlayerRole = amHost ? 'host' : 'guest';
        const isNewPeer = peerClientIdRef.current !== peer.clientId;

        peerClientIdRef.current = peer.clientId;
        setMyRole(newRole);
        myRoleRef.current = newRole;

        const hostPlayer: PlayerInfo = {
          role: 'host',
          name: amHost ? me.name : peer.name,
          avatarColor: AVATAR_COLORS[0],
          ready: true,
        };
        const guestPlayer: PlayerInfo = {
          role: 'guest',
          name: amHost ? peer.name : me.name,
          avatarColor: AVATAR_COLORS[1],
          ready: true,
        };

        setHost(hostPlayer);
        setGuest(guestPlayer);
        transportRef.current?.setPaired(true);

        if (isNewPeer) {
          sfx.playJoin();
          showToast(`${peer.name} とつながったよ！`);
          transportRef.current?.send({
            type: 'PRESENCE',
            clientId: me.clientId,
            name: me.name,
            avatarColor: me.avatarColor,
            createdRoom: me.createdRoom,
          });
        }

        if (amHost) {
          transportRef.current?.send({
            type: 'ROOM_SYNC',
            host: hostPlayer,
            guest: guestPlayer,
            settings: settingsRef.current,
          });
        }
        return;
      }

      if (msg.type === 'ROOM_SYNC') {
        if (myRoleRef.current === 'guest') {
          setHost(msg.host);
          if (msg.guest) setGuest(msg.guest);
          setSettings(msg.settings);
          transportRef.current?.setPaired(true);
        }
        return;
      }

      if (msg.type === 'SETTINGS_UPDATE') {
        setSettings(msg.settings);
        sfx.playSoftPop();
        return;
      }

      if (msg.type === 'START_GAME') {
        pendingModeMessagesRef.current = [];
        setSettings(msg.settings);
        setMatchSeed(msg.seed);
        if (msg.firstWord) setShiritoriFirstWord(msg.firstWord);
        if (msg.halfTheme) setHalfInitialTheme(msg.halfTheme);
        if (msg.hostSide) setHalfHostSide(msg.hostSide);
        setMatchKey((k) => k + 1);
        setView('playing');
        sfx.playTurnStart();
        return;
      }

      if (msg.type === 'RETURN_LOBBY') {
        pendingModeMessagesRef.current = [];
        setView('lobby');
        sfx.playSoftPop();
        return;
      }

      // Synchronously deliver to mounted game mode listeners (or buffer briefly if mounting)
      if (messageListenersRef.current.size > 0) {
        for (const listener of messageListenersRef.current) {
          listener(msg);
        }
      } else {
        pendingModeMessagesRef.current.push(msg);
        if (pendingModeMessagesRef.current.length > 10) {
          pendingModeMessagesRef.current.shift();
        }
      }
    },
    [showToast]
  );

  const ensureTransport = useCallback(() => {
    if (!transportRef.current) {
      transportRef.current = new RoomTransport(
        {
          onStatus: (status, _kind, detail) => {
            setConnStatus(status);
            setConnDetail(detail || '');
          },
          onMessage: (msg) => handleIncoming(msg),
        },
        myClientIdRef.current
      );
    }
    return transportRef.current;
  }, [handleIncoming]);

  useEffect(() => {
    return () => {
      transportRef.current?.disconnect();
    };
  }, []);

  const updateUrlParam = (param: 'host' | 'room' | null, code?: string) => {
    try {
      const url = new URL(window.location.href);
      url.searchParams.delete('room');
      url.searchParams.delete('host');
      if (param && code) url.searchParams.set(param, code);
      window.history.replaceState({}, '', url.toString());
    } catch {
      // ignore
    }
  };

  const openOnlineRoom = useCallback(
    (code: string, createdRoom: boolean, playerName: string) => {
      const cleanName = playerName.trim() || (createdRoom ? 'プレイヤー1' : 'プレイヤー2');
      const identity: PresenceIdentity = {
        clientId: myClientIdRef.current,
        name: cleanName,
        avatarColor: createdRoom ? AVATAR_COLORS[0] : AVATAR_COLORS[1],
        createdRoom,
      };
      myPresenceRef.current = identity;
      peerClientIdRef.current = null;
      pendingModeMessagesRef.current = [];

      setInviteCode('');
      setIsLocal(false);
      setRoomCode(code);
      setMyRole(createdRoom ? 'host' : 'guest');
      setHost(
        createdRoom
          ? { role: 'host', name: cleanName, avatarColor: AVATAR_COLORS[0], ready: true }
          : { role: 'host', name: 'あいてを探しています...', avatarColor: AVATAR_COLORS[0], ready: false }
      );
      setGuest(
        createdRoom
          ? null
          : { role: 'guest', name: cleanName, avatarColor: AVATAR_COLORS[1], ready: true }
      );
      setView('lobby');
      updateUrlParam(createdRoom ? 'host' : 'room', code);

      const transport = ensureTransport();
      transport.connectRoom(code, {
        type: 'PRESENCE',
        clientId: identity.clientId,
        name: identity.name,
        avatarColor: identity.avatarColor,
        createdRoom: identity.createdRoom,
      });
    },
    [ensureTransport]
  );

  useEffect(() => {
    const resumeHostCode = initialParams.current.hostCode;
    if (resumeHostCode && resumeHostCode.length >= 4) {
      openOnlineRoom(resumeHostCode, true, getSavedName('プレイヤー1'));
    }
  }, [openOnlineRoom]);

  const handleCreateRoom = () => {
    sfx.unlock();
    sfx.playClick();
    openOnlineRoom(generateRoomCode(), true, myName);
  };

  const handleJoinRoom = (explicitCode?: string) => {
    sfx.unlock();
    sfx.playClick();
    const code = normalizeRoomCode(explicitCode ?? joinCodeInput);
    if (code.length < 4) {
      sfx.playWrong();
      showToast('あいことばを入れてね');
      return;
    }
    openOnlineRoom(code, false, myName);
  };

  const handleStartLocal = () => {
    sfx.unlock();
    sfx.playClick();
    const p1Name = myName.trim() || 'プレイヤー1';
    const p2Name = partnerLocalName.trim() || 'プレイヤー2';

    peerClientIdRef.current = 'local-guest';
    pendingModeMessagesRef.current = [];
    setInviteCode('');
    setIsLocal(true);
    setMyRole('host');
    setRoomCode('LOCAL');
    setHost({ role: 'host', name: p1Name, avatarColor: AVATAR_COLORS[0], ready: true });
    setGuest({ role: 'guest', name: p2Name, avatarColor: AVATAR_COLORS[1], ready: true });
    setView('lobby');
    updateUrlParam(null);

    const transport = ensureTransport();
    transport.startLocal();
  };

  const handleLeaveRoom = () => {
    sfx.playSoftPop();
    transportRef.current?.disconnect();
    transportRef.current = null;
    peerClientIdRef.current = null;
    pendingModeMessagesRef.current = [];
    setConnStatus('idle');
    setConnDetail('');
    setGuest(null);
    setRoomCode('');
    setInviteCode('');
    setJoinCodeInput('');
    setIsLocal(false);
    setView('home');
    updateUrlParam(null);
  };

  const handleManualReconnect = () => {
    sfx.playClick();
    transportRef.current?.recoverAfterResume();
    showToast('つなぎ直しているよ...');
  };

  const updateSettings = (patch: Partial<RoomSettings>) => {
    if (myRole !== 'host' && !isLocal) return;
    sfx.playSoftPop();
    const next = { ...settings, ...patch };
    setSettings(next);
    sendReliable({ type: 'SETTINGS_UPDATE', settings: next });
  };

  const startMatch = () => {
    sfx.playTurnStart();
    pendingModeMessagesRef.current = [];
    const seed = Math.floor(Math.random() * 100000);
    const firstWord =
      SHIRITORI_STARTERS[Math.floor(Math.random() * SHIRITORI_STARTERS.length)];
    const halfTheme = HALF_THEMES[Math.floor(Math.random() * HALF_THEMES.length)].theme;
    const hostSide: 'first' | 'second' = Math.random() < 0.5 ? 'first' : 'second';

    setMatchSeed(seed);
    setShiritoriFirstWord(firstWord);
    setHalfInitialTheme(halfTheme);
    setHalfHostSide(hostSide);
    setMatchKey((k) => k + 1);
    setView('playing');

    sendReliable({
      type: 'START_GAME',
      settings,
      seed,
      firstWord,
      halfTheme,
      hostSide,
    });
  };

  const handleReturnLobby = () => {
    pendingModeMessagesRef.current = [];
    setView('lobby');
    sendReliable({ type: 'RETURN_LOBBY' });
  };

  const shareUrl =
    typeof window !== 'undefined' && roomCode && !isLocal
      ? `${window.location.origin}${window.location.pathname}?room=${roomCode}`
      : '';

  const handleCopyUrl = async () => {
    if (!shareUrl) return;
    sfx.playClick();
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopied(true);
      showToast('URLをコピーしたよ');
      setTimeout(() => setCopied(false), 2000);
    } catch {
      showToast(`あいことば：${roomCode}`);
    }
  };

  const handleShareInvite = async () => {
    if (!shareUrl) return;
    sfx.playClick();
    if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
      try {
        await navigator.share({
          title: 'ふたりおえかき',
          text: `いっしょにお絵かきしよう！あいことば：${roomCode}`,
          url: shareUrl,
        });
        return;
      } catch {
        // Fallback to copy
      }
    }
    handleCopyUrl();
  };

  const isPaired = isLocal || connStatus === 'connected';

  const statusLabel = () => {
    if (isLocal) return '1台モード';
    if (connStatus === 'connected') return 'つながった';
    if (connStatus === 'waiting') return 'まち中';
    if (connStatus === 'connecting') return 'つなぎ中';
    if (connStatus === 'disconnected') return 'きれた';
    return '';
  };

  const statusDotClass = () => {
    if (isLocal || connStatus === 'connected') return 'online';
    if (connStatus === 'waiting' || connStatus === 'connecting') return 'waiting';
    return 'offline';
  };

  return (
    <div className="app-shell">
      <header className={`top-bar ${view === 'home' ? 'home-top' : ''}`}>
        {view !== 'home' && (
          <button
            type="button"
            className="brand-btn"
            onClick={handleLeaveRoom}
            title="トップへ"
          >
            <span className="brand-mark" aria-hidden="true">
              <Palette size={17} strokeWidth={2.4} />
            </span>
            <span>ふたりおえかき</span>
          </button>
        )}

        <div className="top-actions">
          {view !== 'home' && (
            <div className="status-chip" title={connDetail}>
              <span className={`status-dot ${statusDotClass()}`} />
              <span>{statusLabel()}</span>
            </div>
          )}

          <button
            type="button"
            className="icon-btn"
            aria-label={muted ? '音をオンにする' : '音を消す'}
            onClick={() => setMuted(sfx.toggleMute())}
          >
            {muted ? <VolumeX size={18} /> : <Volume2 size={18} />}
          </button>

          {view !== 'home' && (
            <button
              type="button"
              className="icon-btn"
              aria-label="へやを出る"
              onClick={handleLeaveRoom}
            >
              <LogOut size={17} />
            </button>
          )}
        </div>
      </header>

      <main className="stack-md" style={{ flex: 1 }}>
        {/* ================= HOME ================= */}
        {view === 'home' && (
          <>
            <section className="hero-header">
              <svg className="hero-doodle" viewBox="0 0 80 80" aria-hidden="true">
                <rect x="10" y="12" width="60" height="54" rx="18" fill="#FFE066" stroke="#3E322C" strokeWidth="3.5" />
                <path d="M22 48 C30 26, 44 52, 58 26" fill="none" stroke="#FF708D" strokeWidth="5" strokeLinecap="round" />
                <circle cx="25" cy="27" r="4.5" fill="#68A8FF" stroke="#3E322C" strokeWidth="2.5" />
                <circle cx="55" cy="49" r="4.5" fill="#52CFA8" stroke="#3E322C" strokeWidth="2.5" />
              </svg>
              <h1 className="hero-title">ふたりおえかき</h1>
              <p className="hero-subtitle">絵しりとり・お題当て・半分ずつ描く</p>
            </section>

            {inviteCode ? (
              <section className="paper-card cream stack-md">
                <div className="text-center stack-sm">
                  <span className="badge-pill" style={{ alignSelf: 'center' }}>
                    へやによばれたよ！
                  </span>
                  <div className="room-code-value">{inviteCode}</div>
                </div>

                <div>
                  <label className="field-label" htmlFor="nickname-input">
                    あなたのなまえ
                  </label>
                  <input
                    id="nickname-input"
                    type="text"
                    className="text-input"
                    placeholder="なまえを入れてね"
                    value={myName}
                    onChange={(e) => setMyName(e.target.value)}
                    maxLength={10}
                  />
                </div>

                <button
                  id="join-room-btn"
                  type="button"
                  className="btn btn-primary btn-full"
                  onClick={() => handleJoinRoom(inviteCode)}
                >
                  <Users size={19} /> このへやにはいる！
                </button>

                <button
                  type="button"
                  className="btn btn-ghost btn-sm btn-full"
                  onClick={() => {
                    sfx.playSoftPop();
                    setInviteCode('');
                    setJoinCodeInput('');
                    updateUrlParam(null);
                  }}
                >
                  べつのへやをつくる・さがす
                </button>
              </section>
            ) : (
              <section className="paper-card stack-md">
                <div>
                  <label className="field-label" htmlFor="nickname-input">
                    なまえ
                  </label>
                  <input
                    id="nickname-input"
                    type="text"
                    className="text-input"
                    placeholder="なまえを入れてね"
                    value={myName}
                    onChange={(e) => setMyName(e.target.value)}
                    maxLength={10}
                  />
                </div>

                <button
                  id="create-room-btn"
                  type="button"
                  className="btn btn-primary btn-full"
                  onClick={handleCreateRoom}
                >
                  <Users size={19} /> へやをつくる
                </button>

                <div className="or-divider">あいことばで入る</div>

                <div className="row-gap">
                  <input
                    id="room-code-input"
                    type="text"
                    className="text-input code-input"
                    placeholder="ABC123"
                    value={joinCodeInput}
                    onChange={(e) => setJoinCodeInput(e.target.value)}
                    maxLength={12}
                  />
                  <button
                    id="join-room-btn"
                    type="button"
                    className="btn btn-sky"
                    onClick={() => handleJoinRoom()}
                  >
                    はいる
                  </button>
                </div>

                <div className="or-divider">または</div>

                <button
                  id="local-play-btn"
                  type="button"
                  className="btn btn-yellow btn-full"
                  onClick={handleStartLocal}
                >
                  <Smartphone size={18} /> 1台で交互にあそぶ
                </button>
              </section>
            )}
          </>
        )}

        {/* ================= LOBBY ================= */}
        {view === 'lobby' && (
          <>
            {!isLocal && (
              <section className="room-code-box">
                <div className="room-code-top">
                  <div>
                    <div className="field-label" style={{ marginBottom: 0 }}>
                      あいことば {connDetail && !isPaired ? `・${connDetail}` : ''}
                    </div>
                    <div className="room-code-value">{roomCode}</div>
                  </div>
                  {!isPaired && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={handleManualReconnect}
                    >
                      <RefreshCw size={14} /> つなぎ直す
                    </button>
                  )}
                </div>

                <div className="share-btn-row">
                  <button type="button" className="btn btn-sm" onClick={handleCopyUrl}>
                    {copied ? <Check size={15} /> : <Copy size={15} />}
                    {copied ? 'コピーしたよ' : 'URLコピー'}
                  </button>
                  <button type="button" className="btn btn-primary btn-sm" onClick={handleShareInvite}>
                    <Share2 size={15} /> おくる
                  </button>
                </div>

                {!isPaired && (
                  <div className="text-muted" style={{ fontSize: '0.75rem' }}>
                    2人とも同じあいことば「{roomCode}」を開くと自動でつながるよ
                  </div>
                )}
              </section>
            )}

            <section className="players-grid" aria-label="プレイヤー">
              <div className="player-slot">
                <div className="player-avatar" style={{ backgroundColor: host.avatarColor }}>
                  {host.name.slice(0, 1)}
                </div>
                <div className="player-meta">
                  <div className="player-name-text">{host.name}</div>
                </div>
              </div>

              {guest ? (
                <div className="player-slot">
                  <div className="player-avatar" style={{ backgroundColor: guest.avatarColor }}>
                    {guest.name.slice(0, 1)}
                  </div>
                  <div className="player-meta">
                    {isLocal ? (
                      <input
                        id="p2-local-name"
                        type="text"
                        className="player-inline-input"
                        aria-label="2人目のなまえ"
                        value={partnerLocalName}
                        onChange={(e) => {
                          setPartnerLocalName(e.target.value);
                          setGuest((g) => (g ? { ...g, name: e.target.value || 'プレイヤー2' } : g));
                        }}
                        maxLength={10}
                      />
                    ) : (
                      <div className="player-name-text">{guest.name}</div>
                    )}
                  </div>
                </div>
              ) : (
                <div className="player-slot waiting">
                  <div className="player-avatar" style={{ backgroundColor: '#E5DDD0', color: '#786960' }}>
                    ？
                  </div>
                  <div className="player-meta">
                    <div className="player-name-text">まち中...</div>
                  </div>
                </div>
              )}
            </section>

            <section className="paper-card stack-md">
              <div>
                <div className="field-label">あそびかた</div>
                <div className="mode-selector-list">
                  {(
                    [
                      { id: 'shiritori' as GameMode, icon: '🎨', title: '絵しりとり', desc: '絵でつなぐ' },
                      { id: 'guess' as GameMode, icon: '💡', title: 'お題当て', desc: '描いて当てる' },
                      { id: 'half' as GameMode, icon: '🧩', title: '半分ずつ', desc: 'あとで合体' },
                    ] as const
                  ).map((m) => (
                    <button
                      key={m.id}
                      id={`mode-${m.id}-btn`}
                      type="button"
                      disabled={myRole !== 'host' && !isLocal}
                      className={`mode-option ${settings.mode === m.id ? 'selected' : ''}`}
                      onClick={() => updateSettings({ mode: m.id })}
                    >
                      <span className={`mode-option-icon ${m.id}`}>{m.icon}</span>
                      <span className="mode-option-title">{m.title}</span>
                      <span className="mode-option-desc">{m.desc}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <div className="field-label">じかん</div>
                <div className="seg-group">
                  {(
                    [
                      { value: 60 as TimerOption, label: '60びょう' },
                      { value: 90 as TimerOption, label: '90びょう' },
                      { value: 0 as TimerOption, label: 'なし' },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      disabled={myRole !== 'host' && !isLocal}
                      className={`seg-btn ${settings.timerSeconds === opt.value ? 'active' : ''}`}
                      onClick={() => updateSettings({ timerSeconds: opt.value })}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              {settings.mode === 'shiritori' && (
                <div>
                  <div className="field-label">まいすう</div>
                  <div className="seg-group">
                    {[4, 6, 8, 10].map((turns) => (
                      <button
                        key={turns}
                        type="button"
                        disabled={myRole !== 'host' && !isLocal}
                        className={`seg-btn ${settings.shiritoriTurns === turns ? 'active' : ''}`}
                        onClick={() => updateSettings({ shiritoriTurns: turns })}
                      >
                        {turns}まい
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {settings.mode === 'guess' && (
                <div>
                  <div className="field-label">もんだいすう</div>
                  <div className="seg-group">
                    {[2, 4, 6].map((rounds) => (
                      <button
                        key={rounds}
                        type="button"
                        disabled={myRole !== 'host' && !isLocal}
                        className={`seg-btn ${settings.guessRounds === rounds ? 'active' : ''}`}
                        onClick={() => updateSettings({ guessRounds: rounds })}
                      >
                        {rounds}もん
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {settings.mode === 'half' && (
                <div>
                  <div className="field-label">わけかた</div>
                  <div className="seg-group">
                    {(
                      [
                        { value: 'vertical' as SplitOrientation, label: 'ひだり・みぎ' },
                        { value: 'horizontal' as SplitOrientation, label: 'うえ・した' },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        disabled={myRole !== 'host' && !isLocal}
                        className={`seg-btn ${settings.halfOrientation === opt.value ? 'active' : ''}`}
                        onClick={() => updateSettings({ halfOrientation: opt.value })}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {myRole === 'host' || isLocal ? (
                <button
                  id="start-game-btn"
                  type="button"
                  className="btn btn-primary btn-full"
                  disabled={!isPaired || !guest}
                  onClick={startMatch}
                >
                  <Play size={19} />
                  {!isPaired || !guest ? 'あいてを待っています...' : 'スタート！'}
                </button>
              ) : (
                <div className="paper-card cream compact text-center hand-font">
                  {isPaired ? 'はじまるのを待っています...' : 'へやにつないでいます...'}
                </div>
              )}
            </section>
          </>
        )}

        {/* ================= PLAYING ================= */}
        {view === 'playing' && guest && (
          <>
            {settings.mode === 'shiritori' && (
              <ShiritoriMode
                key={`shiritori-${matchKey}`}
                myRole={myRole}
                isLocal={isLocal}
                host={host}
                guest={guest}
                settings={settings}
                firstWord={shiritoriFirstWord}
                subscribeMessage={subscribeMessage}
                sendReliable={sendReliable}
                onReturnLobby={handleReturnLobby}
                onPlayAgain={startMatch}
              />
            )}

            {settings.mode === 'guess' && (
              <GuessMode
                key={`guess-${matchKey}`}
                myRole={myRole}
                isLocal={isLocal}
                host={host}
                guest={guest}
                settings={settings}
                seed={matchSeed}
                subscribeMessage={subscribeMessage}
                send={send}
                sendReliable={sendReliable}
                onReturnLobby={handleReturnLobby}
                onPlayAgain={startMatch}
              />
            )}

            {settings.mode === 'half' && (
              <HalfMode
                key={`half-${matchKey}`}
                myRole={myRole}
                isLocal={isLocal}
                host={host}
                guest={guest}
                settings={settings}
                initialTheme={halfInitialTheme}
                initialHostSide={halfHostSide}
                subscribeMessage={subscribeMessage}
                sendReliable={sendReliable}
                onReturnLobby={handleReturnLobby}
              />
            )}
          </>
        )}
      </main>

      {toast && (
        <div className="toast-banner" role="status">
          {toast}
        </div>
      )}
    </div>
  );
}
