import { test } from "node:test";
import assert from "node:assert/strict";
import { handleMessage, TOOLS, type DaemonFetch } from "../src/index.ts";

const calls: Array<{ path: string; method?: string; body?: unknown }> = [];
const fakeDaemon: DaemonFetch = async (path, init) => {
  calls.push({ path, method: init?.method, body: init?.body });
  if (path === "/projects" && init?.method === "POST") return { status: 201, body: { project: { id: "proj_1" } } };
  if (path.endsWith("/ops")) return { status: 200, body: { diff: { opsApplied: 1, summaries: ["ok"] } } };
  if (path === "/packs") return { status: 200, body: { packs: [{ id: "lofi-score" }] } };
  return { status: 200, body: { ok: true } };
};

test("initialize negotiates and identifies the server", async () => {
  const res = await handleMessage(
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
    fakeDaemon,
  );
  const result = (res as any).result;
  assert.equal(result.serverInfo.name, "10xeditor");
  assert.equal(result.protocolVersion, "2024-11-05");
});

test("tools/list exposes the semantic editing surface", async () => {
  const res = await handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" }, fakeDaemon);
  const names = (res as any).result.tools.map((t: any) => t.name);
  for (const expected of ["apply_ops", "preview", "render", "qc", "analyse", "list_packs", "list_providers", "undo"]) {
    assert.ok(names.includes(expected), `missing tool ${expected}`);
  }
  assert.equal(names.length, TOOLS.length);
});

test("tools/call dispatches to the daemon", async () => {
  calls.length = 0;
  const created = await handleMessage(
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "create_project", arguments: { name: "Cut" } } },
    fakeDaemon,
  );
  assert.equal((created as any).result.isError, false);
  assert.match((created as any).result.content[0].text, /proj_1/);

  await handleMessage(
    {
      jsonrpc: "2.0", id: 4, method: "tools/call",
      params: { name: "apply_ops", arguments: { projectId: "proj_1", actor: "claude-code", ops: [{ type: "project.rename", name: "X" }] } },
    },
    fakeDaemon,
  );
  const opsCall = calls.find((c) => c.path === "/projects/proj_1/ops");
  assert.ok(opsCall);
  assert.equal((opsCall.body as any).actor, "claude-code");
});

test("preview is honestly not implemented; unknown methods/tools error cleanly", async () => {
  const preview = await handleMessage(
    { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "preview", arguments: { projectId: "p", atMs: 0 } } },
    fakeDaemon,
  );
  assert.equal((preview as any).result.isError, true);
  assert.match((preview as any).result.content[0].text, /not_implemented/);

  const unknownMethod = await handleMessage({ jsonrpc: "2.0", id: 6, method: "resources/list" }, fakeDaemon);
  assert.equal((unknownMethod as any).error.code, -32601);

  const notification = await handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" }, fakeDaemon);
  assert.equal(notification, null);
});

test("daemon unreachable becomes a helpful tool error, not a crash", async () => {
  const down: DaemonFetch = async () => { throw new Error("ECONNREFUSED"); };
  const res = await handleMessage(
    { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "list_projects", arguments: {} } },
    down,
  );
  assert.equal((res as any).result.isError, true);
  assert.match((res as any).result.content[0].text, /daemon/);
});

test("initialize never echoes an unsupported protocol version", async () => {
  const res = await handleMessage(
    { jsonrpc: "2.0", id: 10, method: "initialize", params: { protocolVersion: "2099-01-01" } },
    fakeDaemon,
  );
  assert.equal((res as any).result.protocolVersion, "2024-11-05");
});

