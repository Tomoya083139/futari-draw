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
  Sparkles,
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
  subscribeMessage: (listener: (msg: NetMessage) => void) => () => void;
  send: (msg: NetMessage) => void;
  sendReliable: (msg: NetMessage) => void;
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
  subscribeMessage,
  send,
  sendReliable,
  onReturnLobby,
  onPlayAgain,
}: GuessModeProps) {
  const canvasRef = useRef<DrawingCanvasHandle | null>(null);
  const usedPromptsRef = useRef<Set<string>>(new Set());
  const guesserTimeoutFallbackRef = useRef<number | null>(null);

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

  const [records, setRecords] = useState<GuessRoundRecord[]>([]);
  const [lastRecord, setLastRecord] = useState<GuessRoundRecord | null>(null);
  const [exportModal, setExportModal] = useState<{ url: string; title: string } | null>(null);

  const drawerRole: PlayerRole = roundIndex % 2 === 0 ? 'host' : 'guest';
  const guesserRole: PlayerRole = drawerRole === 'host' ? 'guest' : 'host';
  const drawerInfo = drawerRole === 'host' ? host : guest;
  const guesserInfo = guesserRole === 'host' ? host : guest;
  const isDrawer = isLocal ? phase === 'pick' || phase === 'draw' : myRole === drawerRole;
  const scope = `guess-${roundIndex}`;

  const solvedCount = useMemo(() => records.filter((r) => r.solved).length, [records]);

  const promptChoices = useMemo(
    () => pickThreePrompts(usedPromptsRef.current, seed + roundIndex * 31 + rerollCount * 17),
    [seed, roundIndex, rerollCount]
  );

  // Refs for fresh state inside synchronous event bus listener
  const roundIndexRef = useRef(roundIndex);
  const phaseRef = useRef(phase);
  const activePromptRef = useRef(activePrompt);
  const activeReadingRef = useRef(activeReading);
  const activeAliasesRef = useRef(activeAliases);
  const localSnapshotUrlRef = useRef(localSnapshotUrl);
  const drawerRoleRef = useRef(drawerRole);
  const drawerInfoRef = useRef(drawerInfo);
  const guesserInfoRef = useRef(guesserInfo);
  const myRoleRef = useRef(myRole);
  const endedRoundRef = useRef<number>(-1);
  const settingsRef = useRef(settings);

  roundIndexRef.current = roundIndex;
  phaseRef.current = phase;
  activePromptRef.current = activePrompt;
  activeReadingRef.current = activeReading;
  activeAliasesRef.current = activeAliases;
  localSnapshotUrlRef.current = localSnapshotUrl;
  drawerRoleRef.current = drawerRole;
  drawerInfoRef.current = drawerInfo;
  guesserInfoRef.current = guesserInfo;
  myRoleRef.current = myRole;
  settingsRef.current = settings;

  const clearGuesserTimeoutFallback = () => {
    if (guesserTimeoutFallbackRef.current !== null) {
      window.clearTimeout(guesserTimeoutFallbackRef.current);
      guesserTimeoutFallbackRef.current = null;
    }
  };

  useEffect(() => {
    return () => {
      clearGuesserTimeoutFallback();
    };
  }, []);

  const finalizeRound = (
    targetRoundIndex: number,
    solved: boolean,
    promptText: string,
    solverName?: string,
    drawerOverride?: PlayerRole,
    drawerNameOverride?: string
  ) => {
    if (endedRoundRef.current === targetRoundIndex) return;
    endedRoundRef.current = targetRoundIndex;
    clearGuesserTimeoutFallback();

    const imageDataUrl =
      isLocal && localSnapshotUrlRef.current
        ? localSnapshotUrlRef.current
        : canvasRef.current?.exportDataUrl() ?? '';

    const finalDrawer = drawerOverride ?? drawerRoleRef.current;
    const finalDrawerName = drawerNameOverride ?? drawerInfoRef.current.name;

    const record: GuessRoundRecord = {
      roundIndex: targetRoundIndex,
      drawer: finalDrawer,
      drawerName: finalDrawerName,
      prompt: promptText || activePromptRef.current,
      solved,
      solverName: solved ? solverName : undefined,
      imageDataUrl,
    };

    setLastRecord(record);
    setRecords((prev) => {
      if (prev.some((r) => r.roundIndex === targetRoundIndex)) return prev;
      return [...prev, record];
    });
    setPhase('round_end');

    if (solved) {
      sfx.playCorrect();
      confetti({ particleCount: 75, spread: 72, origin: { y: 0.65 } });
    } else {
      sfx.playTimeUp();
    }
  };

  const advanceToRound = (nextIdx: number) => {
    clearGuesserTimeoutFallback();
    if (nextIdx >= settingsRef.current.guessRounds) {
      setPhase('game_end');
      sfx.playReveal();
      confetti({ particleCount: 85, spread: 80, origin: { y: 0.6 } });
      return;
    }
    setRoundIndex(nextIdx);
    setActivePrompt('');
    setActiveReading('');
    setActiveAliases([]);
    setHintText('');
    setGuessLogs([]);
    setLocalSnapshotUrl('');
    setPhase('pick');
    canvasRef.current?.clear(false);
  };

  useEffect(() => {
    const unsubscribe = subscribeMessage((msg) => {
      const currRound = roundIndexRef.current;
      const currScope = `guess-${currRound}`;

      if (msg.type === 'GUESS_PROMPT_CHOSEN') {
        if (msg.roundIndex !== currRound) return;
        clearGuesserTimeoutFallback();
        setActivePrompt(msg.prompt);
        setActiveReading(msg.reading || msg.prompt);
        setActiveAliases(msg.aliases);
        setHintText('');
        setGuessLogs([]);
        setPhase('draw');
        canvasRef.current?.clear(false);
        sfx.playTurnStart();
        return;
      }

      if (msg.type === 'STROKE_BEGIN' && msg.scope === currScope) {
        canvasRef.current?.applyRemoteBegin(msg.stroke);
        return;
      }
      if (msg.type === 'STROKE_APPEND' && msg.scope === currScope) {
        canvasRef.current?.applyRemoteAppend(msg.strokeId, msg.points);
        return;
      }
      if (msg.type === 'CANVAS_UNDO' && msg.scope === currScope) {
        canvasRef.current?.applyRemoteUndo(msg.strokeId);
        return;
      }
      if (msg.type === 'CANVAS_CLEAR' && msg.scope === currScope) {
        canvasRef.current?.applyRemoteClear();
        return;
      }

      if (msg.type === 'GUESS_HINT') {
        setHintText(msg.hintText);
        sfx.playSoftPop();
        return;
      }

      if (msg.type === 'GUESS_ATTEMPT') {
        const item = msg.item;
        const isMatch =
          myRoleRef.current === drawerRoleRef.current &&
          phaseRef.current === 'draw' &&
          checkGuessMatch(
            item.text,
            activePromptRef.current,
            activeReadingRef.current,
            activeAliasesRef.current
          );

        setGuessLogs((prev) => {
          if (prev.some((g) => g.id === item.id)) return prev;
          return [...prev, isMatch ? { ...item, correct: true } : item];
        });

        if (isMatch) {
          const promptText = activePromptRef.current;
          const dRole = drawerRoleRef.current;
          const dName = drawerInfoRef.current.name;
          finalizeRound(currRound, true, promptText, item.senderName, dRole, dName);
          sendReliable({
            type: 'GUESS_SOLVED',
            roundIndex: currRound,
            prompt: promptText,
            drawer: dRole,
            drawerName: dName,
            solverName: item.senderName,
          });
        } else if (myRoleRef.current === drawerRoleRef.current && phaseRef.current === 'draw') {
          sfx.playWrong();
        }
        return;
      }

      if (msg.type === 'GUESS_SOLVED') {
        finalizeRound(
          msg.roundIndex,
          true,
          msg.prompt,
          msg.solverName,
          msg.drawer,
          msg.drawerName
        );
        return;
      }

      if (msg.type === 'GUESS_TIMEOUT') {
        finalizeRound(
          msg.roundIndex,
          false,
          msg.prompt,
          undefined,
          msg.drawer,
          msg.drawerName
        );
        return;
      }

      if (msg.type === 'GUESS_NEXT_ROUND') {
        advanceToRound(msg.nextRoundIndex);
      }
    });

    return unsubscribe;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subscribeMessage, sendReliable]);

  const choosePrompt = (word: string, reading: string, aliases: string[]) => {
    const clean = word.trim();
    if (!clean) return;
    sfx.playTurnStart();
    usedPromptsRef.current.add(clean);
    const cleanReading = reading || clean;
    setActivePrompt(clean);
    setActiveReading(cleanReading);
    setActiveAliases(aliases);
    setHintText('');
    setGuessLogs([]);
    setCustomWord('');
    setPhase('draw');
    canvasRef.current?.clear(false);
    sendReliable({
      type: 'GUESS_PROMPT_CHOSEN',
      prompt: clean,
      reading: cleanReading,
      aliases,
      roundIndex,
    });
  };

  const handleManualSolve = () => {
    const currRound = roundIndexRef.current;
    const promptText = activePromptRef.current;
    const dRole = drawerRoleRef.current;
    const dName = drawerInfoRef.current.name;
    const sName = guesserInfoRef.current.name;
    finalizeRound(currRound, true, promptText, sName, dRole, dName);
    if (!isLocal) {
      sendReliable({
        type: 'GUESS_SOLVED',
        roundIndex: currRound,
        prompt: promptText,
        drawer: dRole,
        drawerName: dName,
        solverName: sName,
      });
    }
  };

  const handleTimeout = () => {
    const currRound = roundIndexRef.current;
    const promptText = activePromptRef.current;
    const dRole = drawerRoleRef.current;
    const dName = drawerInfoRef.current.name;
    finalizeRound(currRound, false, promptText, undefined, dRole, dName);
    if (!isLocal) {
      sendReliable({
        type: 'GUESS_TIMEOUT',
        roundIndex: currRound,
        prompt: promptText,
        drawer: dRole,
        drawerName: dName,
      });
    }
  };

  const handleSendGuess = (e: React.FormEvent) => {
    e.preventDefault();
    const text = guessInput.trim();
    if (!text) return;

    const currRound = roundIndexRef.current;
    const promptText = activePromptRef.current;
    const matched = checkGuessMatch(
      text,
      promptText,
      activeReadingRef.current,
      activeAliasesRef.current
    );

    const item: GuessLogItem = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      sender: guesserRole,
      senderName: guesserInfo.name,
      text,
      correct: matched,
      timestamp: Date.now(),
    };

    setGuessInput('');
    setGuessLogs((prev) => [...prev, item]);

    if (matched) {
      const dRole = drawerRoleRef.current;
      const dName = drawerInfoRef.current.name;
      finalizeRound(currRound, true, promptText, guesserInfo.name, dRole, dName);
      if (!isLocal) {
        sendReliable({
          type: 'GUESS_SOLVED',
          roundIndex: currRound,
          prompt: promptText,
          drawer: dRole,
          drawerName: dName,
          solverName: guesserInfo.name,
        });
      }
      return;
    }

    sfx.playWrong();
    if (!isLocal) {
      sendReliable({ type: 'GUESS_ATTEMPT', item });
    }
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
    if (!isLocal) {
      sendReliable({ type: 'GUESS_HINT', hintText: text });
    }
  };

  const handleNextClick = () => {
    sfx.playClick();
    const nextIdx = roundIndex + 1;
    if (!isLocal) {
      sendReliable({ type: 'GUESS_NEXT_ROUND', nextRoundIndex: nextIdx });
    }
    advanceToRound(nextIdx);
  };

  const openPngExport = async (record: GuessRoundRecord) => {
    sfx.playClick();
    const png = await createArtworkCardPng({
      imageDataUrl: record.imageDataUrl,
      title: `お題：${record.prompt}`,
      subtitle: `${record.drawerName}${record.solved && record.solverName ? ` → ${record.solverName} せいかい` : ''}`,
      badge: 'お題当て',
      accentColor: '#FFA566',
    });
    setExportModal({ url: png, title: `「${record.prompt}」` });
  };

  const headerBanner = (
    <div className="game-banner" style={{ padding: '7px 11px', gap: 6 }}>
      <span className="badge-pill peach">
        お題当て {Math.min(roundIndex + 1, settings.guessRounds)}/{settings.guessRounds}
      </span>
      <span
        style={{ fontSize: '0.82rem', fontWeight: 700, whiteSpace: 'nowrap', color: 'var(--ink-muted)' }}
      >
        {phase === 'game_end'
          ? `せいかい ${solvedCount}/${records.length}`
          : `描く：${drawerInfo.name}`}
      </span>
    </div>
  );

  // --- GAME END ---
  if (phase === 'game_end') {
    return (
      <div className="stack-md">
        <div className="paper-card cream text-center stack-sm">
          <span className="badge-pill" style={{ alignSelf: 'center' }}>
            <Sparkles size={14} /> おつかれさま！
          </span>
          <h2 style={{ margin: 0, fontSize: '1.6rem' }}>
            {solvedCount} / {records.length} 問 せいかい！
          </h2>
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
          {headerBanner}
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
        {headerBanner}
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
        {headerBanner}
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
        {headerBanner}
        <div className="paper-card cream text-center stack-sm">
          <span className={`badge-pill ${lastRecord.solved ? 'mint' : 'pink'}`} style={{ alignSelf: 'center' }}>
            {lastRecord.solved ? 'せいかい！' : 'じかんぎれ'}
          </span>
          <h2 style={{ margin: 0, fontSize: '1.6rem' }}>「{lastRecord.prompt}」</h2>
          {lastRecord.solved && lastRecord.solverName && (
            <p style={{ margin: 0, fontSize: '0.9rem', color: 'var(--mint-dark)', fontWeight: 700 }}>
              {lastRecord.drawerName} → {lastRecord.solverName}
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
        {headerBanner}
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
          onClick={handleTimeout}
        >
          こたえを見る
        </button>
      </div>
    );
  }

  // --- LIVE DRAW & GUESS ---
  return (
    <div className="stack-sm">
      {headerBanner}

      <TimerBar
        totalSeconds={settings.timerSeconds}
        running={phase === 'draw'}
        resetKey={`guess-${roundIndex}`}
        onExpire={() => {
          if (isLocal) {
            setLocalSnapshotUrl(canvasRef.current?.exportDataUrl() ?? '');
            setPhase('local_handoff');
          } else if (myRole === drawerRole) {
            handleTimeout();
          } else {
            // Guesser safety fallback so the screen never hangs at 0s
            const expiredRound = roundIndexRef.current;
            clearGuesserTimeoutFallback();
            guesserTimeoutFallbackRef.current = window.setTimeout(() => {
              if (phaseRef.current === 'draw' && roundIndexRef.current === expiredRound) {
                finalizeRound(expiredRound, false, activePromptRef.current);
              }
            }, 1500);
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
                onClick={handleManualSolve}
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
