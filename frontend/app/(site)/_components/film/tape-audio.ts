/**
 * The tape, as sound. Synthesised in the browser (no audio files): a short blip per print,
 * higher for buys and lower for sells, louder for size. A low thump plays when a wall breaks.
 * Off by default; the AudioContext is only created after the visitor turns sound on.
 */

let context: AudioContext | null = null;
let master: GainNode | null = null;
let enabled = false;
let lastTick = 0;
const listeners = new Set<(on: boolean) => void>();

export const soundOn = () => enabled;

export function onSoundChange(listener: (on: boolean) => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export async function setSound(on: boolean) {
  enabled = on;
  if (on) {
    try {
      if (!context) {
        const Context = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!Context) throw new Error("no Web Audio");
        context = new Context();
        master = context.createGain();
        master.gain.value = 0.32;
        master.connect(context.destination);
      }
      await context.resume();
    } catch {
      enabled = false;
    }
  } else {
    await context?.suspend().catch(() => undefined);
  }
  listeners.forEach((listener) => listener(enabled));
}

function voice(frequency: number, duration: number, volume: number, type: OscillatorType, slideTo?: number) {
  if (!enabled || !context || !master) return;
  const now = context.currentTime;
  const oscillator = context.createOscillator();
  const gain = context.createGain();
  oscillator.type = type;
  oscillator.frequency.setValueAtTime(frequency, now);
  if (slideTo) oscillator.frequency.exponentialRampToValueAtTime(slideTo, now + duration);
  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.exponentialRampToValueAtTime(volume, now + 0.004);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
  oscillator.connect(gain).connect(master);
  oscillator.start(now);
  oscillator.stop(now + duration + 0.02);
}

/** One print. Rate-limited so a fast tape stays a texture rather than noise. */
export function tick(side: "buy" | "sell", size: number) {
  if (!enabled || !context) return;
  const now = context.currentTime;
  if (now - lastTick < 0.035) return;
  lastTick = now;
  const loud = Math.min(1, 0.25 + Math.log10(1 + size) * 0.45);
  voice(side === "buy" ? 1320 + Math.random() * 120 : 620 + Math.random() * 60, 0.05, 0.08 * loud, "triangle");
}

/** A wall breaking: a falling sine thump plus a bright crack. */
export function thump() {
  voice(150, 0.42, 0.5, "sine", 42);
  voice(2400, 0.09, 0.06, "square", 900);
}
