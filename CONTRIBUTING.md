# Contributing to 10xeditor

Thanks for helping build the open-source, local-first AI media studio.
Licence: [Apache-2.0](LICENSE); contributions are inbound = outbound under
Apache-2.0 with DCO sign-off (`git commit -s`). Be kind:
[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## Fastest path: ship a pack in <1 hour (no core code)

Packs — caption styles, grades, titles, transitions, music, full recipes —
are how most people contribute, and each one is a shareable artefact other
creators remix.

1. **Pick a type** and copy the template: `packs/TEMPLATE` → `packs/<your-pack>`
   (or run the scaffold command when it lands; see `docs/packs.md`).
2. **Make it yours:** original assets only. Declare `licence` + `provenance`
   for every font/LUT/loop/sample in `pack.json`. No copied footage/audio/
   text/branding, no Apple Loops, no trademarked look claims, no watermark
   removal. Style-match references; never copy their assets.
3. **Add sample in/out + eval fixture** (consented or licence-clear media).
4. **Validate:** run the pack validation/eval command from `docs/packs.md`;
   QC must pass on your sample.
5. **Open a PR** with before/after in the pack README. A named reviewer is
   assigned by pack type; featured packs are eval-passed + maintained.

Using a coding agent? Paste this:
```text
Using packs/TEMPLATE, create a {caption|grade|title|transition|recipe|music}
pack: original assets only, provenance+licence declared, sample input/output,
eval fixture, README with before/after. Run pack CI; fix QC.
```

## Core contributions

```bash
git clone https://github.com/manish-9245/10xeditor
cd 10xeditor && pnpm install && pnpm dev   # studio + daemon
pnpm check                                  # typecheck + lint + tests
```

- Start from a labelled issue (`good-first-issue`, or by skill:
  design/prompt/code). Comment before large work so we can align scope.
- Architecture contract: IR + op-log is the source of truth; UI/agents emit
  ops, never mutate IR directly; preview/export parity is tested
  (`docs/architecture.md`).
- **Dependency/asset licence check on every PR:** permissive
  (MIT/Apache/BSD/MPL) in core. GPL/AGPL/noncommercial model weights only as
  optional, user-installed, labelled adapters. Flag anything unclear.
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
