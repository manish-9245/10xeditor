/**
 * Secure URL ingest. The daemon only fetches when the user explicitly asks,
 * and then only over HTTPS to public hosts:
 *  - https: scheme only, no credentials in URL, no non-standard ports
 *  - hostname must not be localhost/*.local/*.internal or a private,
 *    loopback, link-local (incl. cloud metadata 169.254.169.254), CGNAT,
 *    documentation, multicast or reserved IP literal
 *  - DNS answers are checked too (rebinding defence): every resolved
 *    address must be public
 *  - redirects are followed manually (max 5) and EVERY hop is re-validated
 *  - downloads stream to `<dest>.part` with a hard size cap, are hashed,
 *    optionally probe-verified, then atomically renamed into place;
 *    any failure removes the partial file
 */
import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { createWriteStream } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { isIP } from "node:net";
import { IngestError } from "./types.ts";

export const MAX_REDIRECTS = 5;
export const DEFAULT_MAX_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n >>> 0;
}

function inV4(ip: number, base: string, bits: number): boolean {
  const b = ipv4ToInt(base);
  if (b === null) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (ip & mask) === (b & mask);
}

/** Expand an IPv6 literal to its 8 16-bit groups (dotted tail allowed). */
function expandIpv6(ip: string): number[] | null {
  let rest = ip.toLowerCase();
  const dotted = rest.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const v4 = ipv4ToInt(dotted[1]);
    if (v4 === null) return null;
    rest = `${rest.slice(0, -dotted[1].length)}${(v4 >>> 16).toString(16)}:${(v4 & 0xffff).toString(16)}`;
  }
  const halves = rest.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string): number[] | null => {
    if (part === "") return [];
    const groups = part.split(":").map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
    return groups.some((g) => Number.isNaN(g)) ? null : groups;
  };
  const head = parse(halves[0]);
  const tail = halves.length === 2 ? parse(halves[1]) : [];
  if (!head || !tail) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return null;
  return [...head, ...Array.from({ length: missing }, () => 0), ...tail];
}

/** True for any non-public IPv4/IPv6 address (incl. v4-mapped v6). */
export function isPrivateIp(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) {
    const n = ipv4ToInt(ip);
    if (n === null) return true;
    return (
      inV4(n, "0.0.0.0", 8) ||        // "this host"
      inV4(n, "10.0.0.0", 8) ||       // private
      inV4(n, "100.64.0.0", 10) ||    // CGNAT
      inV4(n, "127.0.0.0", 8) ||      // loopback
      inV4(n, "169.254.0.0", 16) ||   // link-local + cloud metadata
      inV4(n, "172.16.0.0", 12) ||    // private
      inV4(n, "192.0.0.0", 24) ||     // IETF special registry
      inV4(n, "192.0.2.0", 24) ||     // TEST-NET-1
      inV4(n, "192.88.99.0", 24) ||   // 6to4 relay (deprecated)
      inV4(n, "192.168.0.0", 16) ||   // private
      inV4(n, "198.18.0.0", 15) ||    // benchmarking
      inV4(n, "198.51.100.0", 24) ||  // TEST-NET-2
      inV4(n, "203.0.113.0", 24) ||   // TEST-NET-3
      inV4(n, "224.0.0.0", 4) ||      // multicast
      inV4(n, "240.0.0.0", 4)         // reserved / broadcast
    );
  }
  if (kind === 6) {
    const groups = expandIpv6(ip);
    if (!groups) return true; // unparseable -> unsafe
    const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
    // Embedded IPv4: v4-mapped (::ffff:a.b.c.d) and the deprecated
    // v4-compatible form (::a.b.c.d, incl. :: and ::1). The URL parser
    // canonicalises both to hex groups (::ffff:7f00:1), so a dotted-quad
    // regex alone misses them — judge the embedded address instead.
    const embeddedV4 = (): string =>
      `${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`;
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
      return isPrivateIp(embeddedV4());
    }
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      return isPrivateIp(embeddedV4());
    }
    if ((g0 & 0xfe00) === 0xfc00) return true;  // fc00::/7 unique-local
    if ((g0 & 0xffc0) === 0xfe80) return true;  // fe80::/10 link-local
    if ((g0 & 0xffc0) === 0xfec0) return true;  // fec0::/10 site-local (deprecated)
    if ((g0 & 0xff00) === 0xff00) return true;  // ff00::/8 multicast
    if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true; // 100::/64 discard-only
    if (g0 === 0x2001 && g1 === 0x0db8) return true; // documentation
    // 2001::/23 IETF special-purpose block (Teredo 2001::/32, benchmarking
    // 2001:2::/48, ORCHID 2001:10::/28 + 2001:20::/28, AMT, AS112, ...):
    // none of it is ordinary public unicast a download should target.
    if (g0 === 0x2001 && (g1 & 0xfe00) === 0) return true;
    if (g0 === 0x2002) return true; // 2002::/16 6to4 (embeds an IPv4 host)
    if (g0 === 0x5f00) return true; // 5f00::/16 SRv6 SIDs
    if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      return true; // NAT64 well-known prefix 64:ff9b::/96
    }
    if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) {
      return true; // NAT64 local-use prefix 64:ff9b:1::/48
    }
    return false;
  }
  return true; // not an IP at all -> treat as unsafe in IP contexts
}

