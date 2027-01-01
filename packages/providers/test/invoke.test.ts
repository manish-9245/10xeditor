import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, chmod, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  codingToolArgv, invokeCapability, invokeProvider, probeLocalModel,
  redactSecrets, scrubEnv, ProviderInvokeError,
  type InvokeFetchFn, type Provider,
} from "../src/index.ts";

async function fakeBinary(script: string, name = "claude"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "tenx-fakebin-"));
  const path = join(dir, name);
  await writeFile(path, `#!/bin/sh\n${script}\n`);
  await chmod(path, 0o755);
  return path;
}

function codingTool(binaryPath: string, id = "claude-code", name = "Claude Code"): Provider {
  return {
    id, name, kind: "coding-tool",
    capabilities: ["director"], available: true, detail: "fake",
    badges: { privacy: "cloud", cost: "subscription", latency: "medium" },
    binaryPath,
  };
}

const opencodeTool = (binaryPath: string) => codingTool(binaryPath, "opencode", "OpenCode");

function apiProvider(id: string): Provider {
  return {
    id, name: `${id} API`, kind: "api-key",
    capabilities: ["director"], available: true, detail: "fake",
    badges: { privacy: "cloud", cost: "metered", latency: "medium" },
  };
}

function localProvider(id: string, endpoint: string, models?: string[]): Provider {
  return {
    id, name: id, kind: "local-model",
    capabilities: ["director"], available: true, detail: "fake",
    badges: { privacy: "local", cost: "free", latency: "low" },
    endpoint, models,
  };
}

const jsonRes = (body: unknown, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
  text: async () => JSON.stringify(body),
});

test("coding tool argv: prompt is one argv element, never shell syntax", () => {
  assert.deepEqual(codingToolArgv("claude-code", "a; rm -rf /"), ["-p", "a; rm -rf /"]);
  assert.deepEqual(codingToolArgv("codex", "hi"), ["exec", "hi"]);
  assert.equal(codingToolArgv("unknown-tool", "hi"), null);
});

test("coding tool invocation runs the binary, scrubs secrets, sandboxes cwd", async () => {
  const bin = await fakeBinary(
    'echo "argv:$1|$2"; echo "cwd:$(pwd)"; echo "key:${ANTHROPIC_API_KEY:-absent}"; echo "home:${HOME:-absent}"',
  );
  const result = await invokeProvider(codingTool(bin), { prompt: "plan; echo pwned" }, {
    env: { PATH: process.env.PATH, HOME: "/home/tester", ANTHROPIC_API_KEY: "sk-secret-value" },
    timeoutMs: 10_000,
  });
  assert.match(result.text, /argv:-p\|plan; echo pwned/);
  assert.match(result.text, /key:absent/, "API keys must not leak into the child env");
  assert.match(result.text, /home:\/home\/tester/);
  const cwd = /cwd:(.+)/.exec(result.text)?.[1] ?? "";
  assert.match(cwd, /10xeditor-brain-/, "runs in a throwaway sandbox, not the repo");
  // Sandbox is removed afterwards.
  await assert.rejects(() => readdir(cwd));
});

test("coding tool: timeout kills, output cap kills, non-zero exit is typed", async () => {
  const hang = await fakeBinary("sleep 30");
  await assert.rejects(
    () => invokeProvider(codingTool(hang), { prompt: "x" }, { timeoutMs: 300 }),
    (e: unknown) => e instanceof ProviderInvokeError && e.code === "timeout",
  );

  const spew = await fakeBinary("while true; do echo 0123456789abcdef; done");
  await assert.rejects(
    () => invokeProvider(codingTool(spew), { prompt: "x" }, { timeoutMs: 10_000, maxOutputBytes: 4096 }),
    (e: unknown) => e instanceof ProviderInvokeError && e.code === "output_too_large",
  );

  const fail = await fakeBinary('echo "not signed in" >&2; exit 3');
  await assert.rejects(
    () => invokeProvider(codingTool(fail), { prompt: "x" }, { timeoutMs: 10_000 }),
    (e: unknown) => e instanceof ProviderInvokeError && e.code === "exit_nonzero" && /not signed in/.test(e.message),
  );

  const silent = await fakeBinary("exit 0");
  await assert.rejects(
    () => invokeProvider(codingTool(silent), { prompt: "x" }, { timeoutMs: 10_000 }),
    (e: unknown) => e instanceof ProviderInvokeError && e.code === "invalid_response",
  );
});

