# pi-mcp-gateway Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A local MCP gateway that aggregates multiple downstream MCP servers (stdio/HTTP) behind one streamable-HTTP endpoint, so every pi session shares one set of downstream processes.

**Architecture:** One Node process. Client side: one MCP `Client` per downstream (stdio or HTTP transport), each with reconnect/backoff and tool-list-change tracking. Aggregator: prefix-routes tools as `<downstream>_<tool>`. Server side: low-level MCP `Server` per HTTP session behind `node:http`, exposing the aggregated tool list on `/mcp` and status on `/health`.

**Tech Stack:** TypeScript (ESM, strict), Node >= 20, `@modelcontextprotocol/sdk@^1.32.3`, `node:http`, `node:util.parseArgs`; vitest for tests; tsx for dev. Package manager: pnpm.

**Spec:** `docs/design.md` (read together with this plan)

## Global Constraints

- Runtime dependency is ONLY `@modelcontextprotocol/sdk` (its transitive deps are fine). No express/hono/zod in our code. CLI args: `node:util.parseArgs`.
- `"type": "module"`, TypeScript `strict: true`, target ES2022, module NodeNext.
- SDK import paths (verified against 1.32.3): `@modelcontextprotocol/sdk/client/index.js`, `.../client/stdio.js`, `.../client/streamableHttp.js`, `.../server/index.js`, `.../server/streamableHttp.js`, `.../types.js`. Schema names: `ListToolsRequestSchema`, `CallToolRequestSchema`, `CompatibilityCallToolResultSchema`, `ToolListChangedNotificationSchema`.
- Windows: do NOT add custom `.cmd` resolution — SDK's `StdioClientTransport` uses `cross-spawn` internally.
- Downstream name charset: `/^[A-Za-z0-9_-]+$/`. Aggregate tool name: `` `${downstream}_${toolName}` ``. Exact-string collision: first wins; conflict recorded (never fatal).
- Config file `gateway.json`: top-level `mcpServers` (pi-compatible entries), optional top-level `port` (default `8950`) and `host` (default `"127.0.0.1"`). Entry fields: stdio `{ command, args?, env?, cwd? }`, http `{ url, headers? }`, common `type?`, `enabled?` (default true), `timeout?` seconds (default 60). `${VAR}` expansion in `env`/`headers` values; undefined var ⇒ entry invalid (skipped + reported).
- Invalid entries: skip + report; gateway still starts with the healthy ones.
- Reconnect backoff: start 1000ms, ×2, cap 30000ms, never stops retrying.
- Port `0` must be supported (ephemeral, for tests).
- The gateway NEVER writes to `~/.pi/agent/mcp.json`.
- Commit after every task; commit messages as given in each task.

## Review Focus

Failure modes the spec implies but unit tests above may miss; each is pinned by a test in its owning task:

1. Two pi sessions connect at once — sessions must be independent (per-session `Server`+transport), interleaved calls work. Pinned: Task 4, two concurrent clients test.
2. Downstream dead or unknown tool at call time — must return `isError: true` result with reason text, never throw unhandled or crash the gateway. Pinned: Task 3 unavailable/unknown tests.
3. Invalid downstream entry (bad command shape, undefined `${VAR}`) — gateway starts anyway, entry reported in `/health`. Pinned: Task 1 config tests + Task 5 gateway test.
4. Oversized tool output (multi-MB text) — pass-through must not transform or choke. Pinned: Task 3, 1 MB echo test.
5. `npx`-based stdio server on Windows — relies on SDK cross-spawn; e2e pins real process spawning with `node`, manual verification covers an `npx` server. Pinned: Task 6 e2e + README manual step.

---

### Task 1: Project scaffold + config loader

**Files:**
- Create: `package.json`, `tsconfig.json`, `vitest.config.ts`, `.gitignore`, `src/config.ts`, `tests/config.test.ts`

