import { useEffect, useRef, useState } from 'react';
import { Clock } from 'lucide-react';
import { sfx } from '../audio/sfx';
import type { TimerOption } from '../types/game';

interface TimerBarProps {
  totalSeconds: TimerOption;
  running: boolean;
  resetKey: string | number;
  onExpire?: () => void;
  onRemainingChange?: (remaining: number) => void;
}

export function TimerBar({
  totalSeconds,
  running,
  resetKey,
  onExpire,
  onRemainingChange,
}: TimerBarProps) {
  const [remaining, setRemaining] = useState<number>(totalSeconds);
  const expiredRef = useRef(false);
  const onExpireRef = useRef(onExpire);
  const onRemainingRef = useRef(onRemainingChange);
  onExpireRef.current = onExpire;
  onRemainingRef.current = onRemainingChange;

  useEffect(() => {
    setRemaining(totalSeconds);
    expiredRef.current = false;
  }, [totalSeconds, resetKey]);

  useEffect(() => {
    onRemainingRef.current?.(remaining);
  }, [remaining]);

  useEffect(() => {
    if (!running || totalSeconds === 0) return;

    const timer = window.setInterval(() => {
      setRemaining((prev) => {
        if (prev <= 1) {
          window.clearInterval(timer);
          if (!expiredRef.current) {
            expiredRef.current = true;
            sfx.playTimeUp();
            setTimeout(() => onExpireRef.current?.(), 0);
          }
          return 0;
        }
        const next = prev - 1;
        if (next <= 10 && next > 0) {
          sfx.playTick(next <= 5);
        }
        return next;
      });
    }, 1000);

    return () => window.clearInterval(timer);
  }, [running, totalSeconds, resetKey]);

  if (totalSeconds === 0) {
    return (
      <div className="timer-wrap" aria-label="じかんなし">
        <span className="badge-pill">
          <Clock size={13} /> じかんなし
        </span>
      </div>
    );
  }

  const pct = Math.max(0, Math.min(100, (remaining / totalSeconds) * 100));
  const urgent = remaining <= 10;
  const warn = !urgent && remaining <= 20;
  const mins = Math.floor(remaining / 60);
  const secs = remaining % 60;
  const label = mins > 0 ? `${mins}:${String(secs).padStart(2, '0')}` : `${secs}s`;

  return (
    <div className="timer-wrap" aria-label={`残り時間 ${label}`}>
      <div className="timer-track">
        <div
          className={`timer-fill ${urgent ? 'urgent' : warn ? 'warn' : ''}`}
          style={{ width: `${pct}%` }}
        />
      </div>
      <div className={`timer-badge ${urgent ? 'urgent' : ''}`}>{label}</div>
    </div>
  );
}
