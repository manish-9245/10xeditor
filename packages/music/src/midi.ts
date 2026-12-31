/** Standard MIDI File export (format 1) and import basics. Zero dependencies. */
import type { MidiNote, MusicIR, MusicTrack } from "../../core-ir/src/types.ts";
import { velocityToFraction } from "./velocity.ts";

const PROGRAMS: Record<string, number> = {
  rhodes: 4, piano: 0, strings: 48, "sine-lead": 80, "saw-lead": 81,
  "upright-bass": 32, "synth-bass": 38, "cello-bass": 42, "house-stab": 62,
};

function vlq(value: number): number[] {
  const bytes = [value & 0x7f];
  value >>= 7;
  while (value > 0) { bytes.unshift((value & 0x7f) | 0x80); value >>= 7; }
  return bytes;
}
const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const u16 = (n: number) => [(n >>> 8) & 255, n & 255];
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0) & 0x7f);

function trackChunk(events: { tick: number; bytes: number[] }[]): number[] {
  const sorted = [...events].sort((a, b) => a.tick - b.tick);
  const data: number[] = [];
  let last = 0;
  for (const e of sorted) { data.push(...vlq(e.tick - last), ...e.bytes); last = e.tick; }
  data.push(0, 0xff, 0x2f, 0); // end of track
  return [...ascii("MTrk"), ...u32(data.length), ...data];
}

/** Export MusicIR as SMF format 1 (conductor track + one track per MusicTrack; drums on channel 10). */
export function exportMidi(music: MusicIR, opts: { ppq?: number } = {}): Uint8Array {
  const ppq = opts.ppq ?? 480;
  const usPerBeat = Math.round(60000000 / music.bpm);
  const [num, den] = music.timeSignature ?? [4, 4];
  const conductor = trackChunk([
    { tick: 0, bytes: [0xff, 0x03, 9, ...ascii("10xeditor")] },
    { tick: 0, bytes: [0xff, 0x51, 3, (usPerBeat >>> 16) & 255, (usPerBeat >>> 8) & 255, usPerBeat & 255] },
    { tick: 0, bytes: [0xff, 0x58, 4, num, Math.round(Math.log2(den)), 24, 8] },
  ]);
  let nextChannel = 0;
  const chunks = music.tracks.map((track) => {
    const drums = track.id === "drums" || /drum|perc/.test(`${track.instrument ?? ""} ${track.name}`.toLowerCase());
    const channel = drums ? 9 : nextChannel === 9 ? ++nextChannel : nextChannel++;
    if (nextChannel === 9) nextChannel++;
    const events: { tick: number; bytes: number[] }[] = [
      { tick: 0, bytes: [0xff, 0x03, Math.min(127, track.name.length), ...ascii(track.name.slice(0, 127))] },
    ];
    const program = PROGRAMS[track.instrument ?? ""];
    if (!drums && program !== undefined) events.push({ tick: 0, bytes: [0xc0 | channel, program] });
    for (const note of track.notes) {
      const on = Math.round(note.startBeat * ppq);
      const off = Math.max(on + 1, Math.round((note.startBeat + note.durationBeats) * ppq));
      const vel = Math.max(1, Math.min(127, Math.round(velocityToFraction(note.velocity) * 127)));
      events.push({ tick: on, bytes: [0x90 | channel, note.pitch & 0x7f, vel] });
      events.push({ tick: off, bytes: [0x80 | channel, note.pitch & 0x7f, 0] });
    }
    // Note-offs before note-ons at the same tick.
    events.sort((a, b) => a.tick - b.tick || ((a.bytes[0] & 0xf0) === 0x80 ? -1 : 1));
    return trackChunk(events);
  });
  return new Uint8Array([
    ...ascii("MThd"), ...u32(6), ...u16(1), ...u16(1 + chunks.length), ...u16(ppq),
    ...conductor, ...chunks.flat(),
  ]);
}

