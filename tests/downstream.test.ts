import { beforeEach, afterEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { DownstreamConnection, defaultTransportFactory } from "../src/downstream.js";
import { changeServerTools, createPairedServer, type FixtureToolSpec } from "./fixtures/memory-server.js";
import type { DownstreamEntry } from "../src/config.js";

function stdioEntry(overrides: Partial<DownstreamEntry> = {}): DownstreamEntry {
  return { command: "noop", timeout: 10, ...overrides };
}

function waitStatus(conn: DownstreamConnection, target: string): Promise<void> {
  if (conn.status === target) return Promise.resolve();
  return new Promise((resolve) => {
    const prev = conn.onStatus;
    conn.onStatus = (s) => {
      if (s === target) {
        conn.onStatus = prev;
        resolve();
      } else if (prev) {
        prev(s);
      }
    };
  });
}

describe("DownstreamConnection", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const toolsA: FixtureToolSpec[] = [
    {
      name: "t1",
      description: "tool one",
      inputSchema: { x: z.number() },
      run: (args) => `t1 got ${String((args as { x?: number }).x)}`,
    },
    { name: "t2", description: "tool two", inputSchema: {}, run: () => "t2 ok" },
  ];

  test("connects, reaches status connected, lists fixture tools", async () => {
    const pair = await createPairedServer(toolsA);
    const conn = new DownstreamConnection("fix", stdioEntry(), () => pair.clientTransport);
    await waitStatus(conn, "connected");
    expect(conn.status).toBe("connected");
    const names = (await conn.listTools()).map((t) => t.name);
    expect(names).toEqual(["t1", "t2"]);
  });

  test("callTool routes through the real client and returns fixture text", async () => {
    const pair = await createPairedServer(toolsA);
    const conn = new DownstreamConnection("fix", stdioEntry(), () => pair.clientTransport);
    await waitStatus(conn, "connected");
    const result = await conn.callTool("t1", { x: 1 });
    expect(result.content[0]).toMatchObject({ type: "text", text: "t1 got 1" });
  });

  test("tool list change notification refreshes cache and fires onToolsChanged", async () => {
    const pair = await createPairedServer(toolsA);
    const conn = new DownstreamConnection("fix", stdioEntry(), () => pair.clientTransport);
    await waitStatus(conn, "connected");

    let fired = 0;
    const firedOnce = new Promise<void>((r) => {
      conn.onToolsChanged = () => {
        fired += 1;
        r();
      };
    });

    const toolsB: FixtureToolSpec[] = [
      { name: "t3", description: "new", inputSchema: {}, run: () => "t3" },
    ];
    await changeServerTools(pair.server, toolsB);
    await firedOnce;
    // McpServer fires a list_changed notification per register/remove, so the
    // exact count is an SDK detail; the contract is ≥1 fire + refreshed cache.
    expect(fired).toBeGreaterThanOrEqual(1);
    const names = (await conn.listTools()).map((t) => t.name);
    expect(names).toEqual(["t3"]);
  });

  test("server-side close marks disconnected and reconnects on backoff with a fresh transport", async () => {
    const pairA = await createPairedServer(toolsA);
    const pairB = await createPairedServer(toolsA);
    const queue: Transport[] = [pairA.clientTransport, pairB.clientTransport];
    const conn = new DownstreamConnection("fix", stdioEntry(), () => queue.shift()!);
    await waitStatus(conn, "connected");

    const disconnected = waitStatus(conn, "disconnected");
    await pairA.serverTransport.close();
    await disconnected;
    expect(conn.status).toBe("disconnected");
    expect(conn.lastError).toBeDefined();

    const connected = waitStatus(conn, "connected");
    await vi.advanceTimersByTimeAsync(1000);
    await connected;
    expect(conn.status).toBe("connected");
    expect((await conn.listTools()).map((t) => t.name)).toEqual(["t1", "t2"]);
  });

  test("initial connect failure retries forever (factory throws once, second succeeds)", async () => {
    const pair = await createPairedServer(toolsA);
    let calls = 0;
    const conn = new DownstreamConnection(
      "fix",
      stdioEntry(),
      () => {
        calls += 1;
        if (calls === 1) throw new Error("spawn failed");
        return pair.clientTransport;
      },
    );
    expect(conn.status === "connecting" || conn.status === "disconnected").toBe(true);
    const connected = waitStatus(conn, "connected");
    await vi.advanceTimersByTimeAsync(1000);
    await connected;
    expect(conn.status).toBe("connected");
    expect(calls).toBe(2);
  });

  test("close() while disconnected cancels reconnect with no unhandled rejection", async () => {
    const pair = await createPairedServer(toolsA);
    const rejections: unknown[] = [];
    const handler = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", handler);

    const conn = new DownstreamConnection("fix", stdioEntry(), () => pair.clientTransport);
    await waitStatus(conn, "connected");
    const disconnected = waitStatus(conn, "disconnected");
    await pair.serverTransport.close();
    await disconnected;

    await conn.close();
    await vi.advanceTimersByTimeAsync(120000);
    expect(conn.status).toBe("disconnected");
    process.off("unhandledRejection", handler);
    expect(rejections).toEqual([]);
  });

  test("enabled:false entry is disabled and never creates a transport", async () => {
    const factory = vi.fn<() => Transport>(() => {
      throw new Error("should not be called");
    });
    const conn = new DownstreamConnection("off", stdioEntry({ enabled: false }), factory);
    expect(conn.status).toBe("disabled");
    expect(factory).not.toHaveBeenCalled();
    await conn.close();
    await vi.advanceTimersByTimeAsync(60000);
    expect(conn.status).toBe("disabled");
  });

  test("defaultTransportFactory builds stdio or http transport from entry shape", () => {
    const stdio = defaultTransportFactory({ command: "node", args: ["-e", "1"], timeout: 60 });
    expect(stdio).toBeDefined();
    const http = defaultTransportFactory({ url: "http://127.0.0.1:1/mcp", timeout: 60 });
    expect(http).toBeDefined();
  });
});