**Interfaces:**
- Produces (used by all later tasks):
  - `type StdioEntry = { command: string; args?: string[]; env?: Record<string, string>; cwd?: string }`
  - `type HttpEntry = { url: string; headers?: Record<string, string> }`
  - `type DownstreamEntry = (StdioEntry | HttpEntry) & { type?: "stdio" | "http" | "streamable-http"; enabled?: boolean; timeout?: number }`
  - `type InvalidEntry = { name: string; error: string }`
  - `type GatewayConfig = { port: number; host: string; downstreams: Record<string, DownstreamEntry>; invalid: InvalidEntry[] }`
  - `function loadConfig(filePath: string): GatewayConfig` — throws on: missing file, JSON parse error, top-level missing `mcpServers` object, duplicate aggregate-name risk is NOT checked here. Invalid entries go into `invalid[]` and are omitted from `downstreams`. `enabled: false` entries STAY in `downstreams` (gateway skips connecting; health shows disabled). `env`/`headers` values run through `${VAR}` expansion from `process.env`.
  - `function isStdioEntry(e: DownstreamEntry): e is StdioEntry & DownstreamEntry` (has `command`), `function isHttpEntry(e: DownstreamEntry): e is HttpEntry & DownstreamEntry` (has `url`).

- [ ] **Step 1: Scaffold (no test — verified by tests running)**

  `package.json` name `pi-mcp-gateway`, `type: "module"`, `bin: { "pi-mcp-gateway": "dist/cli.js" }`, scripts: `dev: tsx src/cli.ts`, `build: tsc`, `test: vitest run`. Dev deps: `typescript`, `vitest`, `tsx`. Dep: `@modelcontextprotocol/sdk@^1.32.3`. `tsconfig.json`: strict, ES2022, NodeNext, outDir `dist`, include `src`. `vitest.config.ts` default. `.gitignore`: `node_modules/`, `dist/`. Then `git init && pnpm install`.

- [ ] **Step 2: Write the failing tests** — `tests/config.test.ts`:

  - writes a temp `gateway.json` (use `fs/promises` + `os.tmpdir()`), loads, asserts defaults: port `8950`, host `"127.0.0.1"`.
  - stdio entry `playwright: {command:"npx", args:["-y","x"]}` lands in `downstreams.playwright` with `timeout: 60`.
  - http entry with `headers: {"Authorization": "Bearer ${GW_TEST_TOKEN}"}` expands using `process.env.GW_TEST_TOKEN` (set it in the test).
  - header referencing undefined var `${GW_TEST_NOPE_VAR}` ⇒ entry moved to `invalid` with that name.
  - entry with neither `command` nor `url` ⇒ invalid.
  - name `"bad name!"` ⇒ invalid.
  - `enabled: false` entry stays in `downstreams`, not in `invalid`.
  - missing file ⇒ `loadConfig` throws.
  - malformed JSON ⇒ throws.

- [ ] **Step 3: Run** `pnpm vitest run tests/config.test.ts` — expect FAIL (module not found).
- [ ] **Step 4: Implement** `src/config.ts` per Interfaces (JSON parse → validate each entry → defaults).
- [ ] **Step 5: Run again** — expect PASS.
- [ ] **Step 6: Commit** `git add -A && git commit -m "scaffold project and config loader"`

### Task 2: DownstreamConnection

**Files:**
- Create: `src/downstream.ts`, `tests/downstream.test.ts`, `tests/fixtures/memory-server.ts`
- Create: `tests/fixtures/echo-server.mjs` is deferred to Task 6.

**Interfaces:**
- Consumes: `DownstreamEntry`, `isStdioEntry`, `isHttpEntry` from `src/config.ts`.
- Produces (used by Tasks 3–6):
  - `type DownstreamStatus = "connecting" | "connected" | "disconnected" | "failed" | "disabled"`
  - `type TransportFactory = (entry: DownstreamEntry) => Transport`  (type `Transport` from `@modelcontextprotocol/sdk/shared/transport.js`)
  - `class DownstreamConnection`:
    - `constructor(name: string, entry: DownstreamEntry, transportFactory: TransportFactory = defaultTransportFactory)`
    - `readonly name: string`; `status: DownstreamStatus` (starts `"connecting"`; `"disabled"` only if `entry.enabled === false` — then nothing else happens)
    - `lastError?: string`
    - `listTools(): Promise<Tool[]>` — cached; refreshes on connect and on `ToolListChangedNotification`; pagination loop via `cursor` until `nextCursor` is undefined.
    - `callTool(toolName: string, args: Record<string, unknown> | undefined): Promise<CallToolResult>` — `client.callTool({ name: toolName, arguments: args ?? {} }, CompatibilityCallToolResultSchema, { timeout: entry.timeout * 1000, resetTimeoutOnProgress: true })`
    - `close(): Promise<void>` — cancels reconnect timer, closes client/transport; status stays whatever it was; no further reconnect.
    - `onToolsChanged?: () => void`; `onStatus?: (status: DownstreamStatus, err?: string) => void`
  - `defaultTransportFactory(entry: DownstreamEntry): Transport` — stdio: `new StdioClientTransport({ command, args, env, cwd })`; http: `new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } })`.
  - Reconnect: on transport `onclose`/`onerror` while not deliberately closing → status `"disconnected"`, `lastError` set, schedule reconnect at `delay` (1000 → ×2 → cap 30000), on success: re-list tools, status `"connected"`. Initial connect failure behaves the same (retry forever).

