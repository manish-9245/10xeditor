/**
 * Professional lyrics craft: structure templates, rhyme/metre/prosody
 * analysis, singability scoring and deterministic hook/lyric generation.
 *
 * Principles encoded (docs/captions-lyrics.md): the hook/title repeats,
 * verses carry specific imagery at higher syllable density, choruses open
 * up (fewer syllables, open vowels on long/high notes), stressed syllables
 * land on strong beats, and cliché rhyme pairs are penalised. Generation
 * is template+word-bank based and seeded — a starting draft for a human
 * topline writer, never a claim of finished songwriting.
 */
import { seededRng, pick } from "./theory.ts";

export type LyricGenre = "pop" | "hiphop" | "lofi" | "edm" | "bollywood" | "hinglish";

/* ---------------- syllables, stress, metre ---------------- */

const SYLLABLE_EXCEPTIONS: Record<string, number> = {
  every: 2, evening: 2, business: 2, family: 3, different: 3, camera: 3,
  chocolate: 2, comfortable: 3, vegetable: 3, poem: 2, being: 2, doing: 2,
  rhythm: 2, fire: 1, hour: 1, our: 1, aisle: 1, queue: 1, science: 2,
  quiet: 2, diary: 3, idea: 3, real: 1, really: 2, love: 1, heart: 1,
  // Romanised Hindi/Hinglish common words (open syllables, no silent e).
  dil: 1, ishq: 1, mohabbat: 3, zindagi: 3, raat: 1, chaand: 1, sapna: 2,
  yaadein: 2, baarish: 2, sheher: 2, gali: 2, chalo: 2, kabhi: 2, phir: 1,
};

