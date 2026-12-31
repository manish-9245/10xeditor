# {{name}}

A 10xeditor **genre** pack by {{author}}.

## What it does
Describe the before/after in two sentences. Link a demo GIF if you have one.

## Usage
Validate and install locally with the pack CLI (requires Node >= 22.18,
which runs the TypeScript CLI directly; run from anywhere and use the
real paths to your 10xeditor checkout and to this pack directory):

```sh
node /path/to/10xeditor/packages/packs/src/cli.ts validate /path/to/{{id}}
node /path/to/10xeditor/packages/packs/src/cli.ts install /path/to/{{id}}
```

Installing validates and copies the pack locally. Genre manifests are
declarative data (tempo/key/mood/instruments), not executable recipes,
and there is no gallery or Director-panel integration for installed
packs yet; a caller that loads this manifest can use the payload itself.

## Rights
All assets in this pack are original or licence-clear. List every font, LUT,
loop and sample with its licence and provenance here. No copied footage,
audio, text or branding.
