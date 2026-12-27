import { useEffect, useMemo, useRef, useState } from 'react';
import confetti from 'canvas-confetti';
import { ArrowRight, CheckCircle2, Download, Flag, RotateCcw, ZoomIn } from 'lucide-react';
import { DrawingCanvas, type DrawingCanvasHandle } from '../components/DrawingCanvas';
import { TimerBar } from '../components/TimerBar';
import { ImagePreviewModal } from '../components/ImagePreviewModal';
import { sfx } from '../audio/sfx';
import { evaluateShiritoriChain } from '../utils/japanese';
import { createShiritoriResultPng } from '../utils/exportImage';
import type { NetMessage, PlayerInfo, PlayerRole, RoomSettings, ShiritoriEntry } from '../types/game';

interface ShiritoriModeProps {
  myRole: PlayerRole;
  isLocal: boolean;
  host: PlayerInfo;
  guest: PlayerInfo;
  settings: RoomSettings;
  firstWord: string;
  subscribeMessage: (listener: (msg: NetMessage) => void) => () => void;
  sendReliable: (msg: NetMessage) => void;
  onReturnLobby: () => void;
  onPlayAgain: () => void;
}

export function ShiritoriMode({
  myRole,
  isLocal,
  host,
  guest,
  settings,
  firstWord,
  subscribeMessage,
  sendReliable,
  onReturnLobby,
  onPlayAgain,
}: ShiritoriModeProps) {
  const canvasRef = useRef<DrawingCanvasHandle | null>(null);
  const [entries, setEntries] = useState<ShiritoriEntry[]>([]);
  const [finished, setFinished] = useState(false);
  const [wordInput, setWordInput] = useState(firstWord);
  const [timedOutPrompt, setTimedOutPrompt] = useState(false);
  const [localHandoff, setLocalHandoff] = useState(false);
  const [zoomImg, setZoomImg] = useState<string | null>(null);
  const [exportModalUrl, setExportModalUrl] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [hasDrawing, setHasDrawing] = useState(false);

  const settingsRef = useRef(settings);
  const finishedRef = useRef(finished);
  settingsRef.current = settings;
  finishedRef.current = finished;

  const turnIndex = entries.length;
  const activeDrawer: PlayerRole = turnIndex % 2 === 0 ? 'host' : 'guest';
  const activePlayer = activeDrawer === 'host' ? host : guest;
  const isMyTurn = isLocal ? !localHandoff : activeDrawer === myRole;
  const prevEntry = entries.length > 0 ? entries[entries.length - 1] : null;

  const triggerFinishCelebration = () => {
    if (finishedRef.current) return;
    finishedRef.current = true;
    sfx.playReveal();
    confetti({ particleCount: 65, spread: 68, origin: { y: 0.65 } });
  };

  useEffect(() => {
    setTimedOutPrompt(false);
    setHasDrawing(false);
    setWordInput(turnIndex === 0 ? firstWord : '');
    canvasRef.current?.clear(false);
    if (!finished && (isLocal || activeDrawer === myRole)) {
      sfx.playTurnStart();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [turnIndex, firstWord]);

  useEffect(() => {
    const unsubscribe = subscribeMessage((msg) => {
      if (msg.type === 'SHIRITORI_SUBMIT') {
        const incoming = msg.entry;
        setEntries((prev) => {
          if (prev.some((e) => e.turnIndex === incoming.turnIndex)) return prev;
          const next = [...prev, incoming].sort((a, b) => a.turnIndex - b.turnIndex);
          if (next.length >= settingsRef.current.shiritoriTurns) {
            setFinished(true);
            triggerFinishCelebration();
          }
          return next;
        });
      } else if (msg.type === 'SHIRITORI_FINISH') {
        setFinished(true);
        triggerFinishCelebration();
      }
    });

    return unsubscribe;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subscribeMessage]);

  const handleSubmitTurn = () => {
    const trimmed = wordInput.trim();
    if (!trimmed) {
      sfx.playWrong();
      return;
    }
    const dataUrl = isLocal
      ? canvasRef.current?.exportDataUrl() ?? ''
      : canvasRef.current?.exportNetworkDataUrl(400, 14000) ?? '';
    const entry: ShiritoriEntry = {
      turnIndex,
      drawer: activeDrawer,
      drawerName: activePlayer.name,
      word: trimmed,
      imageDataUrl: dataUrl,
      timedOut: timedOutPrompt,
    };

    sfx.playSubmit();
    const nextEntries = [...entries, entry].sort((a, b) => a.turnIndex - b.turnIndex);
    setEntries(nextEntries);
    if (!isLocal) {
      sendReliable({ type: 'SHIRITORI_SUBMIT', entry });
    }

    if (nextEntries.length >= settings.shiritoriTurns) {
      setFinished(true);
      triggerFinishCelebration();
    } else if (isLocal) {
      setLocalHandoff(true);
    }
  };

  const handleEarlyFinish = () => {
    sfx.playClick();
    if (!isLocal) {
      sendReliable({ type: 'SHIRITORI_FINISH' });
    }
    setFinished(true);
    triggerFinishCelebration();
  };

  const evaluation = useMemo(
    () => evaluateShiritoriChain(entries.map((e) => e.word)),
    [entries]
  );

  const handleGeneratePng = async () => {
    sfx.playClick();
    setExporting(true);
    try {
      const png = await createShiritoriResultPng(entries, host.name, guest.name);
      setExportModalUrl(png);
    } finally {
      setExporting(false);
    }
  };

  // --- REVEAL ---
  if (finished) {
    return (
      <div className="stack-md">
        <div className="paper-card cream text-center stack-sm">
          <span className="badge-pill" style={{ alignSelf: 'center' }}>
            こたえあわせ
          </span>
          <h2 style={{ margin: 0, fontSize: '1.65rem' }}>
            <span style={{ color: 'var(--pink)' }}>{evaluation.streak}</span> つづいた！
          </h2>
        </div>

        <div className="shiritori-grid">
          {entries.map((entry, idx) => {
            const check = evaluation.checks[idx];
            const isOk = idx === 0 ? !check?.endedWithN : Boolean(check?.connected);
            return (
              <div key={entry.turnIndex} className="shiritori-item">
                <div className="row-between">
                  <span className="badge-pill sky">#{idx + 1}</span>
                  <span className="text-muted" style={{ fontSize: '0.74rem' }}>
                    {entry.drawerName}
                  </span>
                </div>
                <img
                  src={entry.imageDataUrl}
                  alt={`#${idx + 1} ${entry.word}`}
                  onClick={() => setZoomImg(entry.imageDataUrl)}
                  style={{ cursor: 'zoom-in' }}
                />
                <div className={`shiritori-word-row ${isOk ? '' : 'bad'}`}>
                  <span>{entry.word || '？'}</span>
                  <span>{idx === 0 ? '🎯' : isOk ? '⭕' : '❌'}</span>
                </div>
                {idx > 0 && !isOk && check && (
                  <div style={{ fontSize: '0.7rem', color: '#d63a5c' }}>
                    {check.endedWithN
                      ? '「ん」で終了'
                      : check.expectedStart.length > 0
                        ? `「${check.expectedStart.join('/')}」から`
                        : 'ちがった！'}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        <div className="stack-sm">
          <button
            type="button"
            className="btn btn-primary btn-full"
            onClick={handleGeneratePng}
            disabled={exporting || entries.length === 0}
          >
            <Download size={18} />
            {exporting ? '作成中...' : '画像を保存する'}
          </button>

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
        </div>

        {exportModalUrl && (
          <ImagePreviewModal
            dataUrl={exportModalUrl}
            filename={`futaridraw-shiritori-${Date.now()}.png`}
            title="絵しりとり"
            onClose={() => setExportModalUrl(null)}
          />
        )}

        {zoomImg && (
          <div className="modal-backdrop" onClick={() => setZoomImg(null)}>
            <div className="modal-card" onClick={(e) => e.stopPropagation()}>
              <img src={zoomImg} alt="拡大" className="preview-img" />
              <button type="button" className="btn btn-ghost btn-full" onClick={() => setZoomImg(null)}>
                とじる
              </button>
            </div>
          </div>
        )}
      </div>
    );
  }

  // --- LOCAL HANDOFF ---
  if (isLocal && localHandoff) {
    return (
      <div className="paper-card handoff-card">
        <span className="badge-pill sky">
          {turnIndex + 1} / {settings.shiritoriTurns}
        </span>
        <h2 style={{ margin: 0, fontSize: '1.5rem' }}>
          {activePlayer.name} に渡してね
        </h2>
        <button
          type="button"
          className="btn btn-primary btn-full"
          onClick={() => {
            sfx.playTurnStart();
            setLocalHandoff(false);
          }}
        >
          描く！ <ArrowRight size={18} />
        </button>
      </div>
    );
  }

  // --- WAITING ---
  if (!isMyTurn) {
    return (
      <div className="stack-md">
        <div className="game-banner">
          <span className="badge-pill sky">
            絵しりとり {turnIndex + 1}/{settings.shiritoriTurns}
          </span>
          <span className="hand-font">{activePlayer.name} のばん</span>
        </div>

        <div className="paper-card cream text-center stack-md" style={{ padding: '30px 16px' }}>
          <div style={{ fontSize: '2.4rem' }}>✏️</div>
          <h2 style={{ margin: 0, fontSize: '1.35rem' }}>
            {activePlayer.name} が描き中...
          </h2>
          {entries.length >= 2 && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={handleEarlyFinish}
              style={{ alignSelf: 'center' }}
            >
              <Flag size={14} /> こたえあわせ
            </button>
          )}
        </div>
      </div>
    );
  }

  // --- DRAWING TURN ---
  return (
    <div className="stack-sm">
      <div className="game-banner highlight">
        <div className="row-gap">
          <span className="badge-pill sky">
            {turnIndex + 1}/{settings.shiritoriTurns}
          </span>
          <strong className="hand-font" style={{ fontSize: '1rem' }}>
            {turnIndex === 0 ? `「${firstWord}」を描こう` : `${activePlayer.name} のばん`}
          </strong>
        </div>
        {entries.length >= 2 && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={handleEarlyFinish}
          >
            <Flag size={13} /> おわる
          </button>
        )}
      </div>

      <TimerBar
        totalSeconds={settings.timerSeconds}
        running={!timedOutPrompt}
        resetKey={`shiritori-${turnIndex}`}
        onExpire={() => setTimedOutPrompt(true)}
      />

      {turnIndex > 0 && prevEntry && (
        <div className="prev-ref-card" onClick={() => setZoomImg(prevEntry.imageDataUrl)}>
          <img src={prevEntry.imageDataUrl} alt="まえの絵" className="prev-ref-thumb" />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div className="row-gap">
              <strong className="hand-font" style={{ fontSize: '0.96rem' }}>
                まえの絵からつなげよう
              </strong>
              <ZoomIn size={14} />
            </div>
            <div className="text-muted" style={{ fontSize: '0.74rem' }}>
              タップで大きく見えるよ
            </div>
          </div>
        </div>
      )}

      <DrawingCanvas
        ref={canvasRef}
        width={600}
        height={600}
        readOnly={timedOutPrompt}
        onHasDrawingChange={setHasDrawing}
      />

      {timedOutPrompt && (
        <div className="game-banner" style={{ background: 'var(--pink-soft)', padding: '6px 12px', justifyContent: 'center' }}>
          <strong className="hand-font" style={{ fontSize: '0.88rem', color: '#d63a5c' }}>
            {turnIndex === 0
              ? 'じかんぎれ！「つぎへ」を押してね'
              : 'じかんぎれ！描いたものの名前を入れて「つぎへ」'}
          </strong>
        </div>
      )}

      <div className="row-gap">
        <input
          id="shiritori-word-input"
          type="text"
          className="text-input"
          placeholder={
            timedOutPrompt
              ? 'じかんぎれ！なまえを入れてね'
              : turnIndex === 0
                ? firstWord
                : '描いたもの（ひらがな・ひみつ）'
          }
          value={wordInput}
          onChange={(e) => setWordInput(e.target.value)}
          maxLength={20}
          readOnly={turnIndex === 0}
        />
        <button
          type="button"
          className="btn btn-primary"
          disabled={!wordInput.trim() || (!hasDrawing && !timedOutPrompt)}
          onClick={handleSubmitTurn}
        >
          <CheckCircle2 size={17} />
          {turnIndex + 1 >= settings.shiritoriTurns ? 'こたえ' : 'つぎへ'}
        </button>
      </div>

      {zoomImg && (
        <div className="modal-backdrop" onClick={() => setZoomImg(null)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <strong className="hand-font">まえの絵</strong>
            <img src={zoomImg} alt="まえの絵" className="preview-img" />
            <button type="button" className="btn btn-ghost btn-full" onClick={() => setZoomImg(null)}>
              とじる
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
