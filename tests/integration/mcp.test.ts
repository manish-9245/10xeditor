/**
 * MCP server integration: spawn the real stdio server
 * (packages/mcp-server/src/server.ts) as a subprocess speaking
 * newline-delimited JSON-RPC 2.0, backed by a real daemon on an
 * ephemeral port (TENX_DAEMON_URL). No mocks on either side of the wire.
 *
 * Covers initialize/ping, tools/list schemas, tools/call round trips
 * verified against the daemon's own HTTP API, tool-level errors
 * (isError results) vs protocol errors (JSON-RPC error codes), malformed
 * input robustness, and daemon-unreachable / token behaviour.
 */
import { test, before, after } from "node:test";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  REPO_ROOT, expectArray, expectBoolean, expectNonEmptyString, expectNumber,
  expectRecord, guard, isRecord, makeTempDir, pollUntil, recorderFor,
  removeDir, startDaemon, type Recorder, type TestDaemon,
} from "./helpers.ts";

const MCP_SERVER = join(REPO_ROOT, "packages/mcp-server/src/server.ts");

let daemon: TestDaemon;
let workDir: string;

before(async () => {
  workDir = await makeTempDir("tenx-mcp");
  daemon = await startDaemon({ workDir });
});

after(async () => {
  await daemon.close();
  await removeDir(workDir);
});

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
  [key: string]: unknown;
}

/** Minimal MCP stdio client: one JSON-RPC message per line, matched by id. */
class McpClient {
  readonly stderrLines: string[] = [];
  readonly received: JsonRpcMessage[] = [];
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly waiters: {
    predicate: (msg: JsonRpcMessage) => boolean;
    resolve: (msg: JsonRpcMessage) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  }[] = [];
  private readonly buffered: JsonRpcMessage[] = [];
  private nextId = 1;
  private exited = false;
  private readonly rec: Recorder;

  constructor(env: Record<string, string>, rec: Recorder) {
    this.rec = rec;
    const childEnv: NodeJS.ProcessEnv = { ...process.env, ...env };
    if (!("TENX_TOKEN" in env)) delete childEnv.TENX_TOKEN;
    this.child = spawn(process.execPath, [MCP_SERVER], {
      cwd: REPO_ROOT, env: childEnv, stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.on("exit", () => { this.exited = true; });
    createInterface({ input: this.child.stderr }).on("line", (line) => {
      this.stderrLines.push(line);
      this.rec.log(`mcp stderr: ${line}`);
    });
    createInterface({ input: this.child.stdout }).on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let message: JsonRpcMessage;
      try {
        message = JSON.parse(trimmed) as JsonRpcMessage;
      } catch {
        this.rec.fail(`MCP server wrote a non-JSON line to stdout: ${trimmed.slice(0, 300)}`,
          { stderr: this.stderrLines });
      }
      this.received.push(message!);
      this.rec.record("mcp <- server", message!);
      const index = this.waiters.findIndex((w) => w.predicate(message!));
      if (index >= 0) {
        const [waiter] = this.waiters.splice(index, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(message!);
      } else {
        this.buffered.push(message!);
      }
    });
  }

  sendRaw(line: string): void {
    this.rec.record("mcp -> server (raw)", line);
    this.child.stdin.write(line + "\n");
  }

  notify(method: string, params?: Record<string, unknown>): void {
    this.sendRaw(JSON.stringify({ jsonrpc: "2.0", method, ...(params ? { params } : {}) }));
  }

  /** Send a request and await the response with the same id. */
  async request(
    method: string, params?: Record<string, unknown>, id?: string | number,
  ): Promise<JsonRpcMessage> {
    const requestId = id ?? this.nextId++;
    const response = this.waitFor((msg) => msg.id === requestId, `${method} (id=${requestId})`);
    this.sendRaw(JSON.stringify({
      jsonrpc: "2.0", id: requestId, method, ...(params ? { params } : {}),
    }));
    return response;
  }

  waitFor(
    predicate: (msg: JsonRpcMessage) => boolean, what: string, timeoutMs = 8_000,
  ): Promise<JsonRpcMessage> {
    const bufferedIndex = this.buffered.findIndex(predicate);
    if (bufferedIndex >= 0) {
      const [message] = this.buffered.splice(bufferedIndex, 1);
      return Promise.resolve(message);
    }
    return new Promise<JsonRpcMessage>((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.findIndex((w) => w.timer === timer);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error(
          `timed out after ${timeoutMs}ms waiting for MCP response: ${what}` +
          `\nstderr: ${this.stderrLines.join("\n") || "(empty)"}` +
          `\nreceived: ${JSON.stringify(this.received).slice(0, 1_000)}`));
      }, timeoutMs);
      this.waiters.push({ predicate, resolve: resolvePromise, reject, timer });
    });
  }

  /** tools/call helper: returns the parsed JSON payload of the text content. */
  async callTool(
    name: string, args: Record<string, unknown> = {},
  ): Promise<{ payload: Record<string, unknown>; isError: boolean; raw: JsonRpcMessage }> {
    const raw = await this.request("tools/call", { name, arguments: args });
    const result = expectRecord(this.rec, raw.result, `tools/call ${name} result`);
    const content = expectArray(this.rec, result.content, `tools/call ${name} result.content`);
    this.rec.assert(content.length >= 1, `tools/call ${name} returns content`, { raw });
    const first = expectRecord(this.rec, content[0], `tools/call ${name} content[0]`);
    this.rec.assertEqual(first.type, "text", `tools/call ${name} content type`);
    const text = expectNonEmptyString(this.rec, first.text, `tools/call ${name} content text`);
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(text) as Record<string, unknown>;
    } catch {
      this.rec.fail(`tools/call ${name} content is not JSON: ${text.slice(0, 300)}`, { raw });
    }
    return { payload: payload!, isError: result.isError === true, raw };
  }

  async close(): Promise<void> {
    if (this.exited) return;
    this.child.stdin.end();
    this.child.kill("SIGTERM");
    await Promise.race([
      new Promise<void>((resolvePromise) => this.child.once("exit", () => resolvePromise())),
      new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 2_000)),
    ]);
    if (!this.exited) this.child.kill("SIGKILL");
  }
}

