# Packs — recipes, grades, caption styles, music genres

<!-- dex-doc-header -->
<p><img src="../assets/dex-animated-celebrate.svg" width="48" height="48" style="max-width:100%;height:auto" alt="Dex celebrating an export" /></p>

> **Purpose:** Packs: shareable recipes, grades, caption styles and genres — data, never code.
>
> [← Docs index](README.md) · [Project README](../README.md)


A pack is a shareable, declarative folder: data, never code, so
installing one can never execute anything. Remix = fork. Authoring
target: **under one hour** from the shipped templates (see CONTRIBUTING).

## Pack kinds (shipped schema)
Exactly four kinds validate today (`packages/packs/src/types.ts`):
`recipe` (ordered edit steps) · `grade` (a `ColourIR` look) ·
`caption-style` (caption preset) · `genre` (music tempo/mood/
instruments/chord progression). `title` and `transition` packs are
**planned** — the validator rejects them today, so don't author them yet.

## Layout
```
my-pack/
  pack.json        # manifest (below) — the only required file
  README.md        # before/after, usage, rights declaration (scaffolded)
  eval.json        # eval fixture (scaffolded; see Lifecycle)
  assets/          # fonts/LUTs/loops — original or licence-clear only
```
Templates for every shipped kind live in `packages/packs/templates/`
(`recipe/`, `grade/`, `caption-style/`, `genre/`), and four worked
examples ship in `packages/packs/examples/`. The pack CLI
(`packages/packs/src/cli.ts`) runs TypeScript directly and requires
**Node ≥ 22.18** (the workspace floor).

## `pack.json`
This is the implemented schema — note `kind` (not `type`), `license`
(not `licence`), a required `description` and `tags`, and a kind-specific
`payload`. There is no `provenance` or `permissions` field in the schema
today; declare provenance in the pack README (below).
```json
{
  "id": "teal-orange-grade",
  "name": "Teal & Orange",
  "version": "1.0.0",
  "kind": "grade",
  "description": "Cooled lift, warmed gain, gentle saturation lift.",
  "author": "you",
  "license": "Apache-2.0",
  "tags": ["cinematic"],
  "payload": {
    "grade": {
      "id": "grade_teal_orange",
      "name": "Teal & Orange",
      "cdl": { "slope": [1.08, 1.0, 0.92], "offset": [-0.01, 0.0, 0.02],
               "power": [0.98, 1.0, 1.04], "saturation": 1.18 },
      "wheels": { "lift": [0.0, 0.02, 0.05], "gamma": [1.0, 1.0, 1.0],
                  "gain": [1.06, 1.0, 0.94] },
      "temperature": 250,
      "tint": 0
    }
  }
}
```
`id` is kebab-case and unique per kind; `version` is semver; `author`,
`license` and `requires` (capability names a brain must provide, e.g.
`["asr", "director"]`) are optional in the schema — but for contribution,
`license` plus a provenance/rights declaration in the README are
required by review for every asset (fonts, LUTs, loops, samples).
Original looks only — no trademarked film-emulation claims, no copied
footage/audio/text/branding, no bundled sample-library loops, no
watermark removal. Style-matching a reference is fine; copying its
assets is not.

## Lifecycle (what exists today)
```bash
# scaffold from the shipped template for a kind
node packages/packs/src/cli.ts new my-pack --kind grade --author you
# validate a pack dir or manifest (schema + layout checks)
node packages/packs/src/cli.ts validate my-pack
# install / list (default install dir ~/.10xeditor/packs)
node packages/packs/src/cli.ts install my-pack
node packages/packs/src/cli.ts list
```
`validate` checks the manifest schema and pack layout, including that
`eval.json` is valid JSON. There is **no eval runner, pack CI, registry
or in-app gallery yet**: `eval.json` is a fixture format (sample +
expected QC codes) for the planned pack CI, and publishing today means
opening a PR with the pack folder. Registry, one-click gallery install,
updates/removal UI and "featured = eval-passed" are planned.

## Safety
Declarative packs by default — no arbitrary code. Code plugins (later)
are signed with a permission manifest. Rights complaints follow the
takedown process in CONTRIBUTING; licence + provenance declarations in
the pack README make audits possible.

---

<!-- dex-doc-footer -->
<p><img src="../assets/dex-animated-celebrate.svg" width="48" height="48" style="max-width:100%;height:auto" alt="Dex celebrating" /></p>

10xeditor is open source under [Apache-2.0](../LICENSE) — preserve copyright/licence notices and any `NOTICE` file contents on redistribution; third-party media and components keep their own terms ([licensing](licensing.md)). Contributions welcome: [CONTRIBUTING](../CONTRIBUTING.md) · [Docs index](README.md) · [Project README](../README.md). Your agent does the edit — you approve every diff.
