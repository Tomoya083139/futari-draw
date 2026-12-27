import { useEffect, useMemo, useRef, useState } from 'react';
import confetti from 'canvas-confetti';
import {
  ArrowRight,
  Check,
  Download,
  Lightbulb,
  RefreshCw,
  RotateCcw,
  Send,
  Trophy,
} from 'lucide-react';
import { DrawingCanvas, type DrawingCanvasHandle } from '../components/DrawingCanvas';
import { TimerBar } from '../components/TimerBar';
import { ImagePreviewModal } from '../components/ImagePreviewModal';
import { GUESS_PROMPTS, type GuessPrompt } from '../data/prompts';
import { sfx } from '../audio/sfx';
import { checkGuessMatch } from '../utils/japanese';
import { createArtworkCardPng } from '../utils/exportImage';
import type {
  GuessLogItem,
  GuessRoundRecord,
  NetMessage,
  PlayerInfo,
  PlayerRole,
  RoomSettings,
} from '../types/game';

interface GuessModeProps {
  myRole: PlayerRole;
  isLocal: boolean;
  host: PlayerInfo;
  guest: PlayerInfo;
  settings: RoomSettings;
  seed: number;
  incomingMessage: NetMessage | null;
  send: (msg: NetMessage) => void;
  onReturnLobby: () => void;
  onPlayAgain: () => void;
}

type RoundPhase = 'pick' | 'draw' | 'local_handoff' | 'local_guess' | 'round_end' | 'game_end';

function pickThreePrompts(exclude: Set<string>, salt: number): GuessPrompt[] {
  const pool = GUESS_PROMPTS.filter((p) => !exclude.has(p.word));
  const source = pool.length >= 3 ? pool : [...GUESS_PROMPTS];
  const copy = [...source];
  const result: GuessPrompt[] = [];
  let s = salt;
  for (let i = 0; i < 3 && copy.length > 0; i++) {
    s = (s * 9301 + 49297) % 233280;
    const idx = Math.floor((s / 233280) * copy.length);
    result.push(copy.splice(idx, 1)[0]);
  }
  return result;
}