async function spawnMcp(
  t: { after(fn: () => Promise<void>): void },
  rec: Recorder,
  env: Record<string, string>,
): Promise<McpClient> {
  const client = new McpClient(env, rec);
  t.after(async () => { await client.close(); });
  return client;
}

test("mcp: initialize, ping and tools/list (>=12 tools with schemas)", async (t) => {
  const rec = recorderFor(t, import.meta.url);
  await guard(rec, async () => {
    const mcp = await spawnMcp(t, rec, { TENX_DAEMON_URL: daemon.base });

    rec.step("initialize (client asks for a newer protocol than the server speaks)");
    const init = await mcp.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "integration-test", version: "0.0.0" },
    });
    rec.assertEqual(init.jsonrpc, "2.0", "initialize response jsonrpc version");
    rec.assert(init.error === undefined, "initialize must not error", { init });
    const initResult = expectRecord(rec, init.result, "initialize result");
    // The server answers with the version it actually implements; it must
    // never echo an arbitrary client version it does not support.
    rec.assertEqual(initResult.protocolVersion, "2024-11-05", "negotiated protocol version");
    const capabilities = expectRecord(rec, initResult.capabilities, "initialize capabilities");
    expectRecord(rec, capabilities.tools, "initialize capabilities.tools");
    const serverInfo = expectRecord(rec, initResult.serverInfo, "initialize serverInfo");
    rec.assertEqual(serverInfo.name, "10xeditor", "serverInfo.name");
    expectNonEmptyString(rec, serverInfo.version, "serverInfo.version");

    rec.step("notifications/initialized gets no response; ping answers {}");
    const receivedBefore = mcp.received.length;
    mcp.notify("notifications/initialized");
    const ping = await mcp.request("ping", undefined, "ping-1");
    rec.assertEqual(ping.id, "ping-1", "string ids are echoed verbatim");
    rec.assertDeepEqual(ping.result, {}, "ping result is an empty object");
    rec.assertEqual(mcp.received.length, receivedBefore + 1,
      "the notification produced no response line");

    rec.step("tools/list exposes the semantic editing surface with schemas");
    const listed = await mcp.request("tools/list");
    const tools = expectArray(rec, expectRecord(rec, listed.result, "tools/list result").tools, "tools")
      .map((tool, i) => expectRecord(rec, tool, `tools[${i}]`));
    rec.assert(tools.length >= 12, `at least 12 tools, got ${tools.length}`,
      { names: tools.map((tool) => tool.name) });
    const byName = new Map(tools.map((tool) => [tool.name as string, tool]));
    for (const expected of ["list_projects", "create_project", "get_project", "apply_ops",
      "undo", "list_packs", "list_providers", "render", "qc", "analyse", "preview", "get_job"]) {
      rec.assert(byName.has(expected), `tool ${expected} is listed`, { names: [...byName.keys()] });
    }
    rec.assertEqual(byName.size, tools.length, "tool names are unique");
    for (const tool of tools) {
      const name = expectNonEmptyString(rec, tool.name, "tool.name");
      expectNonEmptyString(rec, tool.description, `${name}.description`);
      const schema = expectRecord(rec, tool.inputSchema, `${name}.inputSchema`);
      rec.assertEqual(schema.type, "object", `${name}.inputSchema.type`);
      const properties = expectRecord(rec, schema.properties, `${name}.inputSchema.properties`);
      for (const required of expectArray(rec, schema.required ?? [], `${name}.inputSchema.required`)) {
        rec.assert(typeof required === "string" && required in properties,
          `${name}: required field ${String(required)} is described in properties`, { schema });
      }
    }

    const createSchema = expectRecord(rec, byName.get("create_project")!.inputSchema, "create_project schema");
    const createProps = expectRecord(rec, createSchema.properties, "create_project properties");
    const fps = expectRecord(rec, createProps.fps, "create_project fps schema");
    rec.assertEqual(fps.minimum, 1, "create_project fps minimum");
    rec.assertEqual(fps.maximum, 240, "create_project fps maximum");

    const renderSchema = expectRecord(rec, byName.get("render")!.inputSchema, "render schema");
    rec.assertDeepEqual(renderSchema.required, ["projectId", "outputPath"],
      "render requires projectId + outputPath");

    const applySchema = expectRecord(rec, byName.get("apply_ops")!.inputSchema, "apply_ops schema");
    rec.assertDeepEqual(applySchema.required, ["projectId", "ops"], "apply_ops required fields");
    const opsSchema = expectRecord(
      rec, expectRecord(rec, applySchema.properties, "apply_ops properties").ops, "apply_ops ops schema");
    rec.assertEqual(opsSchema.type, "array", "apply_ops ops is an array");
    const variants = expectArray(rec,
      expectRecord(rec, opsSchema.items, "apply_ops ops items").oneOf, "apply_ops op variants");
    rec.assert(variants.length >= 20,
      `apply_ops publishes every op variant, got ${variants.length}`, { count: variants.length });
    const opTypes = variants.map((variant, i) => {
      const v = expectRecord(rec, variant, `op variant[${i}]`);
      const type = expectRecord(
        rec, expectRecord(rec, v.properties, `op variant[${i}].properties`).type,
        `op variant[${i}].type`);
      return expectNonEmptyString(rec, type.const, `op variant[${i}].type.const`);
    });
    for (const expected of ["asset.add", "timeline.addClip", "timeline.setCaption",
      "colour.upsertGrade", "photo.set", "music.set"]) {
      rec.assert(opTypes.includes(expected), `op variant ${expected} is published`, { opTypes });
    }
    rec.assertEqual(new Set(opTypes).size, opTypes.length, "op variant types are unique");
  });
});