const BLOCKED_HOST_SUFFIXES = [".local", ".internal", ".intranet", ".lan", ".home", ".corp"];

/**
 * Lexical validation (no DNS). Throws IngestError on anything unsafe.
 * Returns the parsed URL.
 */
export function validatePublicHttpsUrl(raw: unknown): URL {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new IngestError("invalid_url", "URL must be a non-empty string");
  }
  if (raw.includes("\0") || /\s/.test(raw.trim())) {
    throw new IngestError("invalid_url", "URL contains whitespace or NUL");
  }
  let url: URL;
  try { url = new URL(raw.trim()); } catch {
    throw new IngestError("invalid_url", `not a valid URL: ${raw.slice(0, 120)}`);
  }
  if (url.protocol !== "https:") {
    throw new IngestError("insecure_url", `only https:// URLs can be ingested (got ${url.protocol})`);
  }
  if (url.username || url.password) {
    throw new IngestError("invalid_url", "URLs with embedded credentials are refused");
  }
  if (url.port && url.port !== "443") {
    throw new IngestError("invalid_url", `non-standard port ${url.port} is refused`);
  }
  // A trailing dot is the same host to DNS ("localhost." == "localhost",
  // "box.local." is still .local) but defeats naive suffix/equality
  // checks, so judge the dot-stripped form.
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!host) throw new IngestError("invalid_url", "URL has no host");
  if (host.includes("%")) {
    // IPv6 zone ids (fe80::1%25eth0) name a local interface, never a
    // public download source.
    throw new IngestError("private_host", `refusing host with zone id "${host}"`);
  }
  if (host === "localhost" || host.endsWith(".localhost")
    || BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s))) {
    throw new IngestError("private_host", `refusing local/internal host "${host}"`);
  }
  if (isIP(host)) {
    if (isPrivateIp(host)) {
      throw new IngestError("private_host", `refusing non-public IP host "${host}"`);
    }
  } else if (!host.includes(".")) {
    throw new IngestError("private_host", `refusing single-label host "${host}"`);
  } else if (host.split(".").some((label) => label === "")) {
    throw new IngestError("invalid_url", `host "${host}" has an empty label`);
  }
  return url;
}

export type LookupFn = (host: string) => Promise<{ address: string }[]>;

const defaultLookup: LookupFn = async (host) => lookup(host, { all: true, verbatim: true });

/** Lexical validation + DNS: every resolved address must be public. */
export async function validateAndResolve(raw: unknown, lookupFn: LookupFn = defaultLookup): Promise<URL> {
  const url = validatePublicHttpsUrl(raw);
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (isIP(host)) return url; // literal already checked
  let answers: { address: string }[];
  try { answers = await lookupFn(host); } catch {
    throw new IngestError("dns_failed", `could not resolve "${host}"`);
  }
  if (!answers.length) throw new IngestError("dns_failed", `"${host}" resolved to no addresses`);
  for (const a of answers) {
    if (isPrivateIp(a.address)) {
      throw new IngestError("private_host", `"${host}" resolves to non-public address ${a.address}; refusing (possible DNS rebinding)`);
    }
  }
  return url;
}

export interface DownloadOptions {
  maxBytes?: number;
  maxRedirects?: number;
  /** Injectable for tests. Must honour redirect:"manual". */
  fetchFn?: typeof fetch;
  lookupFn?: LookupFn;
  signal?: AbortSignal;
  onProgress?: (bytes: number, totalBytes?: number) => void;
  /** Optional probe verification of the .part file before rename. */
  verify?: (partPath: string) => Promise<void>;
}

