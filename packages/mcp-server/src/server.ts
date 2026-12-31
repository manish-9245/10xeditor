#!/usr/bin/env node
/**
 * Minimal MCP stdio server: newline-delimited JSON-RPC 2.0, which is the
 * MCP stdio framing. Implemented methods: initialize, ping, tools/list,
 * tools/call. Tools proxy to the local daemon over HTTP.
 *
 * Honest scope: this is the foundation transport. Full MCP spec compliance
 * (capability negotiation details, notifications, resources, prompts,
 * sampling) is the next PR — see README.md.
 */
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { TOOLS } from "./tools.ts";

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

/** The only MCP protocol version this server implements. */
export const SUPPORTED_PROTOCOL_VERSION = "2024-11-05";

export type DaemonFetch = (
  path: string,
  init?: { method?: string; body?: unknown },
) => Promise<{ status: number; body: unknown }>;

export function makeDaemonFetch(
  baseUrl = process.env.TENX_DAEMON_URL ?? "http://127.0.0.1:4317",
  token = process.env.TENX_TOKEN,
): DaemonFetch {
  return async (path, init) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method: init?.method ?? "GET",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: init?.body === undefined ? undefined : JSON.stringify(init.body),
    });
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    return { status: res.status, body };
  };
}

function toolResult(body: unknown, isError = false): Record<string, unknown> {
  return {
    content: [{ type: "text", text: typeof body === "string" ? body : JSON.stringify(body, null, 2) }],
    isError,
  };
}

async function callTool(
  name: string,
  args: Record<string, unknown>,
  daemon: DaemonFetch,
): Promise<Record<string, unknown>> {
  const projectId = typeof args.projectId === "string" ? encodeURIComponent(args.projectId) : "";
  const needProject = (): Record<string, unknown> | null =>
    projectId ? null : toolResult({ error: { code: "invalid_args", message: "projectId is required" } }, true);

  let res: { status: number; body: unknown };
  switch (name) {
    case "list_projects":
      res = await daemon("/projects");
      break;
    case "create_project": {
      // Same ranges as the project validator, checked before the daemon is
      // asked to persist anything.
      const invalid = (message: string) =>
        toolResult({ error: { code: "invalid_args", message } }, true);
      if (args.name !== undefined && (typeof args.name !== "string" || !args.name)) {
        return invalid("name must be a non-empty string");
      }
      for (const field of ["width", "height"] as const) {
        if (args[field] !== undefined
          && (typeof args[field] !== "number" || !Number.isFinite(args[field]) || (args[field] as number) <= 0)) {
          return invalid(`${field} must be a positive number`);
        }
      }
      if (args.fps !== undefined
        && (typeof args.fps !== "number" || !Number.isFinite(args.fps) || args.fps < 1 || args.fps > 240)) {
        return invalid("fps must be between 1 and 240");
      }
      const body: Record<string, unknown> = {};
      for (const field of ["name", "width", "height", "fps"] as const) {
        if (args[field] !== undefined) body[field] = args[field];
      }
      res = await daemon("/projects", { method: "POST", body });
      break;
    }
    case "get_project": {
      const bad = needProject(); if (bad) return bad;
      res = await daemon(`/projects/${projectId}`);
      break;
    }
    case "apply_ops": {
      const bad = needProject(); if (bad) return bad;
      if (!Array.isArray(args.ops) || args.ops.length === 0) {
        return toolResult({ error: { code: "invalid_args", message: "ops must be a non-empty array" } }, true);
      }
      res = await daemon(`/projects/${projectId}/ops`, {
        method: "POST",
        body: { ops: args.ops, actor: typeof args.actor === "string" ? args.actor : "mcp" },
      });
      break;
    }
    case "undo": {
      const bad = needProject(); if (bad) return bad;
      res = await daemon(`/projects/${projectId}/undo`, { method: "POST", body: {} });
      break;
    }
    case "list_packs":
      res = await daemon("/packs");
      break;
    case "list_providers": {
      const params = new URLSearchParams();
      if (typeof args.capability === "string") params.set("capability", args.capability);
      if (args.allowCloud === false) params.set("allowCloud", "0");
      const query = params.toString();
      res = await daemon(`/providers${query ? `?${query}` : ""}`);
      break;
    }
    case "render": {
      const bad = needProject(); if (bad) return bad;
      if (typeof args.outputPath !== "string" || !args.outputPath) {
        return toolResult(
          { error: { code: "invalid_args", message: "outputPath is required: a local file path for the rendered video" } },
          true,
        );
      }
      res = await daemon("/render", {
        method: "POST",
        body: {
          projectId: args.projectId,
          outputPath: args.outputPath,
          ...(typeof args.aspect === "string" ? { aspect: args.aspect } : {}),
        },
      });
      break;
    }
    case "qc":
    case "analyse": {
      const bad = needProject(); if (bad) return bad;
      res = await daemon("/jobs", { method: "POST", body: { kind: name, projectId: args.projectId } });
      break;
    }
    case "preview":
      return toolResult(
        {
          error: {
            code: "not_implemented",
            message: "preview frames are not implemented yet. Use render (with outputPath) or qc/analyse jobs meanwhile.",
          },
        },
        true,
      );
    case "get_job": {
      if (typeof args.jobId !== "string" || !args.jobId) {
        return toolResult({ error: { code: "invalid_args", message: "jobId is required" } }, true);
      }
      res = await daemon(`/jobs/${encodeURIComponent(args.jobId)}`);
      break;
    }
    default:
      return toolResult({ error: { code: "unknown_tool", message: `no tool "${name}"` } }, true);
  }
  return toolResult(res.body, res.status >= 400);
}