test("malformed JSON-RPC messages get -32600, not dispatch or silence", async () => {
  for (const message of [
    null,
    "hello",
    [],
    { jsonrpc: "1.0", id: 11, method: "ping" },
    { id: 12, method: "ping" },
    { jsonrpc: "2.0", id: 13 },
    { jsonrpc: "2.0", id: null, method: "ping" },
    { jsonrpc: "2.0", id: { nested: true }, method: "ping" },
  ]) {
    const res = await handleMessage(message, fakeDaemon);
    assert.equal((res as any)?.error?.code, -32600, JSON.stringify(message));
  }
  const badParams = await handleMessage(
    { jsonrpc: "2.0", id: 14, method: "tools/call", params: { name: "list_projects", arguments: [1] } },
    fakeDaemon,
  );
  assert.equal((badParams as any).error.code, -32602);
});

test("create_project rejects out-of-range dimensions/fps before calling the daemon", async () => {
  calls.length = 0;
  for (const args of [{ width: 0 }, { width: -1 }, { height: 0 }, { fps: 0 }, { fps: 241 }, { fps: "30" }]) {
    const res = await handleMessage(
      { jsonrpc: "2.0", id: 20, method: "tools/call", params: { name: "create_project", arguments: args } },
      fakeDaemon,
    );
    assert.equal((res as any).result.isError, true, JSON.stringify(args));
    assert.match((res as any).result.content[0].text, /invalid_args/);
  }
  assert.equal(calls.length, 0, "daemon must not be called for invalid creation");
  const ok = await handleMessage(
    { jsonrpc: "2.0", id: 21, method: "tools/call", params: { name: "create_project", arguments: { name: "Cut", width: 1280, height: 720, fps: 24 } } },
    fakeDaemon,
  );
  assert.equal((ok as any).result.isError, false);
});

test("tool schemas constrain create_project and publish every op variant", () => {
  const create = TOOLS.find((t) => t.name === "create_project") as any;
  assert.equal(create.inputSchema.properties.width.exclusiveMinimum, 0);
  assert.equal(create.inputSchema.properties.height.exclusiveMinimum, 0);
  assert.equal(create.inputSchema.properties.fps.minimum, 1);
  assert.equal(create.inputSchema.properties.fps.maximum, 240);

  const applyOps = TOOLS.find((t) => t.name === "apply_ops") as any;
  const variants = applyOps.inputSchema.properties.ops.items.oneOf;
  assert.ok(Array.isArray(variants) && variants.length >= 25);
  const types = variants.map((v: any) => v.properties.type.const);
  for (const expected of [
    "project.rename", "asset.add", "timeline.addClip", "timeline.moveClip",
    "timeline.trimClip", "timeline.setCaption", "timeline.clearCaption",
    "timeline.addKeyframe", "colour.upsertGrade", "photo.updateLayer",
    "music.addNote", "music.setTempo",
  ]) {
    assert.ok(types.includes(expected), `missing op schema ${expected}`);
  }
  for (const variant of variants) {
    assert.ok(variant.required.includes("type"));
    assert.ok(variant.required.length >= 1);
  }
  const addClip = variants.find((v: any) => v.properties.type.const === "timeline.addClip");
  assert.deepEqual(addClip.properties.clip.required, ["id", "startMs", "durationMs"]);
});

test("render requires outputPath and queues via /render; qc uses the shared /jobs", async () => {
  calls.length = 0;
  const noPath = await handleMessage(
    { jsonrpc: "2.0", id: 30, method: "tools/call", params: { name: "render", arguments: { projectId: "proj_1" } } },
    fakeDaemon,
  );
  assert.equal((noPath as any).result.isError, true);
  assert.match((noPath as any).result.content[0].text, /outputPath/);

  await handleMessage(
    { jsonrpc: "2.0", id: 31, method: "tools/call", params: { name: "render", arguments: { projectId: "proj_1", outputPath: "/tmp/cut.mp4" } } },
    fakeDaemon,
  );
  assert.ok(calls.some((c) => c.path === "/render" && (c.body as any).outputPath === "/tmp/cut.mp4"));

  await handleMessage(
    { jsonrpc: "2.0", id: 32, method: "tools/call", params: { name: "qc", arguments: { projectId: "proj_1" } } },
    fakeDaemon,
  );
  assert.ok(calls.some((c) => c.path === "/jobs" && (c.body as any).kind === "qc"));
});
