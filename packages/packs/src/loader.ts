import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Issue } from "../../core-ir/src/index.ts";
import type { Pack } from "./types.ts";
import { validatePack } from "./validate.ts";

export interface PackLoadError {
  file: string;
  issues: Issue[];
}

export interface PackLoadResult {
  packs: Pack[];
  errors: PackLoadError[];
}

/**
 * Load every *.json pack manifest in a directory. Bad files are reported
 * per-file instead of failing the whole set — one broken community pack
 * should never take down the studio.
 */
export async function loadPacksFromDir(dir: string): Promise<PackLoadResult> {
  const packs: Pack[] = [];
  const errors: PackLoadError[] = [];
  let files: string[];
  try {
    files = (await readdir(dir)).filter((f) => f.endsWith(".json")).sort();
  } catch {
    return { packs, errors: [{ file: dir, issues: [{ severity: "error", code: "pack_dir_missing", path: dir, message: "pack directory not found" }] }] };
  }
  for (const file of files) {
    if ((await lstat(join(dir, file)).catch(() => null))?.isSymbolicLink()) {
      errors.push({ file, issues: [{ severity: "error", code: "symlink_not_allowed", path: file, message: "pack manifest must not be a symlink" }] });
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(join(dir, file), "utf8"));
    } catch (e) {
      errors.push({ file, issues: [{ severity: "error", code: "invalid_json", path: file, message: e instanceof Error ? e.message : "invalid JSON" }] });
      continue;
    }
    const issues = validatePack(parsed).filter((i) => i.severity === "error");
    if (issues.length > 0) errors.push({ file, issues });
    else packs.push(parsed as Pack);
  }
  return { packs, errors };
}

/** The example packs shipped with 10xeditor. */
export async function builtinPacks(): Promise<PackLoadResult> {
  const dir = fileURLToPath(new URL("../examples/", import.meta.url));
  return loadPacksFromDir(dir);
}
