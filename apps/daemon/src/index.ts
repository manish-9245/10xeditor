import { createDaemon } from "./server.ts";
import { JsonFileStore, MemoryStore, type ProjectStore } from "./store.ts";
import { parsePort } from "./http.ts";

let port: number;
let store: ProjectStore;
const dataFile = process.env.TENX_DATA_FILE;
try {
  port = parsePort(process.env.PORT);
  store = dataFile ? new JsonFileStore(dataFile) : new MemoryStore();
} catch (e) {
  console.error(`10xeditor daemon: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}

const server = createDaemon({ store, token: process.env.TENX_TOKEN || undefined });

// Local-first means localhost-only: never bind 0.0.0.0.
server.listen(port, "127.0.0.1", () => {
  console.log(`10xeditor daemon listening on http://127.0.0.1:${port}`);
  console.log(`store: ${store.kind}${dataFile ? ` (${dataFile})` : " (set TENX_DATA_FILE to persist projects)"}`);
  console.log(`assets: ${process.env.TENX_ASSETS_DIR ?? "~/.10xeditor/assets"} (content-addressed uploads, Range-served)`);
  console.log(process.env.TENX_TOKEN ? "auth: TENX_TOKEN required" : "auth: open on localhost (set TENX_TOKEN to require a bearer token)");
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}
