# Licensing

10xeditor is open source under the [Apache License 2.0](../LICENSE).
Commercial use is allowed. There is no watermark and no credit system.

## Dependency policy

- Core dependencies must be permissively licensed (MIT, Apache-2.0, BSD, MPL-2.0, ISC).
- Copyleft components (GPL/AGPL) and noncommercial model weights are never bundled
  silently. They may only appear as optional, user-installed, clearly labelled
  adapters running as separate processes, with their licence shown before install.
  Known traps: some ffmpeg builds, YOLO weights, MusicGen / F5-TTS / XTTS weights.
- Bundled assets (fonts, LUTs, samples, mascot art) must have recorded provenance
  and a licence compatible with Apache-2.0 redistribution.
- Stock/B-roll/music fetched at runtime keeps its per-asset licence and provenance
  in the project file; 10xeditor never relicenses third-party media.

## Contributions

Inbound = outbound under Apache-2.0, with DCO sign-off. No CLA.
