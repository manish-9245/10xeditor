#!/usr/bin/env node
/**
 * Test report runner: runs unit and/or integration tests file-by-file via
 * `node --test --test-reporter=tap`, parses TAP, and writes a Markdown +
 * JSON report (default test-out/report.md) with:
 *   - pass/fail/skip/todo totals, per suite and per file
 *   - slowest 10 tests and slowest files
 *   - every failure with an error excerpt and a one-file/one-test
 *     reproduction command
 *   - line/branch/function coverage per package when the Node build
 *     supports --experimental-test-coverage (probed, never assumed)
 *   - raw TAP per file under test-out/tap/ for failure archaeology
 *
 * Usage:
 *   node scripts/test-report.mjs              # unit + integration
 *   node scripts/test-report.mjs --unit       # packages/* + apps/* tests
 *   node scripts/test-report.mjs --integration
 *   node scripts/test-report.mjs tests/integration/golden.test.ts
 *   node scripts/test-report.mjs --no-coverage --concurrency 2
 *
 * Exit code mirrors the tests: 0 = all passed, 1 = failures/crashes,
 * 2 = usage/discovery error. Skips/todos are reported, never hidden,
 * but do not fail the run. See docs/testing.md.
 *
 * Files run as separate processes (bounded concurrency) so every test,
 * duration and failure is attributable to exactly one file — TAP alone
 * does not name the file for passing tests. The trade-off is coverage:
 * per-file coverage is merged by taking the best (max) value per source
 * file across runs, which is a lower bound on true union coverage.
 * docs/testing.md gives the single-invocation command for exact union
 * coverage and CI threshold gating.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

/* ---------------- args ---------------- */

const args = process.argv.slice(2);
const opts = {
  unit: false, integration: false, coverage: true,
  concurrency: 4, out: join(repoRoot, "test-out"),
  timeoutSec: 600, files: [],
};
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--unit") opts.unit = true;
  else if (a === "--integration") opts.integration = true;
  else if (a === "--all") { opts.unit = true; opts.integration = true; }
  else if (a === "--no-coverage") opts.coverage = false;
  else if (a === "--coverage") opts.coverage = true;
  else if (a === "--concurrency") opts.concurrency = Number(args[++i]);
  else if (a === "--timeout") opts.timeoutSec = Number(args[++i]);
  else if (a === "--out") opts.out = resolve(repoRoot, args[++i] ?? "");
  else if (a === "--help" || a === "-h") {
    console.log("Usage: node scripts/test-report.mjs [--unit] [--integration] "
      + "[--no-coverage] [--concurrency N] [--timeout SECONDS] [--out DIR] [test files…]");
    process.exit(0);
  } else if (a.startsWith("-")) {
    console.error(`test-report: unknown flag ${a} (try --help)`);
    process.exit(2);
  } else opts.files.push(a);
}
if (!Number.isInteger(opts.concurrency) || opts.concurrency < 1 || opts.concurrency > 32) {
  console.error("test-report: --concurrency must be an integer in 1..32");
  process.exit(2);
}
if (!Number.isFinite(opts.timeoutSec) || opts.timeoutSec <= 0) {
  console.error("test-report: --timeout must be a positive number of seconds");
  process.exit(2);
}
if (!opts.unit && !opts.integration && opts.files.length === 0) {
  opts.unit = true;
  opts.integration = true;
}

/* ---------------- discovery ---------------- */

function testFilesIn(dir) {
  const abs = join(repoRoot, dir);
  if (!existsSync(abs)) return [];
  return readdirSync(abs)
    .filter((n) => n.endsWith(".test.ts") || n.endsWith(".test.mjs") || n.endsWith(".test.js"))
    .sort()
    .map((n) => join(dir, n));
}

function discoverUnit() {
  const files = [];
  for (const base of ["packages", "apps"]) {
    const abs = join(repoRoot, base);
    if (!existsSync(abs)) continue;
    for (const entry of readdirSync(abs).sort()) {
      if (entry === "node_modules") continue;
      const testDir = join(base, entry, "test");
      if (existsSync(join(repoRoot, testDir)) && statSync(join(repoRoot, testDir)).isDirectory()) {
        files.push(...testFilesIn(testDir));
      }
    }
  }
  return files;
}

