# 10xeditor desktop

Tauri v2 shell around the studio frontend (`../studio`), with the local
daemon supervised as a sidecar. See [`../../docs/desktop.md`](../../docs/desktop.md)
for build, signing and notarisation steps.

```sh
npm install          # @tauri-apps/cli + api (workspace root also works)
npm run dev          # tauri dev — studio dev server + native window
npm run build        # tauri build — .app/.dmg, NSIS, AppImage/deb per OS
npm run icon         # regenerate icons from the Dex source icon
```
