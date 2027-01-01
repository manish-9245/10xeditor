# @10xeditor/mcp-server

Lets your existing coding tool — Claude Code, Codex, Cursor, Gemini
CLI, OpenCode — drive 10xeditor. No API key required: the tool you already use
becomes the editing brain, submitting validated, logged, undoable ops
to the local daemon. It never touches project files directly.

## Run

Start the daemon first, then the MCP server (stdio):

```sh
node apps/daemon/src/index.ts        # terminal 1
node packages/mcp-server/src/server.ts
```

Environment: `TENX_DAEMON_URL` (default `http://127.0.0.1:4317`),
`TENX_TOKEN` (if the daemon requires one).

## Connect a coding tool

Claude Code:

```sh
claude mcp add 10xeditor -- node /path/to/10xeditor/packages/mcp-server/src/server.ts
```

OpenCode (`opencode.json` in your project, or
`~/.config/opencode/opencode.json`):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "10xeditor": {
      "type": "local",
      "command": ["node", "/path/to/10xeditor/packages/mcp-server/src/server.ts"],
      "enabled": true
    }
  }
}
```

Generic `mcpServers` JSON (Cursor, Codex, others):

```json
{
  "mcpServers": {
    "10xeditor": {
      "command": "node",
      "args": ["/path/to/10xeditor/packages/mcp-server/src/server.ts"]
    }
  }
}
```

## Tools

`list_projects`, `create_project`, `get_project`, `apply_ops`, `undo`,
`list_packs`, `list_providers`, `render`, `qc`, `analyse`, `preview`,
`get_job`.

## Honest scope

This is a minimal MCP stdio transport (newline-delimited JSON-RPC:
`initialize`, `ping`, `tools/list`, `tools/call`) with tested dispatch.
Full MCP spec compliance — capability negotiation details,
notifications, resources, prompts — is the next PR. `preview` returns a
structured not-implemented error for now; `render` queues a real render
job (it requires an `outputPath` on the daemon machine), while
`qc`/`analyse` queue daemon jobs whose lifecycle is real but whose
executors are still stubs. `apply_ops` publishes a `oneOf` schema with
one variant per supported op.