- [ ] **Step 1: Write fixture** `tests/fixtures/memory-server.ts`: helper `createPairedServer(tools: {name, description, inputSchema, run(args)}[]): Promise<{ clientTransport, serverTransport }>` building a real `McpServer` (with tools registered) + `InMemoryTransport` pair (`InMemoryTransport.createLinkedPair()`), so `DownstreamConnection` connects its `Client` to `clientTransport`. Export also `changeServerTools(server, tools)` that re-registers and calls `server.sendToolListChanged()`.
- [ ] **Step 2: Write failing tests** `tests/downstream.test.ts`:
  - connect → status `"connected"`; `listTools()` returns the fixture tool names.
  - `callTool("t1", {x:1})` returns the fixture result text (routed through real `Client.callTool`).
  - fixture calls `sendToolListChanged()` → `onToolsChanged` fires → `listTools()` returns new set.
  - close the server side of the pair (`serverTransport.onclose` → close) → status becomes `"disconnected"` (use `vi.useFakeTimers()`), reconnect timer scheduled; advance timers with a fresh paired server → reconnects, status `"connected"`.
  - `close()` while disconnected → advancing fake timers does NOT attempt reconnect, no unhandled rejection.
  - entry `enabled: false` → constructor sets status `"disabled"`, no transport created.
- [ ] **Step 3: Run** — expect FAIL (module not found).
- [ ] **Step 4: Implement** `src/downstream.ts` per Interfaces. Keep reconnect state machine small: `scheduleReconnect()`, `attemptConnect()`.
- [ ] **Step 5: Run** — expect PASS.
- [ ] **Step 6: Commit** `git commit -am "downstream connection with reconnect and tool tracking"`

### Task 3: Aggregator

**Files:**
- Create: `src/aggregate.ts`, `tests/aggregate.test.ts`

**Interfaces:**
- Consumes: `DownstreamConnection` from `src/downstream.ts`.
- Produces (used by Tasks 4–5):
  - `type AggregatedTool = Tool & { downstream: string; originalName: string; prefixedName: string }`
  - `class Aggregator`:
    - `constructor(downstreams: DownstreamConnection[])` — wires each conn's `onToolsChanged` to internal rebuild + fires own `onToolsChanged`.
    - `async refresh(): Promise<void>` — re-lists all connected downstreams, builds map `prefixedName → { conn, originalName, tool }`; exact-string collision ⇒ first wins, second recorded into `conflicts: Array<{ name: string; downstream: string }>` and `console.warn`.
    - `listTools(): AggregatedTool[]`
    - `async callTool(prefixedName: string, args): Promise<CallToolResult>` — unknown name ⇒ `isError` result, text `Unknown tool: <name>`; conn.status not `"connected"` ⇒ `isError` result, text `Downstream <n> unavailable: <lastError ?? "not connected">`; else `conn.callTool(originalName, args)` passthrough.
    - `onToolsChanged?: () => void`; `conflicts` public field.
- Note: tests construct `DownstreamConnection`s against paired in-memory servers from the Task 2 fixture and await `refresh()` directly (no timers).

- [ ] **Step 1: Write failing tests** `tests/aggregate.test.ts`:
  - two downstreams `alpha` (tool `list_files`) + `beta` (tool `navigate`) → `listTools()` names `["alpha_list_files", "beta_navigate"]`, each carries `downstream`/`originalName`.
  - `callTool("beta_navigate", ...)` reaches beta's fixture with original name `navigate`.
  - collision: downstreams `a` with tool `b_x` and `a_b` with tool `x` (both → `a_b_x`) → `listTools()` has it once; `conflicts` has one entry.
  - unknown tool ⇒ `result.isError === true`, text contains `"Unknown tool"`.
  - downstream disconnected (close server pair, status disconnected) ⇒ `callTool` ⇒ `isError` result, text contains `"unavailable"`.
  - 1 MB text tool ⇒ result content passthrough length ≥ 1_000_000, unmodified string.
  - downstream change event → aggregator `onToolsChanged` fires; after `refresh()` new tool visible.
