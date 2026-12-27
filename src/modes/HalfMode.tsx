import { useEffect, useRef, useState } from 'react';
import confetti from 'canvas-confetti';
import {
  ArrowRight,
  CheckCircle2,
  Download,
  Eraser,
  RefreshCw,
  RotateCcw,
  Trash2,
  Undo2,
} from 'lucide-react';
import { DrawingCanvas, type DrawingCanvasHandle } from '../components/DrawingCanvas';
import { TimerBar } from '../components/TimerBar';
import { ImagePreviewModal } from '../components/ImagePreviewModal';
import { BRUSH_SIZES, DRAW_COLORS, HALF_THEMES } from '../data/prompts';
import { sfx } from '../audio/sfx';
import { createArtworkCardPng, stitchHalfImages } from '../utils/exportImage';
import type {
  NetMessage,
  PlayerInfo,
  PlayerRole,
  RoomSettings,
  SplitOrientation,
} from '../types/game';

interface HalfModeProps {
  myRole: PlayerRole;
  isLocal: boolean;
  host: PlayerInfo;
  guest: PlayerInfo;
  settings: RoomSettings;
  initialTheme: string;
  initialHostSide: 'first' | 'second';
  subscribeMessage: (listener: (msg: NetMessage) => void) => () => void;
  sendReliable: (msg: NetMessage) => void;
  onReturnLobby: () => void;
}