test("mcp: tools/call create/list/get/ops/undo round trip against the real daemon", async (t) => {
  const rec = recorderFor(t, import.meta.url);
  const http = daemon.clientFor(rec);
  await guard(rec, async () => {
    const mcp = await spawnMcp(t, rec, { TENX_DAEMON_URL: daemon.base });
    await mcp.request("initialize", { protocolVersion: "2024-11-05", capabilities: {} });
    mcp.notify("notifications/initialized");

    rec.step("create_project via MCP");
    const created = await mcp.callTool("create_project",
      { name: "MCP cut", width: 320, height: 180, fps: 30 });
    rec.assertEqual(created.isError, false, "create_project is not an error");
    const project = expectRecord(rec, created.payload.project, "create_project project");
    const projectId = expectNonEmptyString(rec, project.id, "project.id");
    rec.assertEqual(project.name, "MCP cut", "project name round-trips through MCP");
    rec.setContext("projectId", projectId);

    rec.step("the MCP-created project exists in the daemon (HTTP cross-check)");
    const viaHttp = await http.get(`/projects/${projectId}`);
    http.expectStatus(viaHttp, 200, "daemon sees the MCP-created project");
    rec.assertEqual(expectRecord(rec, viaHttp.body.project, "project").name, "MCP cut",
      "same project over HTTP");

    rec.step("list_projects + get_project via MCP");
    const listed = await mcp.callTool("list_projects");
    rec.assertEqual(listed.isError, false, "list_projects is not an error");
    const summaries = expectArray(rec, listed.payload.projects, "list_projects projects")
      .map((p, i) => expectRecord(rec, p, `projects[${i}]`));
    rec.assert(summaries.some((p) => p.id === projectId),
      "created project is listed via MCP", { summaries });
    const fetched = await mcp.callTool("get_project", { projectId });
    rec.assertEqual(fetched.isError, false, "get_project is not an error");
    rec.assertEqual(expectRecord(rec, fetched.payload.project, "project").id, projectId,
      "get_project returns the project");

    rec.step("apply_ops via MCP (rename + caption clip), then undo");
    const applied = await mcp.callTool("apply_ops", {
      projectId, actor: "integration-test",
      ops: [
        { type: "project.rename", name: "MCP cut v2" },
        {
          type: "timeline.addClip", trackId: "track_captions",
          clip: { id: "cap_1", startMs: 0, durationMs: 2_000, caption: { text: "Hello from MCP" } },
        },
      ],
    });
    rec.assertEqual(applied.isError, false, "apply_ops is not an error");
    const diff = expectRecord(rec, applied.payload.diff, "apply_ops diff");
    rec.assertEqual(diff.opsApplied, 2, "both ops applied via MCP");
    const edited = expectRecord(rec, applied.payload.project, "apply_ops project");
    rec.assertEqual(edited.name, "MCP cut v2", "rename applied via MCP");
    const opLog = expectArray(rec, edited.opLog, "project.opLog")
      .map((entry, i) => expectRecord(rec, entry, `opLog[${i}]`));
    rec.assert(opLog.every((entry) => entry.actor === "integration-test"),
      "op actor is recorded through MCP", { opLog });

    const undone = await mcp.callTool("undo", { projectId });
    rec.assertEqual(undone.isError, false, "undo is not an error");
    const afterUndo = expectRecord(rec, undone.payload.project, "undo project");
    rec.assertEqual(expectArray(rec, afterUndo.opLog, "project.opLog").length, opLog.length - 1,
      "undo removes exactly one op");

    rec.step("list_packs + list_providers via MCP");
    const packs = await mcp.callTool("list_packs");
    rec.assertEqual(packs.isError, false, "list_packs is not an error");
    rec.assert(expectArray(rec, packs.payload.packs, "packs").length >= 4,
      "builtin packs are listed via MCP");
    const providers = await mcp.callTool("list_providers", { capability: "director" });
    rec.assertEqual(providers.isError, false, "list_providers is not an error");
    const ranked = expectArray(rec, providers.payload.ranked, "ranked")
      .map((r, i) => expectRecord(rec, r, `ranked[${i}]`));
    rec.assert(ranked.length >= 1, "director ranking is non-empty");
    rec.assertEqual(ranked[0].providerId, "ollama", "local provider ranks first via MCP");

    rec.step("qc tool queues a job; get_job polls it to done");
    const queued = await mcp.callTool("qc", { projectId });
    rec.assertEqual(queued.isError, false, "qc tool is not an error");
    const job = expectRecord(rec, queued.payload.job, "qc job");
    const jobId = expectNonEmptyString(rec, job.id, "job.id");
    const done = await pollUntil(
      async () => {
        const polled = await mcp.callTool("get_job", { jobId });
        rec.assertEqual(polled.isError, false, "get_job is not an error");
        return expectRecord(rec, polled.payload.job, "job");
      },
      {
        timeoutMs: 10_000, intervalMs: 75, recorder: rec,
        description: "MCP qc job to finish",
        accept: (j) => ["done", "failed", "cancelled"].includes(j.status as string),
      },
    );
    rec.assertEqual(done.status, "done", "qc job finishes done via MCP");
    rec.assertEqual(done.progress, 100, "qc job reports 100%");
  });
});