/**
 * Handle one JSON-RPC message. Returns null for notifications.
 * Malformed messages (non-object, wrong jsonrpc version, missing method,
 * null/non-scalar id) get a -32600 Invalid Request response instead of
 * being dispatched or silently dropped.
 */
export async function handleMessage(
  message: unknown,
  daemon: DaemonFetch = makeDaemonFetch(),
): Promise<Record<string, unknown> | null> {
  const invalidRequest = (id: string | number | null, text: string): Record<string, unknown> => ({
    jsonrpc: "2.0", id, error: { code: -32600, message: text },
  });
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return invalidRequest(null, "invalid request: message must be a JSON-RPC object");
  }
  const msg = message as JsonRpcRequest;
  const id = msg.id;
  const replyId = typeof id === "string" || typeof id === "number" ? id : null;
  if (msg.jsonrpc !== "2.0") {
    return invalidRequest(replyId, `invalid request: jsonrpc must be "2.0"`);
  }
  if (typeof msg.method !== "string" || msg.method === "") {
    return invalidRequest(replyId, "invalid request: method must be a non-empty string");
  }
  if (id === undefined) return null; // notification, e.g. notifications/initialized
  if (typeof id !== "string" && typeof id !== "number") {
    return invalidRequest(null, "invalid request: id must be a string or number");
  }
  if (msg.params !== undefined
    && (!msg.params || typeof msg.params !== "object" || Array.isArray(msg.params))) {
    return { jsonrpc: "2.0", id, error: { code: -32602, message: "invalid params: params must be an object" } };
  }
  const { method, params } = msg;
  const reply = (result: unknown): Record<string, unknown> => ({ jsonrpc: "2.0", id, result });
  const replyError = (code: number, text: string): Record<string, unknown> => ({
    jsonrpc: "2.0", id, error: { code, message: text },
  });

  switch (method) {
    case "initialize":
      // Always answer with the version we actually implement, never echo an
      // arbitrary client version; an incompatible client can disconnect.
      return reply({
        protocolVersion: SUPPORTED_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "10xeditor", version: "0.1.0" },
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOLS });
    case "tools/call": {
      const name = typeof params?.name === "string" ? params.name : "";
      if (!name) return replyError(-32602, "invalid params: tools/call needs a tool name");
      const rawArgs = params?.arguments ?? {};
      if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
        return replyError(-32602, "invalid params: tool arguments must be an object");
      }
      const args = rawArgs as Record<string, unknown>;
      try {
        return reply(await callTool(name, args, daemon));
      } catch (e) {
        return reply(toolResult(
          { error: { code: "daemon_unreachable", message: `could not reach the 10xeditor daemon: ${e instanceof Error ? e.message : String(e)}. Start it with: node apps/daemon/src/index.ts` } },
          true,
        ));
      }
    }
    default:
      return replyError(-32601, `method not found: ${method}`);
  }
}

function main(): void {
  const daemon = makeDaemonFetch();
  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message: unknown;
    try {
      message = JSON.parse(trimmed) as unknown;
    } catch {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }) + "\n");
      return;
    }
    handleMessage(message, daemon)
      .then((response) => {
        if (response) process.stdout.write(JSON.stringify(response) + "\n");
      })
      .catch((e) => {
        console.error("mcp server error:", e);
      });
  });
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  main();
}
