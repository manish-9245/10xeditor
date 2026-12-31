#!/usr/bin/env node
/**
 * Regenerate tests/golden/*.json from tests/integration/golden.test.ts
 * and print a human-reviewable diff summary.
 *
 *   npm run test:goldens:update
 *
 * Goldens are expectations a human reviews like code, so this refuses to
 * run in CI: a CI job that rewrites its own expectations can never fail,
 * which would silently delete the protection goldens exist to provide.
 * Update locally, read the diff, commit it with the change that caused it.
 * See docs/testing.md §Golden review workflow.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const goldenDir = join(repoRoot, "tests", "golden");
const goldenTest = join(repoRoot, "tests", "integration", "golden.test.ts");

const ciVars = ["CI", "GITHUB_ACTIONS", "GITLAB_CI", "BUILDKITE", "CIRCLECI", "TF_BUILD"];
const inCi = ciVars.some((k) => process.env[k] && process.env[k] !== "false" && process.env[k] !== "0");
if (inCi) {
  console.error(
    "update-goldens: refusing to run in CI.\n"
    + "Goldens must be updated locally and reviewed in the diff; "
    + "a CI job rewriting its own expectations can never fail.\n"
    + "Run `npm run test:goldens:update` on your machine instead.",
  );
  process.exit(2);
}

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log("Usage: node scripts/update-goldens.mjs\n"
    + "Regenerates tests/golden/*.json (UPDATE_GOLDENS=1) and prints a diff summary.\n"
    + "Refuses in CI. Review the diff before committing — see docs/testing.md.");
  process.exit(0);
}

function snapshot() {
  const map = new Map();
  if (existsSync(goldenDir)) {
    for (const name of readdirSync(goldenDir).filter((n) => n.endsWith(".json")).sort()) {
      map.set(name, readFileSync(join(goldenDir, name), "utf8"));
    }
  }
  return map;
}

/** Dotted paths whose values differ between two parsed JSON values (capped). */
function changedPaths(before, after, path = "", out = []) {
  if (out.length >= 30) return out;
  if (JSON.stringify(before) === JSON.stringify(after)) return out;
  const bothObjects = before && after
    && typeof before === "object" && typeof after === "object";
  if (!bothObjects) {
    out.push(`${path || "(root)"}: ${truncate(before)} -> ${truncate(after)}`);
    return out;
  }
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  for (const k of keys) {
    changedPaths(before[k], after[k], path ? `${path}.${k}` : k, out);
    if (out.length >= 30) break;
  }
  return out;
}

function truncate(value) {
  const s = JSON.stringify(value) ?? "undefined";
  return s.length > 72 ? `${s.slice(0, 69)}…` : s;
}

const before = snapshot();
console.log(`update-goldens: regenerating ${before.size} existing golden(s) via golden.test.ts …\n`);

const run = spawnSync(process.execPath, ["--test", goldenTest], {
  cwd: repoRoot,
  stdio: "inherit",
  env: { ...process.env, UPDATE_GOLDENS: "1" },
});
if (run.error) {
  console.error(`update-goldens: failed to launch node --test: ${run.error.message}`);
  process.exit(2);
}

const after = snapshot();
console.log("\nupdate-goldens: diff summary");
let changed = 0;
for (const name of [...new Set([...before.keys(), ...after.keys()])].sort()) {
  const b = before.get(name);
  const a = after.get(name);
  if (b === a) {
    console.log(`  unchanged  tests/golden/${name}`);
    continue;
  }
  changed++;
  if (b === undefined) {
    console.log(`  CREATED    tests/golden/${name} (${a.split("\n").length - 1} lines)`);
    continue;
  }
  if (a === undefined) {
    console.log(`  DELETED    tests/golden/${name} (was ${b.split("\n").length - 1} lines)`);
    continue;
  }
  const bLines = b.split("\n").length - 1;
  const aLines = a.split("\n").length - 1;
  console.log(`  CHANGED    tests/golden/${name} (${bLines} -> ${aLines} lines)`);
  try {
    for (const p of changedPaths(JSON.parse(b), JSON.parse(a))) {
      console.log(`      ${p}`);
    }
  } catch {
    console.log("      (previous golden was not valid JSON; inspect the file diff)");
  }
}

if (run.status !== 0) {
  console.error(
    `\nupdate-goldens: golden test exited ${run.status} — goldens may be partially `
    + "written. Fix the failure and re-run; do not commit a partial update.",
  );
  process.exit(run.status ?? 1);
}
if (changed === 0) {
  console.log("\nNo golden changed. Nothing to review or commit.");
} else {
  console.log(
    `\n${changed} golden file(s) changed. Review before committing:\n`
    + "  git diff tests/golden/\n"
    + "Every changed value should be explainable by the code change that "
    + "caused it (docs/testing.md §Golden review workflow). Then re-run "
    + "`node --test tests/integration/golden.test.ts` to confirm green.",
  );
}
process.exit(0);
