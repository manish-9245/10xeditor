/**
 * Shared helpers for the integration suite (tests/integration/*.test.ts).
 *
 * Design rules:
 *  - Hermetic: every test gets its own temp dir, its own daemon on an
 *    ephemeral 127.0.0.1 port, fake providers (no real detection, no
 *    network, no API keys) and media generated locally with ffmpeg lavfi.
 *  - Deterministic: fixed lavfi sources (testsrc2 / sine / gradients) at
 *    320x180 for a few seconds, plus a seeded RNG for any random-looking
 *    test data. Nothing here depends on wall-clock dates or the network.
 *  - Debuggable: assertions go through a Recorder. On failure it writes
 *    request/response JSON, logs and reproduction instructions to
 *    test-out/<test-name>/ (override root with TENX_TEST_OUT) and throws
 *    an error that points at those artefacts.
 *
 * Erasable TypeScript only — runs directly under Node's type stripping.
 */
import { execFile } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createDaemon } from "../../apps/daemon/src/server.ts";
import type { Provider } from "../../packages/providers/src/index.ts";

const execFileAsync = promisify(execFile);

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const ARTEFACT_ROOT = process.env.TENX_TEST_OUT
  ? resolve(process.env.TENX_TEST_OUT)
  : join(REPO_ROOT, "test-out");

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export function slugify(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return slug.slice(0, 80) || "unnamed-test";
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** JSON.stringify that never throws and caps runaway payloads. */
export function safeJson(value: unknown, maxChars = 200_000): string {
  let text: string;
  try {
    text = JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    text = String(value);
  }
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n… [truncated ${text.length - maxChars} chars]` : text;
}

// ---------------------------------------------------------------------------
// Seeded RNG (mulberry32) — same seed, same sequence, every run.
// ---------------------------------------------------------------------------

export interface Rng {
  /** Next float in [0, 1). */
  next(): number;
  /** Integer in [min, max] inclusive. */
  int(min: number, max: number): number;
  pick<T>(items: readonly T[]): T;
  shuffle<T>(items: readonly T[]): T[];
  bytes(length: number): Buffer;
  hex(length: number): string;
}

export function seededRng(seed: number | string): Rng {
  let state: number;
  if (typeof seed === "string") {
    // FNV-1a hash so tests can seed with their own name.
    state = 0x811c9dc5;
    for (let i = 0; i < seed.length; i++) {
      state ^= seed.charCodeAt(i);
      state = Math.imul(state, 0x01000193);
    }
    state >>>= 0;
  } else {
    state = seed >>> 0;
  }
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const rng: Rng = {
    next,
    int: (min, max) => min + Math.floor(next() * (max - min + 1)),
    pick: (items) => {
      if (items.length === 0) throw new Error("seededRng.pick: empty array");
      return items[Math.floor(next() * items.length)];
    },
    shuffle: (items) => {
      const copy = [...items];
      for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(next() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
      }
      return copy;
    },
    bytes: (length) => Buffer.from(Array.from({ length }, () => Math.floor(next() * 256))),
    hex: (length) => Array.from({ length }, () => "0123456789abcdef"[Math.floor(next() * 16)]).join(""),
  };
  return rng;
}

// ---------------------------------------------------------------------------
// Recorder: rich assertions + failure artefacts in test-out/<test-name>/
// ---------------------------------------------------------------------------

export interface RecorderOptions {
  /** Test file path (or import.meta.url) for the reproduction command. */
  file?: string;
  artefactRoot?: string;
}

export class Recorder {
  readonly testName: string;
  readonly slug: string;
  readonly artefactDir: string;
  readonly logs: string[] = [];
  readonly exchanges: unknown[] = [];
  readonly context: Record<string, unknown> = {};
  private readonly file?: string;

  constructor(testName: string, opts: RecorderOptions = {}) {
    this.testName = testName;
    this.slug = slugify(testName);
    this.artefactDir = join(opts.artefactRoot ?? ARTEFACT_ROOT, this.slug);
    this.file = opts.file ? fileURLToPathSafe(opts.file) : undefined;
  }

  log(message: string): void {
    this.logs.push(`[${new Date().toISOString()}] ${message}`);
  }

  step(message: string): void {
    this.log(`STEP ${message}`);
  }

  record(label: string, data: unknown): void {
    this.exchanges.push({ label, at: new Date().toISOString(), data });
  }

  setContext(key: string, value: unknown): void {
    this.context[key] = value;
  }

  reproCommand(): string {
    const file = this.file
      ? this.file.startsWith(REPO_ROOT)
        ? this.file.slice(REPO_ROOT.length + 1)
        : this.file
      : "tests/integration/<file>.test.ts";
    const pattern = this.testName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return `node --test --test-name-pattern=${JSON.stringify(pattern)} ${file}`;
  }

  /** Persist artefacts for a failure; returns the artefact directory. */
  writeArtefacts(reason: string, extra?: unknown): string {
    mkdirSync(this.artefactDir, { recursive: true });
    writeFileSync(join(this.artefactDir, "failure.json"), safeJson({
      test: this.testName,
      reason,
      at: new Date().toISOString(),
      repro: this.reproCommand(),
      context: this.context,
      extra: extra ?? null,
      exchangeCount: this.exchanges.length,
    }) + "\n");
    writeFileSync(join(this.artefactDir, "exchanges.json"), safeJson(this.exchanges) + "\n");
    writeFileSync(join(this.artefactDir, "logs.txt"), this.logs.join("\n") + "\n");
    writeFileSync(join(this.artefactDir, "reproduction.md"), [
      `# Failure: ${this.testName}`,
      "",
      `Reason: ${reason}`,
      "",
      "## Reproduce",
      "",
      "```sh",
      `cd ${REPO_ROOT}`,
      this.reproCommand(),
      "```",
      "",
      "## Artefacts",
      "",
      "- `failure.json` — reason, context and reproduction command",
      "- `exchanges.json` — every recorded request/response (or payload) in order",
      "- `logs.txt` — step log for the test",
      "",
    ].join("\n"));
    return this.artefactDir;
  }

  /** Save artefacts and throw with reproduction info. Never returns. */
  fail(message: string, extra?: unknown): never {
    this.log(`FAIL ${message}`);
    let dir: string;
    try {
      dir = this.writeArtefacts(message, extra);
    } catch (e) {
      dir = `${this.artefactDir} (artefact write failed: ${e instanceof Error ? e.message : String(e)})`;
    }
    const detail = extra === undefined ? "" : `\nContext: ${safeJson(extra, 4_000)}`;
    throw new Error(
      `${message}\nArtefacts: ${dir}\nReproduce: ${this.reproCommand()}${detail}`,
    );
  }

  // Note: no `asserts condition` — assertion signatures on inferred
  // receivers trip TS2775 at every call site.
  assert(condition: unknown, message: string, extra?: unknown): void {
    if (!condition) this.fail(message, extra);
  }

  assertEqual<T>(actual: T, expected: T, message: string): void {
    if (!Object.is(actual, expected)) {
      this.fail(`${message} — expected ${safeJson(expected, 500)}, got ${safeJson(actual, 500)}`,
        { actual, expected });
    }
  }

  assertDeepEqual(actual: unknown, expected: unknown, message: string): void {
    if (safeJson(actual) !== safeJson(expected)) {
      this.fail(`${message} — deep equality failed`, { actual, expected });
    }
  }

  assertIncludes(haystack: string, needle: string, message: string): void {
    if (!haystack.includes(needle)) {
      this.fail(`${message} — ${JSON.stringify(needle)} not found in ${JSON.stringify(haystack.slice(0, 500))}`,
        { haystack: haystack.slice(0, 2_000), needle });
    }
  }
}