test("opencode argv: run + plan agent by default, model/agent overrides exact", () => {
  assert.deepEqual(codingToolArgv("opencode", "cut it"),
    ["run", "--agent", "plan", "cut it"]);
  assert.deepEqual(
    codingToolArgv("opencode", "cut it", { model: "anthropic/claude-sonnet-4-5" }),
    ["run", "--agent", "plan", "--model", "anthropic/claude-sonnet-4-5", "cut it"]);
  assert.deepEqual(
    codingToolArgv("opencode", "cut it", { model: "openrouter/anthropic/claude-sonnet-4.5", agent: "build" }),
    ["run", "--agent", "build", "--model", "openrouter/anthropic/claude-sonnet-4.5", "cut it"]);
  // Prompt stays one argv element even when it looks like flags.
  assert.deepEqual(codingToolArgv("opencode", "--model evil; rm -rf /"),
    ["run", "--agent", "plan", "--model evil; rm -rf /"]);
});

test("opencode argv: flag-like / malformed model and agent are rejected", () => {
  const invalid = (opts: { model?: string; agent?: string }) =>
    assert.throws(
      () => codingToolArgv("opencode", "x", opts),
      (e: unknown) => e instanceof ProviderInvokeError && e.code === "invalid_request",
      JSON.stringify(opts),
    );
  invalid({ model: "--help" });
  invalid({ model: "-m" });
  invalid({ model: "no-slash-model" });
  invalid({ model: "provider/--flag" });
  invalid({ model: "provider/model; rm -rf /" });
  invalid({ model: "../etc/passwd" });
  invalid({ model: "provider/model name" });
  invalid({ agent: "--agent" });
  invalid({ agent: "-plan" });
  invalid({ agent: "plan build" });
  invalid({ agent: "a/b" });
});

test("opencode invocation: env model/agent, request model wins, result model set", async () => {
  const bin = await fakeBinary('echo "argv:$*"', "opencode");
  const env = {
    PATH: process.env.PATH, HOME: "/home/tester",
    TENX_OPENCODE_MODEL: "openai/gpt-5.1-codex",
    TENX_OPENCODE_AGENT: "build",
  };
  const fromEnv = await invokeProvider(opencodeTool(bin), { prompt: "plan the cut" },
    { env, timeoutMs: 10_000 });
  assert.equal(fromEnv.text,
    "argv:run --agent build --model openai/gpt-5.1-codex plan the cut");
  assert.equal(fromEnv.model, "openai/gpt-5.1-codex");
  assert.equal(fromEnv.providerId, "opencode");

  const fromReq = await invokeProvider(opencodeTool(bin),
    { prompt: "plan the cut", model: "anthropic/claude-sonnet-4-5" },
    { env, timeoutMs: 10_000 });
  assert.match(fromReq.text, /--model anthropic\/claude-sonnet-4-5/);
  assert.equal(fromReq.model, "anthropic/claude-sonnet-4-5");

  // No model anywhere: no --model flag (OpenCode config decides), plan agent.
  const bare = await invokeProvider(opencodeTool(bin), { prompt: "hi" },
    { env: { PATH: process.env.PATH, HOME: "/home/tester" }, timeoutMs: 10_000 });
  assert.equal(bare.text, "argv:run --agent plan hi");
  assert.equal(bare.model, undefined);
});

test("opencode invocation: invalid model/agent rejected before spawning", async () => {
  const bin = await fakeBinary('echo "should not run"', "opencode");
  await assert.rejects(
    () => invokeProvider(opencodeTool(bin), { prompt: "x", model: "--dangerously-skip-permissions" },
      { env: { PATH: process.env.PATH }, timeoutMs: 10_000 }),
    (e: unknown) => e instanceof ProviderInvokeError && e.code === "invalid_request",
  );
  await assert.rejects(
    () => invokeProvider(opencodeTool(bin), { prompt: "x" },
      { env: { PATH: process.env.PATH, TENX_OPENCODE_AGENT: "--format" }, timeoutMs: 10_000 }),
    (e: unknown) => e instanceof ProviderInvokeError && e.code === "invalid_request",
  );
});

