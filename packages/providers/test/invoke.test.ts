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

async function fakeBinary(script: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "tenx-fakebin-"));
  const path = join(dir, "claude");
  await writeFile(path, `#!/bin/sh\n${script}\n`);
  await chmod(path, 0o755);
  return path;
}

function codingTool(binaryPath: string): Provider {
  return {
    id: "claude-code", name: "Claude Code", kind: "coding-tool",
    capabilities: ["director"], available: true, detail: "fake",
    badges: { privacy: "cloud", cost: "subscription", latency: "medium" },
    binaryPath,
  };
}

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