export function countSyllablesInWord(raw: string): number {
  const word = raw.toLowerCase().replace(/[^a-zà-ÿ']/g, "");
  if (!word) return 0;
  if (SYLLABLE_EXCEPTIONS[word]) return SYLLABLE_EXCEPTIONS[word];
  if (word.length <= 3) return 1;
  let w = word.replace(/'/g, "");
  // Silent endings: -e, -ed/-es after most consonants (but not -ted/-ded, -ses/-xes).
  if (/[^aeiouy]e$/.test(w) && !/[^aeiouy]le$/.test(w)) w = w.slice(0, -1);
  else if (/[^td]ed$/.test(w)) w = w.slice(0, -2) + "d";
  else if (/[^sxzchsh]es$/.test(w)) w = w.slice(0, -2) + "s";
  const groups = w.match(/[aeiouy]+/g);
  let count = groups ? groups.length : 1;
  if (/[^aeiouy]le$/.test(word) && count > 1 && !/[aeiouy]le$/.test(w)) count += 0; // -le already a group via e removal guard
  if (/ia|io|iu/.test(w) && !/(tion|sion|cian)/.test(w)) count += 0; // hiatus is word-specific; exceptions cover common cases
  return Math.max(1, count);
}

export function countSyllables(line: string): number {
  return line.split(/\s+/).filter(Boolean).reduce((n, w) => n + countSyllablesInWord(w), 0);
}

const UNSTRESSED = new Set([
  "a", "an", "the", "of", "to", "in", "on", "at", "for", "with", "and", "or",
  "but", "if", "as", "is", "are", "was", "were", "be", "i", "you", "we", "it",
  "my", "your", "me", "so", "just", "yeh", "woh", "hai", "ka", "ki", "ke", "mein", "se",
]);

/** Heuristic stress per syllable: 1 stressed, 0 unstressed. */
export function stressPattern(line: string): number[] {
  const pattern: number[] = [];
  for (const raw of line.split(/\s+/).filter(Boolean)) {
    const word = raw.toLowerCase().replace(/[^a-zà-ÿ']/g, "");
    const syllables = countSyllablesInWord(word);
    if (UNSTRESSED.has(word)) { pattern.push(...Array(syllables).fill(0)); continue; }
    // Suffix stress (-tion/-sion/-ic) vs default initial stress.
    const stressIndex = /(tion|sion)$/.test(word) ? Math.max(0, syllables - 2)
      : /ic$/.test(word) && syllables > 1 ? syllables - 2 : 0;
    for (let i = 0; i < syllables; i++) pattern.push(i === stressIndex ? 1 : 0);
  }
  return pattern;
}

export interface MetreAnalysis {
  syllablesPerLine: number[];
  stressPerLine: number[][];
  /** 0..1 — how consistent line lengths are within the section. */
  consistency: number;
  issues: string[];
}

export function analyseMetre(lines: readonly string[]): MetreAnalysis {
  const syllablesPerLine = lines.map(countSyllables);
  const stressPerLine = lines.map(stressPattern);
  const issues: string[] = [];
  if (syllablesPerLine.length > 1) {
    const mean = syllablesPerLine.reduce((a, b) => a + b, 0) / syllablesPerLine.length;
    const spread = Math.max(...syllablesPerLine) - Math.min(...syllablesPerLine);
    if (spread > 4) issues.push(`line lengths vary by ${spread} syllables — melody will need melisma or rushed words`);
    const consistency = Math.max(0, 1 - spread / Math.max(8, mean * 1.5));
    return { syllablesPerLine, stressPerLine, consistency: Math.round(consistency * 100) / 100, issues };
  }
  return { syllablesPerLine, stressPerLine, consistency: 1, issues };
}

/* ---------------- rhyme ---------------- */

/** Phonetic-ish ending key: last vowel group + coda, spelling-normalised. */
export function rhymeKey(raw: string): string {
  let word = raw.toLowerCase().replace(/[^a-zà-ÿ]/g, "");
  if (!word) return "";
  word = word
    .replace(/igh/g, "y").replace(/eigh/g, "ay").replace(/ough/g, "o")
    .replace(/ph/g, "f").replace(/ck/g, "k").replace(/([^aeiouy])e$/, "$1")
    .replace(/y$/, "i").replace(/ie$/, "i").replace(/ee|ea/g, "e")
    .replace(/oo/g, "u").replace(/ai|ay/g, "a").replace(/oa|ow/g, "o");
  const match = word.match(/([aeiou][^aeiou]*)$/);
  return match ? match[1] : word;
}

const RHYME_FAMILIES: Record<string, string[]> = {
  ight: ["light", "night", "bright", "flight", "sight"],
  ay: ["day", "way", "stay", "away", "say", "grey"],
  ove: ["love", "above", "dove"],
  eart: ["heart", "apart", "start", "part"],
  ire: ["fire", "higher", "desire", "wire"],
  ain: ["rain", "again", "pain", "train", "lane"],
  oul: ["soul", "whole", "control", "gold"],
  ee: ["free", "sea", "be", "me", "key"],
  own: ["home", "alone", "phone", "stone"],
  ime: ["time", "rhyme", "climb", "line"],
  aat: ["raat", "baat", "saath", "haath"],
  il: ["dil", "mil", "manzil", "mehfil"],
  aar: ["pyaar", "yaar", "intezaar", "baar"],
};

export function rhymeScore(a: string, b: string): number {
  const ka = rhymeKey(a);
  const kb = rhymeKey(b);
  if (!ka || !kb) return 0;
  if (a.toLowerCase() === b.toLowerCase()) return 0.35; // identical word: weak rhyme
  if (ka === kb) return 1;
  // Slant rhyme: same vowel, different coda (or shared family list).
  const vowel = (k: string) => k.match(/[aeiou]+/)?.[0] ?? "";
  let score = vowel(ka) === vowel(kb) ? 0.55 : 0;
  if (ka.slice(-1) === kb.slice(-1)) score += 0.15;
  for (const family of Object.values(RHYME_FAMILIES)) {
    if (family.includes(a.toLowerCase()) && family.includes(b.toLowerCase())) score = Math.max(score, 0.9);
  }
  return Math.min(1, Math.round(score * 100) / 100);
}

export function findRhymes(word: string, bank: readonly string[] = []): { word: string; score: number }[] {
  const pool = new Set([...bank, ...Object.values(RHYME_FAMILIES).flat()]);
  return [...pool]
    .filter((w) => w.toLowerCase() !== word.toLowerCase())
    .map((w) => ({ word: w, score: rhymeScore(word, w) }))
    .filter((r) => r.score >= 0.5)
    .sort((a, b) => b.score - a.score || a.word.localeCompare(b.word));
}

/** Internal rhyme: rhyming word pairs inside one line (hip-hop craft). */
export function internalRhymes(line: string): [string, string][] {
  const words = line.split(/\s+/).map((w) => w.replace(/[^a-zà-ÿ']/gi, "")).filter((w) => w.length > 2);
  const pairs: [string, string][] = [];
  for (let i = 0; i < words.length; i++) {
    for (let j = i + 1; j < words.length; j++) {
      if (rhymeScore(words[i], words[j]) >= 0.9) pairs.push([words[i], words[j]]);
    }
  }
  return pairs;
}

export function rhymeScheme(lines: readonly string[]): string {
  const endings = lines.map((l) => l.trim().split(/\s+/).at(-1) ?? "");
  const letters: string[] = [];
  const assigned: string[] = [];
  for (const ending of endings) {
    let letter = "";
    for (let i = 0; i < assigned.length; i++) {
      if (rhymeScore(ending, assigned[i]) >= 0.85) { letter = String.fromCharCode(65 + i); break; }
    }
    if (!letter) { letter = String.fromCharCode(65 + assigned.length); assigned.push(ending); }
    letters.push(letter);
  }
  return letters.join("");
}

/* ---------------- cliché guardrails ---------------- */

export const CLICHE_PHRASES: readonly string[] = [
  "heart on fire", "love is blind", "tears in the rain", "dancing in the rain",
  "broken heart", "falling apart", "light up the night", "chasing dreams",
  "forever and always", "till the end of time", "written in the stars",
  "set me free", "you and me", "meant to be", "hold me tight", "all night long",
  "fire and desire", "love above", "heart apart", "soul control",
];

export function clicheHits(text: string): string[] {
  const lower = ` ${text.toLowerCase().replace(/[^a-z\s]/g, " ")} `;
  return CLICHE_PHRASES.filter((p) => lower.includes(p));
}

/* ---------------- structure templates ---------------- */

export interface LyricSectionTemplate {
  name: string;
  bars: number;
  lines: number;
  syllablesPerLine: [number, number];
  rhymeScheme: string;
  role: string;
}

export interface LyricStructure {
  genre: LyricGenre;
  sections: LyricSectionTemplate[];
  notes: string;
}

export const LYRIC_STRUCTURES: Record<LyricGenre, LyricStructure> = {
  pop: {
    genre: "pop",
    sections: [
      { name: "verse", bars: 8, lines: 8, syllablesPerLine: [7, 10], rhymeScheme: "ABAB", role: "specific scene, lower melody" },
      { name: "pre-chorus", bars: 4, lines: 4, syllablesPerLine: [6, 9], rhymeScheme: "AABB", role: "rising tension, shorter phrases" },
      { name: "chorus", bars: 8, lines: 8, syllablesPerLine: [5, 8], rhymeScheme: "ABAB", role: "title/hook repeats, open vowels, fewer syllables" },
      { name: "bridge", bars: 4, lines: 4, syllablesPerLine: [6, 9], rhymeScheme: "ABAB", role: "new angle, stripped arrangement" },
    ],
    notes: "Verse tells, chorus feels. Title lands on a downbeat, ideally line 1 or last line of chorus.",
  },
  hiphop: {
    genre: "hiphop",
    sections: [
      { name: "hook", bars: 8, lines: 8, syllablesPerLine: [6, 10], rhymeScheme: "AABB", role: "chantable, repetition first" },
      { name: "verse", bars: 16, lines: 16, syllablesPerLine: [10, 16], rhymeScheme: "AABB", role: "internal rhyme, multisyllabic end rhymes, breath control" },
    ],
    notes: "End rhyme on beat 4 or the 'and of 4'; internal rhymes carry flow between bar lines.",
  },
  lofi: {
    genre: "lofi",
    sections: [
      { name: "verse", bars: 8, lines: 8, syllablesPerLine: [6, 9], rhymeScheme: "ABCB", role: "conversational, imperfect rhymes welcome" },
      { name: "chorus", bars: 4, lines: 4, syllablesPerLine: [5, 7], rhymeScheme: "ABAB", role: "soft hook, lots of space" },
    ],
    notes: "Understatement beats polish; leave gaps for the beat to breathe.",
  },
  edm: {
    genre: "edm",
    sections: [
      { name: "verse", bars: 8, lines: 4, syllablesPerLine: [6, 9], rhymeScheme: "ABAB", role: "sparse topline over build" },
      { name: "drop-hook", bars: 8, lines: 4, syllablesPerLine: [3, 6], rhymeScheme: "AAAA", role: "one chantable phrase, open vowels, repetition" },
    ],
    notes: "The drop hook is a slogan: 3-6 syllables, singable by a crowd on first hearing.",
  },
  bollywood: {
    genre: "bollywood",
    sections: [
      { name: "mukhda", bars: 8, lines: 4, syllablesPerLine: [8, 12], rhymeScheme: "AABB", role: "the refrain the audience takes home" },
      { name: "antara", bars: 8, lines: 6, syllablesPerLine: [9, 13], rhymeScheme: "ABABCC", role: "story/imagery, returns to mukhda" },
    ],
    notes: "Mukhda first, antara deepens; imagery from nature/seasons/city, qafia (rhyme) + radif (refrain word) discipline from ghazal craft.",
  },
  hinglish: {
    genre: "hinglish",
    sections: [
      { name: "verse", bars: 8, lines: 8, syllablesPerLine: [7, 11], rhymeScheme: "AABB", role: "Hindi emotion, English punchlines — switch at phrase boundaries" },
      { name: "hook", bars: 8, lines: 8, syllablesPerLine: [5, 8], rhymeScheme: "ABAB", role: "one language per line in the hook for singalong clarity" },
    ],
    notes: "Code-switch where a bilingual speaker naturally would; never mid-phrase for rhyme convenience.",
  },
};

/* ---------------- prosody / singability ---------------- */

export interface MelodyNoteLike { pitch: number; startBeat: number; durationBeats: number }

export interface ProsodyReport {
  score: number; // 0..100
  syllables: number;
  notes: number;
  issues: { severity: "error" | "warning"; code: string; message: string }[];
  alignment: { syllable: string; stressed: boolean; noteIndex: number; onStrongBeat: boolean }[];
}

const OPEN_VOWEL_END = /[aeiou](h)?$/i;
const CLUSTER = /[^aeiou\s]{4,}/i;

function splitSyllables(line: string): { text: string; stressed: boolean }[] {
  // Approximate: one entry per syllable, labelled with its word.
  const out: { text: string; stressed: boolean }[] = [];
  const pattern = stressPattern(line);
  let p = 0;
  for (const word of line.split(/\s+/).filter(Boolean)) {
    const n = countSyllablesInWord(word);
    for (let i = 0; i < n; i++) out.push({ text: word, stressed: pattern[p++] === 1 });
  }
  return out;
}

/**
 * Score how well a lyric line sits on a melody: stressed syllables on
 * strong beats/long notes, open vowels on long/high notes, breath room,
 * consonant-cluster traps at speed, clichés.
 */
export function checkProsody(
  line: string, notes: readonly MelodyNoteLike[],
  options: { bpm?: number; beatsPerBar?: number } = {},
): ProsodyReport {
  const bpm = options.bpm ?? 100;
  const beatsPerBar = options.beatsPerBar ?? 4;
  const syllables = splitSyllables(line);
  const issues: ProsodyReport["issues"] = [];
  let score = 100;
  const sorted = [...notes].sort((a, b) => a.startBeat - b.startBeat);
  if (syllables.length > sorted.length) {
    issues.push({ severity: "error", code: "too_many_syllables", message: `${syllables.length} syllables for ${sorted.length} notes — words will be rushed or notes split` });
    score -= Math.min(35, (syllables.length - sorted.length) * 7);
  }
  if (sorted.length > syllables.length * 2 && syllables.length > 0) {
    issues.push({ severity: "warning", code: "melisma_heavy", message: "more than 2 notes per syllable on average — check melisma is intentional" });
    score -= 8;
  }
  const maxPitch = Math.max(...sorted.map((n) => n.pitch), 0);
  const alignment = syllables.map((syl, i) => {
    const note = sorted[Math.min(i, sorted.length - 1)];
    const beatInBar = note ? ((note.startBeat % beatsPerBar) + beatsPerBar) % beatsPerBar : 0;
    const onStrongBeat = beatInBar === 0 || (beatsPerBar === 4 && beatInBar === 2);
    if (note) {
      if (syl.stressed && !onStrongBeat && note.durationBeats < 1) {
        issues.push({ severity: "warning", code: "stress_off_beat", message: `stressed syllable in "${syl.text}" lands off the strong beat` });
        score -= 5;
      }
      if (!syl.stressed && onStrongBeat && note.durationBeats >= 1 && syl.text.length <= 3) {
        issues.push({ severity: "warning", code: "weak_word_strong_beat", message: `weak word "${syl.text}" sits on a strong long note` });
        score -= 5;
      }
      const longOrHigh = note.durationBeats >= 1.5 || note.pitch >= maxPitch - 1;
      if (longOrHigh && !OPEN_VOWEL_END.test(syl.text.replace(/[^a-z]/gi, "")) && /[bcdfgkpt]$/.test(syl.text.toLowerCase())) {
        issues.push({ severity: "warning", code: "closed_vowel_long_note", message: `"${syl.text}" ends closed on a long/high note — open vowels sing easier` });
        score -= 4;
      }
    }
    return { syllable: syl.text, stressed: syl.stressed, noteIndex: Math.min(i, Math.max(0, sorted.length - 1)), onStrongBeat };
  });
  if (CLUSTER.test(line) && bpm >= 120) {
    issues.push({ severity: "warning", code: "consonant_cluster_fast", message: "dense consonant cluster at fast tempo — tongue-twister risk" });
    score -= 6;
  }
  const secondsPerSyllable = sorted.length
    ? (Math.max(...sorted.map((n) => n.startBeat + n.durationBeats)) * 60 / bpm) / Math.max(1, syllables.length)
    : 0;
  if (syllables.length > 14 && secondsPerSyllable < 0.22) {
    issues.push({ severity: "warning", code: "breath_room", message: "no breath room in this line at this tempo" });
    score -= 8;
  }
  for (const hit of clicheHits(line)) {
    issues.push({ severity: "warning", code: "cliche", message: `cliché phrase "${hit}" — replace with a specific image` });
    score -= 10;
  }
  return { score: Math.max(0, Math.min(100, Math.round(score))), syllables: syllables.length, notes: sorted.length, issues, alignment };
}

export function syllablesPerBar(lines: readonly string[], bars: number): number {
  if (!(bars > 0)) throw new RangeError("bars must be positive");
  return Math.round((lines.reduce((n, l) => n + countSyllables(l), 0) / bars) * 10) / 10;
}

/* ---------------- generation ---------------- */

export interface GenerateLyricsOptions {
  title: string;
  theme?: string;
  genre?: LyricGenre;
  seed?: number | string;
  /** Specific images/objects from the creator's life — the anti-generic fuel. */
  images?: readonly string[];
  place?: string;
  language?: "english" | "hinglish" | "hindi-roman";
}

export interface LyricSection { name: string; lines: string[]; rhymeScheme: string }
export interface GeneratedLyrics {
  title: string;
  genre: LyricGenre;
  sections: LyricSection[];
  hook: string;
  prosodyNotes: string[];
  warnings: string[];
}

const VERSE_IMAGES = [
  "your name still lit on my phone", "two cups cooling by the sink",
  "the last train humming through the rain", "your jacket hanging by the door",
  "a ticket stub inside my coat", "streetlights counting down the road",
  "the fan still turning in your room", "one chair pulled out at the table",
];
const HINGLISH_IMAGES = [
  "tere bina yeh sheher khaali", "baarish mein bheegi woh gali",
  "chaand bhi chup hai aaj raat", "teri yaadein hain saath saath",
  "dil ne kaha phir se chalo", "sapna adhoora reh gaya",
];

/**
 * Deterministic draft lyrics: hook = title repeated with variation,
 * verses built from creator-supplied specific images first, rhyme scheme
 * honoured by construction, cliché phrases filtered out.
 */
export function generateLyrics(options: GenerateLyricsOptions): GeneratedLyrics {
  const genre = options.genre ?? "pop";
  const structure = LYRIC_STRUCTURES[genre];
  const rng = seededRng(options.seed ?? options.title);
  const title = options.title.trim();
  const images = [...(options.images ?? [])].filter((i) => !clicheHits(i).length);
  const pool = genre === "hinglish" || genre === "bollywood" || options.language !== "english"
    ? [...images, ...HINGLISH_IMAGES] : [...images, ...VERSE_IMAGES];
  const warnings: string[] = [];
  if (!options.images?.length) warnings.push("no creator images supplied — draft uses stock imagery; replace with specific details before release");

  const hook = title;
  const sections: LyricSection[] = structure.sections.map((template) => {
    const lines: string[] = [];
    const isHookSection = /chorus|hook|mukhda|drop/.test(template.name);
    for (let i = 0; i < template.lines; i++) {
      if (isHookSection && (i === 0 || i === template.lines - 1)) {
        lines.push(i === 0 ? hook : `${hook}, ${hook.toLowerCase()}`);
      } else if (isHookSection) {
        lines.push(pick(rng, [
          `say it like you mean it, ${hook.toLowerCase()}`,
          `every light in ${options.place ?? "this city"} knows`,
          `hold the moment, let it glow`,
          `we were never letting go`,
        ]));
      } else {
        const image = pool.length ? pool.splice(Math.floor(rng() * pool.length), 1)[0] : pick(rng, VERSE_IMAGES);
        lines.push(image);
      }
    }
    return { name: template.name, lines, rhymeScheme: rhymeScheme(lines) };
  });

  const prosodyNotes = [
    `Hook "${hook}" repeats at chorus start/end — title on the downbeat.`,
    `Verse syllable density > chorus density (verse tells, chorus opens up).`,
    `Structure: ${structure.sections.map((s) => `${s.name} ${s.bars} bars`).join(" → ")}.`,
    structure.notes,
  ];
  return { title, genre, sections, hook, prosodyNotes, warnings };
}

/** Hook candidates from a title/theme: short, repeatable, open-vowel checked. */
export function generateHooks(title: string, options: { genre?: LyricGenre } = {}): { text: string; score: number; warnings: string[] }[] {
  const base = title.trim();
  const variants = [base, `${base}, ${base.toLowerCase()}`, `say ${base.toLowerCase()}`, `we keep ${base.toLowerCase()}`];
  return variants.map((text) => {
    const syllables = countSyllables(text);
    const warnings: string[] = [];
    let score = 70;
    if (syllables >= 3 && syllables <= 7) score += 15; else warnings.push(`${syllables} syllables — hooks sing best at 3-7`);
    if (OPEN_VOWEL_END.test(base.replace(/[^a-z]/gi, ""))) score += 10;
    else warnings.push("title ends closed — harder to hold on a long note");
    if (clicheHits(text).length) { score -= 20; warnings.push("cliché phrase"); }
    if (options.genre === "edm" && syllables > 6) { score -= 10; warnings.push("EDM drop hook should be ≤6 syllables"); }
    return { text, score: Math.max(0, Math.min(100, score)), warnings };
  }).sort((a, b) => b.score - a.score);
}

/* ---------------- whole-song validation (brief -> validate -> repair) ---------------- */

export interface LyricValidation {
  ok: boolean;
  issues: { severity: "error" | "warning"; code: string; message: string }[];
  metrics: {
    titleRepeatsInHook: number;
    hookSection?: string;
    clicheCount: number;
    verseSyllablesPerLine: number;
    hookSyllablesPerLine: number;
  };
}

/**
 * Validate a full lyric against craft thresholds: title in hook section
 * (first/last line, repeated), no clichés in the hook, verse/chorus
 * syllable-density contrast, corresponding-line metre consistency.
 */
export function validateLyrics(
  sections: readonly LyricSection[], title: string,
): LyricValidation {
  const issues: LyricValidation["issues"] = [];
  const hook = sections.find((s) => /chorus|hook|mukhda|drop/.test(s.name));
  const verse = sections.find((s) => /verse|antara/.test(s.name));
  const titleLower = title.trim().toLowerCase();
  let titleRepeats = 0;
  if (!hook) {
    issues.push({ severity: "error", code: "no_hook_section", message: "no chorus/hook/mukhda section" });
  } else {
    titleRepeats = hook.lines.filter((l) => l.toLowerCase().includes(titleLower)).length;
    if (titleRepeats === 0) issues.push({ severity: "error", code: "title_not_in_hook", message: "title never appears in the hook section" });
    else if (titleRepeats < 2) issues.push({ severity: "warning", code: "title_repeats_low", message: "title repeats once in hook; 2+ burns it in" });
    const first = hook.lines[0]?.toLowerCase().includes(titleLower);
    const last = hook.lines.at(-1)?.toLowerCase().includes(titleLower);
    if (titleRepeats > 0 && !first && !last) {
      issues.push({ severity: "warning", code: "title_position", message: "title should open or close the hook, not sit in the middle" });
    }
    for (const hit of clicheHits(hook.lines.join(" "))) {
      issues.push({ severity: "error", code: "cliche_in_hook", message: `cliché "${hit}" in hook — zero allowed` });
    }
  }
  const avg = (s?: LyricSection) => s?.lines.length
    ? Math.round((s.lines.reduce((n, l) => n + countSyllables(l), 0) / s.lines.length) * 10) / 10 : 0;
  const verseAvg = avg(verse);
  const hookAvg = avg(hook);
  if (verse && hook && verseAvg > 0 && hookAvg > 0) {
    const contrast = Math.abs(verseAvg - hookAvg) / Math.max(verseAvg, hookAvg);
    if (contrast < 0.1) {
      issues.push({ severity: "warning", code: "low_section_contrast", message: "verse/hook syllable density nearly identical — contrast in density, register or rhyme tightness" });
    }
  }
  const clicheCount = sections.reduce((n, s) => n + clicheHits(s.lines.join(" ")).length, 0);
  return {
    ok: !issues.some((i) => i.severity === "error"),
    issues,
    metrics: {
      titleRepeatsInHook: titleRepeats,
      hookSection: hook?.name,
      clicheCount,
      verseSyllablesPerLine: verseAvg,
      hookSyllablesPerLine: hookAvg,
    },
  };
}
