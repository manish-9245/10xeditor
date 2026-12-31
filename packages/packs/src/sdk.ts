/**
 * Pack SDK: validate / install / list / scaffold packs. Declarative packs
 * only — installing copies files, never executes pack code. Symlinks and
 * path traversal are refused so a community pack cannot write outside the
 * install directory or smuggle links to the rest of the disk.
 */
import { copyFile, lstat, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { Issue } from "../../core-ir/src/index.ts";
import {
  PACK_EVAL_FILENAME, PACK_ID_PATTERN, PACK_KINDS, PACK_MANIFEST_FILENAME,
  PACK_MAX_BYTES, PACK_MAX_FILES, PACK_README_FILENAME, PACK_SKIP_DIRS,
  type Pack, type PackKind,
} from "./types.ts";

export { PACK_KINDS };
import { validatePack } from "./validate.ts";

export class PackSdkError extends Error {
  code: string;
  issues?: Issue[];
  constructor(code: string, message: string, issues?: Issue[]) {
    super(message);
    this.name = "PackSdkError";
    this.code = code;
    this.issues = issues;
  }
}


export function defaultInstallDir(env: Record<string, string | undefined> = process.env): string {
  return env.TENX_PACKS_DIR ? resolve(env.TENX_PACKS_DIR) : join(homedir(), ".10xeditor", "packs");
}

/** Resolve `parts` inside `base`, refusing anything that escapes it. */
export function resolveInside(base: string, ...parts: string[]): string {
  const root = resolve(base);
  const target = resolve(root, ...parts);
  if (target !== root && !target.startsWith(root + sep)) {
    throw new PackSdkError("path_traversal", `refusing path outside ${root}: ${parts.join("/")}`);
  }
  return target;
}

/**
 * Like resolveInside, but also refuses when any existing component of
 * the target below `base` is a symlink. resolveInside alone is lexical:
 * a planted `<installDir>/<kind>` symlink would redirect installs (and
 * the force-reinstall `rm -rf`) outside the install directory. `base`
 * itself may be a symlink (the user chose it); components below it may not.
 */
export async function resolveInsideNoSymlinks(base: string, ...parts: string[]): Promise<string> {
  const root = resolve(base);
  const target = resolveInside(root, ...parts);
  const rel = relative(root, target);
  if (rel) {
    let current = root;
    for (const part of rel.split(sep)) {
      current = join(current, part);
      const info = await lstat(current).catch(() => null);
      if (!info) break; // deeper components cannot exist yet
      if (info.isSymbolicLink()) {
        throw new PackSdkError("symlink_not_allowed", `refusing symlinked path component: ${current}`);
      }
    }
  }
  return target;
}

export interface PackValidation {
  ok: boolean;
  pack?: Pack;
  issues: Issue[];
  manifestPath?: string;
  rootDir?: string;
}

async function findManifest(source: string): Promise<{ manifestPath: string; rootDir: string }> {
  const abs = resolve(source);
  const info = await stat(abs).catch(() => null);
  if (!info) throw new PackSdkError("not_found", `pack path not found: ${source}`);
  if (info.isFile()) {
    if (!abs.endsWith(".json")) throw new PackSdkError("invalid_pack_path", `pack file must be a .json manifest: ${source}`);
    return { manifestPath: abs, rootDir: dirname(abs) };
  }
  const packJson = join(abs, PACK_MANIFEST_FILENAME);
  if (await stat(packJson).catch(() => null)) return { manifestPath: packJson, rootDir: abs };
  const jsons = (await readdir(abs)).filter((f) => f.endsWith(".json") && f !== PACK_EVAL_FILENAME).sort();
  if (jsons.length === 1) return { manifestPath: join(abs, jsons[0]), rootDir: abs };
  throw new PackSdkError(
    "manifest_not_found",
    jsons.length === 0
      ? `no pack.json (or single manifest .json) in ${source}`
      : `multiple .json files in ${source} and no pack.json; rename the manifest to pack.json`,
  );
}

async function walk(dir: string, out: { files: string[]; symlinks: string[]; bytes: number }): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (PACK_SKIP_DIRS.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) out.symlinks.push(path);
    else if (entry.isDirectory()) await walk(path, out);
    else if (entry.isFile()) {
      out.files.push(path);
      out.bytes += (await stat(path)).size;
    }
  }
}