test("mcp: tool-level errors are isError results, not protocol errors", async (t) => {
  const rec = recorderFor(t, import.meta.url);
  await guard(rec, async () => {
    const mcp = await spawnMcp(t, rec, { TENX_DAEMON_URL: daemon.base });
    await mcp.request("initialize", { protocolVersion: "2024-11-05", capabilities: {} });

    const expectToolError = async (
      name: string, args: Record<string, unknown>, code: string, what: string,
    ): Promise<void> => {
      rec.step(`tool error: ${what}`);
      const { payload, isError, raw } = await mcp.callTool(name, args);
      rec.assert(raw.error === undefined,
        `${what}: must be a tool result, not a JSON-RPC error`, { raw });
      rec.assertEqual(isError, true, `${what}: isError is set`);
      const error = expectRecord(rec, payload.error, `${what} error`);
      rec.assertEqual(error.code, code, `${what}: error code`);
      expectNonEmptyString(rec, error.message, `${what} error.message`);
    };

    await expectToolError("no_such_tool", {}, "unknown_tool", "unknown tool");
    await expectToolError("get_project", {}, "invalid_args", "get_project without projectId");
    await expectToolError("get_project", { projectId: "nope" }, "project_not_found",
      "get_project for a missing project (daemon error surfaces)");
    await expectToolError("apply_ops", { projectId: "x", ops: [] }, "invalid_args",
      "apply_ops with empty ops");
    await expectToolError("render", { projectId: "x" }, "invalid_args",
      "render without outputPath");
    await expectToolError("get_job", {}, "invalid_args", "get_job without jobId");
    await expectToolError("preview", { projectId: "x", atMs: 0 }, "not_implemented",
      "preview is honestly not implemented");

    rec.step("create_project validates ranges before touching the daemon");
    const beforeList = await mcp.callTool("list_projects");
    const countBefore = expectArray(rec, beforeList.payload.projects, "projects").length;
    await expectToolError("create_project", { name: "bad", fps: 999 }, "invalid_args",
      "create_project with fps out of range");
    await expectToolError("create_project", { name: "bad", width: -5 }, "invalid_args",
      "create_project with negative width");
    const afterList = await mcp.callTool("list_projects");
    rec.assertEqual(expectArray(rec, afterList.payload.projects, "projects").length, countBefore,
      "invalid create_project stored nothing");
  });
});

