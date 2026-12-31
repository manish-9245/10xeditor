/** Shared input validation for the music package. Several planners loop
 * over caller-supplied counts/ratios, so non-finite or absurd inputs
 * must fail fast with a clear error instead of hanging the daemon
 * (e.g. chopPoints(bpm, Infinity), an atempo chain for ratio 0/Infinity,
 * or a root search for a NaN centre). */

export function requireFinite(name: string, value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${name} must be a finite number, got ${String(value)}`);
  }
  return value;
}

/** A tempo that can actually be played/stretched. */
export function requireBpm(name: string, value: unknown): number {
  const bpm = requireFinite(name, value);
  if (bpm <= 0 || bpm > 1000) throw new Error(`${name} must be > 0 and <= 1000 bpm, got ${bpm}`);
  return bpm;
}

/** Integer bar count within a sane arrangement length. */
export function requireBars(name: string, value: unknown, max = 4096): number {
  const bars = requireFinite(name, value);
  if (!Number.isInteger(bars) || bars < 0 || bars > max) {
    throw new Error(`${name} must be an integer between 0 and ${max}, got ${bars}`);
  }
  return bars;
}

export function requireDegrees(name: string, value: unknown): number[] {
  if (!Array.isArray(value) || value.length === 0
    || value.some((d) => typeof d !== "number" || !Number.isInteger(d))) {
    throw new Error(`${name} must be a non-empty array of integer scale degrees`);
  }
  return value as number[];
}