function fileURLToPathSafe(file: string): string {
  return file.startsWith("file://") ? fileURLToPath(file) : file;
}

/** Recorder bound to a node:test context (`t.name`) and the calling file. */
export function recorderFor(t: { name: string }, fileUrl: string): Recorder {
  return new Recorder(t.name, { file: fileUrl });
}

/**
 * Run `fn`; on any unexpected throw, save artefacts (unless the error
 * already came from Recorder.fail) and rethrow with reproduction info.
 */
export async function guard<T>(rec: Recorder, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (message.includes("Artefacts:") && message.includes("Reproduce:")) throw e;
    rec.log(`FAIL (uncaught) ${message}`);
    let dir = rec.artefactDir;
    try {
      dir = rec.writeArtefacts(message, { stack: e instanceof Error ? e.stack : undefined });
    } catch { /* keep original error */ }
    throw new Error(`${message}\nArtefacts: ${dir}\nReproduce: ${rec.reproCommand()}`,
      { cause: e });
  }
}

// --- Typed shape assertions (consumer-contract style) ----------------------

export function expectRecord(rec: Recorder, value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) rec.fail(`${path}: expected an object, got ${describe(value)}`, { [path]: value });
  return value as Record<string, unknown>;
}

export function expectArray(rec: Recorder, value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) rec.fail(`${path}: expected an array, got ${describe(value)}`, { [path]: value });
  return value as unknown[];
}

