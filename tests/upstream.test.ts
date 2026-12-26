import { afterEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { DownstreamConnection } from "../src/downstream.js";
import { Aggregator } from "../src/aggregate.js";
import { UpstreamServer } from "../src/upstream.js";
import { changeServerTools, createPairedServer, type FixtureToolSpec } from "./fixtures/memory-server.js";
import type { DownstreamEntry } from "../src/config.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

// Real timers throughout: these tests drive real HTTP clients/servers, so fake
// timers would stall the SDK's socket and SSE machinery.
afterEach(() => {
  vi.restoreAllMocks();
});

function entry(overrides: Partial<DownstreamEntry> = {}): DownstreamEntry {
  return { command: "noop", timeout: 10, ...overrides };
}

async function waitConnected(conn: DownstreamConnection): Promise<void> {
  if (conn.status === "connected") return;
  await new Promise<void>((resolve) => {
    const prev = conn.onStatus;
    conn.onStatus = (s) => {
      if (s === "connected") resolve();
      else if (prev) prev(s);
    };
  });
}

/** Fixture server backing a conn created by `downstream()` (for changeServerTools). */
const fixtureServers = new Map<DownstreamConnection, McpServer>();

async function downstream(name: string, tools: FixtureToolSpec[]): Promise<DownstreamConnection> {
  const pair = await createPairedServer(tools);
  const conn = new DownstreamConnection(name, entry(), () => pair.clientTransport);
  fixtureServers.set(conn, pair.server);
  await waitConnected(conn);
  return conn;
}

const alphaTools: FixtureToolSpec[] = [
  {
    name: "list_files",
    description: "list files",
    inputSchema: { dir: z.string() },
    run: (args) => `alpha files in ${String((args as { dir?: string }).dir)}`,
  },
];
const betaTools: FixtureToolSpec[] = [
  {
    name: "navigate",
    description: "navigate",
    inputSchema: { url: z.string() },
    run: (args) => `beta nav to ${String((args as { url?: string }).url)}`,
  },
];

async function connectClient(url: string): Promise<{ client: Client; transport: StreamableHTTPClientTransport }> {
  const transport = new StreamableHTTPClientTransport(new URL(url));
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await client.connect(transport);
  return { client, transport };
}

describe("UpstreamServer", () => {
  test("client initializes, lists prefixed tools without internal fields, calls through", async () => {
    const alpha = await downstream("alpha", alphaTools);
    const beta = await downstream("beta", betaTools);
    const agg = new Aggregator([alpha, beta]);
    await agg.refresh();
    const upstream = new UpstreamServer({ aggregator: agg, health: () => ({ ok: true }) });
    const port = await upstream.start("127.0.0.1", 0);

    const { client } = await connectClient(`http://127.0.0.1:${port}/mcp`);
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name).sort()).toEqual(["alpha_list_files", "beta_navigate"]);
    for (const t of tools.tools) {
      expect(t).not.toHaveProperty("downstream");
      expect(t).not.toHaveProperty("originalName");
      expect(t).not.toHaveProperty("prefixedName");
    }

    const result = await client.callTool({ name: "beta_navigate", arguments: { url: "https://pi.dev" } });
    expect(result.content[0]).toMatchObject({ type: "text", text: "beta nav to https://pi.dev" });

    await client.close();
    await upstream.stop();
  });

  test("GET /health returns the provider body as JSON", async () => {
    const alpha = await downstream("alpha", alphaTools);
    const agg = new Aggregator([alpha]);
    await agg.refresh();
    const upstream = new UpstreamServer({ aggregator: agg, health: () => ({ status: "ok", tools: 1 }) });
    const port = await upstream.start("127.0.0.1", 0);

    const res = await fetch(`http://127.0.0.1:${port}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok", tools: 1 });

    await upstream.stop();
  });

  test("notifyToolsChanged reaches clients and new tools appear", async () => {
    const alpha = await downstream("alpha", alphaTools);
    const agg = new Aggregator([alpha]);
    await agg.refresh();
    const upstream = new UpstreamServer({ aggregator: agg, health: () => ({}) });
    const port = await upstream.start("127.0.0.1", 0);

    const { client, transport } = await connectClient(`http://127.0.0.1:${port}/mcp`);
    const notified = new Promise<void>((resolve) => {
      client.setNotificationHandler(ToolListChangedNotificationSchema, () => resolve());
    });

    await changeServerTools(fixtureServers.get(alpha)!, [
      { name: "extra", description: "new", inputSchema: {}, run: () => "extra" },
    ]);
    // conn's list_changed handler refetches and rebuilds the aggregator;
    // agg.onToolsChanged fires after that refresh, so awaiting it means the
    // test only depends on notifyToolsChanged itself.
    await new Promise<void>((resolve) => {
      agg.onToolsChanged = () => resolve();
    });
    // A notification fired before the client's standalone SSE GET stream is
    // established is silently dropped (SDK behavior, no replay without an
    // event store) — retry until delivery, bounded, so the test stays
    // deterministic without hard-coded sleeps.
    for (let attempt = 0; attempt < 10; attempt++) {
      upstream.notifyToolsChanged();
      const delivered = await Promise.race([
        notified.then(() => true),
        new Promise<false>((r) => setTimeout(() => r(false), 200)),
      ]);
      if (delivered) break;
    }
    expect(await notified).toBeUndefined();

    await notified;
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name)).toContain("alpha_extra");

    await client.close();
    await upstream.stop();
    void transport;
  });

  test("two clients connect concurrently and stay independent", async () => {
    const alpha = await downstream("alpha", alphaTools);
    const beta = await downstream("beta", betaTools);
    const agg = new Aggregator([alpha, beta]);
    await agg.refresh();
    const upstream = new UpstreamServer({ aggregator: agg, health: () => ({}) });
    const port = await upstream.start("127.0.0.1", 0);
    const url = `http://127.0.0.1:${port}/mcp`;

    const [c1, c2] = await Promise.all([connectClient(url), connectClient(url)]);
    const [r1, r2] = await Promise.all([
      c1.client.callTool({ name: "alpha_list_files", arguments: { dir: "/a" } }),
      c2.client.callTool({ name: "beta_navigate", arguments: { url: "/b" } }),
    ]);
    expect(r1.content[0]).toMatchObject({ text: "alpha files in /a" });
    expect(r2.content[0]).toMatchObject({ text: "beta nav to /b" });

    const l1 = await c1.client.listTools();
    const l2 = await c2.client.listTools();
    expect(l1.tools.map((t) => t.name).sort()).toEqual(["alpha_list_files", "beta_navigate"]);
    expect(l2.tools.map((t) => t.name).sort()).toEqual(["alpha_list_files", "beta_navigate"]);

    await Promise.all([c1.client.close(), c2.client.close()]);
    await upstream.stop();
  });

  test("DELETE /mcp closes the session; new clients still work", async () => {
    const alpha = await downstream("alpha", alphaTools);
    const agg = new Aggregator([alpha]);
    await agg.refresh();
    const upstream = new UpstreamServer({ aggregator: agg, health: () => ({}) });
    const port = await upstream.start("127.0.0.1", 0);
    const url = `http://127.0.0.1:${port}/mcp`;

    const { client, transport } = await connectClient(url);
    const sessionId = transport.sessionId;
    expect(sessionId).toBeDefined();
    await transport.terminateSession(); // sends DELETE /mcp
    await client.close();

    // terminated session id is rejected
    const bad = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { "mcp-session-id": sessionId! } },
    });
    const badClient = new Client({ name: "bad", version: "1" });
    await expect(badClient.connect(bad)).rejects.toThrow();
    void bad;

    const fresh = await connectClient(url);
    const tools = await fresh.client.listTools();
    expect(tools.tools.map((t) => t.name)).toContain("alpha_list_files");
    await fresh.client.close();
    await upstream.stop();
  });
});