export function HalfMode({
  myRole,
  isLocal,
  host,
  guest,
  settings,
  initialTheme,
  initialHostSide,
  subscribeMessage,
  sendReliable,
  onReturnLobby,
}: HalfModeProps) {
  const myCanvasRef = useRef<DrawingCanvasHandle | null>(null);

  const [roundNum, setRoundNum] = useState(1);
  const [theme, setTheme] = useState(initialTheme);
  const [orientation, setOrientation] = useState<SplitOrientation>(settings.halfOrientation);
  const [hostSide, setHostSide] = useState<'first' | 'second'>(initialHostSide);

  const [color, setColor] = useState<string>(DRAW_COLORS[0].hex);
  const [brushSize, setBrushSize] = useState<number>(BRUSH_SIZES[1].value);
  const [isEraser, setIsEraser] = useState<boolean>(false);
  const [hasDrawing, setHasDrawing] = useState<boolean>(false);

  const [localStep, setLocalStep] = useState<'first' | 'handoff' | 'second'>('first');

  const [mySubmitted, setMySubmitted] = useState(false);
  const [firstHalfUrl, setFirstHalfUrl] = useState<string>('');
  const [secondHalfUrl, setSecondHalfUrl] = useState<string>('');
  const [combinedUrl, setCombinedUrl] = useState<string>('');
  const [exportModalUrl, setExportModalUrl] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);

  const mySide: 'first' | 'second' = isLocal
    ? localStep === 'second'
      ? 'second'
      : 'first'
    : myRole === 'host'
      ? hostSide
      : hostSide === 'first'
        ? 'second'
        : 'first';

  const firstOwner = hostSide === 'first' ? host : guest;
  const secondOwner = hostSide === 'first' ? guest : host;
  const myOwner = mySide === 'first' ? firstOwner : secondOwner;
  const partnerOwner = mySide === 'first' ? secondOwner : firstOwner;

  const isVertical = orientation === 'vertical';
  const canvasW = isVertical ? 300 : 600;
  const canvasH = isVertical ? 600 : 300;

  const roundNumRef = useRef(roundNum);
  const mySubmittedRef = useRef(mySubmitted);
  const mySubmittedUrlRef = useRef('');
  const mySideRef = useRef(mySide);
  const myRoleRef = useRef(myRole);

  roundNumRef.current = roundNum;
  mySubmittedRef.current = mySubmitted;
  mySideRef.current = mySide;
  myRoleRef.current = myRole;

  const sideLabel = (side: 'first' | 'second') =>
    isVertical ? (side === 'first' ? 'ひだり' : 'みぎ') : side === 'first' ? 'うえ' : 'した';

  useEffect(() => {
    if (!firstHalfUrl || !secondHalfUrl || combinedUrl) return;
    let cancelled = false;
    stitchHalfImages(firstHalfUrl, secondHalfUrl, orientation).then((stitched) => {
      if (cancelled) return;
      setCombinedUrl(stitched);
      sfx.playReveal();
      confetti({ particleCount: 90, spread: 80, origin: { y: 0.6 } });
    });
    return () => {
      cancelled = true;
    };
  }, [firstHalfUrl, secondHalfUrl, orientation, combinedUrl]);

  const resetForRematch = (
    nextTheme: string,
    nextOrientation: SplitOrientation,
    nextHostSide: 'first' | 'second'
  ) => {
    mySubmittedRef.current = false;
    mySubmittedUrlRef.current = '';
    setRoundNum((n) => n + 1);
    setTheme(nextTheme);
    setOrientation(nextOrientation);
    setHostSide(nextHostSide);
    setMySubmitted(false);
    setHasDrawing(false);
    setFirstHalfUrl('');
    setSecondHalfUrl('');
    setCombinedUrl('');
    setLocalStep('first');
    myCanvasRef.current?.clear(false);
    sfx.playTurnStart();
  };

  useEffect(() => {
    const unsubscribe = subscribeMessage((msg) => {
      if (msg.type === 'HALF_SUBMIT') {
        if (msg.roundNum !== roundNumRef.current) return;
        if (msg.side === 'first') {
          setFirstHalfUrl(msg.imageDataUrl);
        } else {
          setSecondHalfUrl(msg.imageDataUrl);
        }
        // Extra safety: if we already submitted, re-send our compact half reliably
        if (mySubmittedRef.current && mySubmittedUrlRef.current) {
          sendReliable({
            type: 'HALF_SUBMIT',
            roundNum: roundNumRef.current,
            role: myRoleRef.current,
            side: mySideRef.current,
            imageDataUrl: mySubmittedUrlRef.current,
          });
        }
      } else if (msg.type === 'HALF_THEME_SET') {
        setTheme(msg.theme);
        setOrientation(msg.orientation);
        setHostSide(msg.hostSide);
        sfx.playSoftPop();
      } else if (msg.type === 'HALF_REMATCH') {
        resetForRematch(msg.theme, msg.orientation, msg.hostSide);
      }
    });

    return unsubscribe;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subscribeMessage, sendReliable]);

  const handleSubmitHalf = () => {
    if (mySubmittedRef.current && !isLocal) return;

    const url = isLocal
      ? myCanvasRef.current?.exportDataUrl() ?? ''
      : myCanvasRef.current?.exportNetworkDataUrl(440, 14000) ?? '';

    sfx.playSubmit();

    if (isLocal) {
      if (localStep === 'first') {
        setFirstHalfUrl(url);
        myCanvasRef.current?.clear(false);
        setHasDrawing(false);
        setLocalStep('handoff');
      } else if (localStep === 'second') {
        setSecondHalfUrl(url);
      }
      return;
    }

    mySubmittedRef.current = true;
    mySubmittedUrlRef.current = url;
    setMySubmitted(true);

    if (mySideRef.current === 'first') setFirstHalfUrl(url);
    else setSecondHalfUrl(url);

    sendReliable({
      type: 'HALF_SUBMIT',
      roundNum: roundNumRef.current,
      role: myRoleRef.current,
      side: mySideRef.current,
      imageDataUrl: url,
    });
  };

  const handleRematch = (swapSides: boolean) => {
    const pick = HALF_THEMES[Math.floor(Math.random() * HALF_THEMES.length)];
    const nextSide = swapSides ? (hostSide === 'first' ? 'second' : 'first') : hostSide;
    resetForRematch(pick.theme, orientation, nextSide);
    if (!isLocal) {
      sendReliable({
        type: 'HALF_REMATCH',
        theme: pick.theme,
        orientation,
        hostSide: nextSide,
      });
    }
  };

  const handleShuffleTheme = () => {
    const pick = HALF_THEMES[Math.floor(Math.random() * HALF_THEMES.length)];
    setTheme(pick.theme);
    sfx.playSoftPop();
    if (!isLocal) {
      sendReliable({
        type: 'HALF_THEME_SET',
        theme: pick.theme,
        orientation,
        hostSide,
      });
    }
  };

  const handleExportPng = async () => {
    if (!combinedUrl) return;
    sfx.playClick();
    setExporting(true);
    try {
      const png = await createArtworkCardPng({
        imageDataUrl: combinedUrl,
        title: theme,
        subtitle: `${sideLabel('first')}：${firstOwner.name} ／ ${sideLabel('second')}：${secondOwner.name}`,
        badge: '半分ずつ描く',
        accentColor: '#52CFA8',
      });
      setExportModalUrl(png);
    } finally {
      setExporting(false);
    }
  };

  // --- REVEAL ---
  if (combinedUrl) {
    return (
      <div className="stack-md">
        <div className="paper-card cream text-center stack-sm">
          <span className="badge-pill mint" style={{ alignSelf: 'center' }}>
            がったい！
          </span>
          <h2 style={{ margin: 0, fontSize: '1.5rem' }}>「{theme}」</h2>
          <p className="text-muted" style={{ margin: 0 }}>
            {sideLabel('first')}：{firstOwner.name} ／ {sideLabel('second')}：{secondOwner.name}
          </p>
        </div>

        <div className="paper-card compact reveal-pop">
          <img src={combinedUrl} alt={theme} className="preview-img" />
        </div>

        <div className="stack-sm">
          <button
            type="button"
            className="btn btn-primary btn-full"
            onClick={handleExportPng}
            disabled={exporting}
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
                handleRematch(true);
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
            filename={`futaridraw-half-${Date.now()}.png`}
            title={`「${theme}」`}
            onClose={() => setExportModalUrl(null)}
          />
        )}
      </div>
    );
  }

  // --- LOCAL HANDOFF ---
  if (isLocal && localStep === 'handoff') {
    return (
      <div className="paper-card handoff-card">
        <span className="badge-pill mint">{sideLabel('first')} できた！</span>
        <h2 style={{ margin: 0, fontSize: '1.5rem' }}>
          {secondOwner.name} に渡してね
        </h2>
        <button
          type="button"
          className="btn btn-primary btn-full"
          onClick={() => {
            sfx.playTurnStart();
            setLocalStep('second');
          }}
        >
          {sideLabel('second')}を描く <ArrowRight size={18} />
        </button>
      </div>
    );
  }

  const partnerDone = mySide === 'first' ? Boolean(secondHalfUrl) : Boolean(firstHalfUrl);

  const myPane = (
    <div className="half-pane my-pane">
      <DrawingCanvas
        ref={myCanvasRef}
        width={canvasW}
        height={canvasH}
        readOnly={mySubmitted}
        hideToolbar
        externalColor={color}
        externalBrushSize={brushSize}
        externalIsEraser={isEraser}
        onHasDrawingChange={setHasDrawing}
      />
    </div>
  );

  // Opponent half is 100% completely hidden until both submit
  const secretPane = (
    <div className="half-pane secret-pane">
      <div className="secret-curtain-mask">
        <div className="curtain-label">
          {partnerDone ? (
            <>
              <div>✅ {partnerOwner.name}</div>
              <div style={{ color: 'var(--mint-dark)' }}>できた！</div>
            </>
          ) : (
            <>
              <div>🙈 {partnerOwner.name}</div>
              <div style={{ fontSize: '0.7rem', color: 'var(--ink-muted)' }}>ひみつ</div>
            </>
          )}
        </div>
      </div>
    </div>
  );

  return (
    <div className="stack-sm">
      <div className="game-banner highlight">
        <div style={{ minWidth: 0 }}>
          <div className="row-gap" style={{ marginBottom: 1 }}>
            <span className="badge-pill mint">{sideLabel(mySide)}</span>
            <span className="text-muted" style={{ fontSize: '0.76rem' }}>{myOwner.name}</span>
          </div>
          <div className="hand-font" style={{ fontSize: '1.12rem' }}>{theme}</div>
        </div>

        {(myRole === 'host' || isLocal) && !mySubmitted && !firstHalfUrl && !secondHalfUrl && (
          <button
            type="button"
            className="icon-btn"
            title="お題をかえる"
            onClick={handleShuffleTheme}
          >
            <RefreshCw size={16} />
          </button>
        )}
      </div>

      {!mySubmitted && (
        <TimerBar
          totalSeconds={settings.timerSeconds}
          running={!mySubmitted}
          resetKey={`half-${roundNum}-${localStep}`}
          onExpire={handleSubmitHalf}
        />
      )}

      <div className={`half-board ${orientation}`}>
        {mySide === 'first' ? (
          <>
            {myPane}
            {secretPane}
          </>
        ) : (
          <>
            {secretPane}
            {myPane}
          </>
        )}
        <div className="seam-divider-line" />
      </div>

      {!mySubmitted ? (
        <>
          <div className="draw-toolbar" aria-label="お絵かきツール">
            <div className="palette-row">
              {DRAW_COLORS.map((c) => {
                const active = !isEraser && color === c.hex;
                return (
                  <button
                    key={c.hex}
                    type="button"
                    className={`color-dot ${active ? 'active' : ''}`}
                    style={{ backgroundColor: c.hex }}
                    title={c.name}
                    aria-label={c.name}
                    onClick={() => {
                      sfx.playSoftPop();
                      setIsEraser(false);
                      setColor(c.hex);
                    }}
                  />
                );
              })}
            </div>

            <div className="tools-row">
              <div className="brush-group" aria-label="ふとさ">
                {BRUSH_SIZES.map((b) => {
                  const active = !isEraser && brushSize === b.value;
                  const dotPx = Math.min(18, Math.max(5, Math.round(b.value * 0.72)));
                  return (
                    <button
                      key={b.id}
                      type="button"
                      className={`tool-btn ${active ? 'active' : ''}`}
                      title={b.label}
                      aria-label={b.label}
                      onClick={() => {
                        sfx.playSoftPop();
                        setIsEraser(false);
                        setBrushSize(b.value);
                      }}
                    >
                      <span
                        className="brush-dot-preview"
                        style={{ width: dotPx, height: dotPx }}
                      />
                    </button>
                  );
                })}
              </div>

              <div className="brush-group">
                <button
                  type="button"
                  className={`tool-btn ${isEraser ? 'active' : ''}`}
                  title="けしゴム"
                  aria-label="けしゴム"
                  onClick={() => {
                    sfx.playSoftPop();
                    setIsEraser((prev) => !prev);
                  }}
                >
                  <Eraser size={16} />
                </button>
                <button
                  type="button"
                  className="tool-btn"
                  title="もどす"
                  aria-label="もどす"
                  disabled={!hasDrawing}
                  onClick={() => {
                    sfx.playSoftPop();
                    myCanvasRef.current?.undo(true);
                  }}
                >
                  <Undo2 size={16} />
                </button>
                <button
                  type="button"
                  className="tool-btn"
                  title="ぜんけし"
                  aria-label="ぜんけし"
                  disabled={!hasDrawing}
                  onClick={() => {
                    sfx.playSoftPop();
                    myCanvasRef.current?.clear(true);
                  }}
                >
                  <Trash2 size={16} />
                </button>
              </div>
            </div>
          </div>

          <button
            type="button"
            className="btn btn-mint btn-full"
            onClick={handleSubmitHalf}
          >
            <CheckCircle2 size={18} />
            {isLocal && localStep === 'first' ? '描けた！あいてへ' : 'できた！合体する'}
          </button>
        </>
      ) : (
        <div className="paper-card cream text-center hand-font">
          {partnerOwner.name} が描きおわるのを待っています...
        </div>
      )}
    </div>
  );
}