export function expectString(rec: Recorder, value: unknown, path: string): string {
  if (typeof value !== "string") rec.fail(`${path}: expected a string, got ${describe(value)}`, { [path]: value });
  return value as string;
}

export function expectNonEmptyString(rec: Recorder, value: unknown, path: string): string {
  const s = expectString(rec, value, path);
  if (!s) rec.fail(`${path}: expected a non-empty string`, { [path]: value });
  return s;
}

export function expectNumber(rec: Recorder, value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    rec.fail(`${path}: expected a finite number, got ${describe(value)}`, { [path]: value });
  }
  return value as number;
}

export function expectBoolean(rec: Recorder, value: unknown, path: string): boolean {
  if (typeof value !== "boolean") rec.fail(`${path}: expected a boolean, got ${describe(value)}`, { [path]: value });
  return value as boolean;
}

export function expectOneOf<T extends string>(
  rec: Recorder, value: unknown, allowed: readonly T[], path: string,
): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    rec.fail(`${path}: expected one of ${allowed.join(" | ")}, got ${describe(value)}`, { [path]: value });
  }
  return value as T;
}

function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return `array(${value.length})`;
  return typeof value;
}

// ---------------------------------------------------------------------------
// Temp dirs
// ---------------------------------------------------------------------------

interface AfterHook { after(fn: () => Promise<void> | void): void }

/**
 * Hermetic temp dir under os.tmpdir(). Pass a node:test context to have it
 * removed automatically after the test; otherwise remove it yourself.
 */
export async function makeTempDir(label = "tenx-integration", t?: AfterHook): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `${slugify(label)}-`));
  if (t) t.after(async () => { await removeDir(dir); });
  // Canonicalise: on macOS tmpdir() is /var/..., a symlink to /private/var/...,
  // and the daemon deliberately answers with real paths (confinement checks
  // resolve symlinks). Returning the real path keeps exact path assertions
  // honest on every platform instead of comparing two spellings of one dir.
  return realpathSync(dir);
}

export async function removeDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Deterministic ffmpeg lavfi media (small + fast: 320x180, a few seconds)
// ---------------------------------------------------------------------------

async function runFfmpeg(args: string[], what: string): Promise<void> {
  try {
    await execFileAsync("ffmpeg", args, { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 });
  } catch (e) {
    const err = e as { stderr?: string; message?: string };
    throw new Error(`${what} failed (is ffmpeg on PATH?): ${(err.stderr ?? err.message ?? String(e)).slice(-1_500)}`);
  }
}

export interface GeneratedVideo {
  path: string;
  width: number;
  height: number;
  fps: number;
  durationMs: number;
}

/**
 * Talking-head-like clip: testsrc2 picture + sine tone, H.264/AAC MP4.
 * Same options -> same content on every run (fixed lavfi sources).
 */