export function GuessMode({
  myRole,
  isLocal,
  host,
  guest,
  settings,
  seed,
  incomingMessage,
  send,
  onReturnLobby,
  onPlayAgain,
}: GuessModeProps) {
  const canvasRef = useRef<DrawingCanvasHandle | null>(null);
  const usedPromptsRef = useRef<Set<string>>(new Set());
  const remainingRef = useRef<number>(settings.timerSeconds);

  const [roundIndex, setRoundIndex] = useState(0);
  const [phase, setPhase] = useState<RoundPhase>('pick');
  const [rerollCount, setRerollCount] = useState(0);
  const [customWord, setCustomWord] = useState('');

  const [activePrompt, setActivePrompt] = useState<string>('');
  const [activeReading, setActiveReading] = useState<string>('');
  const [activeAliases, setActiveAliases] = useState<string[]>([]);
  const [hintText, setHintText] = useState<string>('');
  const [guessInput, setGuessInput] = useState('');
  const [guessLogs, setGuessLogs] = useState<GuessLogItem[]>([]);
  const [localSnapshotUrl, setLocalSnapshotUrl] = useState<string>('');

  const [hostScore, setHostScore] = useState(0);
  const [guestScore, setGuestScore] = useState(0);
  const [records, setRecords] = useState<GuessRoundRecord[]>([]);
  const [lastRecord, setLastRecord] = useState<GuessRoundRecord | null>(null);
  const [exportModal, setExportModal] = useState<{ url: string; title: string } | null>(null);

  const drawerRole: PlayerRole = roundIndex % 2 === 0 ? 'host' : 'guest';
  const guesserRole: PlayerRole = drawerRole === 'host' ? 'guest' : 'host';
  const drawerInfo = drawerRole === 'host' ? host : guest;
  const guesserInfo = guesserRole === 'host' ? host : guest;
  const isDrawer = isLocal ? phase === 'pick' || phase === 'draw' : myRole === drawerRole;
  const scope = `guess-${roundIndex}`;

  const promptChoices = useMemo(
    () => pickThreePrompts(usedPromptsRef.current, seed + roundIndex * 31 + rerollCount * 17),
    [seed, roundIndex, rerollCount]
  );

  useEffect(() => {
    if (!incomingMessage) return;

    if (incomingMessage.type === 'GUESS_PROMPT_CHOSEN') {
      if (incomingMessage.roundIndex !== roundIndex) return;
      setActivePrompt(incomingMessage.prompt);
      setActiveReading(incomingMessage.prompt);
      setActiveAliases(incomingMessage.aliases);
      setHintText('');
      setGuessLogs([]);
      setPhase('draw');
      canvasRef.current?.clear(false);
      sfx.playTurnStart();
    } else if (incomingMessage.type === 'STROKE_BEGIN' && incomingMessage.scope === scope) {
      canvasRef.current?.applyRemoteBegin(incomingMessage.stroke);
    } else if (incomingMessage.type === 'STROKE_APPEND' && incomingMessage.scope === scope) {
      canvasRef.current?.applyRemoteAppend(incomingMessage.strokeId, incomingMessage.points);
    } else if (incomingMessage.type === 'CANVAS_UNDO' && incomingMessage.scope === scope) {
      canvasRef.current?.applyRemoteUndo(incomingMessage.strokeId);
    } else if (incomingMessage.type === 'CANVAS_CLEAR' && incomingMessage.scope === scope) {
      canvasRef.current?.applyRemoteClear();
    } else if (incomingMessage.type === 'GUESS_HINT') {
      setHintText(incomingMessage.hintText);
      sfx.playSoftPop();
    } else if (incomingMessage.type === 'GUESS_ATTEMPT') {
      const item = incomingMessage.item;
      setGuessLogs((prev) => [...prev, item]);
      if (myRole === drawerRole && phase === 'draw') {
        const matched = checkGuessMatch(item.text, activePrompt, activeReading, activeAliases);
        if (matched) {
          completeRoundSolved(item.senderName);
        } else {
          sfx.playWrong();
        }
      }
    } else if (incomingMessage.type === 'GUESS_SOLVED') {
      setHostScore(incomingMessage.hostScore);
      setGuestScore(incomingMessage.guestScore);
      setLastRecord(incomingMessage.record);
      setRecords((prev) => [...prev, incomingMessage.record]);
      setPhase('round_end');
      sfx.playCorrect();
      confetti({ particleCount: 70, spread: 70, origin: { y: 0.65 } });
    } else if (incomingMessage.type === 'GUESS_TIMEOUT') {
      setLastRecord(incomingMessage.record);
      setRecords((prev) => [...prev, incomingMessage.record]);
      setPhase('round_end');
      sfx.playTimeUp();
    } else if (incomingMessage.type === 'GUESS_NEXT_ROUND') {
      advanceToRound(incomingMessage.nextRoundIndex);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [incomingMessage]);

  const choosePrompt = (word: string, reading: string, aliases: string[]) => {
    const clean = word.trim();
    if (!clean) return;
    sfx.playTurnStart();
    usedPromptsRef.current.add(clean);
    setActivePrompt(clean);
    setActiveReading(reading || clean);
    setActiveAliases(aliases);
    setHintText('');
    setGuessLogs([]);
    setCustomWord('');
    setPhase('draw');
    canvasRef.current?.clear(false);
    send({
      type: 'GUESS_PROMPT_CHOSEN',
      prompt: clean,
      aliases: [reading, ...aliases].filter(Boolean),
      roundIndex,
    });
  };

  const completeRoundSolved = (solverName: string) => {
    const bonus = settings.timerSeconds > 0 ? remainingRef.current : 30;
    const points = 100 + bonus;
    const nextHostScore = hostScore + (guesserRole === 'host' ? points : Math.round(points * 0.5));
    const nextGuestScore = guestScore + (guesserRole === 'guest' ? points : Math.round(points * 0.5));

    const imageDataUrl =
      isLocal && localSnapshotUrl
        ? localSnapshotUrl
        : canvasRef.current?.exportDataUrl() ?? '';

    const record: GuessRoundRecord = {
      roundIndex,
      drawer: drawerRole,
      drawerName: drawerInfo.name,
      prompt: activePrompt,
      solved: true,
      solverName,
      pointsAwarded: points,
      imageDataUrl,
    };

    setHostScore(nextHostScore);
    setGuestScore(nextGuestScore);
    setLastRecord(record);
    setRecords((prev) => [...prev, record]);
    setPhase('round_end');
    sfx.playCorrect();
    confetti({ particleCount: 70, spread: 70, origin: { y: 0.65 } });

    send({
      type: 'GUESS_SOLVED',
      record,
      hostScore: nextHostScore,
      guestScore: nextGuestScore,
    });
  };

  const completeRoundTimeout = () => {
    const imageDataUrl =
      isLocal && localSnapshotUrl
        ? localSnapshotUrl
        : canvasRef.current?.exportDataUrl() ?? '';

    const record: GuessRoundRecord = {
      roundIndex,
      drawer: drawerRole,
      drawerName: drawerInfo.name,
      prompt: activePrompt,
      solved: false,
      pointsAwarded: 0,
      imageDataUrl,
    };

    setLastRecord(record);
    setRecords((prev) => [...prev, record]);
    setPhase('round_end');
    send({ type: 'GUESS_TIMEOUT', record });
  };

  const handleSendGuess = (e: React.FormEvent) => {
    e.preventDefault();
    const text = guessInput.trim();
    if (!text) return;

    const item: GuessLogItem = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      sender: guesserRole,
      senderName: guesserInfo.name,
      text,
      correct: false,
      timestamp: Date.now(),
    };

    setGuessInput('');

    if (isLocal) {
      const matched = checkGuessMatch(text, activePrompt, activeReading, activeAliases);
      setGuessLogs((prev) => [...prev, { ...item, correct: matched }]);
      if (matched) {
        completeRoundSolved(guesserInfo.name);
      } else {
        sfx.playWrong();
      }
      return;
    }

    setGuessLogs((prev) => [...prev, item]);
    sfx.playSoftPop();
    send({ type: 'GUESS_ATTEMPT', item });
  };

  const sendHint = (mode: 'length' | 'first') => {
    const base = activeReading || activePrompt;
    const len = Array.from(base).length;
    const text =
      mode === 'length'
        ? `${'◯'.repeat(len)}（${len}もじ）`
        : `${Array.from(base)[0]}${'◯'.repeat(Math.max(0, len - 1))}`;
    setHintText(text);
    sfx.playClick();
    send({ type: 'GUESS_HINT', hintText: text });
  };

  const advanceToRound = (nextIdx: number) => {
    if (nextIdx >= settings.guessRounds) {
      setPhase('game_end');
      sfx.playReveal();
      confetti({ particleCount: 85, spread: 80, origin: { y: 0.6 } });
      return;
    }
    setRoundIndex(nextIdx);
    setActivePrompt('');
    setHintText('');
    setGuessLogs([]);
    setLocalSnapshotUrl('');
    setPhase('pick');
    canvasRef.current?.clear(false);
  };

  const handleNextClick = () => {
    sfx.playClick();
    const nextIdx = roundIndex + 1;
    send({ type: 'GUESS_NEXT_ROUND', nextRoundIndex: nextIdx });
    advanceToRound(nextIdx);
  };

  const openPngExport = async (record: GuessRoundRecord) => {
    sfx.playClick();
    const png = await createArtworkCardPng({
      imageDataUrl: record.imageDataUrl,
      title: `お題：${record.prompt}`,
      subtitle: `${record.drawerName}${record.solved ? ` ／ 正解：${record.solverName}` : ''}`,
      badge: 'お題当て',
      accentColor: '#FFA566',
    });
    setExportModal({ url: png, title: `「${record.prompt}」` });
  };

  const scoreHeader = (
    <div className="game-banner" style={{ padding: '7px 11px', gap: 6 }}>
      <span className="badge-pill peach">
        お題当て {Math.min(roundIndex + 1, settings.guessRounds)}/{settings.guessRounds}
      </span>
      <div
        className="row-gap"
        style={{ fontSize: '0.78rem', fontWeight: 700, whiteSpace: 'nowrap', overflow: 'hidden' }}
      >
        <span>{host.name.slice(0, 6)}:{hostScore}pt</span>
        <span style={{ color: 'var(--ink-soft)' }}>|</span>
        <span>{guest.name.slice(0, 6)}:{guestScore}pt</span>
      </div>
    </div>
  );

  // --- GAME END ---
  if (phase === 'game_end') {
    const winnerText =
      hostScore === guestScore
        ? 'ひきわけ！'
        : hostScore > guestScore
          ? `${host.name} のかち！`
          : `${guest.name} のかち！`;

    return (
      <div className="stack-md">
        <div className="paper-card cream text-center stack-sm">
          <span className="badge-pill" style={{ alignSelf: 'center' }}>
            <Trophy size={14} /> けっか
          </span>
          <h2 style={{ margin: 0, fontSize: '1.6rem' }}>{winnerText}</h2>
          <div className="players-grid">
            <div className="player-slot">
              <div className="player-avatar" style={{ background: host.avatarColor }}>
                {host.name.slice(0, 1)}
              </div>
              <div className="player-meta">
                <div className="player-name-text">{host.name}</div>
                <div style={{ color: 'var(--pink)' }}>{hostScore}pt</div>
              </div>
            </div>
            <div className="player-slot">
              <div className="player-avatar" style={{ background: guest.avatarColor }}>
                {guest.name.slice(0, 1)}
              </div>
              <div className="player-meta">
                <div className="player-name-text">{guest.name}</div>
                <div style={{ color: 'var(--sky)' }}>{guestScore}pt</div>
              </div>
            </div>
          </div>
        </div>

        <div className="shiritori-grid">
          {records.map((rec) => (
            <div key={rec.roundIndex} className="shiritori-item">
              <div className="row-between">
                <span className="badge-pill peach">#{rec.roundIndex + 1}</span>
                <span className="text-muted" style={{ fontSize: '0.74rem' }}>
                  {rec.drawerName}
                </span>
              </div>
              <img src={rec.imageDataUrl} alt={rec.prompt} />
              <div className="shiritori-word-row">
                <span>{rec.prompt}</span>
                <span>{rec.solved ? '⭕' : '⏰'}</span>
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-sm btn-full"
                onClick={() => openPngExport(rec)}
              >
                <Download size={14} /> 保存
              </button>
            </div>
          ))}
        </div>

        <div className="share-btn-row">
          <button
            type="button"
            className="btn btn-yellow"
            onClick={() => {
              sfx.playClick();
              onPlayAgain();
            }}
          >
            <RotateCcw size={16} /> もう1回
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => {
              sfx.playClick();
              onReturnLobby();
            }}
          >
            もどる
          </button>
        </div>

        {exportModal && (
          <ImagePreviewModal
            dataUrl={exportModal.url}
            filename={`futaridraw-guess-${Date.now()}.png`}
            title={exportModal.title}
            onClose={() => setExportModal(null)}
          />
        )}
      </div>
    );
  }

  // --- PICK PROMPT ---
  if (phase === 'pick') {
    if (!isDrawer) {
      return (
        <div className="stack-md">
          {scoreHeader}
          <div className="paper-card cream text-center stack-sm" style={{ padding: '32px 16px' }}>
            <div style={{ fontSize: '2.4rem' }}>🤔</div>
            <h2 style={{ margin: 0, fontSize: '1.35rem' }}>
              {drawerInfo.name} がお題えらび中...
            </h2>
          </div>
        </div>
      );
    }

    return (
      <div className="stack-md">
        {scoreHeader}
        <div className="paper-card stack-md">
          <div className="row-between">
            <strong className="hand-font" style={{ fontSize: '1.15rem' }}>
              {drawerInfo.name} のお題をえらぼう
            </strong>
            <button
              type="button"
              className="icon-btn"
              title="べつのお題"
              onClick={() => {
                sfx.playSoftPop();
                setRerollCount((c) => c + 1);
              }}
            >
              <RefreshCw size={17} />
            </button>
          </div>

          <div className="stack-sm">
            {promptChoices.map((p) => (
              <button
                key={p.word}
                type="button"
                className="prompt-choice-btn"
                onClick={() => choosePrompt(p.word, p.reading, p.aliases)}
              >
                <span className="badge-pill">{p.category}</span>
                <strong className="hand-font" style={{ fontSize: '1.15rem', flex: 1 }}>
                  {p.word}
                </strong>
                <ArrowRight size={17} />
              </button>
            ))}
          </div>

          <div className="or-divider">じぶんで決める</div>

          <form
            className="row-gap"
            onSubmit={(e) => {
              e.preventDefault();
              choosePrompt(customWord, customWord, []);
            }}
          >
            <input
              type="text"
              className="text-input"
              placeholder="好きなお題..."
              value={customWord}
              onChange={(e) => setCustomWord(e.target.value)}
              maxLength={20}
            />
            <button type="submit" className="btn btn-primary" disabled={!customWord.trim()}>
              けってい
            </button>
          </form>
        </div>
      </div>
    );
  }

  // --- LOCAL HANDOFF ---
  if (isLocal && phase === 'local_handoff') {
    return (
      <div className="stack-md">
        {scoreHeader}
        <div className="paper-card handoff-card">
          <span className="badge-pill peach">描けたよ！</span>
          <h2 style={{ margin: 0, fontSize: '1.5rem' }}>
            {guesserInfo.name} に渡してね
          </h2>
          <button
            type="button"
            className="btn btn-primary btn-full"
            onClick={() => {
              sfx.playTurnStart();
              setPhase('local_guess');
            }}
          >
            絵を見て当てる <ArrowRight size={18} />
          </button>
        </div>
      </div>
    );
  }

  // --- ROUND END ---
  if (phase === 'round_end' && lastRecord) {
    return (
      <div className="stack-md">
        {scoreHeader}
        <div className="paper-card cream text-center stack-sm">
          <span className={`badge-pill ${lastRecord.solved ? 'mint' : 'pink'}`} style={{ alignSelf: 'center' }}>
            {lastRecord.solved ? 'せいかい！' : 'じかんぎれ'}
          </span>
          <h2 style={{ margin: 0, fontSize: '1.6rem' }}>「{lastRecord.prompt}」</h2>
          {lastRecord.solved && (
            <p style={{ margin: 0, fontSize: '0.86rem', color: 'var(--mint-dark)' }}>
              {lastRecord.solverName} +{lastRecord.pointsAwarded}pt ／ {lastRecord.drawerName} +{Math.round(lastRecord.pointsAwarded * 0.5)}pt
            </p>
          )}
        </div>

        <div className="paper-card compact stack-sm">
          <img src={lastRecord.imageDataUrl} alt={lastRecord.prompt} className="preview-img" />
          <div className="share-btn-row">
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => openPngExport(lastRecord)}
            >
              <Download size={16} /> 画像保存
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={handleNextClick}
            >
              {roundIndex + 1 >= settings.guessRounds ? 'けっかへ' : 'つぎへ'}
              <ArrowRight size={16} />
            </button>
          </div>
        </div>

        {exportModal && (
          <ImagePreviewModal
            dataUrl={exportModal.url}
            filename={`futaridraw-guess-${Date.now()}.png`}
            title={exportModal.title}
            onClose={() => setExportModal(null)}
          />
        )}
      </div>
    );
  }

  // --- LOCAL GUESS ---
  if (isLocal && phase === 'local_guess') {
    return (
      <div className="stack-sm">
        {scoreHeader}
        <div className="game-banner highlight">
          <strong className="hand-font" style={{ fontSize: '1.02rem' }}>
            {guesserInfo.name} のこたえ {hintText ? `・${hintText}` : ''}
          </strong>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => sendHint(hintText ? 'first' : 'length')}
          >
            <Lightbulb size={14} /> ヒント
          </button>
        </div>

        <div className="paper-card compact">
          <img src={localSnapshotUrl} alt="イラスト" className="preview-img" />
        </div>

        {guessLogs.length > 0 && (
          <div className="guess-log">
            {guessLogs.map((g) => (
              <span key={g.id} className={`guess-chip ${g.correct ? 'correct' : ''}`}>
                {g.text}
              </span>
            ))}
          </div>
        )}

        <form className="row-gap" onSubmit={handleSendGuess}>
          <input
            type="text"
            className="text-input"
            placeholder="こたえを入力..."
            value={guessInput}
            onChange={(e) => setGuessInput(e.target.value)}
            autoFocus
          />
          <button type="submit" className="btn btn-primary" disabled={!guessInput.trim()}>
            <Send size={17} />
          </button>
        </form>

        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={completeRoundTimeout}
        >
          こたえを見る
        </button>
      </div>
    );
  }

  // --- LIVE DRAW & GUESS ---
  return (
    <div className="stack-sm">
      {scoreHeader}

      <TimerBar
        totalSeconds={settings.timerSeconds}
        running={phase === 'draw'}
        resetKey={`guess-${roundIndex}`}
        onRemainingChange={(r) => {
          remainingRef.current = r;
        }}
        onExpire={() => {
          if (isLocal) {
            setLocalSnapshotUrl(canvasRef.current?.exportDataUrl() ?? '');
            setPhase('local_handoff');
          } else if (myRole === drawerRole) {
            completeRoundTimeout();
          }
        }}
      />

      {isDrawer ? (
        <div className="game-banner highlight">
          <div style={{ minWidth: 0 }}>
            <div className="hand-font" style={{ fontSize: '1.18rem', color: 'var(--pink)' }}>
              お題：{activePrompt}
            </div>
            {hintText && (
              <div className="text-muted" style={{ fontSize: '0.74rem' }}>
                ヒント：{hintText}
              </div>
            )}
          </div>
          {!isLocal && (
            <div className="row-gap">
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => sendHint(hintText ? 'first' : 'length')}
              >
                <Lightbulb size={14} /> ヒント
              </button>
              <button
                type="button"
                className="btn btn-mint btn-sm"
                onClick={() => completeRoundSolved(guesserInfo.name)}
              >
                <Check size={14} /> 正解
              </button>
            </div>
          )}
        </div>
      ) : (
        <div className="game-banner">
          <strong className="hand-font">{drawerInfo.name} の絵を当てよう</strong>
          {hintText && <span className="badge-pill">{hintText}</span>}
        </div>
      )}

      <DrawingCanvas
        ref={canvasRef}
        width={600}
        height={600}
        readOnly={!isDrawer}
        onStrokeBegin={(stroke) => {
          if (!isLocal) send({ type: 'STROKE_BEGIN', stroke, scope });
        }}
        onStrokeAppend={(strokeId, points) => {
          if (!isLocal) send({ type: 'STROKE_APPEND', strokeId, points, scope });
        }}
        onStrokeEnd={(strokeId) => {
          if (!isLocal) send({ type: 'STROKE_END', strokeId, scope });
        }}
        onUndo={(strokeId) => {
          if (!isLocal) send({ type: 'CANVAS_UNDO', strokeId, scope });
        }}
        onClear={() => {
          if (!isLocal) send({ type: 'CANVAS_CLEAR', scope });
        }}
      />

      {isLocal && (
        <button
          type="button"
          className="btn btn-primary btn-full"
          onClick={() => {
            sfx.playSubmit();
            setLocalSnapshotUrl(canvasRef.current?.exportDataUrl() ?? '');
            setPhase('local_handoff');
          }}
        >
          描けた！{guesserInfo.name} へ <ArrowRight size={17} />
        </button>
      )}

      {!isLocal && guessLogs.length > 0 && (
        <div className="guess-log" aria-label="こたえの履歴">
          {guessLogs.slice(-8).map((g) => (
            <span key={g.id} className={`guess-chip ${g.correct ? 'correct' : ''}`}>
              {g.text}
            </span>
          ))}
        </div>
      )}

      {!isLocal && !isDrawer && (
        <form className="row-gap" onSubmit={handleSendGuess}>
          <input
            type="text"
            className="text-input"
            placeholder="こたえを入力..."
            value={guessInput}
            onChange={(e) => setGuessInput(e.target.value)}
          />
          <button type="submit" className="btn btn-primary" disabled={!guessInput.trim()}>
            <Send size={17} />
          </button>
        </form>
      )}
    </div>
  );
}
