/**
 * Ingest URL-security integration tests.
 *
 * A local mock HTTP server on 127.0.0.1 plays the role of the public
 * internet: the injected fetchFn rewrites https://media.example.test/…
 * to the mock (and records every call, so tests can prove a private
 * target was never fetched), and the injected lookupFn plays DNS.
 * Nothing here touches the real network or real DNS.
 *
 * Threat model under test (packages/ingest/src/url-security.ts):
 * https-only, no credentials/odd ports, no private/loopback/link-local/
 * metadata hosts, DNS answers checked (rebinding), EVERY redirect hop
 * re-validated (downgrade + redirect-to-private refused), redirect cap,
 * size cap, atomic .part -> rename download with hash + cleanup.
 */
import { test, before, after } from "node:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import {
  IngestError, MAX_REDIRECTS, downloadUrl, isPrivateIp, validateAndResolve,
  validatePublicHttpsUrl, type LookupFn,
} from "../../packages/ingest/src/index.ts";
import {
  guard, makeTempDir, recorderFor, removeDir, seededRng, type Recorder,
} from "./helpers.ts";

// Deterministic payload served by the mock "CDN".
const PAYLOAD = seededRng("ingest-payload").bytes(8_192);
const PAYLOAD_SHA256 = createHash("sha256").update(PAYLOAD).digest("hex");

let mock: Server;
let mockPort: number;
let workDir: string;
/** Paths the mock server actually served, in order. */
const mockHits: string[] = [];

before(async () => {
  workDir = await makeTempDir("tenx-ingest-security");
  mock = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    mockHits.push(url.pathname + url.search);
    const redirect = (location?: string, status = 302): void => {
      res.writeHead(status, location ? { location } : {});
      res.end();
    };
    switch (url.pathname) {
      case "/ok":
        res.writeHead(200, {
          "content-type": "video/mp4",
          "content-length": String(PAYLOAD.length),
        });
        res.end(PAYLOAD);
        return;
      case "/redirect-ok": // relative hop
        redirect("/ok");
        return;
      case "/redirect-absolute": // absolute hop to another public host
        redirect("https://cdn.example.test/ok", 301);
        return;
      case "/chain": { // /chain?left=N -> N redirects, then /ok
        const left = Number(url.searchParams.get("left") ?? "0");
        if (left > 0) redirect(`/chain?left=${left - 1}`);
        else redirect("/ok");
        return;
      }
      case "/loop":
        redirect("/loop");
        return;
      case "/to-metadata":
        redirect("https://169.254.169.254/latest/meta-data");
        return;
      case "/to-private":
        redirect("https://10.0.0.5/internal.mp4");
        return;
      case "/to-loopback":
        redirect("https://127.0.0.1/admin");
        return;
      case "/to-localhost":
        redirect("https://localhost/secret");
        return;
      case "/to-internal-name":
        redirect("https://vault.internal/secret");
        return;
      case "/downgrade":
        redirect("http://media.example.test/ok");
        return;
      case "/to-credentials":
        redirect("https://user:pass@media.example.test/ok");
        return;
      case "/to-odd-port":
        redirect("https://media.example.test:8443/ok");
        return;
      case "/to-rebinding": // public name, private DNS answer (see lookupFn)
        redirect("https://rebinding.example.test/ok");
        return;
      case "/no-location":
        redirect(undefined);
        return;
      case "/big-declared":
        res.writeHead(200, { "content-length": String(PAYLOAD.length) });
        res.end(PAYLOAD);
        return;
      case "/big-streamed": // no content-length: cap must trip mid-stream
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.write(PAYLOAD.subarray(0, 4_096));
        res.end(PAYLOAD.subarray(4_096));
        return;
      case "/empty":
        res.writeHead(200, { "content-length": "0" });
        res.end();
        return;
      case "/truncated": // declares more than it sends, then drops
        res.writeHead(200, { "content-length": String(PAYLOAD.length * 4) });
        res.write(PAYLOAD.subarray(0, 512), () => req.socket.destroy());
        return;
      default:
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("not found");
    }
  });
  await new Promise<void>((resolvePromise) => mock.listen(0, "127.0.0.1", resolvePromise));
  mockPort = (mock.address() as AddressInfo).port;
});