export async function generateVideo(
  dir: string,
  opts: {
    name?: string; width?: number; height?: number; fps?: number;
    durationSec?: number; toneHz?: number; silent?: boolean;
  } = {},
): Promise<GeneratedVideo> {
  const width = opts.width ?? 320;
  const height = opts.height ?? 180;
  const fps = opts.fps ?? 30;
  const durationSec = opts.durationSec ?? 3;
  const path = join(dir, opts.name ?? "source.mp4");
  await mkdir(dirname(path), { recursive: true });
  const args = [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", `testsrc2=size=${width}x${height}:rate=${fps}:duration=${durationSec}`,
  ];
  if (!opts.silent) {
    args.push("-f", "lavfi", "-i", `sine=frequency=${opts.toneHz ?? 220}:duration=${durationSec}`, "-shortest");
  }
  args.push(
    "-map_metadata", "-1",
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "28",
    "-pix_fmt", "yuv420p", "-r", String(fps),
  );
  if (!opts.silent) args.push("-c:a", "aac", "-b:a", "64k");
  args.push(path);
  await runFfmpeg(args, `generateVideo(${path})`);
  return { path, width, height, fps, durationMs: Math.round(durationSec * 1000) };
}

/** Reference still: two-colour gradient PNG (deterministic first frame). */
export async function generateImage(
  dir: string,
  opts: { name?: string; width?: number; height?: number; from?: string; to?: string } = {},
): Promise<string> {
  const width = opts.width ?? 160;
  const height = opts.height ?? 90;
  const path = join(dir, opts.name ?? "reference.png");
  await mkdir(dirname(path), { recursive: true });
  await runFfmpeg([
    "-y", "-v", "error",
    "-f", "lavfi",
    "-i", `gradients=s=${width}x${height}:c0=0x${opts.from ?? "0a2a4a"}:c1=0x${opts.to ?? "ff8c42"}:nb_colors=2:speed=0.01:d=1`,
    "-frames:v", "1", "-map_metadata", "-1", path,
  ], `generateImage(${path})`);
  return path;
}

/** Sine-tone WAV (mono 44.1 kHz PCM). */
export async function generateAudio(
  dir: string,
  opts: { name?: string; durationSec?: number; toneHz?: number } = {},
): Promise<string> {
  const path = join(dir, opts.name ?? "tone.wav");
  await mkdir(dirname(path), { recursive: true });
  await runFfmpeg([
    "-y", "-v", "error",
    "-f", "lavfi", "-i", `sine=frequency=${opts.toneHz ?? 440}:duration=${opts.durationSec ?? 2}`,
    "-map_metadata", "-1", "-c:a", "pcm_s16le", "-ar", "44100", "-ac", "1", path,
  ], `generateAudio(${path})`);
  return path;
}

// --- ffprobe ----------------------------------------------------------------

export interface FfprobeStream {
  index: number;
  codec_name?: string;
  codec_type?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  sample_rate?: string;
  channels?: number;
  duration?: string;
  [key: string]: unknown;
}

export interface FfprobeResult {
  streams: FfprobeStream[];
  format: { format_name?: string; duration?: string; size?: string; [key: string]: unknown };
  durationMs: number;
}

export async function ffprobe(path: string): Promise<FfprobeResult> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync("ffprobe", [
      "-v", "error", "-print_format", "json", "-show_format", "-show_streams", path,
    ], { timeout: 15_000, maxBuffer: 4 * 1024 * 1024 }));
  } catch (e) {
    const err = e as { stderr?: string; message?: string };
    throw new Error(`ffprobe(${path}) failed: ${(err.stderr ?? err.message ?? String(e)).slice(-1_000)}`);
  }
  const parsed = JSON.parse(stdout) as { streams?: FfprobeStream[]; format?: FfprobeResult["format"] };
  const format = parsed.format ?? {};
  return {
    streams: parsed.streams ?? [],
    format,
    durationMs: Math.round(Number(format.duration ?? 0) * 1000),
  };
}