/** @type {{file: string, suite: string}[]} */
let plan = [];
if (opts.files.length > 0) {
  plan = opts.files.map((f) => ({ file: relative(repoRoot, resolve(repoRoot, f)), suite: "selected" }));
} else {
  if (opts.unit) plan.push(...discoverUnit().map((file) => ({ file, suite: "unit" })));
  if (opts.integration) {
    plan.push(...testFilesIn(join("tests", "integration")).map((file) => ({ file, suite: "integration" })));
  }
}
plan = plan.filter((p, i) => plan.findIndex((q) => q.file === p.file) === i);
const missing = plan.filter((p) => !existsSync(join(repoRoot, p.file)));
if (missing.length > 0) {
  console.error(`test-report: test file(s) not found: ${missing.map((m) => m.file).join(", ")}`);
  process.exit(2);
}
if (plan.length === 0) {
  console.error("test-report: no test files discovered for the requested suite(s).");
  process.exit(2);
}

/* ---------------- coverage support probe ---------------- */

let coverageNote = null;
if (opts.coverage) {
  const probe = spawnSync(process.execPath,
    ["--experimental-test-coverage", "--version"], { encoding: "utf8" });
  if (probe.status !== 0) {
    opts.coverage = false;
    coverageNote = `--experimental-test-coverage not supported by ${process.version}; coverage skipped.`;
  }
}

/* ---------------- TAP parsing ---------------- */

