import type { IncomingMessage, ServerResponse } from "node:http";

/** Shared HTTP policy for every daemon route module (server, engine, ingest). */
export const MAX_BODY_BYTES = 1_000_000;

export function isLocalOrigin(origin: string | undefined): origin is string {
  if (!origin) return false;
  try {
    const url = new URL(origin);
    return url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  } catch {
    return false;
  }
}

/**
 * The one response helper: JSON + security headers + CORS for localhost
 * origins only. Route modules must use this instead of rolling their own
 * `send`, which previously let engine/ingest responses omit CORS (breaking
 * browser calls after a successful preflight) and several security headers.
 */
export function sendJson(req: IncomingMessage, res: ServerResponse, status: number, body: unknown): void {
  const origin = req.headers.origin;
  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "cache-control": "no-store",
    "content-security-policy": "default-src 'none'",
  };
  if (isLocalOrigin(origin)) {
    headers["access-control-allow-origin"] = origin;
    headers["vary"] = "Origin";
  }
  res.writeHead(status, headers);
  res.end(JSON.stringify(body));
}

export type BodyErrorFactory = (code: string, message: string) => Error;

/** Read and JSON-parse a request body with a size cap. Empty body -> {}. */
export async function readJsonValue(
  req: IncomingMessage,
  maxBytes: number,
  makeError: BodyErrorFactory,
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) throw makeError("body_too_large", `request body exceeds ${maxBytes} bytes`);
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw makeError("invalid_json", "request body is not valid JSON");
  }
}

/**
 * Read a JSON object body. Valid JSON that is not an object (`null`, arrays,
 * scalars) is a 400-class client error, never a 500 from handlers
 * dereferencing it as an object.
 */
export async function readJsonObject(
  req: IncomingMessage,
  maxBytes: number,
  makeError: BodyErrorFactory,
): Promise<Record<string, unknown>> {
  const parsed = await readJsonValue(req, maxBytes, makeError);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw makeError("invalid_json", "request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

/**
 * Parse the PORT env var. Unset -> default; anything that is not an integer
 * in 1..65535 (including "" — which Number() would turn into an ephemeral
 * port 0) is rejected so misconfiguration fails loudly at startup.
 */
export function parsePort(raw: string | undefined, defaultPort = 4317): number {
  if (raw === undefined) return defaultPort;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`invalid PORT ${JSON.stringify(raw)}: must be an integer between 1 and 65535`);
  }
  const port = Number(trimmed);
  if (port < 1 || port > 65535) {
    throw new Error(`invalid PORT ${JSON.stringify(raw)}: must be an integer between 1 and 65535`);
  }
  return port;
}