export interface DownloadResult {
  path: string;
  finalUrl: string;
  redirects: number;
  sizeBytes: number;
  sha256: string;
  contentType?: string;
}

/**
 * Download `rawUrl` to `destPath` atomically. Redirects are followed
 * manually and each hop goes through full validation (lexical + DNS).
 * Note: a TOCTOU window remains between DNS check and connect; the fetch
 * stack re-resolves. This matches the threat model of a local daemon
 * fetching a user-supplied URL (defence in depth, not a sandbox).
 */
export async function downloadUrl(rawUrl: string, destPath: string, opts: DownloadOptions = {}): Promise<DownloadResult> {
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxRedirects = opts.maxRedirects ?? MAX_REDIRECTS;
  const fetchFn = opts.fetchFn ?? fetch;
  const dest = resolve(destPath);
  const part = `${dest}.part`;
  await mkdir(dirname(dest), { recursive: true });

  let current = await validateAndResolve(rawUrl, opts.lookupFn);
  let redirects = 0;
  try {
    for (;;) {
      const res = await fetchFn(current.toString(), {
        redirect: "manual",
        signal: opts.signal,
        headers: { "user-agent": "10xeditor-ingest/0.1 (+local-first; user-requested download)" },
      });
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location");
        await res.body?.cancel().catch(() => {});
        if (!location) throw new IngestError("download_failed", `redirect ${res.status} without Location`);
        redirects += 1;
        if (redirects > maxRedirects) {
          throw new IngestError("too_many_redirects", `more than ${maxRedirects} redirects`);
        }
        // Re-validate EVERY hop: scheme, host, DNS. Downgrade to http and
        // hops to private/metadata hosts are refused here.
        current = await validateAndResolve(new URL(location, current).toString(), opts.lookupFn);
        continue;
      }
      if (!res.ok || !res.body) {
        throw new IngestError("download_failed", `HTTP ${res.status} fetching ${current.hostname}`);
      }
      const declared = Number(res.headers.get("content-length") ?? NaN);
      if (Number.isFinite(declared) && declared > maxBytes) {
        await res.body.cancel().catch(() => {});
        throw new IngestError("too_large", `declared size ${declared} exceeds cap ${maxBytes} bytes`);
      }
      const hash = createHash("sha256");
      let size = 0;
      const out = createWriteStream(part, { flags: "w" });
      // A write stream with no error listener turns a destroy-with-pending-
      // write into an uncaught ERR_STREAM_DESTROYED. Capture instead.
      let streamError: Error | undefined;
      out.on("error", (e) => { streamError ??= e; });
      try {
        for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
          size += chunk.byteLength;
          if (size > maxBytes) {
            throw new IngestError("too_large", `download exceeds cap ${maxBytes} bytes`);
          }
          hash.update(chunk);
          // Write-callback await: backpressure + per-chunk error surface.
          await new Promise<void>((resolvePromise, reject) => {
            out.write(chunk, (e) => (e ? reject(e) : resolvePromise()));
          });
          if (streamError) throw streamError;
          opts.onProgress?.(size, Number.isFinite(declared) ? declared : undefined);
        }
        await new Promise<void>((r, rej) => out.end((e?: Error | null) => (e ? rej(e) : r())));
        if (streamError) throw streamError;
      } catch (e) {
        out.destroy();
        // Wait for the stream to fully close before the outer catch
        // removes the .part file: destroy() is async, and a stream whose
        // open() lands after the rm would recreate the partial file.
        if (!out.closed) await new Promise<void>((r) => out.once("close", () => r()));
        throw e;
      }
      if (size === 0) throw new IngestError("download_failed", "downloaded file is empty");
      if (Number.isFinite(declared) && declared !== size) {
        throw new IngestError("download_failed", `truncated download: got ${size} of ${declared} bytes`);
      }
      if (opts.verify) await opts.verify(part);
      await rename(part, dest);
      const s = await stat(dest);
      return {
        path: dest,
        finalUrl: current.toString(),
        redirects,
        sizeBytes: s.size,
        sha256: hash.digest("hex"),
        contentType: res.headers.get("content-type") ?? undefined,
      };
    }
  } catch (e) {
    await rm(part, { force: true }).catch(() => {});
    throw e;
  }
}
