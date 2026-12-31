/**
 * Velocity convention: MusicIR velocities are MIDI velocities (integer
 * 0-127, as core-ir validation requires). Older/generated scores in this
 * package used 0-1 fractions, so every consumer normalises through here:
 * values > 1 are read as MIDI, values <= 1 as fractions. That keeps a
 * velocity of 64 at half strength instead of saturating the master, while
 * legacy fractional scores keep rendering exactly as before. Producers in
 * this package emit MIDI velocities.
 */
export function velocityToFraction(velocity: number | undefined): number {
  if (velocity === undefined || !Number.isFinite(velocity)) return 0.8;
  if (velocity > 1) return Math.min(velocity, 127) / 127;
  return Math.max(0, velocity);
}

/** Write a 0-1 fraction back in the scale the original value used. */
export function fractionToVelocityLike(original: number | undefined, fraction: number): number {
  const clamped = Math.max(0, Math.min(1, fraction));
  return original !== undefined && original > 1 ? Math.round(clamped * 127) : clamped;
}

/** Convert a 0-1 design fraction to a MIDI velocity for generated notes. */
export function fractionToMidiVelocity(fraction: number): number {
  return Math.max(1, Math.min(127, Math.round(fraction * 127)));
}
