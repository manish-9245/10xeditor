import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createPack, installPack, listInstalledPacks, loadPacksFromDir,
  PACK_MANIFEST_FILENAME, PACK_MAX_BYTES, PACK_MAX_FILES,
  resolveInsideNoSymlinks, validatePackPath,
} from "../src/index.ts";

const tmp = () => mkdtemp(join(tmpdir(), "tenx-packs-cubic-"));

test("shared layout constants are exported once", () => {
  assert.equal(PACK_MANIFEST_FILENAME, "pack.json");
  assert.equal(PACK_MAX_FILES, 500);
  assert.equal(PACK_MAX_BYTES, 100 * 1024 * 1024);
});

test("resolveInsideNoSymlinks refuses symlinked components below base", async () => {
  const root = await tmp();
  const outside = join(root, "outside");
  await mkdir(outside);
  const base = join(root, "installed");
  await mkdir(base);
  await symlink(outside, join(base, "genre"));
  await assert.rejects(
    resolveInsideNoSymlinks(base, "genre", "my-pack"),
    /symlink/,
  );
  // Non-symlinked paths still resolve, including not-yet-existing ones.
  assert.equal(
    await resolveInsideNoSymlinks(base, "recipe", "my-pack"),
    join(base, "recipe", "my-pack"),
  );
});

test("install refuses a symlinked kind directory (no write outside)", async () => {
  const root = await tmp();
  const source = join(root, "src-pack");
  await createPack(source, { id: "src-pack", kind: "genre" });
  const installDir = join(root, "installed");
  const outside = join(root, "outside");
  await mkdir(installDir);
  await mkdir(outside);
  await symlink(outside, join(installDir, "genre"));
  await assert.rejects(installPack(source, { installDir, force: true }), /symlink/);
  // Nothing was written through the link.
  await assert.rejects(stat(join(outside, "src-pack")));
});

test("legacy flat install: reinstall needs force and leaves no duplicate", async () => {
  const root = await tmp();
  const source = join(root, "src-pack");
  await createPack(source, { id: "src-pack", kind: "genre" });
  const installDir = join(root, "installed");
  // Simulate a pre-namespacing install: <installDir>/<id>/pack.json
  const legacy = join(installDir, "src-pack");
  await mkdir(legacy, { recursive: true });
  await writeFile(
    join(legacy, "pack.json"),
    await readFile(join(source, "pack.json"), "utf8"),
  );
  assert.equal((await listInstalledPacks(installDir)).packs.length, 1);

  await assert.rejects(installPack(source, { installDir }), /already installed/);
  const installed = await installPack(source, { installDir, force: true });
  assert.equal(installed.path, join(installDir, "genre", "src-pack"));
  await assert.rejects(stat(legacy)); // legacy copy removed, not duplicated
  const listed = await listInstalledPacks(installDir);
  assert.deepEqual(listed.packs.map((p) => p.pack.id), ["src-pack"]);
  assert.deepEqual(listed.errors, []);
});

test("symlinked manifest is refused by validate, install, list and loader", async () => {
  const root = await tmp();
  const source = join(root, "src-pack");
  await createPack(source, { id: "src-pack", kind: "genre" });
  const link = join(root, "link.json");
  await symlink(join(source, "pack.json"), link);
  assert.equal((await validatePackPath(link)).ok, false);
  await assert.rejects(
    installPack(link, { installDir: join(root, "installed") }),
    /symlink|invalid pack/,
  );
  const loaded = await loadPacksFromDir(root);
  assert.ok(loaded.errors.some((e) => e.file === "link.json"));
  // Installed tree with a symlinked pack dir is reported, not followed.
  const installDir = join(root, "installed2");
  await mkdir(installDir);
  await symlink(source, join(installDir, "src-pack"));
  const listed = await listInstalledPacks(installDir);
  assert.equal(listed.packs.length, 0);
  assert.ok(listed.errors.some((e) => /symlink/.test(e.issues[0].message)));
});

test("createPack refuses symlinked dest and symlinked template targets", async () => {
  const root = await tmp();
  const outside = join(root, "outside");
  await mkdir(outside);
  const destLink = join(root, "dest-link");
  await symlink(outside, destLink);
  await assert.rejects(createPack(destLink, { id: "x-pack" }), /symlink/);

  const dest = join(root, "dest");
  await mkdir(dest);
  const victim = join(root, "victim.txt");
  await writeFile(victim, "keep me");
  await symlink(victim, join(dest, "README.md"));
  await assert.rejects(createPack(dest, { id: "x-pack", force: true }), /symlink/);
  assert.equal(await readFile(victim, "utf8"), "keep me");
});