after(async () => {
  mock.closeAllConnections?.();
  await new Promise<void>((resolvePromise) => mock.close(() => resolvePromise()));
  await removeDir(workDir);
});

/** Fake DNS. Unknown *.example.test hosts resolve to a public address. */
const lookupFn: LookupFn = async (host) => {
  switch (host) {
    case "rebinding.example.test":
      return [{ address: "10.0.0.5" }];
    case "mixed.example.test":
      return [{ address: "93.184.216.34" }, { address: "192.168.1.1" }];
    case "v6.example.test":
      return [{ address: "2606:4700:4700::1111" }];
    case "empty.example.test":
      return [];
    case "fail.example.test":
      throw new Error("ENOTFOUND (fake DNS)");
    default:
      return [{ address: "93.184.216.34" }];
  }
};

interface FetchCall { url: string; translated: string; redirect?: string }

/**
 * fetchFn that maps the fake public https hosts onto the local mock and
 * records every call. Anything else is a test bug and throws, which is
 * what keeps the suite hermetic.
 */
function makeFetchFn(calls: FetchCall[]): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (!url.hostname.endsWith(".example.test")) {
      throw new Error(`hermetic fetchFn refusing non-fake host: ${url.toString()}`);
    }
    const translated = `http://127.0.0.1:${mockPort}${url.pathname}${url.search}`;
    calls.push({ url: url.toString(), translated, redirect: init?.redirect });
    return fetch(translated, init);
  }) as typeof fetch;
}

async function expectIngestError(
  rec: Recorder,
  promise: Promise<unknown>,
  code: string,
  what: string,
): Promise<IngestError> {
  try {
    await promise;
  } catch (e) {
    rec.assert(e instanceof IngestError,
      `${what}: expected IngestError(${code}), got ${e instanceof Error ? e.message : String(e)}`,
      { error: String(e) });
    rec.assertEqual((e as IngestError).code, code, `${what}: error code`);
    return e as IngestError;
  }
  return rec.fail(`${what}: expected rejection with code ${code}, but it succeeded`);
}

function expectThrowCode(rec: Recorder, fn: () => unknown, code: string, what: string): void {
  try {
    fn();
  } catch (e) {
    rec.assert(e instanceof IngestError,
      `${what}: expected IngestError(${code}), got ${e instanceof Error ? e.message : String(e)}`,
      { error: String(e) });
    rec.assertEqual((e as IngestError).code, code, `${what}: error code`);
    return;
  }
  rec.fail(`${what}: expected throw with code ${code}, but it succeeded`);
}

async function assertNoArtefacts(rec: Recorder, dest: string, what: string): Promise<void> {
  rec.assert(!existsSync(dest), `${what}: destination must not exist after failure`, { dest });
  rec.assert(!existsSync(`${dest}.part`), `${what}: .part must be cleaned up after failure`,
    { part: `${dest}.part` });
}

test("ingest-security: isPrivateIp covers private/reserved ranges and public boundaries", async (t) => {
  const rec = recorderFor(t, import.meta.url);
  await guard(rec, async () => {
    const nonPublic = [
      // IPv4 private / loopback / link-local / metadata
      "10.0.0.1", "10.255.255.255", "172.16.0.1", "172.31.255.255",
      "192.168.0.1", "127.0.0.1", "127.53.0.1", "169.254.169.254", "169.254.0.1",
      // CGNAT, this-host, special registries, documentation, benchmarking
      "100.64.0.1", "100.127.255.255", "0.0.0.0", "0.1.2.3", "192.0.0.1",
      "192.0.2.1", "198.51.100.1", "203.0.113.1", "198.18.0.1", "192.88.99.1",
      // multicast / reserved / broadcast
      "224.0.0.1", "239.1.1.1", "240.0.0.1", "255.255.255.255",
      // IPv6 loopback/unspecified/ULA/link-local/multicast/documentation/NAT64
      "::1", "::", "fc00::1", "fd12:3456::1", "fe80::1", "febf::1",
      "ff02::1", "2001:db8::1", "64:ff9b::a9fe:a9fe",
      // v4-mapped v6 inherits the v4 verdict (dotted AND canonical hex form:
      // the URL parser rewrites [::ffff:127.0.0.1] to [::ffff:7f00:1])
      "::ffff:127.0.0.1", "::ffff:169.254.169.254", "::ffff:10.0.0.1",
      "::ffff:7f00:1", "::ffff:a9fe:a9fe", "::7f00:1", "0:0:0:0:0:ffff:7f00:0001",
      // not an IP at all -> unsafe in IP contexts
      "not-an-ip", "", "999.1.1.1",
    ];
    for (const ip of nonPublic) {
      rec.assertEqual(isPrivateIp(ip), true, `isPrivateIp(${JSON.stringify(ip)})`);
    }
    const publicIps = [
      "8.8.8.8", "1.1.1.1", "93.184.216.34",
      "172.15.255.255", "172.32.0.1", // just outside 172.16/12
      "192.167.0.1", "192.169.0.1", // either side of 192.168/16
      "100.63.255.255", "100.128.0.1", // either side of CGNAT 100.64/10
      "169.253.0.1", "11.0.0.1", "223.255.255.1",
      "2606:4700:4700::1111", "2001:4860:4860::8888", "::ffff:8.8.8.8", "::ffff:808:808",
    ];
    for (const ip of publicIps) {
      rec.assertEqual(isPrivateIp(ip), false, `isPrivateIp(${JSON.stringify(ip)})`);
    }
    rec.record("isPrivateIp table", { nonPublic: nonPublic.length, public: publicIps.length });
  });
});