- [ ] **Step 2: Run** — expect FAIL.
- [ ] **Step 3: Implement** `src/aggregate.ts`.
- [ ] **Step 4: Run** — expect PASS.
- [ ] **Step 5: Commit** `git commit -am "aggregator with prefix routing, conflict and error policies"`

### Task 4: Upstream HTTP server (`/mcp` + `/health`)

**Files:**
- Create: `src/upstream.ts`, `tests/upstream.test.ts`

**Interfaces:**
- Consumes: `Aggregator` from `src/aggregate.ts`.
- Produces (used by Tasks 5–6):
  - `type HealthProvider = () => object` (gateway supplies the JSON body)
  - `class UpstreamServer`:
    - `constructor(opts: { aggregator: Aggregator; health: HealthProvider; serverInfo?: { name: string; version: string } })` — default serverInfo `{ name: "pi-mcp-gateway", version: "0.1.0" }`
    - `start(host: string, port: number): Promise<number>` — resolves with the bound port (supports `0`); HTTP routes: `POST /mcp`, `GET /mcp`, `DELETE /mcp`, `GET /health`.
    - `stop(): Promise<void>` — closes all session transports, then `httpServer.closeAllConnections()` + close.
    - `notifyToolsChanged(): void` — for each live session: `sessionServer.notification({ method: "notifications/tools/list_changed" })`.
  - Session handling (SDK stateful pattern): on `POST /mcp` with `isInitializeRequest(body)` ⇒ new `StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() })` + a NEW low-level `Server` instance per session (`new Server(serverInfo, { capabilities: { tools: { listChanged: true } } })`), handlers: `ListToolsRequestSchema` ⇒ `{ tools: aggregator.listTools().map(({ downstream, originalName, prefixedName, ...tool }) => tool) }`; `CallToolRequestSchema` ⇒ `aggregator.callTool(params.name, params.arguments)`; then `await server.connect(transport); await transport.handleRequest(req, res, body)`; store in `Map<sessionId, {transport, server}>`. Subsequent POSTs with `mcp-session-id` header ⇒ lookup, `handleRequest(req, res, body)`; unknown id ⇒ HTTP 404. `GET /mcp` ⇒ `handleRequest` (SSE). `DELETE /mcp` ⇒ close transport, remove from map, respond 200.

