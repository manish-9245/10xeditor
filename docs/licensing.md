# Licensing

<!-- dex-doc-header -->
<p><img src="../assets/dex-animated-wave.svg" width="48" height="43" style="max-width:100%;height:auto" alt="Dex waving hello" /></p>

> **Purpose:** Apache-2.0, dependency policy, external-tool exception, provenance and DCO sign-off.
>
> [← Docs index](README.md) · [Project README](../README.md)


10xeditor is open source under the [Apache License 2.0](../LICENSE).
Commercial use is allowed. There is no watermark and no in-app credit
requirement: you do not have to credit 10xeditor in work you export.
That is not a waiver of other people's terms — Apache-2.0 itself requires
preserving copyright, licence and NOTICE notices when you redistribute
10xeditor or derivative works, and third-party media and components keep
their own licence and attribution requirements, which still apply.
Provenance is still recorded: for example, `download_media` logs each
downloaded asset's source, licence and author in `credits.json`, and
ingested references carry provenance in the project file. That record
exists so you can check your rights; it is not an in-app credit system
and nothing is burned into your exports.

## Dependency policy

- Core dependencies must use an approved licence. The approved set is
  non-exhaustive and currently includes MIT, Apache-2.0, BSD, ISC and
  the Unlicense (for example `yt-dlp`, a detected, user-installed tool
  that is never bundled). MPL-2.0 is also approved, deliberately: it is
  not a permissive licence — it has file-level copyleft, so modifications
  to MPL-covered files must stay under MPL-2.0 — but that obligation is
  scoped to those files and is compatible with distributing the rest of
  10xeditor under Apache-2.0. Anything outside this set needs a licence
  review in the PR that introduces it.
- Copyleft components (GPL/AGPL) and noncommercial model weights are never
  bundled silently. They may only appear as optional, clearly labelled
  adapters running as separate processes, with their licence shown before
  install. Known traps: some ffmpeg builds, YOLO weights,
  MusicGen / F5-TTS / XTTS weights.
- **External-tool exception:** clearly labelled, user-installed external
  tools that 10xeditor drives as separate processes are not bundled
  dependencies, even when the workflow requires them. This covers the
  existing Kdenlive/FFmpeg toolchain (Kdenlive and its melt engine, and
  FFmpeg builds, whose licence — LGPL or GPL — depends on the build the
  user installed) and `yt-dlp`. 10xeditor does not redistribute them,
  does not link them into the Apache-2.0 core, and must name them and
  their licence in install/doctor output so users know what they are
  installing. If any of these is ever bundled or linked instead of
  invoked as an external process, this exception no longer applies and
  the bundling needs its own licence review.
- Bundled assets (fonts, LUTs, samples, mascot art) must have recorded
  provenance (creator or generating tool/source, and upstream licence)
  and a licence compatible with Apache-2.0 redistribution. See
  [brand.md](brand.md) for the Dex artwork record.
- Stock/B-roll/music fetched at runtime keeps its per-asset licence and
  provenance in the project file; 10xeditor never relicenses third-party
  media.

## Contributions

Inbound = outbound under Apache-2.0, with DCO sign-off. No CLA.

Sign off every commit with `git commit -s`, which appends a
`Signed-off-by: Your Name <your@email>` line certifying the
[Developer Certificate of Origin](https://developercertificate.org/)
— that you wrote the contribution or otherwise have the right to submit
it under Apache-2.0. Use your real name and a reachable email; the
sign-off must match the commit author. Forgot one? Amend or rebase with
`git commit --amend -s` / `git rebase --signoff <base>` and force-push
your branch. A DCO check in CI (staged in `docs/ci/ci.yml` until the
workflow lands in `.github/workflows/`) verifies that every commit in a
pull request carries a sign-off; PRs without one are sent back, not
merged.

---

<!-- dex-doc-footer -->
<p><img src="../assets/dex-animated-celebrate.svg" width="48" height="48" style="max-width:100%;height:auto" alt="Dex celebrating" /></p>

10xeditor is open source under [Apache-2.0](../LICENSE) — preserve copyright/licence notices and any `NOTICE` file contents on redistribution; third-party media and components keep their own terms ([licensing](licensing.md)). Contributions welcome: [CONTRIBUTING](../CONTRIBUTING.md) · [Docs index](README.md) · [Project README](../README.md). Your agent does the edit — you approve every diff.