/** Validate a pack directory or manifest file. Reuses validatePack for the
 *  manifest itself and adds layout checks (README, eval.json, symlinks). */
export async function validatePackPath(source: string): Promise<PackValidation> {
  let manifestPath: string;
  let rootDir: string;
  try {
    ({ manifestPath, rootDir } = await findManifest(source));
  } catch (e) {
    if (e instanceof PackSdkError) {
      return { ok: false, issues: [{ severity: "error", code: e.code, path: source, message: e.message }] };
    }
    throw e;
  }
  const issues: Issue[] = [];
  if ((await lstat(manifestPath).catch(() => null))?.isSymbolicLink()) {
    issues.push({ severity: "error", code: "symlink_not_allowed", path: manifestPath, message: "pack manifest must not be a symlink" });
    return { ok: false, issues, manifestPath, rootDir };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(manifestPath, "utf8"));
  } catch (e) {
    issues.push({ severity: "error", code: "invalid_json", path: manifestPath, message: e instanceof Error ? e.message : "invalid JSON" });
    return { ok: false, issues, manifestPath, rootDir };
  }
  issues.push(...validatePack(parsed));

  // Detect directory-vs-file from the source itself: a directory whose name
  // happens to match its manifest (e.g. "pack.json/") is still a directory
  // and must get the size/eval/symlink checks.
  const sourceIsDir = (await stat(resolve(source)).catch(() => null))?.isDirectory() ?? false;
  if (sourceIsDir) {
    const scan = { files: [] as string[], symlinks: [] as string[], bytes: 0 };
    await walk(rootDir, scan);
    for (const link of scan.symlinks) {
      issues.push({ severity: "error", code: "symlink_not_allowed", path: link, message: "packs must not contain symlinks" });
    }
    if (scan.files.length > PACK_MAX_FILES) {
      issues.push({ severity: "error", code: "pack_too_large", path: rootDir, message: `pack has ${scan.files.length} files (max ${PACK_MAX_FILES})` });
    }
    if (scan.bytes > PACK_MAX_BYTES) {
      issues.push({ severity: "error", code: "pack_too_large", path: rootDir, message: `pack is ${scan.bytes} bytes (max ${PACK_MAX_BYTES})` });
    }
    if (!scan.files.some((f) => basename(f).toLowerCase() === PACK_README_FILENAME.toLowerCase())) {
      issues.push({ severity: "warning", code: "missing_readme", path: rootDir, message: "pack should ship a README.md (usage, before/after, rights declaration)" });
    }
    const evalPath = join(rootDir, PACK_EVAL_FILENAME);
    if (await stat(evalPath).catch(() => null)) {
      try {
        JSON.parse(await readFile(evalPath, "utf8"));
      } catch {
        issues.push({ severity: "error", code: "invalid_json", path: evalPath, message: "eval.json is not valid JSON" });
      }
    }
  }
  const ok = !issues.some((i) => i.severity === "error");
  return { ok, pack: ok ? (parsed as Pack) : undefined, issues, manifestPath, rootDir };
}

export interface InstallOptions {
  installDir?: string;
  force?: boolean;
}
export interface InstalledPack {
  pack: Pack;
  path: string;
  installDir: string;
}

