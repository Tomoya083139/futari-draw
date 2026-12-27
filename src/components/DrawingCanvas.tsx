import React, { useEffect, useImperativeHandle, useRef, useState } from 'react';
import { Eraser, Trash2, Undo2 } from 'lucide-react';
import { BRUSH_SIZES, DRAW_COLORS } from '../data/prompts';
import { sfx } from '../audio/sfx';
import type { Point, Stroke } from '../types/game';

export interface DrawingCanvasHandle {
  exportDataUrl: () => string;
  exportNetworkDataUrl: (maxDim?: number, maxChars?: number) => string;
  getStrokes: () => Stroke[];
  clear: (emit?: boolean) => void;
  undo: (emit?: boolean) => void;
  applyRemoteBegin: (stroke: Stroke) => void;
  applyRemoteAppend: (strokeId: string, points: Point[]) => void;
  applyRemoteUndo: (strokeId: string) => void;
  applyRemoteClear: () => void;
  loadStrokes: (strokes: Stroke[]) => void;
}

interface DrawingCanvasProps {
  width?: number;
  height?: number;
  readOnly?: boolean;
  hideToolbar?: boolean;
  className?: string;
  externalColor?: string;
  externalBrushSize?: number;
  externalIsEraser?: boolean;
  onStrokeBegin?: (stroke: Stroke) => void;
  onStrokeAppend?: (strokeId: string, points: Point[]) => void;
  onStrokeEnd?: (strokeId: string) => void;
  onUndo?: (strokeId: string) => void;
  onClear?: () => void;
  onHasDrawingChange?: (hasStrokes: boolean) => void;
}

function drawStrokeOnCtx(ctx: CanvasRenderingContext2D, stroke: Stroke) {
  if (stroke.points.length === 0) return;

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.lineWidth = stroke.size;
  ctx.strokeStyle = stroke.isEraser ? '#FFFFFF' : stroke.color;
  ctx.fillStyle = stroke.isEraser ? '#FFFFFF' : stroke.color;

  const pts = stroke.points;
  if (pts.length === 1) {
    ctx.beginPath();
    ctx.arc(pts[0].x, pts[0].y, stroke.size / 2, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    return;
  }

  ctx.beginPath();
  ctx.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < pts.length - 1; i++) {
    const midX = (pts[i].x + pts[i + 1].x) / 2;
    const midY = (pts[i].y + pts[i + 1].y) / 2;
    ctx.quadraticCurveTo(pts[i].x, pts[i].y, midX, midY);
  }
  const last = pts[pts.length - 1];
  ctx.lineTo(last.x, last.y);
  ctx.stroke();
  ctx.restore();
}

