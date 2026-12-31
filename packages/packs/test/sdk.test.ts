import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli.ts";
import {
  createPack, defaultInstallDir, installPack, listInstalledPacks,
  PackSdkError, resolveInside, validatePackPath,
} from "../src/sdk.ts";

async function tmp(): Promise<string> {
  return mkdtemp(join(tmpdir(), "tenx-sdk-"));
}

test("createPack scaffolds every kind from templates and validates", async () => {
  const root = await tmp();
  for (const kind of ["recipe", "grade", "caption-style", "genre"] as const) {
    const created = await createPack(join(root, `my-${kind}`), { id: `my-${kind}`, kind, author: "tester" });
    assert.equal(created.pack.kind, kind);
    assert.equal(created.pack.id, `my-${kind}`);
    assert.ok(created.files.some((f) => f.endsWith("pack.json")));
    assert.ok(created.files.some((f) => f.endsWith("README.md")));
    assert.ok(created.files.some((f) => f.endsWith("eval.json")));
    const manifest = JSON.parse(await readFile(join(root, `my-${kind}`, "pack.json"), "utf8"));
    assert.equal(manifest.author, "tester");
    const validation = await validatePackPath(join(root, `my-${kind}`));
    assert.equal(validation.ok, true, JSON.stringify(validation.issues));
  }
  await assert.rejects(createPack(join(root, "x"), { id: "Not Kebab" }), PackSdkError);
  await assert.rejects(
    createPack(join(root, "my-recipe"), { id: "my-recipe" }),
    (e: unknown) => e instanceof PackSdkError && e.code === "dest_exists",
  );
});

test("install copies a pack dir, list finds it, reinstall needs force", async () => {
  const root = await tmp();
  const installDir = join(root, "installed");
  const source = join(root, "src-pack");
  await createPack(source, { id: "src-pack", kind: "genre" });
  await mkdir(join(source, "assets"), { recursive: true });
  await writeFile(join(source, "assets", "loop.txt"), "original loop placeholder");

  const installed = await installPack(source, { installDir });
  assert.equal(installed.path, join(installDir, "genre", "src-pack"));
  assert.ok(await stat(join(installed.path, "pack.json")));
  assert.ok(await stat(join(installed.path, "assets", "loop.txt")));

  const listed = await listInstalledPacks(installDir);
  assert.deepEqual(listed.packs.map((p) => p.pack.id), ["src-pack"]);
  assert.deepEqual(listed.errors, []);

  await assert.rejects(
    installPack(source, { installDir }),
    (e: unknown) => e instanceof PackSdkError && e.code === "already_installed",
  );
  const forced = await installPack(source, { installDir, force: true });
  assert.equal(forced.pack.id, "src-pack");
});

test("install accepts a bare manifest file; invalid packs are refused", async () => {
  const root = await tmp();
  const installDir = join(root, "installed");
  const manifest = join(root, "solo.json");
  await writeFile(manifest, JSON.stringify({
    id: "solo-pack", name: "Solo", version: "1.0.0", kind: "genre",
    description: "x", tags: [],
    payload: { bpm: { min: 60, max: 120, default: 90 }, mood: ["calm"], instruments: ["piano"], chordProgression: ["Cmaj7"] },
  }));
  const installed = await installPack(manifest, { installDir });
  assert.ok(await stat(join(installed.path, "pack.json")));

  const bad = join(root, "bad.json");
  await writeFile(bad, JSON.stringify({ id: "../evil", name: "Evil", version: "1.0.0", kind: "genre", description: "x", tags: [], payload: {} }));
  const validation = await validatePackPath(bad);
  assert.equal(validation.ok, false);
  await assert.rejects(installPack(bad, { installDir }), PackSdkError);
  assert.equal((await listInstalledPacks(installDir)).packs.length, 1);
});

test("traversal and symlinks are refused", async () => {
  assert.throws(() => resolveInside("/tmp/packs", "..", "evil"), PackSdkError);
  assert.throws(() => resolveInside("/tmp/packs", "/etc/passwd"), PackSdkError);
  assert.equal(resolveInside("/tmp/packs", "ok-pack"), "/tmp/packs/ok-pack");

  const root = await tmp();
  const source = join(root, "linky");
  await createPack(source, { id: "linky" });
  await symlink("/etc/hostname", join(source, "assets-link"));
  const validation = await validatePackPath(source);
  assert.equal(validation.ok, false);
  assert.ok(validation.issues.some((i) => i.code === "symlink_not_allowed"));
  await assert.rejects(installPack(source, { installDir: join(root, "installed") }), PackSdkError);
});

test("default install dir honours TENX_PACKS_DIR", () => {
  assert.equal(defaultInstallDir({ TENX_PACKS_DIR: "/tmp/custom-packs" }), "/tmp/custom-packs");
  assert.ok(defaultInstallDir({}).endsWith(join(".10xeditor", "packs")));
});