/** Import SMF format 0/1: tempo, track names, notes (FIFO pairing). First tempo wins. */
export function importMidi(bytes: Uint8Array): MusicIR {
  const asciiAt = (o: number, n: number) => String.fromCharCode(...bytes.subarray(o, o + n));
  if (bytes.length < 14 || asciiAt(0, 4) !== "MThd") throw new Error("Not a MIDI file");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerLen = view.getUint32(4);
  const trackCount = view.getUint16(10);
  const division = view.getUint16(12);
  if (division & 0x8000) throw new Error("SMPTE time division not supported");
  const ppq = division || 480;
  let bpm = 120, tempoSeen = false, timeSignature: [number, number] = [4, 4];
  const tracks: MusicTrack[] = [];
  let off = 8 + headerLen;
  for (let t = 0; t < trackCount && off + 8 <= bytes.length; t++) {
    if (asciiAt(off, 4) !== "MTrk") break;
    const len = view.getUint32(off + 4);
    let p = off + 8; const end = Math.min(bytes.length, p + len);
    let tick = 0, running = 0, name = "";
    // Notes keep their channel: format-0 files mix channels in one track.
    const notes: (MidiNote & { channel: number })[] = [];
    const open = new Map<string, { tick: number; velocity: number }[]>();
    const readVlq = () => { let v = 0; while (p < end) { const b = bytes[p++]; v = (v << 7) | (b & 0x7f); if (!(b & 0x80)) break; } return v; };
    while (p < end) {
      tick += readVlq();
      let status = bytes[p];
      if (status & 0x80) { p++; if (status < 0xf0) running = status; } else status = running;
      if (status === 0xff) {
        const type = bytes[p++], mlen = readVlq();
        if (type === 0x51 && mlen === 3 && !tempoSeen) {
          tempoSeen = true; // first tempo wins, per the documented contract
          bpm = 60000000 / ((bytes[p] << 16) | (bytes[p + 1] << 8) | bytes[p + 2]);
        }
        if (type === 0x58 && mlen >= 2) timeSignature = [bytes[p], Math.pow(2, bytes[p + 1])];
        if (type === 0x03) name = asciiAt(p, mlen);
        p += mlen;
      } else if (status === 0xf0 || status === 0xf7) {
        p += readVlq();
      } else {
        const kind = status & 0xf0; const channel = status & 0x0f;
        const d1 = bytes[p++], d2 = kind === 0xc0 || kind === 0xd0 ? 0 : bytes[p++];
        if (kind === 0x90 && d2 > 0) {
          const k = `${channel}:${d1}`;
          if (!open.has(k)) open.set(k, []);
          open.get(k)!.push({ tick, velocity: d2 }); // MIDI velocity 0-127
        } else if (kind === 0x80 || (kind === 0x90 && d2 === 0)) {
          const started = open.get(`${channel}:${d1}`)?.shift();
          if (started) notes.push({ pitch: d1, startBeat: started.tick / ppq, durationBeats: Math.max(1 / ppq, (tick - started.tick) / ppq), velocity: started.velocity, channel });
        }
      }
    }
    off = end;
    if (!notes.length) continue; // conductor / empty
    // One MusicTrack per channel present in this MTrk chunk (format 0 mixes
    // channels; channel 9 is drums). Single-channel tracks keep their name.
    const channels = [...new Set(notes.map((n) => n.channel))].sort((a, b) => a - b);
    for (const channel of channels) {
      const drums = channel === 9;
      const baseName = name || (drums ? "Drums" : `Track ${tracks.length + 1}`);
      const trackName = channels.length > 1 && name ? `${name} (ch ${channel + 1})` : baseName;
      let id = trackName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || `track-${tracks.length + 1}`;
      if (tracks.some((t) => t.id === id)) id = `${id}-ch${channel + 1}`;
      if (tracks.some((t) => t.id === id)) id = `${id}-${tracks.length + 1}`;
      tracks.push({
        id,
        name: trackName, kind: "midi",
        instrument: drums ? "drums" : undefined,
        notes: notes.filter((n) => n.channel === channel)
          .map(({ channel: _channel, ...note }) => note)
          .sort((a, b) => a.startBeat - b.startBeat),
      });
    }
  }
  return { bpm: Math.round(bpm * 100) / 100, timeSignature, tracks };
}