function parseTap(text) {
  const lines = text.split("\n");
  const tests = [];
  const summary = {};
  const coverage = []; // {path, line, branch, funcs}
  let inCoverage = false;
  const covStack = [];
  let current = null; // test awaiting its YAML diagnostics block
  let yamlIndent = null;
  let errorLines = null;

  const flushError = () => {
    if (current && errorLines) current.error = errorLines.join("\n").trim();
    errorLines = null;
  };

  for (const line of lines) {
    if (line.startsWith("# start of coverage report")) { inCoverage = true; continue; }
    if (line.startsWith("# end of coverage report")) { inCoverage = false; continue; }
    if (inCoverage) {
      // "#    cube.ts            |  89.51 |    77.19 |   95.24 | 39-40 …"
      // Leading spaces after "#" encode the directory depth.
      const m = /^#( +)([^|]+?)\s*\|\s*([\d.]*)\s*\|\s*([\d.]*)\s*\|\s*([\d.]*)\s*\|/.exec(line);
      if (m) {
        const depth = m[1].length - 1;
        const name = m[2].trim();
        if (name !== "file" && !/^-+$/.test(name)) {
          covStack.length = depth;
          covStack[depth] = name;
          if (m[3] !== "" && name !== "all files") {
            coverage.push({
              path: covStack.slice(0, depth + 1).join("/"),
              line: Number(m[3]), branch: Number(m[4]), funcs: Number(m[5]),
            });
          }
        }
      }
      continue;
    }

    const summaryMatch = /^# (tests|suites|pass|fail|cancelled|skipped|todo|duration_ms) ([\d.]+)$/.exec(line);
    if (summaryMatch) {
      summary[summaryMatch[1]] = Number(summaryMatch[2]);
      continue;
    }

    const result = /^(\s*)(not )?ok \d+ - (.*?)(?: # (SKIP|TODO)\b.*)?$/.exec(line);
    if (result) {
      flushError();
      current = {
        name: result[3],
        ok: !result[2],
        directive: result[4] ?? null, // SKIP | TODO | null
        durationMs: null, type: "test", location: null, error: null,
      };
      tests.push(current);
      yamlIndent = null;
      continue;
    }

    if (current) {
      const yamlStart = /^(\s+)---$/.exec(line);
      if (yamlStart) { yamlIndent = yamlStart[1].length; continue; }
      if (yamlIndent !== null) {
        if (new RegExp(`^ {${yamlIndent}}\\.\\.\\.$`).test(line)) {
          flushError();
          yamlIndent = null;
          continue;
        }
        const field = new RegExp(`^ {${yamlIndent}}(duration_ms|type|location|failureType): (.+)$`).exec(line);
        if (field) {
          flushError();
          if (field[1] === "duration_ms") current.durationMs = Number(field[2]);
          else if (field[1] === "type") current.type = field[2].replace(/'/g, "");
          else if (field[1] === "location") current.location = field[2].replace(/'/g, "");
          else current.failureType = field[2].replace(/'/g, "");
          continue;
        }
        if (new RegExp(`^ {${yamlIndent}}error: \\|-?$`).test(line)) {
          errorLines = [];
          continue;
        }
        if (errorLines !== null) {
          // Error block lines are indented past the YAML keys.
          const stripped = line.startsWith(" ".repeat(yamlIndent + 2))
            ? line.slice(yamlIndent + 2) : line.trimStart();
          if (/^(code|name|expected|actual|operator|stack):/.test(stripped)) flushError();
          else { errorLines.push(stripped); continue; }
        }
      }
    }
  }
  flushError();
  return { tests: tests.filter((t) => t.type !== "suite"), summary, coverage };
}

/* ---------------- running ---------------- */

function runFile(entry) {
  return new Promise((resolvePromise) => {
    const started = Date.now();
    const nodeArgs = ["--test", "--test-reporter=tap"];
    if (opts.coverage) nodeArgs.push("--experimental-test-coverage");
    nodeArgs.push(entry.file);
    const child = spawn(process.execPath, nodeArgs, {
      cwd: repoRoot,
      env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" },
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, opts.timeoutSec * 1000);
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolvePromise({
        ...entry, exitCode: null, wallMs: Date.now() - started,
        stdout, stderr: `${stderr}\nspawn error: ${err.message}`, timedOut,
      });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({
        ...entry, exitCode: code, wallMs: Date.now() - started,
        stdout, stderr, timedOut,
      });
    });
  });
}

async function runAll(entries) {
  const results = new Array(entries.length);
  let next = 0;
  async function worker() {
    while (next < entries.length) {
      const i = next++;
      results[i] = await runFile(entries[i]);
      const r = results[i];
      const s = parseTap(r.stdout).summary;
      const verdict = r.timedOut ? "TIMEOUT"
        : (s.fail ?? 0) > 0 || r.exitCode !== 0 ? "FAIL" : "ok";
      console.log(`  [${verdict}] ${r.file} (${(r.wallMs / 1000).toFixed(2)}s)`);
    }
  }
  await Promise.all(Array.from(
    { length: Math.min(opts.concurrency, entries.length) }, () => worker()));
  return results;
}

/* ---------------- report helpers ---------------- */

const fmtMs = (ms) => (ms === null || ms === undefined ? "—"
  : ms < 1000 ? `${ms.toFixed(0)}ms` : `${(ms / 1000).toFixed(2)}s`);
const escCell = (s) => String(s).replace(/\|/g, "\\|").replace(/\n/g, " ");
const shellQuote = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
const regexEscape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const reproFor = (file, name) => (name
  ? `node --test --test-name-pattern=${shellQuote(regexEscape(name))} ${file}`
  : `node --test ${file}`);

function sourceLineCount(path) {
  try {
    return readFileSync(join(repoRoot, path), "utf8").split("\n").length;
  } catch {
    return 0;
  }
}

/* ---------------- main ---------------- */

console.log(`test-report: ${plan.length} file(s), concurrency ${opts.concurrency}, `
  + `coverage ${opts.coverage ? "on" : "off"} (${process.version})`);
const startedAt = new Date();
const raw = await runAll(plan);
const wallMs = Date.now() - startedAt.getTime();

const tapDir = join(opts.out, "tap");
mkdirSync(tapDir, { recursive: true });

const files = raw.map((r) => {
  const parsed = parseTap(r.stdout);
  const s = parsed.summary;
  const crashed = r.timedOut || (r.exitCode !== 0 && (s.fail ?? 0) === 0);
  const tapName = `${r.file.replace(/[^A-Za-z0-9]+/g, "_")}.tap`;
  writeFileSync(join(tapDir, tapName),
    r.stdout + (r.stderr ? `\n# --- stderr ---\n${r.stderr}` : ""));
  return {
    ...r,
    tapFile: relative(repoRoot, join(tapDir, tapName)),
    tests: parsed.tests.map((t) => ({ ...t, file: r.file, suite: r.suite })),
    coverageRows: parsed.coverage,
    crashed,
    counts: {
      tests: s.tests ?? parsed.tests.length,
      pass: s.pass ?? parsed.tests.filter((t) => t.ok && !t.directive).length,
      fail: s.fail ?? parsed.tests.filter((t) => !t.ok).length,
      skipped: s.skipped ?? parsed.tests.filter((t) => t.directive === "SKIP").length,
      todo: s.todo ?? parsed.tests.filter((t) => t.directive === "TODO").length,
      cancelled: s.cancelled ?? 0,
    },
    durationMs: s.duration_ms ?? r.wallMs,
  };
});

const allTests = files.flatMap((f) => f.tests);
const totals = files.reduce((acc, f) => {
  for (const k of Object.keys(acc)) acc[k] += f.counts[k] ?? 0;
  return acc;
}, { tests: 0, pass: 0, fail: 0, skipped: 0, todo: 0, cancelled: 0 });
const failures = allTests.filter((t) => !t.ok);
const skipped = allTests.filter((t) => t.directive === "SKIP" || t.directive === "TODO");
const crashedFiles = files.filter((f) => f.crashed);
const slowestTests = [...allTests]
  .filter((t) => t.durationMs !== null)
  .sort((a, b) => b.durationMs - a.durationMs).slice(0, 10);
const slowestFiles = [...files].sort((a, b) => b.durationMs - a.durationMs).slice(0, 10);
const failed = totals.fail > 0 || crashedFiles.length > 0;

/* Coverage merge: the best-line-coverage run per source file is canonical.
 * (Per-metric max would inflate branch%: Node reports branch 100% for a
 * file that was imported but whose functions never ran.) Still a lower
 * bound on true union coverage across files. */
const coverageByPath = new Map();
for (const f of files) {
  for (const row of f.coverageRows) {
    const prev = coverageByPath.get(row.path);
    if (!prev) coverageByPath.set(row.path, { ...row, runs: 1 });
    else {
      prev.runs++;
      if (row.line > prev.line) {
        prev.line = row.line;
        prev.branch = row.branch;
        prev.funcs = row.funcs;
      }
    }
  }
}
const packageOf = (path) => {
  const m = /^(packages|apps)\/([^/]+)\/src\//.exec(path);
  return m ? `${m[1]}/${m[2]}` : "(other)";
};
const coverageByPackage = new Map();
for (const row of coverageByPath.values()) {
  const pkg = packageOf(row.path);
  if (!coverageByPackage.has(pkg)) coverageByPackage.set(pkg, []);
  coverageByPackage.get(pkg).push(row);
}
function weighted(rows, key) {
  let num = 0;
  let den = 0;
  for (const row of rows) {
    const w = Math.max(1, sourceLineCount(row.path));
    num += row[key] * w;
    den += w;
  }
  return den ? num / den : 0;
}
const packageCoverage = [...coverageByPackage.entries()]
  .map(([pkg, rows]) => ({
    package: pkg,
    files: rows.length,
    line: weighted(rows, "line"),
    branch: weighted(rows, "branch"),
    funcs: weighted(rows, "funcs"),
    worstFile: [...rows].sort((a, b) => a.line - b.line)[0],
  }))
  .sort((a, b) => a.package.localeCompare(b.package));
const worstCoverageFiles = [...coverageByPath.values()]
  .sort((a, b) => a.line - b.line).slice(0, 15);

/* ---------------- markdown report ---------------- */

const suites = [...new Set(files.map((f) => f.suite))];
const md = [];
md.push("# 10xeditor test report", "");
md.push(`- Generated: ${startedAt.toISOString()} · Node ${process.version} · `
  + `wall time ${fmtMs(wallMs)} · concurrency ${opts.concurrency}`);
md.push(`- Result: **${failed ? "FAIL" : "PASS"}** — ${totals.pass} passed, `
  + `${totals.fail} failed, ${totals.skipped} skipped, ${totals.todo} todo, `
  + `${totals.cancelled} cancelled, ${totals.tests} tests in ${files.length} file(s)`
  + (crashedFiles.length ? `, ${crashedFiles.length} crashed/timed-out file(s)` : ""));
md.push(`- Coverage: ${opts.coverage
  ? "on (`--experimental-test-coverage`, merged per-file best values — a lower bound on union coverage)"
  : `off${coverageNote ? ` — ${coverageNote}` : ""}`}`);
md.push("");
md.push("## Per suite", "");
md.push("| Suite | Files | Tests | Pass | Fail | Skip | Todo | Duration |");
md.push("|---|---:|---:|---:|---:|---:|---:|---:|");
for (const suite of suites) {
  const fs = files.filter((f) => f.suite === suite);
  const sum = (k) => fs.reduce((n, f) => n + f.counts[k], 0);
  md.push(`| ${suite} | ${fs.length} | ${sum("tests")} | ${sum("pass")} | ${sum("fail")} `
    + `| ${sum("skipped")} | ${sum("todo")} | ${fmtMs(fs.reduce((n, f) => n + f.durationMs, 0))} |`);
}
md.push("", "## Per file", "");
md.push("| File | Suite | Tests | Pass | Fail | Skip | Todo | Duration | Raw TAP |");
md.push("|---|---|---:|---:|---:|---:|---:|---:|---|");
for (const f of files) {
  md.push(`| \`${f.file}\`${f.crashed ? " ⚠ crashed" : ""} | ${f.suite} | ${f.counts.tests} `
    + `| ${f.counts.pass} | ${f.counts.fail} | ${f.counts.skipped} | ${f.counts.todo} `
    + `| ${fmtMs(f.durationMs)} | \`${f.tapFile}\` |`);
}

md.push("", "## Slowest tests", "");
if (slowestTests.length === 0) md.push("No timed tests.");
else {
  md.push("| Duration | Test | File |");
  md.push("|---:|---|---|");
  for (const t of slowestTests) {
    md.push(`| ${fmtMs(t.durationMs)} | ${escCell(t.name)} | \`${t.file}\` |`);
  }
}
md.push("", "## Slowest files", "");
md.push("| Duration | File | Tests |");
md.push("|---:|---|---:|");
for (const f of slowestFiles) md.push(`| ${fmtMs(f.durationMs)} | \`${f.file}\` | ${f.counts.tests} |`);

md.push("", "## Failures", "");
if (failures.length === 0 && crashedFiles.length === 0) {
  md.push("None. 🎉", "");
} else {
  for (const t of failures) {
    md.push(`### ✗ ${t.name}`, "");
    md.push(`- File: \`${t.file}\`${t.location ? ` · location \`${t.location}\`` : ""}`);
    md.push(`- Reproduce: \`${reproFor(t.file, t.name)}\``);
    if (t.error) {
      md.push("", "```", ...t.error.split("\n").slice(0, 12), "```");
    }
    md.push("");
  }
  for (const f of crashedFiles) {
    md.push(`### ⚠ ${f.file} ${f.timedOut ? `timed out after ${opts.timeoutSec}s` : `exited ${f.exitCode} without a TAP failure`}`, "");
    md.push(`- Reproduce: \`${reproFor(f.file)}\``);
    md.push(`- Raw TAP/stderr: \`${f.tapFile}\``);
    const tail = (f.stderr || f.stdout).trim().split("\n").slice(-12);
    if (tail.length) md.push("", "```", ...tail, "```");
    md.push("");
  }
}

md.push("## Skipped / todo", "");
if (skipped.length === 0) md.push("None — every discovered test ran.");
else {
  md.push("Skips are listed, never silently dropped (flake policy: docs/testing.md).", "");
  for (const t of skipped.slice(0, 50)) md.push(`- [${t.directive}] ${escCell(t.name)} — \`${t.file}\``);
  if (skipped.length > 50) md.push(`- … and ${skipped.length - 50} more`);
}

md.push("", "## Coverage by package", "");
if (!opts.coverage) {
  md.push(coverageNote ?? "Coverage disabled for this run (`--no-coverage`).");
} else if (packageCoverage.length === 0) {
  md.push("Coverage was enabled but no coverage rows were parsed — check the raw TAP files.");
} else {
  md.push("Per-file runs merged by best value per source file, weighted by source "
    + "lines. This is a **lower bound** on true union coverage; see "
    + "docs/testing.md for the exact single-invocation command and thresholds.", "");
  md.push("| Package | Source files seen | Line % (≥) | Branch % (≥) | Funcs % (≥) | Worst file |");
  md.push("|---|---:|---:|---:|---:|---|");
  for (const p of packageCoverage) {
    md.push(`| \`${p.package}\` | ${p.files} | ${p.line.toFixed(1)} | ${p.branch.toFixed(1)} `
      + `| ${p.funcs.toFixed(1)} | \`${p.worstFile.path}\` (${p.worstFile.line.toFixed(1)}%) |`);
  }
  md.push("", "### Lowest-covered source files", "");
  md.push("| Line % (≥) | Branch % | Funcs % | File |");
  md.push("|---:|---:|---:|---|");
  for (const row of worstCoverageFiles) {
    md.push(`| ${row.line.toFixed(1)} | ${row.branch.toFixed(1)} | ${row.funcs.toFixed(1)} | \`${row.path}\` |`);
  }
  md.push("", "Files never imported by any run do not appear above — absence "
    + "is not 0% in this table, it is invisible. The union-coverage command "
    + "in docs/testing.md uses `--test-coverage-include` to surface them.");
}

md.push("", "## How to re-run", "");
md.push("```sh");
md.push("npm test                    # unit suite");
md.push("npm run test:integration    # integration suite (incl. goldens)");
md.push("npm run test:all            # both");
md.push("npm run test:report         # this report (unit + integration + coverage)");
md.push("node scripts/test-report.mjs --unit");
md.push("node scripts/test-report.mjs tests/integration/golden.test.ts");
md.push("```", "");

mkdirSync(opts.out, { recursive: true });
const reportMd = join(opts.out, "report.md");
const reportJson = join(opts.out, "report.json");
writeFileSync(reportMd, `${md.join("\n")}\n`);
writeFileSync(reportJson, `${JSON.stringify({
  generatedAt: startedAt.toISOString(),
  node: process.version,
  wallMs,
  result: failed ? "fail" : "pass",
  totals,
  files: files.map((f) => ({
    file: f.file, suite: f.suite, exitCode: f.exitCode, crashed: f.crashed,
    timedOut: f.timedOut, durationMs: f.durationMs, counts: f.counts, tapFile: f.tapFile,
  })),
  slowestTests: slowestTests.map((t) => ({ name: t.name, file: t.file, durationMs: t.durationMs })),
  failures: failures.map((t) => ({
    name: t.name, file: t.file, location: t.location, error: t.error,
    reproduce: reproFor(t.file, t.name),
  })),
  skipped: skipped.map((t) => ({ name: t.name, file: t.file, directive: t.directive })),
  coverage: {
    enabled: opts.coverage,
    note: coverageNote,
    byPackage: packageCoverage.map((p) => ({
      package: p.package, files: p.files,
      line: Number(p.line.toFixed(2)), branch: Number(p.branch.toFixed(2)),
      funcs: Number(p.funcs.toFixed(2)),
      worstFile: { path: p.worstFile.path, line: p.worstFile.line },
    })),
    byFile: [...coverageByPath.values()].sort((a, b) => a.path.localeCompare(b.path)),
  },
}, null, 2)}\n`);

console.log(`\ntest-report: ${failed ? "FAIL" : "PASS"} — ${totals.pass} passed, `
  + `${totals.fail} failed, ${totals.skipped} skipped, ${totals.todo} todo `
  + `(${totals.tests} tests, ${files.length} files, ${fmtMs(wallMs)} wall)`);
if (slowestTests.length) {
  console.log(`  slowest test: ${fmtMs(slowestTests[0].durationMs)} — ${slowestTests[0].name} (${slowestTests[0].file})`);
}
for (const t of failures.slice(0, 10)) {
  console.log(`  ✗ ${t.name}\n    reproduce: ${reproFor(t.file, t.name)}`);
}
for (const f of crashedFiles) {
  console.log(`  ⚠ ${f.file} ${f.timedOut ? "timed out" : `crashed (exit ${f.exitCode})`}`
    + `\n    reproduce: ${reproFor(f.file)}`);
}
if (opts.coverage && packageCoverage.length) {
  console.log("  coverage (line %, lower bound): "
    + packageCoverage.map((p) => `${p.package} ${p.line.toFixed(0)}%`).join(" · "));
}
console.log(`  report: ${relative(repoRoot, reportMd)} (+ report.json, raw TAP in ${relative(repoRoot, tapDir)}/)`);
process.exit(failed ? 1 : 0);