export function streamOf(probe: FfprobeResult, codecType: "video" | "audio"): FfprobeStream | undefined {
  return probe.streams.find((s) => s.codec_type === codecType);
}

export async function assertFile(
  rec: Recorder, path: string, opts: { minBytes?: number; what?: string } = {},
): Promise<number> {
  let size: number;
  try {
    size = (await stat(path)).size;
  } catch {
    rec.fail(`${opts.what ?? "file"} does not exist: ${path}`, { path });
  }
  const min = opts.minBytes ?? 1;
  rec.assert(size! >= min, `${opts.what ?? "file"} too small: ${path} is ${size!} bytes (< ${min})`,
    { path, size: size! });
  return size!;
}

// ---------------------------------------------------------------------------
// Daemon lifecycle + typed-ish HTTP client
// ---------------------------------------------------------------------------

/** Deterministic fake providers: no detection, no network, no secrets. */
export function fakeProviders(): Provider[] {
  return [
    {
      id: "ollama", name: "Ollama", kind: "local-model",
      capabilities: ["director", "vision"], available: true,
      detail: "fake local model (integration tests)",
      badges: { privacy: "local", cost: "free", latency: "low" },
      endpoint: "http://127.0.0.1:11434", models: ["llama3.1"],
    },
    {
      id: "claude-code", name: "Claude Code", kind: "coding-tool",
      capabilities: ["director"], available: true,
      detail: "fake coding tool (integration tests)",
      badges: { privacy: "cloud", cost: "subscription", latency: "low" },
      binaryPath: "/usr/local/bin/claude",
    },
    {
      id: "whisper-local", name: "Whisper (local)", kind: "local-model",
      capabilities: ["asr"], available: true,
      detail: "fake local ASR (integration tests)",
      badges: { privacy: "local", cost: "free", latency: "medium" },
      models: ["base"],
    },
    {
      id: "openai", name: "OpenAI", kind: "api-key",
      capabilities: ["director", "vision", "tts", "image"], available: false,
      detail: "set OPENAI_API_KEY to enable",
      badges: { privacy: "cloud", cost: "metered", latency: "medium" },
      envVar: "OPENAI_API_KEY",
    },
  ];
}

export interface HttpResponse<T = Record<string, unknown>> {
  status: number;
  headers: Headers;
  /** Parsed JSON body (null when the body was empty / not JSON). */
  body: T;
  text: string;
  request: { method: string; path: string; body?: unknown };
  durationMs: number;
}

export interface RequestOptions {
  method?: string;
  /** Object -> JSON body; string -> sent verbatim (for bad-JSON tests). */
  body?: unknown;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

export class DaemonClient {
  readonly base: string;
  private readonly token?: string;
  private readonly recorder?: Recorder;
  private readonly timeoutMs: number;

  constructor(base: string, opts: { token?: string; recorder?: Recorder; timeoutMs?: number } = {}) {
    this.base = base;
    this.token = opts.token;
    this.recorder = opts.recorder;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
  }

  async request<T = Record<string, unknown>>(
    path: string, opts: RequestOptions = {},
  ): Promise<HttpResponse<T>> {
    const method = opts.method ?? "GET";
    const started = Date.now();
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    let payload: string | undefined;
    if (opts.body !== undefined) {
      payload = typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body);
      if (!("content-type" in headers)) headers["content-type"] = "application/json";
    }
    if (this.token && !("authorization" in headers)) {
      headers.authorization = `Bearer ${this.token}`;
    }
    let res: Response;
    try {
      res = await fetch(`${this.base}${path}`, {
        method, headers, body: payload,
        signal: AbortSignal.timeout(opts.timeoutMs ?? this.timeoutMs),
      });
    } catch (e) {
      const message = `${method} ${path} failed before a response: ${e instanceof Error ? e.message : String(e)}`;
      if (this.recorder) this.recorder.fail(message, { method, path, body: opts.body });
      throw new Error(message);
    }
    const text = await res.text();
    let body: unknown = null;
    if (text) {
      try { body = JSON.parse(text) as unknown; } catch { body = null; }
    }
    const response: HttpResponse<T> = {
      status: res.status,
      headers: res.headers,
      body: body as T,
      text,
      request: { method, path, body: opts.body },
      durationMs: Date.now() - started,
    };
    this.recorder?.record(`${method} ${path} -> ${res.status}`, {
      request: { method, path, body: opts.body ?? null },
      response: { status: res.status, body, durationMs: response.durationMs },
    });
    return response;
  }

