/**
 * ffmpeg adapter for real files: decode any image to raw RGBA, run the pure
 * pipeline, encode back to jpg/png/webp. Arg-array spawn only, never a shell.
 */
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { applyAdjustments, assertImage, type Adjustments, type RgbaImage } from "./image.ts";
import { applyPreset } from "./presets.ts";

export interface FfmpegOptions { ffmpegPath?: string; ffprobePath?: string; /** JPEG quality 2 (best) .. 31. Default 3. */ quality?: number }

function run(cmd: string, args: string[], stdin?: Uint8Array): Promise<{ stdout: Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = []; let stderr = "";
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => { stderr += d.toString(); });
    child.on("error", reject);
    child.on("close", (code) => code === 0
      ? resolve({ stdout: Buffer.concat(out), stderr })
      : reject(new Error(`${cmd} exited ${code}: ${stderr.slice(-500)}`)));
    if (stdin) child.stdin.end(stdin); else child.stdin.end();
  });
}

/**
 * Resolve a caller-supplied path to an absolute local filesystem path.
 * Non-file schemes (http:, pipe:, lavfi:, ...) are refused so ffmpeg can
 * never be talked into network fetches/uploads or device inputs; file://
 * URLs are converted. Absolute paths also neutralise leading-dash option
 * injection.
 */
export function localImagePath(path: string): string {
  if (typeof path !== "string" || path.length === 0) throw new Error("image path must be a non-empty string");
  if (/^file:/i.test(path)) return fileURLToPath(path);
  // A scheme is `name:` before any path separator; allow Windows drives (C:\\).
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(path);
  if (scheme && !/^[a-z]:[\\/]/i.test(path)) {
    throw new Error(`Refusing non-local image path scheme "${scheme[1]}:": ${path}`);
  }
  return resolve(path);
}

/** Probe pixel dimensions with ffprobe (JSON output). */
export async function probeImageSize(path: string, opts: FfmpegOptions = {}): Promise<{ width: number; height: number }> {
  const local = localImagePath(path);
  const { stdout } = await run(opts.ffprobePath ?? "ffprobe", [
    "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "json", local,
  ]);
  const stream = JSON.parse(stdout.toString()).streams?.[0];
  if (!stream?.width || !stream?.height) throw new Error(`Could not probe image size: ${path}`);
  return { width: stream.width, height: stream.height };
}

/** Decode a real image file (jpg/png/webp/…) to an RGBA buffer via ffmpeg rawvideo. */
export async function decodeImageFile(path: string, opts: FfmpegOptions = {}): Promise<RgbaImage> {
  const local = localImagePath(path);
  const { width, height } = await probeImageSize(local, opts);
  const { stdout } = await run(opts.ffmpegPath ?? "ffmpeg", [
    "-v", "error", "-i", local, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "-",
  ]);
  const expected = width * height * 4;
  if (stdout.length < expected) throw new Error(`ffmpeg decoded ${stdout.length} bytes, expected ${expected}`);
  return { width, height, data: new Uint8ClampedArray(stdout.subarray(0, expected)) };
}

/** Encode an RGBA buffer to a file; format from extension (.jpg/.png/.webp). */
export async function encodeImageFile(img: RgbaImage, outputPath: string, opts: FfmpegOptions = {}): Promise<void> {
  assertImage(img);
  const local = localImagePath(outputPath);
  const args = [
    "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgba",
    "-s", `${img.width}x${img.height}`, "-i", "-",
  ];
  if (/\.jpe?g$/i.test(local)) args.push("-q:v", String(opts.quality ?? 3));
  args.push("-frames:v", "1", local);
  await run(opts.ffmpegPath ?? "ffmpeg", args, new Uint8Array(img.data.buffer, img.data.byteOffset, img.data.byteLength));
}

/** Decode -> apply preset/adjustments -> encode. The one-call file pipeline. */
export async function processImageFile(
  inputPath: string, outputPath: string,
  recipe: string | Adjustments,
  opts: FfmpegOptions & { intensity?: number } = {},
): Promise<{ width: number; height: number }> {
  const img = await decodeImageFile(inputPath, opts);
  const graded = typeof recipe === "string"
    ? applyPreset(img, recipe, opts.intensity ?? 1)
    : applyAdjustments(img, recipe);
  await encodeImageFile(graded, outputPath, opts);
  return { width: img.width, height: img.height };
}