- [ ] **Step 1: Write failing tests** `tests/upstream.test.ts` (start on port 0, real `StreamableHTTPClientTransport` clients):
  - client initializes; `listTools()` shows aggregated prefixed names; internal fields (`downstream` etc.) absent from returned tools.
  - `callTool` routes to downstream fixture and returns its text.
  - `GET /health` (plain `fetch`) ⇒ 200, JSON body equals provider's object.
  - `aggregator.onToolsChanged` change → `upstream.notifyToolsChanged()` ⇒ client receives the notification (client `setNotificationHandler(ToolListChangedNotificationSchema, ...)`) and sees new tools after `listTools()`.
  - TWO clients connect concurrently; both list tools; both call tools; results correct and independent (Review Focus #1).
  - `DELETE /mcp` from client ⇒ second listTools with same session fails; new client works.
- [ ] **Step 2: Run** — expect FAIL.
- [ ] **Step 3: Implement** `src/upstream.ts`.
- [ ] **Step 4: Run** — expect PASS.
- [ ] **Step 5: Commit** `git commit -am "upstream streamable-http server with sessions and health endpoint"`

### Task 5: Gateway wiring + CLI + README

**Files:**
- Create: `src/gateway.ts`, `src/cli.ts`, `src/health.ts`, `gateway.example.json`, `README.md`
- Test: `tests/gateway.test.ts`

**Interfaces:**
- Consumes: everything above.
- Produces:
  - `type GatewayOptions = { transportFactory?: TransportFactory }`
  - `class Gateway`:
    - `constructor(config: GatewayConfig, opts: GatewayOptions = {})`
    - `start(): Promise<{ port: number; url: string }>` — creates `DownstreamConnection` per entry (`enabled:false` left untouched with status `"disabled"`); starts all concurrently; `invalid` entries surfaced in health; builds `Aggregator`, awaits initial `refresh()`; `UpstreamServer` with health provider.
    - `stop(): Promise<void>` — upstream first, then downstreams.
  - `src/health.ts`: `buildHealth(parts: { version: string; startedAt: number; downstreams: DownstreamConnection[]; invalid: InvalidEntry[]; conflicts: {name: string; downstream: string}[]; toolCount: number }): object` — shape: `{ status, version, uptimeMs, tools, conflicts, downstreams: [{ name, type, enabled, status, toolCount, lastError }] }` where `type` = `"stdio"|"http"`, plus `invalid` array echoed.
  - CLI (`src/cli.ts`): `parseArgs` for `--config <path>` (default `./gateway.json`), `--port <n>`, `--host <h>`. ALSO environment variables `PI_MCP_GATEWAY_CONFIG`, `PI_MCP_GATEWAY_PORT`, `PI_MCP_GATEWAY_HOST`; precedence: CLI flag > env var > config file > default (env `PORT` parsed with `Number()`; invalid/NaN env value ignored). Prints `pi-mcp-gateway listening on http://<host>:<port>/mcp`. `SIGINT`/`SIGTERM` ⇒ `gateway.stop()` then `process.exit(0)`.

- [ ] **Step 1: Write failing test** `tests/gateway.test.ts`: config (temp file) with one valid in-memory-factory downstream, one `enabled:false`, one invalid entry; `transportFactory` injected; `start()` on port 0 → real HTTP client connects, lists tools; `/health` shows `disabled` entry and `invalid` entry; `stop()` resolves and no timers/handles keep the process alive (test process exits cleanly — vitest would hang otherwise). Plus `tests/cli.test.ts`: `resolveSettings(argv, env)` helper (exported from `src/cli.ts`) — precedence tests: flag beats env beats file beats default; `PI_MCP_GATEWAY_PORT` numeric string parsed, garbage ignored.
- [ ] **Step 2: Run** — expect FAIL.
- [ ] **Step 3: Implement** `src/health.ts`, `src/gateway.ts`, `src/cli.ts`.
- [ ] **Step 4: Run** — expect PASS. Also run FULL suite `pnpm test`.
- [ ] **Step 5: Write** `gateway.example.json` (one stdio + one http entry, `"$schema"` omitted), `README.md` (what it is, quickstart, config reference, pi integration snippet, manual `npx`-server verification note).
- [ ] **Step 6: Commit** `git commit -am "gateway wiring, cli, health, readme"`

### Task 6: Real stdio e2e + manual verification checklist

**Files:**
- Create: `tests/fixtures/echo-server.mjs`, `tests/e2e.test.ts`

**Interfaces:**
- Consumes: `Gateway` with `defaultTransportFactory` (real spawning).
- `tests/fixtures/echo-server.mjs`: standalone MCP stdio server (plain JS, uses the SDK from the project's node_modules): `McpServer` + `StdioServerTransport`, registers tool `echo` with input schema `{ text: { type: "string" } }` returning `[{ type: "text", text }]`.

- [ ] **Step 1: Write fixture** `echo-server.mjs` (no test — covered by e2e).
- [ ] **Step 2: Write failing e2e test** `tests/e2e.test.ts`: temp `gateway.json` with stdio entry `echoer: { command: process.execPath, args: ["tests/fixtures/echo-server.mjs"], timeout: 10 }`; real `Gateway` (default factory), port 0; real HTTP client: initialize → `listTools()` contains `echoer_echo` → `callTool("echoer_echo", { text: "hi gateway" })` returns `hi gateway` → `stop()` kills the child (assert via health before stop: downstream status `connected`, toolCount 1). This runs on this Windows machine — pins Review Focus #5's real-spawn path.
- [ ] **Step 3: Run** — expect FAIL, then implement nothing (wiring exists) if failure is a bug fix it in the owning file.
- [ ] **Step 4: Run FULL suite** `pnpm test` — all PASS.
- [ ] **Step 5: Commit** `git commit -am "end-to-end test with real stdio downstream"`

### Task 7 (manual, no code): Integrate with pi

- [ ] Start gateway with a real downstream of your choice (`pnpm dev --config gateway.json`).
- [ ] Add to `~/.pi/agent/mcp.json` (or a project `.pi/mcp.json`): `{ "mcpServers": { "gateway": { "url": "http://127.0.0.1:8950/mcp" } } }`.
- [ ] Run `pi mcp list` — gateway shows connected with the expected tool count (this also validates an `npx`-style server if you include one, Review Focus #5).
- [ ] Open `pi`, ask the agent to call one gateway tool; confirm `/health` reflects the connection.