/** Install a pack dir/manifest into `<installDir>/<kind>/<pack-id>/` (ids are unique per kind). */
export async function installPack(source: string, opts: InstallOptions = {}): Promise<InstalledPack> {
  const installDir = resolve(opts.installDir ?? defaultInstallDir());
  const validation = await validatePackPath(source);
  if (!validation.ok || !validation.pack || !validation.manifestPath || !validation.rootDir) {
    throw new PackSdkError(
      "invalid_pack",
      `refusing to install invalid pack: ${validation.issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`,
      validation.issues,
    );
  }
  const pack = validation.pack;
  // pack.id is kebab-case (validatePack), and resolveInside double-checks.
  // Namespace by kind: ids are only unique per kind, so a grade and a genre
  // may share an id without colliding or force-replacing each other.
  const dest = await resolveInsideNoSymlinks(installDir, pack.kind, pack.id);
  if (dest === installDir) throw new PackSdkError("path_traversal", "pack id resolves to the install directory itself");
  // Legacy flat layout (<installDir>/<id>/, still listed by
  // listInstalledPacks): reinstalling must not leave a duplicate behind.
  // An id equal to a kind name is ambiguous with the kind namespace
  // directory, so legacy handling is skipped for those.
  const legacyDest = (PACK_KINDS as readonly string[]).includes(pack.id)
    ? null
    : await resolveInsideNoSymlinks(installDir, pack.id);
  const legacyExisting = legacyDest
    ? await stat(join(legacyDest, PACK_MANIFEST_FILENAME)).catch(() => null)
    : null;
  const existing = await stat(dest).catch(() => null);
  if ((existing || legacyExisting) && !opts.force) {
    throw new PackSdkError("already_installed",
      `pack "${pack.id}" is already installed at ${existing ? dest : legacyDest} (use --force to replace)`);
  }
  if (legacyExisting && legacyDest) await rm(legacyDest, { recursive: true, force: true });
  if (existing) await rm(dest, { recursive: true, force: true });
  await mkdir(dest, { recursive: true });

  const sourceIsFile = (await stat(resolve(source)).catch(() => null))?.isFile() ?? false;
  if (sourceIsFile) {
    await copyFile(validation.manifestPath, join(dest, PACK_MANIFEST_FILENAME));
  } else {
    const scan = { files: [] as string[], symlinks: [] as string[], bytes: 0 };
    await walk(validation.rootDir, scan);
    if (scan.symlinks.length > 0) {
      await rm(dest, { recursive: true, force: true });
      throw new PackSdkError("symlink_not_allowed", `pack contains symlinks: ${scan.symlinks.join(", ")}`);
    }
    for (const file of scan.files) {
      const rel = file.slice(validation.rootDir.length + 1);
      const target = resolveInside(dest, rel);
      await mkdir(dirname(target), { recursive: true });
      // The manifest always lands as pack.json, whatever it was called.
      await copyFile(file, file === validation.manifestPath ? join(dest, PACK_MANIFEST_FILENAME) : target);
    }
  }
  return { pack, path: dest, installDir };
}

export interface ListInstalledResult {
  packs: InstalledPack[];
  errors: { file: string; issues: Issue[] }[];
  installDir: string;
}

export async function listInstalledPacks(installDir: string = defaultInstallDir()): Promise<ListInstalledResult> {
  const root = resolve(installDir);
  const packs: InstalledPack[] = [];
  const errors: ListInstalledResult["errors"] = [];
  let entries: string[];
  try {
    entries = (await readdir(root)).sort();
  } catch {
    return { packs, errors, installDir: root };
  }
  const consider = async (path: string) => {
    const result = await validatePackPath(path);
    if (result.ok && result.pack) packs.push({ pack: result.pack, path, installDir: root });
    else errors.push({ file: path, issues: result.issues });
  };
  for (const entry of entries) {
    const path = join(root, entry);
    if ((await lstat(path).catch(() => null))?.isSymbolicLink()) {
      errors.push({ file: path, issues: [{ severity: "error", code: "symlink_not_allowed", path, message: "installed pack path is a symlink; refusing to follow it" }] });
      continue;
    }
    const info = await stat(path).catch(() => null);
    if (!info) continue;
    if (info.isDirectory()) {
      if (await stat(join(path, PACK_MANIFEST_FILENAME)).catch(() => null)) {
        await consider(path); // legacy flat layout: <installDir>/<id>/
      } else {
        // Current layout: <installDir>/<kind>/<id>/
        for (const child of (await readdir(path).catch(() => [])).sort()) {
          const childPath = join(path, child);
          if ((await lstat(childPath).catch(() => null))?.isSymbolicLink()) {
            errors.push({ file: childPath, issues: [{ severity: "error", code: "symlink_not_allowed", path: childPath, message: "installed pack path is a symlink; refusing to follow it" }] });
            continue;
          }
          const childInfo = await stat(childPath).catch(() => null);
          if (childInfo?.isDirectory() && (await stat(join(childPath, PACK_MANIFEST_FILENAME)).catch(() => null))) {
            await consider(childPath);
          }
        }
      }
    } else if (entry.endsWith(".json")) {
      await consider(path);
    }
  }
  packs.sort((a, b) => a.pack.kind.localeCompare(b.pack.kind) || a.pack.id.localeCompare(b.pack.id));
  return { packs, errors, installDir: root };
}

