# Contributing to 10xeditor

Thanks for helping build the open-source, local-first AI media studio.
Licence: [Apache-2.0](LICENSE); contributions are inbound = outbound under
Apache-2.0 with DCO sign-off — sign off every commit with `git commit -s`
(see [docs/licensing.md](docs/licensing.md); CI checks it). Be kind:
[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## Fastest path: ship a pack in <1 hour (no core code)

Packs — recipes, grades, caption styles, music genres (the four kinds the
validator accepts today; title/transition packs are planned) — are how most
people contribute, and each one is a shareable artefact other creators remix.

1. **Scaffold** from the shipped template for your kind:
   `node packages/packs/src/cli.ts new <your-pack> --kind {recipe|grade|caption-style|genre} --author <you>`
   (templates live in `packages/packs/templates/`; worked examples in
   `packages/packs/examples/`; schema in `docs/packs.md`).
2. **Make it yours:** original assets only. Set `license` in `pack.json`
   (that is the schema field; there is no `licence`/`provenance` field yet)
   and declare provenance/rights for every font/LUT/loop/sample in the pack
   README. No copied footage/audio/text/branding, no bundled sample-library
   loops, no trademarked look claims, no watermark removal. Style-match
   references; never copy their assets.
3. **Add sample in/out + eval fixture** (consented or licence-clear media)
   in `eval.json`.
4. **Validate:** `node packages/packs/src/cli.ts validate <your-pack>` must
   pass. Note honestly: validation checks the schema/layout and that
   `eval.json` parses — there is no pack eval runner or pack CI yet, so
   also run `npm test` and describe your manual sample check in the PR.
5. **Open a PR** with before/after in the pack README. There is no registry
   or gallery yet; the PR is the publishing step.

Using a coding agent? Paste this:
```text
Scaffold with `node packages/packs/src/cli.ts new <id> --kind {recipe|grade|caption-style|genre}`,
then create the pack: original assets only, `license` set in pack.json,
provenance/rights declared in the README, sample input/output, eval.json
fixture, README with before/after. Run `node packages/packs/src/cli.ts
validate <id>` and `npm test`; fix what fails.
```

## Core contributions

Requires Node ≥22.18 (scripts run TypeScript directly).
```bash
git clone https://github.com/manish-9245/10xeditor
cd 10xeditor
npm install                                 # root workspace: daemon + packages
cd apps/studio && npm install && cd ../..   # studio deps (own lockfile)
node bin/10xeditor.mjs                      # daemon (127.0.0.1:4317) + studio
npm run typecheck                           # tsc --noEmit (root)
npm test                                    # full test suite
```
Daemon only: `npm run daemon`. Studio dev server only:
`cd apps/studio && npm run dev`. There are no root `dev`/`check` scripts.

- Start from a labelled issue (`good-first-issue`, or by skill:
  design/prompt/code). Comment before large work so we can align scope.
- Architecture contract: IR + op-log is the source of truth; UI/agents emit
  ops, never mutate IR directly; preview/export parity is tested
  (`docs/architecture.md`).
- **Dependency/asset licence check on every PR:** approved licences only in
  core (MIT/Apache-2.0/BSD/ISC/Unlicense; MPL-2.0 deliberately allowed —
  see `docs/licensing.md`). GPL/AGPL/noncommercial model weights only as
  optional, user-installed, labelled adapters or external tools. Flag
  anything unclear.
- Tests + evals: unit tests for logic, golden fixtures for IR/render, eval
  scorecard impact for Director/prompt/recipe changes. Docs + changelog
  entry in the same PR.
- Security: daemon/MCP changes need the security tests green (token, Origin,
  path allow-list). Never log API keys, media, transcripts or prompts.

## Issues & PRs

Issue = user outcome + sample media (consented) + expected vs actual +
timecodes + brain/model used + op-log excerpt if relevant.
PR = what/why, tests/evals run, screenshots/GIF for UI, licence check for
any new asset/dependency, linked issue.

## Rights & takedown

If you believe a pack/asset infringes your rights, open an issue titled
`[takedown]` with the pack id and basis; maintainers will disable distribution
pending review. Provenance fields exist so this is auditable, not adversarial.

## Governance

Maintainer has final call on scope/licence with written rationale; roadmap
voting happens in GitHub Discussions. Release train is weekly once M1 ships.
