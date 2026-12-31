/**
 * whisper.cpp adapter. Local-first: finds a user-installed whisper-cli
 * binary + ggml model, spawns it with an argument array (never a shell),
 * and parses its full-JSON output into cues/words. Absence is a normal
 * state, not an error: detect() reports it and transcribe() returns
 * { available: false, ... } so callers can fall back (manual captions,
 * a coding tool, an API key — user's choice, none required). A binary
 * that exists but exits non-zero is likewise reported unavailable;
 * only output read/parse failures reject.
 */
import { spawn } from "node:child_process";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { constants } from "node:fs";
import { delimiter, join } from "node:path";
import { tmpdir } from "node:os";
import type { CaptionWord } from "../../core-ir/src/index.ts";
import type { Cue } from "./cues.ts";
import { interpolateWords } from "./words.ts";

export interface WhisperDetectResult {
  available: boolean;
  binaryPath?: string;
  modelPath?: string;
  /** Human-readable reason when unavailable. */
  reason?: string;
}

export interface WhisperTranscribeOptions {
  language?: string;
  /** Prompt/context hint passed as --prompt. */
  prompt?: string;
  threads?: number;
  translate?: boolean;
  extraArgs?: readonly string[];
}

export type WhisperTranscribeResult =
  | { available: true; text: string; cues: Cue[]; words: CaptionWord[]; language?: string }
  | { available: false; reason: string; text: ""; cues: []; words: [] };

export interface SpawnResult { code: number | null; stdout: string; stderr: string }
export type SpawnFn = (command: string, args: string[]) => Promise<SpawnResult>;

export interface WhisperAdapterOptions {
  binaryPath?: string;
  modelPath?: string;
  /** Extra directories searched for the binary / model. */
  searchDirs?: readonly string[];
  modelSearchDirs?: readonly string[];
  env?: Record<string, string | undefined>;
  /** Injection points for tests; defaults use fs + child_process. */
  spawnFn?: SpawnFn;
  existsFn?: (path: string) => Promise<boolean>;
  /** Injectable for tests; defaults to process.platform. */
  platform?: string;
  readOutputFn?: (jsonPath: string) => Promise<string>;
}

export interface WhisperAdapter {
  detect(): Promise<WhisperDetectResult>;
  transcribe(audioPath: string, options?: WhisperTranscribeOptions): Promise<WhisperTranscribeResult>;
}

const BINARY_NAMES = ["whisper-cli", "whisper-cpp", "whisper"];
const MODEL_NAMES = ["ggml-base.en.bin", "ggml-base.bin", "ggml-small.en.bin", "ggml-small.bin", "ggml-tiny.en.bin", "ggml-tiny.bin"];

async function defaultExists(path: string): Promise<boolean> {
  try { await access(path, constants.X_OK); return true; } catch { return false; }
}
async function fileExists(path: string): Promise<boolean> {
  try { await access(path, constants.R_OK); return true; } catch { return false; }
}

function defaultSpawn(command: string, args: string[]): Promise<SpawnResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { shell: false });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/** Argument array for whisper-cli full-JSON output. Exported for inspection. */
export function buildWhisperArgs(
  modelPath: string, audioPath: string, outputPrefix: string,
  options: WhisperTranscribeOptions = {},
): string[] {
  const args = ["-m", modelPath, "-f", audioPath, "-ojf", "-of", outputPrefix, "-np"];
  if (options.language) args.push("-l", options.language);
  if (options.prompt) args.push("--prompt", options.prompt);
  if (options.threads) args.push("-t", String(options.threads));
  if (options.translate) args.push("--translate");
  if (options.extraArgs) args.push(...options.extraArgs);
  return args;
}

interface WhisperToken { text?: string; offsets?: { from?: number; to?: number } }
interface WhisperSegment {
  text?: string;
  offsets?: { from?: number; to?: number };
  tokens?: WhisperToken[];
}

/**
 * Parse whisper.cpp -ojf JSON. Sub-word tokens are merged into words
 * (a token starting with a space begins a new word); special tokens
 * like [_BEG_] / [_TT_123] are dropped. Segments without usable tokens
 * fall back to interpolated word timing.
 */