export interface CreatePackOptions {
  id: string;
  kind?: PackKind;
  name?: string;
  author?: string;
  force?: boolean;
}

function templatesDir(): string {
  return fileURLToPath(new URL("../templates/", import.meta.url));
}

function fillTemplate(text: string, vars: Record<string, string>, json = false): string {
  return text.replace(/\{\{(id|name|author|kind)\}\}/g, (_m, key: string) => {
    const value = vars[key] ?? "";
    // Inside JSON string values, quotes/newlines/backslashes must be escaped
    // or a name like `My "Cool" Pack` scaffolds invalid JSON.
    return json ? JSON.stringify(value).slice(1, -1) : value;
  });
}

/** Scaffold a new pack from templates/<kind>/ (pack.json + README + eval). */
export async function createPack(destDir: string, opts: CreatePackOptions): Promise<InstalledPack & { files: string[] }> {
  const kind = opts.kind ?? "recipe";
  if (!(PACK_KINDS as readonly string[]).includes(kind)) {
    throw new PackSdkError("invalid_kind", `kind must be one of ${PACK_KINDS.join(", ")}`);
  }
  if (!PACK_ID_PATTERN.test(opts.id)) {
    throw new PackSdkError("invalid_id", `id must be kebab-case, got "${opts.id}"`);
  }
  const dest = resolve(destDir);
  if ((await lstat(dest).catch(() => null))?.isSymbolicLink()) {
    throw new PackSdkError("symlink_not_allowed", `refusing to scaffold into symlinked directory: ${dest}`);
  }
  const existing = await stat(dest).catch(() => null);
  if (existing && !opts.force) {
    const contents = existing.isDirectory() ? await readdir(dest) : ["<file>"];
    if (contents.length > 0) throw new PackSdkError("dest_exists", `${dest} already exists and is not empty (use --force to overwrite template files)`);
  }
  const templateRoot = join(templatesDir(), kind);
  const vars = {
    id: opts.id,
    kind,
    name: opts.name ?? opts.id.split("-").map((w) => w[0].toUpperCase() + w.slice(1)).join(" "),
    author: opts.author ?? "you",
  };
  const files: string[] = [];
  await mkdir(dest, { recursive: true });
  for (const entry of (await readdir(templateRoot)).sort()) {
    const text = await readFile(join(templateRoot, entry), "utf8");
    const target = await resolveInsideNoSymlinks(dest, entry);
    await writeFile(target, fillTemplate(text, vars, entry.endsWith(".json")), "utf8");
    files.push(target);
  }
  const validation = await validatePackPath(dest);
  if (!validation.ok || !validation.pack) {
    throw new PackSdkError("invalid_template", `scaffolded pack does not validate: ${validation.issues.map((i) => i.message).join("; ")}`, validation.issues);
  }
  return { pack: validation.pack, path: dest, installDir: dirname(dest), files };
}
