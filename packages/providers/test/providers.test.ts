import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  detectApiKeyProviders, detectCodingTools, detectLocalModels,
  listProviders, routeCapability, EnvSecretStore, KeychainSecretStore,
  type FetchFn, type Provider,
} from "../src/index.ts";

test("coding tools are detected on PATH without a shell", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tenx-bin-"));
  const stub = join(dir, "claude");
  await writeFile(stub, "#!/bin/sh\nexit 0\n");
  await chmod(stub, 0o755);
  const providers = await detectCodingTools({ env: { PATH: dir } });
  const claude = providers.find((p) => p.id === "claude-code");
  assert.equal(claude?.available, true);
  assert.equal(claude?.binaryPath, stub);
  const codex = providers.find((p) => p.id === "codex");
  assert.equal(codex?.available, false);
  assert.match(codex?.detail ?? "", /Not on PATH/);
});

const fakeFetch: FetchFn = async (url) => {
  if (url.startsWith("http://127.0.0.1:11434")) {
    return { ok: true, status: 200, json: async () => ({ models: [{ name: "llama3.1" }, { name: "qwen2.5-vl" }] }) };
  }
  if (url.startsWith("http://127.0.0.1:1234")) {
    return { ok: true, status: 200, json: async () => ({ data: [{ id: "local-model" }] }) };
  }
  throw new Error("ECONNREFUSED");
};

test("local model servers are probed with model names reported", async () => {
  const providers = await detectLocalModels({ env: {}, fetchFn: fakeFetch, timeoutMs: 50 });
  const ollama = providers.find((p) => p.id === "ollama");
  assert.equal(ollama?.available, true);
  assert.deepEqual(ollama?.models, ["llama3.1", "qwen2.5-vl"]);
  assert.equal(ollama?.badges.privacy, "local");
  const llamacpp = providers.find((p) => p.id === "llama-cpp");
  assert.equal(llamacpp?.available, false);
  const mlx = providers.find((p) => p.id === "mlx");
  assert.equal(mlx?.available, false);
  assert.match(mlx?.detail ?? "", /TENX_MLX_URL/);
});

test("api key detection reports presence and never leaks the value", () => {
  const secret = "sk-test-SECRET-VALUE";
  const providers = detectApiKeyProviders({ env: { ANTHROPIC_API_KEY: secret } });
  const anthropic = providers.find((p) => p.id === "anthropic");
  assert.equal(anthropic?.available, true);
  assert.ok(!JSON.stringify(providers).includes(secret));
  const openai = providers.find((p) => p.id === "openai");
  assert.equal(openai?.available, false);
  assert.match(openai?.detail ?? "", /Optional/);
});

test("routing is privacy-first and can hard-filter to local", async () => {
  const providers = await listProviders({
    env: { PATH: "", ANTHROPIC_API_KEY: "x" },
    fetchFn: fakeFetch,
    timeoutMs: 50,
  });
  const ranked = routeCapability(providers, "director");
  assert.ok(ranked.length >= 2);
  assert.equal(ranked[0].provider.id, "ollama");
  assert.ok(ranked[0].reasons.some((r) => r.includes("locally")));
  const localOnly = routeCapability(providers, "director", { allowCloud: false });
  assert.ok(localOnly.every((r) => r.provider.badges.privacy === "local"));
  // capability filter: no local tts in this fixture
  assert.equal(routeCapability(providers, "tts", { allowCloud: false }).length, 0);
});

test("secret stores: env is read-only, keychain placeholder fails loudly", async () => {
  const envStore = new EnvSecretStore({ MY_KEY: "abc" });
  assert.equal(await envStore.get("MY_KEY"), "abc");
  assert.equal(await envStore.get("MISSING"), null);
  await assert.rejects(() => envStore.set("MY_KEY", "xyz"), /read-only/);
  const keychain = new KeychainSecretStore();
  assert.equal(await keychain.get("MY_KEY"), null);
  await assert.rejects(() => keychain.set("MY_KEY", "xyz"), /not implemented/);
});

test("unavailable providers are listed with setup hints, not hidden", async () => {
  const providers: Provider[] = await listProviders({
    env: { PATH: "" },
    fetchFn: async () => { throw new Error("down"); },
    timeoutMs: 10,
  });
  assert.ok(providers.length >= 10);
  assert.ok(providers.every((p) => p.detail.length > 0));
  assert.ok(providers.some((p) => p.kind === "coding-tool"));
  assert.ok(providers.some((p) => p.kind === "local-model"));
  assert.ok(providers.some((p) => p.kind === "api-key"));
});
