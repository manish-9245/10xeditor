# Desktop app (Tauri v2) + installable web (PWA)

10xeditor ships three ways from **one frontend** (`apps/studio`):

| Surface | How | Daemon |
|---|---|---|
| Web studio | `node bin/10xeditor.mjs` / hosted page | optional, probed on `127.0.0.1:4317` |
| Installable PWA | browser “Install app” (manifest + service worker in `apps/studio/public/`) | same probe; shell works offline, media/API never cached |
| Desktop app | `apps/desktop` (Tauri v2) | supervised sidecar, killed on exit |

## Desktop shell design

- **Thin shell, same studio.** `frontendDist` is `apps/studio/dist`;
  `beforeBuildCommand`/`beforeDevCommand` build/serve the studio, so web and
  desktop can never drift apart visually.
- **Glass window.** Transparent window with native vibrancy — macOS
  `sidebar` material, Windows `mica`/`acrylic` — under the studio's Liquid
  Glass control layer. Preview/timeline stay matte, exactly as on web.
  macOS uses an overlay title bar with traffic lights inset to the glass
  top bar; Windows keeps the standard frame with Mica.
- **Minimal permissions.** `capabilities/default.json` grants only
  `core:default` + `dialog:allow-open`. No filesystem, shell, or HTTP from
  the webview: media, providers and rendering go through the loopback
  daemon, same trust boundary as the web studio. CSP pins `connect-src` /
  `media-src` to `127.0.0.1:4317`.
- **Native menu.** File (Open Media… ⌘O, Export… ⌘E), Edit, View
  (Command Palette ⌘K), Window. Open Media uses the native picker
  (media extensions only) and emits `open-media` paths to the studio,
  which imports through the daemon asset API.
- **Daemon sidecar.** On launch the shell spawns the bundled daemon
  (`resources: daemon/` + `packages/`) on `127.0.0.1:4317` and kills it on
  exit. If Node/the entry is missing it logs and the studio falls back to
  its labelled demo mode — never a dead window.

## Build

Prerequisites: Rust stable, Node ≥ 22.18, platform webview deps
(macOS: Xcode CLT; Windows: MSVC + WebView2; Linux: webkit2gtk-4.1 etc. —
see Tauri v2 prerequisites).

```sh
npm install                 # workspace root (studio + desktop CLI)
npm run desktop:dev         # native window + studio dev server (HMR)
npm run desktop:build       # release bundle for the host OS
npm --prefix apps/desktop run icon   # regenerate icons from Dex source
```

Icons in `apps/desktop/src-tauri/icons/` are generated from the Dex
app icon; `icon.icns`/`icon.ico` are produced by `tauri icon` on a
build machine (referenced in `tauri.conf.json`, not committed yet).

### Sidecar hardening (next step before public release)

The shell currently runs the daemon with `node` from PATH. For a
self-contained download, pin a Node binary per target triple as a Tauri
sidecar (`bundle.externalBin: ["binaries/node"]`, files named
`node-<target-triple>`), switch `spawn_daemon` to the sidecar command,
and add `shell:allow-execute` scoped to that binary only. ffmpeg/yt-dlp/
whisper follow the same pattern (download-on-demand with checksums is the
alternative already used by the daemon's graceful-absence adapters).

## Sign + notarise (maintainer machine)

**macOS** — needs an Apple Developer ID Application certificate:

```sh
export APPLE_SIGNING_IDENTITY="Developer ID Application: <name> (<team>)"
export APPLE_ID="…" APPLE_PASSWORD="<app-specific-password>" APPLE_TEAM_ID="…"
npm run desktop:build   # Tauri signs (entitlements.plist) + notarises + staples
```

**Windows** — Authenticode cert via `bundle.windows.certificateThumbprint`
(or Azure Trusted Signing); NSIS installer is per-user, no admin prompt.

**Linux** — AppImage + deb; sign AppImage with `gpg` if distributing
outside a package manager.

## Honest status

Scaffolded and config-reviewed in the build VM; **not compiled there**
(no Rust toolchain / macOS / Windows host), so first `desktop:dev` run on
the maintainer's Mac is the real verification: window vibrancy + traffic
light inset, menu events, daemon spawn/kill, and bundle output. The PWA
manifest/service worker ship with the studio build and need no native step.
