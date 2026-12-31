# Packs — recipes, captions, grades, titles, music

A pack is a shareable folder that runs: the viral unit of 10xeditor, like a
ComfyUI workflow or an `.excalidraw` file. Remix = fork. Authoring target:
**under one hour** from template (see CONTRIBUTING).

## Pack types
`recipe` (full edit workflow) · `caption` (style preset) · `grade` (look/LUT) ·
`title` (motion/title template) · `transition` · `music` (loops/genre/score
template). Photo/colour/music studios all consume the same pack format.

## Layout
```
my-pack/
  pack.json        # manifest (below)
  README.md        # before/after, usage, rights declaration
  assets/          # fonts/LUTs/loops/titles — original or licence-clear only
  sample/          # sample input + expected output (consented/licence-clear)
  eval.json        # fixture the pack CI runs (QC must pass on sample)
```

## `pack.json`
```json
{
  "id": "captions-bold-pop",
  "version": "1.0.0",
  "type": "caption",
  "name": "Bold Pop Captions",
  "author": "you",
  "licence": "Apache-2.0",
  "provenance": "Original style; font: Inter (OFL-1.1), bundled with licence",
  "requires": { "brains": ["local", "api-key", "coding-tool"], "engines": [] },
  "permissions": []
}
```
Rules: `licence` + `provenance` are mandatory for every asset (fonts, LUTs,
loops, samples). Original looks only — no trademarked film-emulation claims,
no copied footage/audio/text/branding, no Apple Loops, no watermark removal.
Style-matching a reference is fine; copying its assets is not.

## Lifecycle
1. Scaffold from template (`create-pack`, or the coding-agent prompt in
   CONTRIBUTING). 2. Run pack validation + eval locally. 3. Publish via
   registry PR (git index first; no central server). 4. Users install in one
   click from the in-app gallery; updates/removal are clean and a broken pack
   can't break the studio. Featured = eval-passed + maintained.

## Safety
Declarative packs by default — no arbitrary code. Code plugins (later) are
signed with a permission manifest. Rights complaints follow the takedown
process in CONTRIBUTING; provenance fields make audits possible.
