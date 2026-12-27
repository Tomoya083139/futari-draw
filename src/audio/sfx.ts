// Lightweight Web Audio API sound effects synthesizer (zero external audio files)

class SoundEngine {
  private ctx: AudioContext | null = null;
  private muted: boolean = false;

  constructor() {
    try {
      const saved = localStorage.getItem('futari-draw-muted');
      if (saved === 'true') this.muted = true;
    } catch {
      // ignore storage errors
    }
  }

  private ensureContext(): AudioContext | null {
    if (this.muted) return null;
    if (typeof window === 'undefined') return null;
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return null;
      this.ctx = new AudioCtx();
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  public unlock(): void {
    this.ensureContext();
  }

  public isMuted(): boolean {
    return this.muted;
  }

  public setMuted(muted: boolean): void {
    this.muted = muted;
    try {
      localStorage.setItem('futari-draw-muted', String(muted));
    } catch {
      // ignore
    }
  }

  public toggleMute(): boolean {
    this.setMuted(!this.muted);
    if (!this.muted) {
      this.playClick();
    }
    return this.muted;
  }

  private playTone(
    freq: number,
    duration: number,
    type: OscillatorType = 'sine',
    volume = 0.14,
    delay = 0,
    endFreq?: number
  ) {
    const ctx = this.ensureContext();
    if (!ctx) return;

    const now = ctx.currentTime + delay;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    if (endFreq !== undefined) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(20, endFreq), now + duration);
    }

    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(volume, now + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.001, now + duration);

    osc.connect(gain);
    gain.connect(ctx.destination);

    osc.start(now);
    osc.stop(now + duration + 0.02);
  }

  public playClick() {
    this.playTone(580, 0.06, 'triangle', 0.11, 0, 720);
  }

  public playSoftPop() {
    this.playTone(440, 0.05, 'sine', 0.08, 0, 520);
  }

  public playJoin() {
    this.playTone(523.25, 0.12, 'triangle', 0.14, 0);
    this.playTone(659.25, 0.12, 'triangle', 0.14, 0.09);
    this.playTone(783.99, 0.22, 'triangle', 0.16, 0.18);
  }

  public playTurnStart() {
    this.playTone(440, 0.1, 'triangle', 0.13, 0);
    this.playTone(659.25, 0.18, 'triangle', 0.14, 0.08);
  }

  public playSubmit() {
    this.playTone(587.33, 0.1, 'sine', 0.13, 0);
    this.playTone(880, 0.16, 'sine', 0.13, 0.08);
  }

  public playTick(urgent = false) {
    if (urgent) {
      this.playTone(960, 0.07, 'square', 0.07, 0);
    } else {
      this.playTone(680, 0.045, 'triangle', 0.06, 0);
    }
  }

  public playWrong() {
    this.playTone(230, 0.14, 'sawtooth', 0.08, 0, 175);
    this.playTone(175, 0.18, 'sawtooth', 0.08, 0.12, 130);
  }

  public playTimeUp() {
    this.playTone(440, 0.18, 'triangle', 0.14, 0, 390);
    this.playTone(349.23, 0.18, 'triangle', 0.14, 0.16, 310);
    this.playTone(261.63, 0.35, 'triangle', 0.15, 0.32, 220);
  }

  public playCorrect() {
    const notes = [523.25, 659.25, 783.99, 1046.5];
    notes.forEach((n, i) => {
      this.playTone(n, i === notes.length - 1 ? 0.32 : 0.12, 'triangle', 0.16, i * 0.08);
    });
  }

  public playReveal() {
    // Drumroll-ish buildup + cheerful reveal chord
    this.playTone(392.0, 0.1, 'triangle', 0.12, 0);
    this.playTone(440.0, 0.1, 'triangle', 0.13, 0.1);
    this.playTone(493.88, 0.1, 'triangle', 0.14, 0.2);
    this.playTone(523.25, 0.42, 'triangle', 0.17, 0.32);
    this.playTone(659.25, 0.42, 'triangle', 0.14, 0.34);
    this.playTone(783.99, 0.48, 'triangle', 0.14, 0.36);
    this.playTone(1046.5, 0.55, 'sine', 0.14, 0.4);
  }
}

export const sfx = new SoundEngine();