test("ingest-security: validatePublicHttpsUrl lexical rules", async (t) => {
  const rec = recorderFor(t, import.meta.url);
  await guard(rec, async () => {
    for (const ok of [
      "https://media.example.test/clip.mp4",
      "https://media.example.test:443/clip.mp4?token=abc#t=1",
      "https://93.184.216.34/clip.mp4",
      "https://[2606:4700:4700::1111]/clip.mp4",
      "https://sub.domain.example.co.uk/a/b.cube",
    ]) {
      const url = validatePublicHttpsUrl(ok);
      rec.assertEqual(url.protocol, "https:", `accepted URL stays https: ${ok}`);
    }

    const cases: [string, string][] = [
      ["http://media.example.test/clip.mp4", "insecure_url"],
      ["ftp://media.example.test/clip.mp4", "insecure_url"],
      ["file:///etc/passwd", "insecure_url"],
      ["https://user:pass@media.example.test/clip.mp4", "invalid_url"],
      ["https://media.example.test:8443/clip.mp4", "invalid_url"],
      ["https://media.example.test:80/clip.mp4", "invalid_url"],
      ["not a url", "invalid_url"],
      ["", "invalid_url"],
      ["https://media.example.test/a b.mp4", "invalid_url"],
      ["https://localhost/clip.mp4", "private_host"],
      ["https://box.local/clip.mp4", "private_host"],
      ["https://vault.internal/clip.mp4", "private_host"],
      ["https://nas.lan/clip.mp4", "private_host"],
      ["https://intranet/clip.mp4", "private_host"], // single-label host
      ["https://127.0.0.1/clip.mp4", "private_host"],
      ["https://169.254.169.254/latest/meta-data", "private_host"],
      ["https://10.0.0.5/clip.mp4", "private_host"],
      ["https://192.168.1.1/clip.mp4", "private_host"],
      ["https://[::1]/clip.mp4", "private_host"],
      ["https://[fe80::1]/clip.mp4", "private_host"],
      ["https://[::ffff:127.0.0.1]/clip.mp4", "private_host"],
      ["https://[::ffff:a9fe:a9fe]/latest/meta-data", "private_host"],
      ["https://[::7f00:1]/clip.mp4", "private_host"],
      ["https://0x7f000001/clip.mp4", "private_host"], // hex IPv4, parser-canonicalised
      ["https://2130706433/clip.mp4", "private_host"], // decimal IPv4
      ["https://0177.0.0.1/clip.mp4", "private_host"], // octal IPv4
    ];
    for (const [raw, code] of cases) {
      expectThrowCode(rec, () => validatePublicHttpsUrl(raw), code, `validate ${raw}`);
    }
    expectThrowCode(rec, () => validatePublicHttpsUrl(undefined), "invalid_url", "validate undefined");
    expectThrowCode(rec, () => validatePublicHttpsUrl(42), "invalid_url", "validate non-string");
  });
});

