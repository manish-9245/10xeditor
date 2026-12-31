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