test("opencode invocation: OPENCODE_ config passes, secrets never do", async () => {
  const bin = await fakeBinary(
    'echo "config:${OPENCODE_CONFIG:-absent}"; echo "ockey:${OPENCODE_API_KEY:-absent}"; ' +
    'echo "antkey:${ANTHROPIC_API_KEY:-absent}"; echo "tenx:${TENX_OPENCODE_MODEL:-absent}"',
    "opencode",
  );
  const result = await invokeProvider(opencodeTool(bin), { prompt: "hi" }, {
    env: {
      PATH: process.env.PATH, HOME: "/home/tester",
      OPENCODE_CONFIG: "/home/tester/opencode.json",
      OPENCODE_API_KEY: "sk-opencode-secret",
      ANTHROPIC_API_KEY: "sk-secret-value",
      TENX_OPENCODE_MODEL: "anthropic/claude-sonnet-4-5",
    },
    timeoutMs: 10_000,
  });
  assert.match(result.text, /config:\/home\/tester\/opencode\.json/);
  assert.match(result.text, /ockey:absent/, "secret-looking OPENCODE_ keys must be scrubbed");
  assert.match(result.text, /antkey:absent/);
  assert.match(result.text, /tenx:absent/, "TENX_ overrides configure argv, not the child env");
});

test("opencode invocation: timeout and output cap inherited", async () => {
  const hang = await fakeBinary("sleep 30", "opencode");
  await assert.rejects(
    () => invokeProvider(opencodeTool(hang), { prompt: "x" }, { timeoutMs: 300 }),
    (e: unknown) => e instanceof ProviderInvokeError && e.code === "timeout",
  );
  const spew = await fakeBinary("while true; do echo 0123456789abcdef; done", "opencode");
  await assert.rejects(
    () => invokeProvider(opencodeTool(spew), { prompt: "x" }, { timeoutMs: 10_000, maxOutputBytes: 4096 }),
    (e: unknown) => e instanceof ProviderInvokeError && e.code === "output_too_large",
  );
});

test("scrubEnv allowlists basics and drops secret-looking keys", () => {
  const env = scrubEnv({
    PATH: "/bin", HOME: "/h", CLAUDE_CONFIG_DIR: "/c",
    OPENAI_API_KEY: "x", MY_TOKEN: "y", AWS_SECRET_ACCESS_KEY: "z",
    RANDOM_VAR: "nope",
  });
  assert.deepEqual(env, { PATH: "/bin", HOME: "/h", CLAUDE_CONFIG_DIR: "/c" });
});

test("api-key invocation: anthropic/openai/google shapes, key only in header", async () => {
  const seen: { url: string; headers: Record<string, string>; body: any }[] = [];
  const fetchFn: InvokeFetchFn = async (url, init) => {
    seen.push({ url, headers: init.headers ?? {}, body: JSON.parse(init.body ?? "{}") });
    if (url.includes("anthropic")) {
      return jsonRes({ content: [{ type: "text", text: "anthropic says hi" }], model: "m1",
        usage: { input_tokens: 3, output_tokens: 4 } });
    }
    if (url.includes("openai")) {
      return jsonRes({ choices: [{ message: { content: "openai says hi" } }], model: "m2" });
    }
    return jsonRes({ candidates: [{ content: { parts: [{ text: "google says hi" }] } }] });
  };
  const env = { ANTHROPIC_API_KEY: "sk-ant-test", OPENAI_API_KEY: "sk-oai-test", GEMINI_API_KEY: "g-test" };

  const a = await invokeProvider(apiProvider("anthropic"), { prompt: "hi", system: "be brief" }, { env, fetchFn });
  assert.equal(a.text, "anthropic says hi");
  assert.equal(seen[0].headers["x-api-key"], "sk-ant-test");
  assert.equal(seen[0].body.system, "be brief");
  assert.ok(!JSON.stringify(seen[0].body).includes("sk-ant-test"));

  const o = await invokeProvider(apiProvider("openai"), { prompt: "hi" }, { env, fetchFn });
  assert.equal(o.text, "openai says hi");
  assert.equal(seen[1].headers.authorization, "Bearer sk-oai-test");

  const g = await invokeProvider(apiProvider("google"), { prompt: "hi" }, { env, fetchFn });
  assert.equal(g.text, "google says hi");
  assert.equal(seen[2].headers["x-goog-api-key"], "g-test");
  assert.ok(!seen[2].url.includes("g-test"), "key must not ride in the URL");
});

test("api-key invocation: missing key, unsupported vendor, redacted HTTP errors", async () => {
  await assert.rejects(
    () => invokeProvider(apiProvider("anthropic"), { prompt: "hi" }, { env: {} }),
    (e: unknown) => e instanceof ProviderInvokeError && e.code === "missing_key" && /no key required|skip the key/.test(e.message),
  );
  await assert.rejects(
    () => invokeProvider(apiProvider("elevenlabs"), { prompt: "hi" }, { env: { ELEVENLABS_API_KEY: "x" } }),
    (e: unknown) => e instanceof ProviderInvokeError && e.code === "unsupported",
  );
  const secret = "sk-live-verysecret";
  const fetchFn: InvokeFetchFn = async () => jsonRes({ error: `bad key ${secret} Bearer ${secret}` }, 401);
  await assert.rejects(
    () => invokeProvider(apiProvider("openai"), { prompt: "hi" }, { env: { OPENAI_API_KEY: secret }, fetchFn }),
    (e: unknown) => e instanceof ProviderInvokeError && e.code === "http_error"
      && !e.message.includes(secret) && e.message.includes("[redacted]"),
  );
});