  get<T = Record<string, unknown>>(path: string, opts: RequestOptions = {}): Promise<HttpResponse<T>> {
    return this.request<T>(path, { ...opts, method: "GET" });
  }

  post<T = Record<string, unknown>>(
    path: string, body: unknown, opts: RequestOptions = {},
  ): Promise<HttpResponse<T>> {
    return this.request<T>(path, { ...opts, method: "POST", body });
  }

  /** Assert an exact status (or one of several), with artefacts on failure. */
  expectStatus<T>(res: HttpResponse<T>, expected: number | number[], what: string): HttpResponse<T> {
    const allowed = Array.isArray(expected) ? expected : [expected];
    if (!allowed.includes(res.status)) {
      const message = `${what}: expected HTTP ${allowed.join("|")}, got ${res.status} ` +
        `for ${res.request.method} ${res.request.path}`;
      if (this.recorder) this.recorder.fail(message, { request: res.request, status: res.status, body: res.body });
      throw new Error(`${message}\nBody: ${safeJson(res.body, 2_000)}`);
    }
    return res;
  }

  /** Assert the daemon error envelope {error:{code,message}} (+ status/code). */
  expectError<T>(
    res: HttpResponse<T>, status: number, what: string, code?: string,
  ): { code: string; message: string } {
    this.expectStatus(res, status, what);
    const fail = (message: string): never => {
      if (this.recorder) this.recorder.fail(message, { request: res.request, status: res.status, body: res.body });
      throw new Error(message);
    };
    if (!isRecord(res.body) || !isRecord((res.body as Record<string, unknown>).error)) {
      fail(`${what}: expected error envelope {error:{code,message}}, got ${safeJson(res.body, 500)}`);
    }
    const error = (res.body as Record<string, unknown>).error as Record<string, unknown>;
    if (typeof error.code !== "string" || !error.code) fail(`${what}: error.code must be a non-empty string`);
    if (typeof error.message !== "string" || !error.message) fail(`${what}: error.message must be a non-empty string`);
    if (code !== undefined && error.code !== code) {
      fail(`${what}: expected error code ${JSON.stringify(code)}, got ${JSON.stringify(error.code)}`);
    }
    return { code: error.code as string, message: error.message as string };
  }
}

export interface TestDaemon {
  base: string;
  port: number;
  server: Server;
  workDir: string;
  jobsDir: string;
  client: DaemonClient;
  /** Client whose exchanges are recorded into `rec` for failure artefacts. */
  clientFor(rec: Recorder): DaemonClient;
  close(): Promise<void>;
}

export interface StartDaemonOptions {
  /** Hermetic working dir (media, outputs, jobs). Created when omitted. */
  workDir?: string;
  token?: string;
  providers?: Provider[];
  /** Engine path confinement; defaults to [workDir]. Pass [] to disable. */
  allowedRoots?: string[];
  jobTickMs?: number;
}

/**
 * Start a real daemon in-process on an ephemeral 127.0.0.1 port with fake
 * providers and path confinement to the test's temp dir. Waits for /health.
 */
