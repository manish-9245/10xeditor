import { createDaemon } from "./server.ts";
import { JsonFileStore, MemoryStore } from "./store.ts";

const port = Number(process.env.PORT ?? 4317);
const dataFile = process.env.TENX_DATA_FILE;
const store = dataFile ? new JsonFileStore(dataFile) : new MemoryStore();

const server = createDaemon({ store, token: process.env.TENX_TOKEN || undefined });

// Local-first means localhost-only: never bind 0.0.0.0.
server.listen(port, "127.0.0.1", () => {
  console.log(`10xeditor daemon listening on http://127.0.0.1:${port}`);
  console.log(`store: ${store.kind}${dataFile ? ` (${dataFile})` : " (set TENX_DATA_FILE to persist projects)"}`);
  console.log(process.env.TENX_TOKEN ? "auth: TENX_TOKEN required" : "auth: open on localhost (set TENX_TOKEN to require a bearer token)");
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}