export const DrawingCanvas = React.forwardRef<DrawingCanvasHandle, DrawingCanvasProps>(
  function DrawingCanvas(
    {
      width = 600,
      height = 600,
      readOnly = false,
      hideToolbar = false,
      className = '',
      externalColor,
      externalBrushSize,
      externalIsEraser,
      onStrokeBegin,
      onStrokeAppend,
      onStrokeEnd,
      onUndo,
      onClear,
      onHasDrawingChange,
    },
    ref
  ) {
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const strokesRef = useRef<Stroke[]>([]);
    const activeStrokeRef = useRef<Stroke | null>(null);
    const pendingPointsRef = useRef<Point[]>([]);
    const flushTimerRef = useRef<number | null>(null);

    const [color, setColor] = useState<string>(DRAW_COLORS[0].hex);
    const [brushSize, setBrushSize] = useState<number>(BRUSH_SIZES[1].value);
    const [isEraser, setIsEraser] = useState<boolean>(false);
    const [strokeCount, setStrokeCount] = useState<number>(0);

    const activeColor = externalColor ?? color;
    const activeBrushSize = externalBrushSize ?? brushSize;
    const activeIsEraser = externalIsEraser ?? isEraser;

    const redrawAll = () => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, width, height);
      for (const stroke of strokesRef.current) {
        drawStrokeOnCtx(ctx, stroke);
      }
    };

    useEffect(() => {
      redrawAll();
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [width, height]);

    useEffect(() => {
      onHasDrawingChange?.(strokeCount > 0);
    }, [strokeCount, onHasDrawingChange]);

    useEffect(() => {
      return () => {
        if (flushTimerRef.current !== null) {
          window.clearInterval(flushTimerRef.current);
        }
      };
    }, []);

    const flushPendingPoints = () => {
      const active = activeStrokeRef.current;
      if (!active || pendingPointsRef.current.length === 0) return;
      const batch = pendingPointsRef.current.splice(0, pendingPointsRef.current.length);
      onStrokeAppend?.(active.id, batch);
    };

    useImperativeHandle(ref, () => ({
      exportDataUrl: () => {
        const canvas = canvasRef.current;
        if (!canvas) return '';
        try {
          const webp = canvas.toDataURL('image/webp', 0.86);
          if (webp.startsWith('data:image/webp')) return webp;
        } catch {
          // fallback to png
        }
        return canvas.toDataURL('image/png');
      },
      exportNetworkDataUrl: (maxDim = 420, maxChars = 15000) => {
        const source = canvasRef.current;
        if (!source) return '';

        const renderScaled = (limit: number): HTMLCanvasElement => {
          const scale = Math.min(1, limit / Math.max(source.width, source.height));
          const outW = Math.max(1, Math.round(source.width * scale));
          const outH = Math.max(1, Math.round(source.height * scale));
          const off = document.createElement('canvas');
          off.width = outW;
          off.height = outH;
          const ctx = off.getContext('2d');
          if (ctx) {
            ctx.fillStyle = '#FFFFFF';
            ctx.fillRect(0, 0, outW, outH);
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = 'high';
            ctx.drawImage(source, 0, 0, outW, outH);
          }
          return off;
        };

        const scaled = renderScaled(maxDim);
        const qualities = [0.78, 0.65, 0.52, 0.4];
        for (const q of qualities) {
          try {
            const jpg = scaled.toDataURL('image/jpeg', q);
            if (jpg.length <= maxChars) return jpg;
          } catch {
            // try next quality
          }
        }

        const smaller = renderScaled(Math.min(maxDim, 300));
        try {
          return smaller.toDataURL('image/jpeg', 0.55);
        } catch {
          return source.toDataURL('image/png');
        }
      },
      getStrokes: () => strokesRef.current.map((s) => ({ ...s, points: [...s.points] })),
      clear: (emit = true) => {
        strokesRef.current = [];
        activeStrokeRef.current = null;
        setStrokeCount(0);
        redrawAll();
        if (emit) onClear?.();
      },
      undo: (emit = true) => {
        const popped = strokesRef.current.pop();
        if (!popped) return;
        setStrokeCount(strokesRef.current.length);
        redrawAll();
        if (emit) onUndo?.(popped.id);
      },
      applyRemoteBegin: (stroke: Stroke) => {
        strokesRef.current.push({ ...stroke, points: [...stroke.points] });
        setStrokeCount(strokesRef.current.length);
        redrawAll();
      },
      applyRemoteAppend: (strokeId: string, points: Point[]) => {
        const target = strokesRef.current.find((s) => s.id === strokeId);
        if (!target) return;
        target.points.push(...points);
        redrawAll();
      },
      applyRemoteUndo: (strokeId: string) => {
        const idx = strokesRef.current.findIndex((s) => s.id === strokeId);
        if (idx !== -1) {
          strokesRef.current.splice(idx, 1);
        } else {
          strokesRef.current.pop();
        }
        setStrokeCount(strokesRef.current.length);
        redrawAll();
      },
      applyRemoteClear: () => {
        strokesRef.current = [];
        setStrokeCount(0);
        redrawAll();
      },
      loadStrokes: (strokes: Stroke[]) => {
        strokesRef.current = strokes.map((s) => ({ ...s, points: [...s.points] }));
        setStrokeCount(strokesRef.current.length);
        redrawAll();
      },
    }));

    const getCanvasPoint = (e: React.PointerEvent<HTMLCanvasElement>): Point => {
      const canvas = canvasRef.current!;
      const rect = canvas.getBoundingClientRect();
      return {
        x: Math.round(((e.clientX - rect.left) / rect.width) * width * 10) / 10,
        y: Math.round(((e.clientY - rect.top) / rect.height) * height * 10) / 10,
      };
    };

    const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (readOnly) return;
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      sfx.unlock();

      const pt = getCanvasPoint(e);
      const stroke: Stroke = {
        id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        color: activeColor,
        size: activeIsEraser ? Math.max(16, activeBrushSize * 1.7) : activeBrushSize,
        isEraser: activeIsEraser,
        points: [pt],
      };

      activeStrokeRef.current = stroke;
      strokesRef.current.push(stroke);
      setStrokeCount(strokesRef.current.length);
      pendingPointsRef.current = [];

      const ctx = canvasRef.current?.getContext('2d');
      if (ctx) drawStrokeOnCtx(ctx, stroke);

      onStrokeBegin?.({ ...stroke, points: [pt] });

      if (flushTimerRef.current !== null) {
        window.clearInterval(flushTimerRef.current);
      }
      flushTimerRef.current = window.setInterval(flushPendingPoints, 65);
    };

    const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (readOnly || !activeStrokeRef.current) return;
      e.preventDefault();

      const pt = getCanvasPoint(e);
      const active = activeStrokeRef.current;
      const last = active.points[active.points.length - 1];
      const dx = pt.x - last.x;
      const dy = pt.y - last.y;
      if (dx * dx + dy * dy < 2.5) return;

      active.points.push(pt);
      pendingPointsRef.current.push(pt);
      redrawAll();
    };

    const finishStroke = (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (!activeStrokeRef.current) return;
      e.preventDefault();
      flushPendingPoints();
      if (flushTimerRef.current !== null) {
        window.clearInterval(flushTimerRef.current);
        flushTimerRef.current = null;
      }
      const endedId = activeStrokeRef.current.id;
      activeStrokeRef.current = null;
      onStrokeEnd?.(endedId);
    };

    const handleUndoClick = () => {
      if (readOnly || strokesRef.current.length === 0) return;
      sfx.playSoftPop();
      const popped = strokesRef.current.pop();
      if (!popped) return;
      setStrokeCount(strokesRef.current.length);
      redrawAll();
      onUndo?.(popped.id);
    };

    const handleClearClick = () => {
      if (readOnly || strokesRef.current.length === 0) return;
      sfx.playSoftPop();
      strokesRef.current = [];
      setStrokeCount(0);
      redrawAll();
      onClear?.();
    };

    return (
      <div className="stack-sm">
        <div
          className={`canvas-stage ${width === height ? 'square' : ''} ${readOnly ? 'readonly' : ''} ${className}`}
        >
          <canvas
            ref={canvasRef}
            width={width}
            height={height}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={finishStroke}
            onPointerCancel={finishStroke}
          />
        </div>

        {!readOnly && !hideToolbar && (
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
              <div className="brush-group" aria-label="ペンの太さ">
                {BRUSH_SIZES.map((b) => {
                  const active = !isEraser && brushSize === b.value;
                  const dotPx = Math.min(20, Math.max(5, Math.round(b.value * 0.65)));
                  return (
                    <button
                      key={b.id}
                      type="button"
                      className={`tool-btn ${active ? 'active' : ''}`}
                      title={`太さ：${b.label}`}
                      aria-label={`太さ ${b.label}`}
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
                  title="消しゴム"
                  aria-label="消しゴム"
                  onClick={() => {
                    sfx.playSoftPop();
                    setIsEraser((prev) => !prev);
                  }}
                >
                  <Eraser size={17} />
                </button>
                <button
                  type="button"
                  className="tool-btn"
                  title="1手戻す"
                  aria-label="1手戻す"
                  disabled={strokeCount === 0}
                  onClick={handleUndoClick}
                >
                  <Undo2 size={17} />
                </button>
                <button
                  type="button"
                  className="tool-btn"
                  title="全部消す"
                  aria-label="全部消す"
                  disabled={strokeCount === 0}
                  onClick={handleClearClick}
                >
                  <Trash2 size={17} />
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }
);
