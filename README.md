# pi-mcp-gateway

A local MCP gateway that aggregates multiple downstream MCP servers (stdio or HTTP) behind **one** streamable-HTTP endpoint, so every pi session shares one set of downstream processes instead of spawning its own.

- Each downstream appears once, aggregated: tools are prefixed `<downstream>_<tool>` (e.g. `files_list_files`).
- Downstreams with the same tool name coexist — first one wins, the conflict is logged and shown on `/health`.
- A dead downstream never crashes the gateway: it reconnects with backoff (1s → 30s cap, never gives up) and calls against it return `isError: true` results.
- `/health` serves a JSON snapshot of every downstream (status, tool count, last error) for pi's MCP cockpit.

## Quickstart

```bash
pnpm install
cp gateway.example.json gateway.json   # edit to taste
pnpm start                             # tsx src/cli.ts
# → pi-mcp-gateway listening on http://127.0.0.1:8950/mcp
```

Build & install the CLI globally:

```bash
pnpm build          # tsc → dist/
pnpm link --global  # exposes `pi-mcp-gateway`
pi-mcp-gateway --config ./gateway.json --port 8950 --host 127.0.0.1
```

## Configuration

`gateway.json` (path overridable — see precedence below):

```jsonc
{
  "port": 8950,            // optional, default 8950; 0 = ephemeral (tests)
  "host": "127.0.0.1",     // optional, default 127.0.0.1
  "mcpServers": {
    "<name>": {
      // stdio downstream:
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "C:/path"],
      "env": { "KEY": "${SOME_ENV_VAR}" },   // ${VAR} expanded from process env
      "cwd": "C:/somewhere",
      // OR http downstream:
      "url": "http://127.0.0.1:3000/mcp",
      "headers": { "Authorization": "Bearer ${TOKEN}" },
      // common:
      "type": "stdio",       // optional: "stdio" | "http" | "streamable-http" (inferred)
      "enabled": true,       // optional, default true; false = leave disconnected
      "timeout": 60          // optional, seconds, per tool call; default 60
    }
  }
}
```

Rules:

- `${VAR}` expansion applies to `env` and `headers` values; an undefined variable makes the **entry** invalid — it is skipped, reported on `/health`, and the gateway still starts with the healthy ones.
- Downstream names must match `/^[A-Za-z0-9_-]+$/`.
- Entry shape is pi-compatible: the `mcpServers` block can be lifted straight from `~/.pi/agent/mcp.json`.

### Settings precedence

`--config/--port/--host` CLI flags beat `PI_MCP_GATEWAY_CONFIG` / `PI_MCP_GATEWAY_PORT` / `PI_MCP_GATEWAY_HOST` env vars, which beat values from `gateway.json`, which beat defaults. An invalid env port (non-integer, out of 0–65535) is ignored. `SIGINT`/`SIGTERM` shut the gateway down cleanly.

The gateway never writes to `~/.pi/agent/mcp.json`.

## Connecting pi

Add to `~/.pi/agent/mcp.json`:

```json
{
  "mcpServers": {
    "gateway": {
      "url": "http://127.0.0.1:8950/mcp"
    }
  }
}
```

All downstream tools then appear to pi as `<downstream>_<tool>`. Verify with `pi mcp list` / the MCP cockpit, which can also poll `http://127.0.0.1:8950/health`.

## HTTP endpoints

- `POST/GET/DELETE /mcp` — standard MCP streamable-HTTP endpoint (one session per client; tool-list changes are pushed as `notifications/tools/list_changed`).
- `GET /health` — JSON: `{ status, version, uptimeMs, tools, conflicts, invalid, downstreams: [{ name, type, enabled, status, toolCount, lastError? }] }`.

## Manual verification on Windows

`npx`-based stdio servers go through the SDK's `cross-spawn`, which handles Windows `.cmd` shims. To verify by hand, put an `npx` entry (like the example's `files` server) in `gateway.json`, start the gateway, and confirm its tools appear via `curl http://127.0.0.1:8950/health` and a pi session.

## Development

```bash
pnpm test       # vitest, all units + e2e
pnpm dev        # tsx src/cli.ts with your gateway.json
```

Design details: `docs/design.md`. Implementation plan: `docs/superpowers/plans/2026-12-26-pi-mcp-gateway.md`.