export async function startDaemon(opts: StartDaemonOptions = {}): Promise<TestDaemon> {
  const workDir = opts.workDir ?? (await makeTempDir("tenx-daemon"));
  const jobsDir = join(workDir, "jobs");
  await mkdir(jobsDir, { recursive: true });
  const providers = opts.providers ?? fakeProviders();
  const server = createDaemon({
    token: opts.token,
    jobTickMs: opts.jobTickMs ?? 5,
    jobsDir,
    allowedRoots: opts.allowedRoots ?? [workDir],
    listProviders: async () => providers,
  });
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolvePromise);
  });
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  let closed = false;
  const daemon: TestDaemon = {
    base, port, server, workDir, jobsDir,
    client: new DaemonClient(base, { token: opts.token }),
    clientFor: (rec) => new DaemonClient(base, { token: opts.token, recorder: rec }),
    close: async () => {
      if (closed) return;
      closed = true;
      server.closeAllConnections?.();
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
    },
  };
  await pollUntil(
    async () => {
      const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(2_000) });
      return res.status;
    },
    { timeoutMs: 5_000, intervalMs: 25, description: `daemon health at ${base}`, accept: (s) => s === 200 },
  );
  return daemon;
}

// ---------------------------------------------------------------------------
// Polling
// ---------------------------------------------------------------------------

export interface PollOptions<T> {
  timeoutMs?: number;
  intervalMs?: number;
  description?: string;
  accept: (value: T) => boolean;
  recorder?: Recorder;
}

/** Poll `fn` until `accept` passes; on timeout throw with the last value. */
export async function pollUntil<T>(fn: () => Promise<T>, opts: PollOptions<T>): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const intervalMs = opts.intervalMs ?? 50;
  const description = opts.description ?? "condition";
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  let lastError: unknown;
  for (;;) {
    try {
      last = await fn();
      lastError = undefined;
      if (opts.accept(last)) return last;
    } catch (e) {
      lastError = e;
    }
    if (Date.now() >= deadline) break;
    await sleep(Math.min(intervalMs, Math.max(1, deadline - Date.now())));
  }
  const message = `timed out after ${timeoutMs}ms waiting for ${description}` +
    (lastError ? ` (last error: ${lastError instanceof Error ? lastError.message : String(lastError)})` : "");
  if (opts.recorder) opts.recorder.fail(message, { last: last ?? null });
  throw new Error(`${message}\nLast value: ${safeJson(last ?? null, 2_000)}`);
}

export interface JobLike {
  id: string;
  kind: string;
  status: string;
  progress: number;
  result?: unknown;
  error?: { code: string; message: string };
  [key: string]: unknown;
}

const TERMINAL_JOB_STATUSES = new Set(["done", "failed", "cancelled", "interrupted"]);

/**
 * Poll GET /jobs/:id until terminal. Fails (with artefacts) unless the job
 * finished `done` at 100% — a failed render must never look like a pass.
 */
export async function pollJob(
  client: DaemonClient,
  jobId: string,
  opts: { timeoutMs?: number; intervalMs?: number; recorder?: Recorder; what?: string } = {},
): Promise<JobLike> {
  const what = opts.what ?? `job ${jobId}`;
  const progressSeen: number[] = [];
  const job = await pollUntil(
    async () => {
      const res = await client.get<{ job: JobLike }>(`/jobs/${encodeURIComponent(jobId)}`);
      client.expectStatus(res, 200, `poll ${what}`);
      progressSeen.push(res.body.job.progress);
      return res.body.job;
    },
    {
      timeoutMs: opts.timeoutMs ?? 30_000,
      intervalMs: opts.intervalMs ?? 75,
      description: `${what} to reach a terminal state`,
      accept: (j) => TERMINAL_JOB_STATUSES.has(j.status),
      recorder: opts.recorder,
    },
  );
  if (opts.recorder) {
    opts.recorder.record(`${what} progress`, progressSeen);
    const monotonic = progressSeen.every((p, i) => i === 0 || p >= progressSeen[i - 1]);
    opts.recorder.assert(monotonic, `${what}: progress must be monotonic, saw ${progressSeen.join(",")}`,
      { progressSeen });
    opts.recorder.assertEqual(job.status, "done",
      `${what} must finish done (error: ${safeJson(job.error ?? null, 500)})`);
    opts.recorder.assertEqual(job.progress, 100, `${what} must report 100% progress when done`);
  } else if (job.status !== "done") {
    throw new Error(`${what} finished ${job.status}: ${safeJson(job.error ?? null, 500)}`);
  }
  return job;
}
