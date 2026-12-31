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
    case "create_project":
      res = await daemon("/projects", { method: "POST", body: args });
      break;
    case "get_project": {
      const bad = needProject(); if (bad) return bad;
      res = await daemon(`/projects/${projectId}`);
      break;
    }
    case "apply_ops": {
      const bad = needProject(); if (bad) return bad;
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
    case "render":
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
            message: "preview frames need the FFmpeg renderer, which lands in the next major PR. Use render/qc/analyse jobs meanwhile (stub lifecycle).",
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

/** Handle one JSON-RPC message. Returns null for notifications. */
export async function handleMessage(
  message: JsonRpcRequest,
  daemon: DaemonFetch = makeDaemonFetch(),
): Promise<Record<string, unknown> | null> {
  const { id, method, params } = message;
  if (id === undefined || id === null) return null; // notification, e.g. notifications/initialized
  const reply = (result: unknown): Record<string, unknown> => ({ jsonrpc: "2.0", id, result });
  const replyError = (code: number, text: string): Record<string, unknown> => ({
    jsonrpc: "2.0", id, error: { code, message: text },
  });

  switch (method) {
    case "initialize":
      return reply({
        protocolVersion: typeof params?.protocolVersion === "string" ? params.protocolVersion : "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "10xeditor", version: "0.1.0" },
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOLS });
    case "tools/call": {
      const name = typeof params?.name === "string" ? params.name : "";
      const args = (params?.arguments ?? {}) as Record<string, unknown>;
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
      return replyError(-32601, `method not found: ${method ?? "(none)"}`);
  }
}

function main(): void {
  const daemon = makeDaemonFetch();
  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message: JsonRpcRequest;
    try {
      message = JSON.parse(trimmed) as JsonRpcRequest;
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