test("ingest-security: DNS answers are checked (rebinding defence)", async (t) => {
  const rec = recorderFor(t, import.meta.url);
  await guard(rec, async () => {
    const ok = await validateAndResolve("https://media.example.test/clip.mp4", lookupFn);
    rec.assertEqual(ok.hostname, "media.example.test", "public name + public answer passes");

    const v6 = await validateAndResolve("https://v6.example.test/clip.mp4", lookupFn);
    rec.assertEqual(v6.hostname, "v6.example.test", "public IPv6 answer passes");

    await expectIngestError(rec,
      validateAndResolve("https://rebinding.example.test/clip.mp4", lookupFn),
      "private_host", "name resolving to 10.0.0.5");
    await expectIngestError(rec,
      validateAndResolve("https://mixed.example.test/clip.mp4", lookupFn),
      "private_host", "one private answer among public ones still refuses");
    await expectIngestError(rec,
      validateAndResolve("https://empty.example.test/clip.mp4", lookupFn),
      "dns_failed", "name resolving to no addresses");
    await expectIngestError(rec,
      validateAndResolve("https://fail.example.test/clip.mp4", lookupFn),
      "dns_failed", "resolver failure");

    // IP literals were already checked lexically: DNS must not be consulted.
    let lookupCalled = false;
    const literal = await validateAndResolve("https://93.184.216.34/clip.mp4", async () => {
      lookupCalled = true;
      throw new Error("lookup must not be called for IP literals");
    });
    rec.assertEqual(literal.hostname, "93.184.216.34", "public IP literal passes");
    rec.assertEqual(lookupCalled, false, "no DNS lookup for IP literals");
  });
});

test("ingest-security: atomic download success via local mock (hash, progress, verify)", async (t) => {
  const rec = recorderFor(t, import.meta.url);
  await guard(rec, async () => {
    const calls: FetchCall[] = [];
    const dest = join(workDir, "nested", "deep", "clip.mp4");
    const progress: number[] = [];
    let verifySaw: { part: string; partExists: boolean; destExists: boolean } | undefined;

    rec.step("download https://media.example.test/ok through the mock");
    const result = await downloadUrl("https://media.example.test/ok", dest, {
      fetchFn: makeFetchFn(calls),
      lookupFn,
      onProgress: (bytes) => progress.push(bytes),
      verify: async (part) => {
        verifySaw = { part, partExists: existsSync(part), destExists: existsSync(dest) };
      },
    });

    rec.assertEqual(result.path, dest, "result path is the destination");
    rec.assertEqual(result.finalUrl, "https://media.example.test/ok", "final URL");
    rec.assertEqual(result.redirects, 0, "no redirects");
    rec.assertEqual(result.sizeBytes, PAYLOAD.length, "size matches payload");
    rec.assertEqual(result.sha256, PAYLOAD_SHA256, "sha256 matches payload");
    rec.assertEqual(result.contentType, "video/mp4", "content type is reported");
    rec.assertDeepEqual([...(await readFile(dest))], [...PAYLOAD], "file content is byte-identical");
    rec.assert(!existsSync(`${dest}.part`), "no .part left after success");
    rec.assertDeepEqual(await readdir(join(workDir, "nested", "deep")), ["clip.mp4"],
      "only the final file exists (parent dirs were created)");

    rec.assert(verifySaw !== undefined, "verify callback ran");
    rec.assertEqual(verifySaw!.part, `${dest}.part`, "verify receives the .part path");
    rec.assertEqual(verifySaw!.partExists, true, ".part exists during verify");
    rec.assertEqual(verifySaw!.destExists, false,
      "destination does not exist until after verify (atomic rename)");

    rec.assert(progress.length >= 1, "progress was reported");
    rec.assert(progress.every((p, i) => i === 0 || p >= progress[i - 1]),
      "progress is monotonic", { progress });
    rec.assertEqual(progress[progress.length - 1], PAYLOAD.length, "progress ends at full size");

    rec.assertEqual(calls.length, 1, "exactly one fetch");
    rec.assertEqual(calls[0].redirect, "manual", "redirects are handled manually, never by fetch");
    rec.assert(calls.every((c) => c.translated.startsWith(`http://127.0.0.1:${mockPort}/`)),
      "every fetch stayed on the local mock (hermetic)", { calls });
  });
});