test("mcp: malformed JSON-RPC gets spec error codes and the server survives", async (t) => {
  const rec = recorderFor(t, import.meta.url);
  await guard(rec, async () => {
    const mcp = await spawnMcp(t, rec, { TENX_DAEMON_URL: daemon.base });

    const expectRpcError = async (
      what: string, send: () => void, code: number, id: string | number | null,
    ): Promise<void> => {
      rec.step(`malformed: ${what}`);
      const responsePromise = mcp.waitFor(
        (msg) => isRecord(msg.error) && msg.error.code === code && msg.id === id, what);
      send();
      const response = await responsePromise;
      rec.assertEqual(response.jsonrpc, "2.0", `${what}: jsonrpc version`);
      const error = expectRecord(rec, response.error, `${what} error`);
      rec.assertEqual(error.code, code, `${what}: error code`);
      expectNonEmptyString(rec, error.message, `${what} error.message`);
      rec.assert(response.result === undefined, `${what}: no result alongside the error`, { response });
    };

    await expectRpcError("unparseable JSON line",
      () => mcp.sendRaw("{not json"), -32700, null);
    await expectRpcError("batch/array message",
      () => mcp.sendRaw(JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "ping" }])), -32600, null);
    await expectRpcError("scalar message",
      () => mcp.sendRaw(JSON.stringify("hello")), -32600, null);
    await expectRpcError("wrong jsonrpc version",
      () => mcp.sendRaw(JSON.stringify({ jsonrpc: "1.0", id: 7, method: "ping" })), -32600, 7);
    await expectRpcError("missing method",
      () => mcp.sendRaw(JSON.stringify({ jsonrpc: "2.0", id: 8 })), -32600, 8);
    await expectRpcError("null id",
      () => mcp.sendRaw(JSON.stringify({ jsonrpc: "2.0", id: null, method: "ping" })), -32600, null);
    await expectRpcError("array params",
      () => mcp.sendRaw(JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping", params: [] })),
      -32602, 9);
    await expectRpcError("unknown method",
      () => mcp.sendRaw(JSON.stringify({ jsonrpc: "2.0", id: 10, method: "resources/list" })),
      -32601, 10);
    await expectRpcError("tools/call without a tool name",
      () => mcp.sendRaw(JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/call", params: {} })),
      -32602, 11);
    await expectRpcError("tools/call with array arguments",
      () => mcp.sendRaw(JSON.stringify({
        jsonrpc: "2.0", id: 12, method: "tools/call",
        params: { name: "list_projects", arguments: [] },
      })), -32602, 12);

    rec.step("server is still alive and correct after malformed input");
    const ping = await mcp.request("ping");
    rec.assertDeepEqual(ping.result, {}, "ping still answers after malformed input");
    const listed = await mcp.request("tools/list");
    rec.assert(expectArray(rec, expectRecord(rec, listed.result, "result").tools, "tools").length >= 12,
      "tools/list still answers after malformed input");
    expectBoolean(rec, mcp.stderrLines.length >= 0, "stderr captured");
    expectNumber(rec, mcp.received.length, "received count");
  });
});