test("local model: ollama chat, openai-compat chat, probe-then-invoke", async () => {
  const calls: string[] = [];
  const fetchFn: InvokeFetchFn = async (url, init) => {
    calls.push(url);
    if (url.endsWith("/api/tags")) return jsonRes({ models: [{ name: "llama3.1" }] });
    if (url.endsWith("/api/chat")) {
      const body = JSON.parse(init.body ?? "{}");
      assert.equal(body.model, "llama3.1");
      assert.equal(body.stream, false);
      return jsonRes({ message: { content: "ollama hi" }, prompt_eval_count: 5, eval_count: 2 });
    }
    if (url.endsWith("/v1/chat/completions")) {
      return jsonRes({ choices: [{ message: { content: "lm studio hi" } }] });
    }
    throw new Error(`unexpected ${url}`);
  };
  // No model known up front -> probe /api/tags first, then chat.
  const ollama = await invokeProvider(
    localProvider("ollama", "http://127.0.0.1:11434"), { prompt: "hi" }, { fetchFn },
  );
  assert.equal(ollama.text, "ollama hi");
  assert.equal(ollama.model, "llama3.1");
  assert.deepEqual(calls, ["http://127.0.0.1:11434/api/tags", "http://127.0.0.1:11434/api/chat"]);

  const lm = await invokeProvider(
    localProvider("lm-studio", "http://127.0.0.1:1234", ["local-model"]), { prompt: "hi" }, { fetchFn },
  );
  assert.equal(lm.text, "lm studio hi");

  assert.deepEqual(
    await probeLocalModel(localProvider("ollama", "http://127.0.0.1:11434"), { fetchFn }),
    ["llama3.1"],
  );
});

test("local model: remote endpoint refused, empty model list is honest", async () => {
  let fetched = false;
  const fetchFn: InvokeFetchFn = async () => { fetched = true; return jsonRes({}); };
  await assert.rejects(
    () => invokeProvider(localProvider("ollama", "https://models.example.com", ["m"]), { prompt: "hi" }, { fetchFn }),
    (e: unknown) => e instanceof ProviderInvokeError && e.code === "not_loopback",
  );
  assert.equal(fetched, false, "prompt must never be sent to a remote 'local' endpoint");

  const emptyFetch: InvokeFetchFn = async () => jsonRes({ models: [] });
  await assert.rejects(
    () => invokeProvider(localProvider("ollama", "http://127.0.0.1:11434"), { prompt: "hi" }, { fetchFn: emptyFetch }),
    (e: unknown) => e instanceof ProviderInvokeError && e.code === "no_model",
  );
});

test("invokeCapability routes privacy-first; fallback walks the list", async () => {
  const bin = await fakeBinary('echo "from coding tool"');
  const providers = [codingTool(bin), localProvider("ollama", "http://127.0.0.1:11434", ["llama3.1"])];
  const downFetch: InvokeFetchFn = async () => { throw new Error("ECONNREFUSED"); };

  // Local ranks first and fails; without fallback that error surfaces.
  await assert.rejects(
    () => invokeCapability(providers, "director", { prompt: "hi" }, { fetchFn: downFetch, timeoutMs: 5_000 }),
    /ECONNREFUSED|request failed/,
  );
  const result = await invokeCapability(
    providers, "director", { prompt: "hi" },
    { fetchFn: downFetch, timeoutMs: 5_000, fallback: true },
  );
  assert.equal(result.text, "from coding tool");
  assert.deepEqual(result.attempted, ["ollama", "claude-code"]);

  await assert.rejects(
    () => invokeCapability([], "director", { prompt: "hi" }),
    (e: unknown) => e instanceof ProviderInvokeError && e.code === "no_provider",
  );
});

test("redactSecrets strips keys and bearer tokens", () => {
  assert.equal(redactSecrets("key=abc12345 Bearer abc12345", ["abc12345"]), "key=[redacted] Bearer [redacted]");
  assert.ok(!redactSecrets("oops sk-1234567890abcdef").includes("sk-1234"));
});