test("ingest-security: redirect chains succeed up to the cap, then refuse", async (t) => {
  const rec = recorderFor(t, import.meta.url);
  await guard(rec, async () => {
    const run = async (path: string, name: string, opts: { maxRedirects?: number } = {}) => {
      const calls: FetchCall[] = [];
      const dest = join(workDir, name);
      const result = await downloadUrl(`https://media.example.test${path}`, dest, {
        fetchFn: makeFetchFn(calls), lookupFn, ...opts,
      });
      return { result, calls, dest };
    };

    rec.step("relative redirect");
    const relative = await run("/redirect-ok", "relative.mp4");
    rec.assertEqual(relative.result.redirects, 1, "one relative hop");
    rec.assertEqual(relative.result.finalUrl, "https://media.example.test/ok", "relative hop resolved");
    rec.assertEqual(relative.result.sha256, PAYLOAD_SHA256, "payload intact after redirect");

    rec.step("absolute redirect to another public host");
    const absolute = await run("/redirect-absolute", "absolute.mp4");
    rec.assertEqual(absolute.result.redirects, 1, "one absolute hop");
    rec.assertEqual(absolute.result.finalUrl, "https://cdn.example.test/ok", "cross-host hop followed");
    rec.assertDeepEqual(absolute.calls.map((c) => new URL(c.url).hostname),
      ["media.example.test", "cdn.example.test"], "both hops were fetched in order");

    rec.step(`chain of exactly MAX_REDIRECTS (${MAX_REDIRECTS}) hops`);
    const atCap = await run(`/chain?left=${MAX_REDIRECTS - 1}`, "at-cap.mp4");
    rec.assertEqual(atCap.result.redirects, MAX_REDIRECTS, "redirects at the cap still succeed");
    rec.assertEqual(atCap.result.sha256, PAYLOAD_SHA256, "payload intact at the cap");

    rec.step("one hop past the cap / redirect loop");
    for (const [path, name, opts] of [
      [`/chain?left=${MAX_REDIRECTS}`, "past-cap.mp4", {}],
      ["/loop", "loop.mp4", { maxRedirects: 3 }],
      ["/redirect-ok", "zero-allowed.mp4", { maxRedirects: 0 }],
    ] as const) {
      const calls: FetchCall[] = [];
      const dest = join(workDir, name);
      await expectIngestError(rec,
        downloadUrl(`https://media.example.test${path}`, dest,
          { fetchFn: makeFetchFn(calls), lookupFn, ...opts }),
        "too_many_redirects", `download ${path}`);
      await assertNoArtefacts(rec, dest, `download ${path}`);
    }
  });
});

test("ingest-security: redirect attacks are refused before fetching the target", async (t) => {
  const rec = recorderFor(t, import.meta.url);
  await guard(rec, async () => {
    const attacks: [string, string][] = [
      ["/to-metadata", "private_host"], // cloud metadata 169.254.169.254
      ["/to-private", "private_host"], // 10.0.0.5
      ["/to-loopback", "private_host"], // 127.0.0.1
      ["/to-localhost", "private_host"],
      ["/to-internal-name", "private_host"], // *.internal
      ["/to-rebinding", "private_host"], // public name, private DNS answer
      ["/downgrade", "insecure_url"], // https -> http
      ["/to-credentials", "invalid_url"],
      ["/to-odd-port", "invalid_url"],
      ["/no-location", "download_failed"],
    ];
    for (const [path, code] of attacks) {
      rec.step(`redirect attack ${path} -> ${code}`);
      const calls: FetchCall[] = [];
      const hitsBefore = mockHits.length;
      const dest = join(workDir, `attack${path.replace(/\//g, "-")}.mp4`);
      await expectIngestError(rec,
        downloadUrl(`https://media.example.test${path}`, dest,
          { fetchFn: makeFetchFn(calls), lookupFn }),
        code, `download ${path}`);
      await assertNoArtefacts(rec, dest, `download ${path}`);
      // The redirect target must never be fetched: exactly one fetch (the
      // initial hop) and exactly one mock hit.
      rec.assertEqual(calls.length, 1, `${path}: redirect target was never fetched`);
      rec.assertEqual(mockHits.length, hitsBefore + 1, `${path}: mock saw only the first hop`);
    }

    rec.step("private/metadata/http start URLs never reach fetch at all");
    for (const [url, code] of [
      ["https://169.254.169.254/latest/meta-data", "private_host"],
      ["https://127.0.0.1/clip.mp4", "private_host"],
      ["https://rebinding.example.test/clip.mp4", "private_host"],
      ["http://media.example.test/ok", "insecure_url"],
    ] as const) {
      const calls: FetchCall[] = [];
      const dest = join(workDir, "never-fetched.mp4");
      await expectIngestError(rec,
        downloadUrl(url, dest, { fetchFn: makeFetchFn(calls), lookupFn }),
        code, `download ${url}`);
      rec.assertEqual(calls.length, 0, `${url}: fetchFn was never called`);
      await assertNoArtefacts(rec, dest, `download ${url}`);
    }
  });
});

