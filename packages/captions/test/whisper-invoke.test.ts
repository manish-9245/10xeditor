import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildWhisperArgs, createWhisperAdapter } from "../src/index.ts";

/** A fake whisper-cli: parses -of <prefix> and writes <prefix>.json,
 *  exactly like the real binary's -ojf output contract. */
async function fakeWhisper(body: string): Promise<{ bin: string; model: string; audio: string }> {
  const dir = await mkdtemp(join(tmpdir(), "tenx-whisper-"));
  const bin = join(dir, "whisper-cli");
  await writeFile(bin, `#!/bin/sh\n${body}\n`);
  await chmod(bin, 0o755);
  const model = join(dir, "ggml-base.en.bin");
  await writeFile(model, "fake-model");
  const audio = join(dir, "clip.wav");
  await writeFile(audio, "RIFFfake");
  return { bin, model, audio };
}

const WRITE_JSON = `
out=""
prev=""
for a in "$@"; do
  if [ "$prev" = "-of" ]; then out="$a"; fi
  prev="$a"
done
cat > "$out.json" <<'JSON'
{"result":{"language":"en"},"transcription":[{"offsets":{"from":0,"to":1600},"text":" Dex edits this","tokens":[{"text":" Dex","offsets":{"from":0,"to":500}},{"text":" edits","offsets":{"from":500,"to":1100}},{"text":" this","offsets":{"from":1100,"to":1600}}]}]}
JSON
echo "cwd:$(pwd)" >&2
`;

test("whisper: real spawn of a fake binary transcribes in a sandbox cwd", async () => {
  const { bin, model, audio } = await fakeWhisper(WRITE_JSON);
  const adapter = createWhisperAdapter({ binaryPath: bin, modelPath: model, env: {} });
  assert.equal((await adapter.detect()).available, true);
  const result = await adapter.transcribe(audio, { language: "en" });
  assert.equal(result.available, true);
  if (result.available) {
    assert.equal(result.text, "Dex edits this");
    assert.deepEqual(result.words.map((w) => w.text), ["Dex", "edits", "this"]);
    assert.equal(result.cues.length, 1);
    assert.equal(result.language, "en");
  }
});

test("whisper: hung binary times out gracefully, spewing binary hits the cap", async () => {
  const hang = await fakeWhisper("sleep 30");
  const hangAdapter = createWhisperAdapter({ binaryPath: hang.bin, modelPath: hang.model, env: {} });
  const timedOut = await hangAdapter.transcribe(hang.audio, { timeoutMs: 300 });
  assert.equal(timedOut.available, false);
  if (!timedOut.available) assert.match(timedOut.reason, /timed out/);

  const spew = await fakeWhisper("while true; do echo 0123456789abcdef; done");
  const spewAdapter = createWhisperAdapter({ binaryPath: spew.bin, modelPath: spew.model, env: {} });
  const capped = await spewAdapter.transcribe(spew.audio, { timeoutMs: 10_000, maxOutputBytes: 4096 });
  assert.equal(capped.available, false);
  if (!capped.available) assert.match(capped.reason, /cap/);
});

test("whisper: missing audio / missing binary+model degrade, never throw", async () => {
  const { bin, model } = await fakeWhisper(WRITE_JSON);
  const adapter = createWhisperAdapter({ binaryPath: bin, modelPath: model, env: {} });
  const missing = await adapter.transcribe("/nonexistent/nope.wav");
  assert.equal(missing.available, false);
  if (!missing.available) assert.match(missing.reason, /audio file not found/);

  const absent = createWhisperAdapter({ env: { PATH: "/nonexistent" } });
  const detected = await absent.detect();
  assert.equal(detected.available, false);
  const result = await absent.transcribe("/tmp/whatever.wav");
  assert.equal(result.available, false);
});

test("whisper args: language cannot smuggle flags, threads are clamped", () => {
  const evil = buildWhisperArgs("m.bin", "a.wav", "out", { language: "en --output-file /etc/passwd" });
  assert.ok(!evil.includes("-l"), "invalid language is dropped, not passed through");
  assert.ok(!evil.some((a) => a.includes("/etc/passwd")));
  const ok = buildWhisperArgs("m.bin", "a.wav", "out", { language: "hi", threads: 9999 });
  assert.deepEqual(ok.slice(ok.indexOf("-l")), ["-l", "hi", "-t", "64"]);
  const auto = buildWhisperArgs("m.bin", "a.wav", "out", { language: "auto", threads: 0 });
  assert.ok(auto.includes("auto"));
  assert.ok(!auto.includes("-t"));
});
