# Migration — disposition of prior PRs and issues

<!-- dex-doc-header -->
<p><img src="../assets/dex-animated-director.svg" width="48" height="45" style="max-width:100%;height:auto" alt="Dex holding a clapperboard, directing the edit" /></p>

> **Purpose:** Disposition of prior PRs and issues: salvaged, superseded, or close candidates — nothing silently abandoned.
>
> [← Docs index](README.md) · [Project README](../README.md)


The rebuild (monorepo: core-ir, providers, packs, director, daemon, studio,
MCP server) replaces the prototype architecture, not the ideas in it. This
doc records what happens to every open item from before the rebuild so
nothing is silently abandoned: each item is **salvaged** (concept/tests
ported into the new architecture), **superseded** (covered by a new issue in
the #41–#63 foundation set), or a **close candidate** (no unique scope left,
close with a successor link after maintainer sign-off).

> Exact successor numbers inside #41–#63 are confirmed at filing/closing
> time; the "successor area" column names the foundation-set theme each item
> maps to. Do not close anything on the basis of this table alone — close
> with a comment linking the specific successor issue (template at the end).

## Open PRs (#24, #26, #29–#32)

These PRs target the prototype codebase (an external desktop NLE/media
framework plus consumer-DAW sidecars).
None should merge as-is into the rebuild; all carry salvageable concepts or
tests.

| PR | Topic | Disposition | Salvage into rebuild | Successor area (#41–#63) |
|---|---|---|---|---|
| #24 | rebuild-video | **Supersede + salvage** | Rebuild/regenerate-from-recipe concept → Director plan/recipe execution (`packages/director`); any render-determinism tests → export/QC evals | Director loop; export/jobs |
| #26 | diarize / reframe | **Supersede + salvage** | Diarisation → ASR capability requirements in recipes/packs; reframe logic → reframe variant effect tracks + safe-area QC; speaker-switch timing rules → human-craft defaults | Captions/ASR; reframe/variants |
| #29 | recipes fix | **Salvage, then close** | Recipe semantics → pack recipe format (`packages/packs`) + `Director.executeRecipe`; regression cases → director recipe tests | Packs SDK/registry; Director |
| #30 | title styles / transitions | **Supersede + salvage** | Title styles → caption-style/title pack kinds; transition catalogue → effect-track keyframe conventions; style fixtures → pack templates | Packs; studio timeline |
| #31 | sync to external NLE | **Supersede** | The external NLE/framework becomes an *export backend* behind the IR, not the core; sync mapping notes → exporter design | Export/jobs; interop |
| #32 | review follow-ups | **Salvage checklist, then close** | Each follow-up item triaged: fixed-in-rebuild (link commit), ported as test, or re-filed in #41–#63; nothing carried by reference to the old diff | Foundation hardening |

## Issues #33–#40 (fixes implemented locally, PRs not yet open)

All eight were implemented and tested locally against the prototype (local
branches below; combined integration dry-run passed). The rebuild re-homes
each concern; the local fix is the reference implementation/tests to port,
not a branch to merge blindly. Suggested prototype merge order was
#35 → #33/#34/#36/#39 → #37/#38/#40 — that order still indicates dependency
order for porting.

| Issue | Topic | Local branch | Disposition in rebuild | Successor area (#41–#63) |
|---|---|---|---|---|
| #33 | Crash-safe / concurrency-safe saves | `fix/33-crash-safe-saves` | **Salvage**: atomic tmp+rename store already in daemon (`JsonFileStore`); port concurrency tests, add op-log journaling | Daemon + security |
| #34 | Download redirects re-validation, atomic media writes | `fix/34-download-redirects` | **Salvage**: daemon never fetches implicitly (QC flags remote assets); port redirect/atomic-write rules to media ingest | Daemon + security; media ingest |
| #35 | Broader CI matrix | `fix/35-ci-matrix` | **Superseded by `docs/ci/ci.yml`** (paste-ready; blocked only by the GitHub App `workflows` permission — see `docs/ci/README.md`) | CI/release |
| #36 | Stale caches | `fix/36-cache-keys` | **Salvage**: content-hash cache keys (asset `hash` in core-ir) → preview/render caches; port invalidation tests | Preview/render; daemon |
| #37 | Long-render progress / cancel / resume | `fix/37-render-jobs` | **Salvage**: daemon job lifecycle exists (stub renderer); port progress/cancel/resume semantics + tests to the FFmpeg job runner | Export/QC/jobs |
| #38 | Portable project bundles + media relinking | `fix/38-project-bundle` | **Salvage**: bundle format → project export/import; QC `missing_asset` is the relink trigger; port bundle tests | Daemon; packs/bundles |
| #39 | HDR / wide-gamut footage | `fix/39-hdr-colour` | **Salvage**: tone-mapping + colour-space tagging → colour studio/QC; note the known compromise (synchronous tone-map at job start) as a design constraint to fix, not inherit | Colour studio; QC |
| #40 | One timeline → 9:16 / 1:1 / 16:9 deliverables | `fix/40-aspect-variants` | **Superseded in part**: Director already plans reframe variant effect tracks; salvage crop/safe-area tests into reframe QC | Reframe/variants |

## Early issues #3–#8

These predate the foundation set and their scope overlaps it. Titles/scope
must be re-read at closing time (not assumed from this doc):

| Issues | Disposition | Rule |
|---|---|---|
| #3–#8 (each) | **Close candidate, pending audit** | If the issue's scope is fully inside a #41–#63 foundation issue → close as superseded with successor link. If it contains a unique idea/test/fixture → salvage that piece into the successor issue body first, then close. If it is a bug that still reproduces in the rebuild → keep open and re-label, do not close. |

## Process

1. Maintainer sign-off per row (this doc is the proposal, not the decision).
2. Salvage first: port the concept/tests, link the commit/PR in the old item.
3. Close with a successor link — never close silently:

   > Superseded by the rebuild: this is now tracked in #NN (area). Salvaged:
   > <concept/tests> landed in <path/PR>. Closing this prototype-era item;
   > reopen if the successor doesn't cover your case.

4. #35 closes when `docs/ci/ci.yml` is pasted into `.github/workflows/` and
   the first run is green — not before.
5. Prototype branches (`fix/33-*` … `fix/40-*`) are kept until their salvage
   row is signed off, then deleted.

---

<!-- dex-doc-footer -->
<p><img src="../assets/dex-animated-celebrate.svg" width="48" height="48" style="max-width:100%;height:auto" alt="Dex celebrating" /></p>

10xeditor is open source under [Apache-2.0](../LICENSE) — preserve copyright/licence notices and any `NOTICE` file contents on redistribution; third-party media and components keep their own terms ([licensing](licensing.md)). Contributions welcome: [CONTRIBUTING](../CONTRIBUTING.md) · [Docs index](README.md) · [Project README](../README.md). Your agent does the edit — you approve every diff.