test("CLI: new -> validate -> install -> list, with exit codes", async () => {
  const root = await tmp();
  const out: string[] = [];
  const err: string[] = [];
  const io = { stdout: (l: string) => out.push(l), stderr: (l: string) => err.push(l) };
  const packDir = join(root, "cli-pack");
  const installDir = join(root, "installed");

  assert.equal(await runCli(["--help"], io), 0);
  assert.equal(await runCli(["new", "cli-pack", "--kind", "recipe", "--out", packDir], io), 0);
  assert.equal(await runCli(["validate", packDir], io), 0);
  assert.equal(await runCli(["install", packDir, "--dir", installDir], io), 0);
  assert.equal(await runCli(["install", packDir, "--dir", installDir], io), 1, "reinstall without --force fails");
  const beforeList = out.length;
  assert.equal(await runCli(["list", "--dir", installDir, "--json"], io), 0);
  // Assert on the list --json output itself, not earlier `new` output.
  const listJson = JSON.parse(out.slice(beforeList).join("\n"));
  assert.ok(Array.isArray(listJson.packs));
  assert.deepEqual(listJson.packs.map((p: { id: string }) => p.id), ["cli-pack"]);
  assert.equal(await runCli(["validate", join(root, "missing")], io), 1);
  assert.equal(await runCli(["bogus-command"], io), 2);
  assert.equal(await runCli(["validate", "--nope"], io), 2);
});

test("same id in different kinds installs side by side; list finds both", async () => {
  const root = await tmp();
  const installDir = join(root, "installed");
  const genreSrc = join(root, "genre-src");
  const gradeSrc = join(root, "grade-src");
  await createPack(genreSrc, { id: "shared-id", kind: "genre" });
  await createPack(gradeSrc, { id: "shared-id", kind: "grade" });
  const a = await installPack(genreSrc, { installDir });
  const b = await installPack(gradeSrc, { installDir }); // must not collide
  assert.notEqual(a.path, b.path);
  const listed = await listInstalledPacks(installDir);
  assert.deepEqual(
    listed.packs.map((p) => `${p.pack.kind}/${p.pack.id}`).sort(),
    ["genre/shared-id", "grade/shared-id"]);
  // Force-replacing one kind leaves the other untouched.
  await installPack(genreSrc, { installDir, force: true });
  assert.equal((await listInstalledPacks(installDir)).packs.length, 2);
});

test("directory named like its manifest still gets layout checks", async () => {
  const root = await tmp();
  const source = join(root, "pack.json"); // a directory literally named pack.json
  await createPack(source, { id: "tricky", kind: "genre" });
  await writeFile(join(source, "eval.json"), "{ not json");
  const validation = await validatePackPath(source);
  assert.equal(validation.ok, false);
  assert.ok(validation.issues.some((i) => i.path.endsWith("eval.json")), JSON.stringify(validation.issues));
  await assert.rejects(installPack(source, { installDir: join(root, "installed") }), PackSdkError);
});

test("createPack escapes quotes/newlines in JSON template values", async () => {
  const root = await tmp();
  const created = await createPack(join(root, "quoted"), {
    id: "quoted", kind: "grade", name: 'My "Cool"\nPack', author: 'A "B" \\ C',
  });
  assert.equal(created.pack.name, 'My "Cool"\nPack');
  assert.equal(created.pack.author, 'A "B" \\ C');
  const manifest = JSON.parse(await readFile(join(root, "quoted", "pack.json"), "utf8"));
  assert.equal(manifest.name, 'My "Cool"\nPack');
});

test("installPack refuses a symlinked kind directory (no escape from installDir)", async () => {
  const root = await tmp();
  const installDir = join(root, "installed");
  const outside = join(root, "outside");
  await mkdir(installDir, { recursive: true });
  await mkdir(outside, { recursive: true });
  await symlink(outside, join(installDir, "grade"));
  const created = await createPack(join(root, "escape-grade"), { id: "escape-grade", kind: "grade", author: "tester" });
  await assert.rejects(
    () => installPack(created.pack.id === "escape-grade" ? join(root, "escape-grade") : created.files[0], { installDir }),
    (e: unknown) => e instanceof PackSdkError && e.code === "path_traversal",
  );
  const outsideEntries = await readFile(join(outside, "pack.json"), "utf8").catch(() => "absent");
  assert.equal(outsideEntries, "absent");
});

test("CLI rejects option-as-value and list positionals", async () => {
  const out: string[] = [];
  const err: string[] = [];
  const io = { stdout: (l: string) => out.push(l), stderr: (l: string) => err.push(l) };
  assert.equal(await runCli(["install", "--dir", "--force", "some-pack"], io), 2);
  assert.equal(await runCli(["list", "typo"], io), 2);
  assert.ok(err.some((l) => /needs a value/.test(l)), err.join("\n"));
});