test("ingest-security: size cap, HTTP errors, empty/truncated bodies clean up", async (t) => {
  const rec = recorderFor(t, import.meta.url);
  await guard(rec, async () => {
    const attempt = async (
      path: string, name: string, opts: Parameters<typeof downloadUrl>[2] = {},
    ): Promise<string> => {
      const dest = join(workDir, name);
      await downloadUrl(`https://media.example.test${path}`, dest, {
        fetchFn: makeFetchFn([]), lookupFn, ...opts,
      });
      return dest;
    };

    rec.step("declared content-length over the cap");
    await expectIngestError(rec,
      attempt("/big-declared", "big-declared.mp4", { maxBytes: 1_024 }),
      "too_large", "declared size over cap");
    await assertNoArtefacts(rec, join(workDir, "big-declared.mp4"), "declared size over cap");

    rec.step("streamed body over the cap (no content-length to trust)");
    await expectIngestError(rec,
      attempt("/big-streamed", "big-streamed.mp4", { maxBytes: 1_024 }),
      "too_large", "streamed size over cap");
    await assertNoArtefacts(rec, join(workDir, "big-streamed.mp4"), "streamed size over cap");

    rec.step("exactly at the cap succeeds");
    const atCap = await attempt("/ok", "at-size-cap.mp4", { maxBytes: PAYLOAD.length });
    rec.assertEqual((await readFile(atCap)).length, PAYLOAD.length, "payload at exactly maxBytes");

    rec.step("HTTP 404 / empty body");
    await expectIngestError(rec, attempt("/missing", "missing.mp4"),
      "download_failed", "HTTP 404");
    await assertNoArtefacts(rec, join(workDir, "missing.mp4"), "HTTP 404");
    await expectIngestError(rec, attempt("/empty", "empty.mp4"),
      "download_failed", "empty body");
    await assertNoArtefacts(rec, join(workDir, "empty.mp4"), "empty body");

    rec.step("truncated body (connection drops mid-download)");
    let truncatedError: unknown;
    try {
      await attempt("/truncated", "truncated.mp4");
    } catch (e) {
      truncatedError = e;
    }
    rec.assert(truncatedError !== undefined, "truncated download must reject");
    rec.record("truncated download error", {
      name: truncatedError instanceof Error ? truncatedError.name : typeof truncatedError,
      code: (truncatedError as { code?: string })?.code,
      message: truncatedError instanceof Error ? truncatedError.message : String(truncatedError),
    });
    await assertNoArtefacts(rec, join(workDir, "truncated.mp4"), "truncated download");

    rec.step("verify failure aborts before the atomic rename");
    await expectIngestError(rec,
      attempt("/ok", "verify-fails.mp4", {
        verify: async () => { throw new IngestError("probe_failed", "not really a video"); },
      }),
      "probe_failed", "verify rejects the download");
    await assertNoArtefacts(rec, join(workDir, "verify-fails.mp4"), "verify failure");

    rec.step("already-aborted signal");
    const controller = new AbortController();
    controller.abort();
    let abortError: unknown;
    try {
      await attempt("/ok", "aborted.mp4", { signal: controller.signal });
    } catch (e) {
      abortError = e;
    }
    rec.assert(abortError !== undefined, "aborted download must reject");
    await assertNoArtefacts(rec, join(workDir, "aborted.mp4"), "aborted download");
  });
});