export function parseWhisperJson(input: string | unknown): { text: string; cues: Cue[]; words: CaptionWord[]; language?: string } {
  const data = (typeof input === "string" ? JSON.parse(input) : input) as {
    transcription?: WhisperSegment[];
    result?: { language?: string };
  };
  const segments = data.transcription ?? [];
  const cues: Cue[] = [];
  const words: CaptionWord[] = [];
  for (const segment of segments) {
    const startMs = Math.round(segment.offsets?.from ?? 0);
    const endMs = Math.round(segment.offsets?.to ?? startMs);
    const text = (segment.text ?? "").trim();
    if (!text || endMs <= startMs) continue;
    const segWords: CaptionWord[] = [];
    let tokenTimingUsable = true;
    for (const token of segment.tokens ?? []) {
      const raw = token.text ?? "";
      if (!raw || /^\s*\[_.*\]\s*$/.test(raw)) continue;
      // One untimed token invalidates token timing for the whole segment:
      // dropping just that token would silently lose a word.
      if (!Number.isFinite(token.offsets?.from) || !Number.isFinite(token.offsets?.to)
        || (token.offsets?.to ?? 0) <= (token.offsets?.from ?? 0)) {
        tokenTimingUsable = false;
        break;
      }
      const from = Math.round(token.offsets?.from as number);
      const to = Math.round(token.offsets?.to as number);
      if (/^\s/.test(raw) || segWords.length === 0) {
        segWords.push({ text: raw.trim(), startMs: from, endMs: Math.max(to, from) });
      } else {
        const last = segWords[segWords.length - 1];
        last.text += raw.trim();
        last.endMs = Math.max(last.endMs, to);
      }
    }
    const usable = tokenTimingUsable
      ? segWords.filter((w) => w.text && w.endMs > w.startMs)
      : [];
    const finalWords = usable.length && usable.length === segWords.length
      ? usable
      : interpolateWords(text, startMs, endMs);
    cues.push({ startMs, endMs, text, words: finalWords });
    words.push(...finalWords);
  }
  return {
    text: cues.map((c) => c.text).join(" "),
    cues, words,
    ...(data.result?.language ? { language: data.result.language } : {}),
  };
}

export function createWhisperAdapter(options: WhisperAdapterOptions = {}): WhisperAdapter {
  const env = options.env ?? process.env;
  const exists = options.existsFn ?? defaultExists;
  const spawnFn = options.spawnFn ?? defaultSpawn;

  async function findBinary(): Promise<string | undefined> {
    const explicit = options.binaryPath ?? env.WHISPER_CLI ?? env.WHISPER_CPP_BIN;
    if (explicit) return (await exists(explicit)) ? explicit : undefined;
    const dirs = [
      ...(options.searchDirs ?? []),
      ...(env.PATH ? env.PATH.split(delimiter).filter(Boolean) : []),
    ];
    const suffixes = (options.platform ?? process.platform) === "win32"
      ? ["", ".exe", ".cmd", ".bat"]
      : [""];
    for (const dir of dirs) {
      for (const name of BINARY_NAMES) {
        for (const suffix of suffixes) {
          const candidate = join(dir, name + suffix);
          if (await exists(candidate)) return candidate;
        }
      }
    }
    return undefined;
  }

  async function findModel(): Promise<string | undefined> {
    const explicit = options.modelPath ?? env.WHISPER_MODEL;
    const check = options.existsFn ?? fileExists;
    if (explicit) return (await check(explicit)) ? explicit : undefined;
    const dirs = [
      ...(options.modelSearchDirs ?? []),
      ...(env.HOME ? [join(env.HOME, ".cache", "whisper"), join(env.HOME, "models")] : []),
      join(process.cwd(), "models"),
    ];
    for (const dir of dirs) {
      for (const name of MODEL_NAMES) {
        const candidate = join(dir, name);
        if (await check(candidate)) return candidate;
      }
    }
    return undefined;
  }

  async function detect(): Promise<WhisperDetectResult> {
    const [binaryPath, modelPath] = await Promise.all([findBinary(), findModel()]);
    if (!binaryPath && !modelPath) return { available: false, reason: "whisper.cpp binary (whisper-cli) and ggml model not found; install whisper.cpp or set WHISPER_CLI and WHISPER_MODEL" };
    if (!binaryPath) return { available: false, modelPath, reason: "whisper.cpp binary (whisper-cli) not found on PATH; set WHISPER_CLI" };
    if (!modelPath) return { available: false, binaryPath, reason: "ggml whisper model not found; set WHISPER_MODEL to a ggml-*.bin file" };
    return { available: true, binaryPath, modelPath };
  }

  async function transcribe(audioPath: string, transcribeOptions: WhisperTranscribeOptions = {}): Promise<WhisperTranscribeResult> {
    const found = await detect();
    if (!found.available || !found.binaryPath || !found.modelPath) {
      return { available: false, reason: found.reason ?? "whisper.cpp unavailable", text: "", cues: [], words: [] };
    }
    const dir = await mkdtemp(join(tmpdir(), "10xeditor-whisper-"));
    const outputPrefix = join(dir, "transcript");
    try {
      const args = buildWhisperArgs(found.modelPath, audioPath, outputPrefix, transcribeOptions);
      let result: SpawnResult;
      try {
        result = await spawnFn(found.binaryPath, args);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT") {
          return { available: false, reason: `whisper binary vanished: ${found.binaryPath}`, text: "", cues: [], words: [] };
        }
        throw err;
      }
      if (result.code !== 0) {
        return {
          available: false,
          reason: `whisper-cli exited ${result.code}: ${result.stderr.trim().slice(0, 500)}`,
          text: "", cues: [], words: [],
        };
      }
      const json = options.readOutputFn
        ? await options.readOutputFn(`${outputPrefix}.json`)
        : await readFile(`${outputPrefix}.json`, "utf8");
      return { available: true, ...parseWhisperJson(json) };
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  return { detect, transcribe };
}