test("mcp: daemon unreachable / wrong token degrade to helpful tool errors", async (t) => {
  const rec = recorderFor(t, import.meta.url);
  await guard(rec, async () => {
    // A port with nothing listening on it.
    const closedPort = await new Promise<number>((resolvePromise) => {
      const probe = createServer();
      probe.listen(0, "127.0.0.1", () => {
        const port = (probe.address() as { port: number }).port;
        probe.close(() => resolvePromise(port));
      });
    });

    rec.step("MCP against a dead daemon: initialize/tools still work, calls error helpfully");
    const dead = await spawnMcp(t, rec, { TENX_DAEMON_URL: `http://127.0.0.1:${closedPort}` });
    const init = await dead.request("initialize", { protocolVersion: "2024-11-05", capabilities: {} });
    rec.assert(init.error === undefined, "initialize does not need the daemon", { init });
    const listed = await dead.request("tools/list");
    rec.assert(expectArray(rec, expectRecord(rec, listed.result, "result").tools, "tools").length >= 12,
      "tools/list does not need the daemon");
    const unreachable = await dead.callTool("list_projects");
    rec.assertEqual(unreachable.isError, true, "unreachable daemon is a tool error");
    const unreachableError = expectRecord(rec, unreachable.payload.error, "error");
    rec.assertEqual(unreachableError.code, "daemon_unreachable", "unreachable error code");
    rec.assertIncludes(unreachableError.message as string, "daemon",
      "unreachable message explains the problem");
    await dead.close();

    rec.step("MCP with the wrong TENX_TOKEN gets the daemon's 401 as a tool error");
    const tokenDir = await makeTempDir("tenx-mcp-token", t);
    const guarded = await startDaemon({ workDir: tokenDir, token: "mcp-secret" });
    t.after(async () => { await guarded.close(); });

    const wrong = await spawnMcp(t, rec,
      { TENX_DAEMON_URL: guarded.base, TENX_TOKEN: "wrong-secret" });
    const denied = await wrong.callTool("list_projects");
    rec.assertEqual(denied.isError, true, "wrong token is a tool error");
    rec.assertEqual(expectRecord(rec, denied.payload.error, "error").code, "unauthorized",
      "daemon 401 code surfaces through MCP");
    await wrong.close();

    const right = await spawnMcp(t, rec,
      { TENX_DAEMON_URL: guarded.base, TENX_TOKEN: "mcp-secret" });
    const allowed = await right.callTool("create_project", { name: "Token cut" });
    rec.assertEqual(allowed.isError, false, "correct token works through MCP");
    expectNonEmptyString(rec,
      expectRecord(rec, allowed.payload.project, "project").id, "project.id");
    await right.close();
  });
});
