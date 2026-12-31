# Reference & media ingest

<!-- dex-doc-header -->
<p><img src="../assets/dex-animated-photo.svg" width="48" height="49" style="max-width:100%;height:auto" alt="Dex taking a photo" /></p>

> **Purpose:** Reference and media ingest: links, downloads, clone-a-reel analysis and grade-from-reference, with rights gates.
>
> [← Docs index](README.md) · [Project README](../README.md)


Give 10xeditor a link — YouTube/reference video, image, audio, LUT or
pack — and it can download it, analyse it, and match its feel on your own
footage. Local only: the daemon fetches only when you explicitly ask.

## What you can do

- **Download video/audio** from YouTube & other yt-dlp sites (video up to
  a height cap, audio-only MP3/M4A/WAV, subtitles, thumbnail, metadata).
  Playlists are off by default, hard-capped at 25.
- **Direct https downloads** of media files (MP4, MP3, JPG, .cube, …).
- **Clone-a-reel**: analyse a reference (duration, aspect, cuts/pacing,
  loudness, colour stats, caption style, tempo/energy, structure beats)
  into a profile; the Director matches pacing/captions/grade/music energy
  on *your* footage with human-craft restraint. Measurements only —
  inspired-by, never a copy of footage, music or script.
- **Grade from a reference picture**: upload an image or paste an
  image/video link → colour stats + palette → skin-safe grade node and a
  baked `.cube` LUT at ~60% intensity by default, with before/after
  preview swatches, confidence, and warnings when the reference is
  heavily stylised or clipped.
- **Link references for any studio**: video → Video, image/LUT → Colour,
  audio → Music, pack → Packs. Every link carries provenance.
- **Extract audio** from a video file (MP3/M4A/WAV) with a stem-ready
  handoff for music remix.
- **Stock/CC**: provider interface; results must carry licence +
  provenance. No provider/key is bundled by default.

## Rights & provenance (non-negotiable)

Every download requires an explicit rights assertion in the UI:

| Basis | Export allowed? |
|---|---|
| My own content | yes |
| I hold a licence (+ note) | yes |
| Creative Commons / public domain | yes |
| Personal reference only | **no — study/match only** |
| Unknown | **no** |

Provenance (source URL, final URL, fetched-at, fetcher, rights basis,
licence note, title/uploader, hash, size) is stored on the asset.
Export refuses media without an exportable provenance record.
No DRM circumvention: no cookie extraction, no age-gate bypass flags.

## Security

- HTTPS only; no embedded credentials; port 443 only.
- Private/loopback/link-local (incl. cloud metadata), CGNAT,
  documentation, multicast and reserved IPs refused — as literals and
  in DNS answers (rebinding defence).
- Redirects followed manually (max 5); **every hop re-validated**;
  https→http downgrades refused.
- Downloads stream to `.part` with a size cap (2 GiB default), are
  SHA-256 hashed and probe-verified, then atomically renamed; failures
  delete partials. Truncated downloads are rejected.
- yt-dlp/ffmpeg are spawned with argument arrays — user text is never
  run in a shell. yt-dlp is detected, not bundled; if missing you get an
  install hint (`brew install yt-dlp` · `pipx install yt-dlp` ·
  `winget install yt-dlp`, or set `TENX_YTDLP`).

## API (daemon, 127.0.0.1:4317)

```
GET  /ingest/status
POST /ingest/youtube          {url, mode: video|audio|reference, rights, audioFormat?, subtitles?, thumbnail?, playlistCap?}
POST /ingest/url              {url, rights, projectId?}
POST /ingest/metadata         {url}
POST /ingest/reference        {path, subtitlesPath?}        -> {profile, plan}
POST /ingest/grade-reference  {url|path, rights?, sourcePath?, intensity?}
POST /ingest/extract-audio    {path, outputPath, format?}
POST /ingest/link             {url, rights, kind?}
```

`rights` = `{rightsBasis, licenceNote?, rightsConfirmed: true}`.

---

<!-- dex-doc-footer -->
<p><img src="../assets/dex-animated-celebrate.svg" width="48" height="48" style="max-width:100%;height:auto" alt="Dex celebrating" /></p>

10xeditor is open source under [Apache-2.0](../LICENSE) — preserve copyright/licence notices and any `NOTICE` file contents on redistribution; third-party media and components keep their own terms ([licensing](licensing.md)). Contributions welcome: [CONTRIBUTING](../CONTRIBUTING.md) · [Docs index](README.md) · [Project README](../README.md). Your agent does the edit — you approve every diff.
