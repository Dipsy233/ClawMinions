/** Lightweight Web Audio synthesizer for incoming direct-message chimes (zero external audio files). */

const STORAGE_KEY = 'clawminions.desktop.dmSound';
const MIN_INTERVAL_MS = 450;

let sharedCtx: AudioContext | null = null;
let lastPlayedAt = 0;

let projectSound: boolean | undefined;
export function applyProjectSound(enabled?: boolean): void {
  projectSound = enabled;
}

export function isDmSoundEnabled(): boolean {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return raw === null ? true : raw === '1';
  } catch {
    return true;
  }
}

export function setDmSoundEnabled(enabled: boolean): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, enabled ? '1' : '0');
  } catch {
    /* ignore storage failures in restricted webviews */
  }
}

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  if (!sharedCtx || sharedCtx.state === 'closed') {
    sharedCtx = new Ctor();
  }
  return sharedCtx;
}

/**
 * Play a crisp, warm two-note notification chime (E6 -> B6).
 * Pass `force = true` for explicit preview buttons even when muted.
 */
export function playDmChime(force = false): void {
  if (!force && !(projectSound ?? isDmSoundEnabled())) return;
  const nowMs = Date.now();
  if (!force && nowMs - lastPlayedAt < MIN_INTERVAL_MS) return;

  const ctx = getAudioContext();
  if (!ctx) return;

  const trigger = () => {
    lastPlayedAt = Date.now();
    const t0 = ctx.currentTime + 0.005;
    const notes: Array<{ freq: number; start: number; dur: number; peak: number }> = [
      { freq: 1174.66, start: t0, dur: 0.14, peak: 0.11 },        // D6
      { freq: 1760.0, start: t0 + 0.085, dur: 0.21, peak: 0.13 }, // A6
    ];

    for (const note of notes) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(note.freq, note.start);

      gain.gain.setValueAtTime(0.0001, note.start);
      gain.gain.exponentialRampToValueAtTime(note.peak, note.start + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, note.start + note.dur);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(note.start);
      osc.stop(note.start + note.dur + 0.02);
    }
  };

  if (ctx.state === 'suspended') {
    void ctx.resume().then(trigger).catch(() => {});
  } else {
    trigger();
  }
}
