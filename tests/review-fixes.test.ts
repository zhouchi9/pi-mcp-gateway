import { describe, expect, test, vi } from "vitest";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { DownstreamConnection } from "../src/downstream.js";
import { Aggregator } from "../src/aggregate.js";
import { UpstreamServer } from "../src/upstream.js";
import type { DownstreamEntry } from "../src/config.js";

/**
 * Minimal controllable stdio-like transport: answers initialize + tools/list,
 * everything else passes through to the client. `broken` makes every request
 * send throw, emulating a downstream that died mid-protocol.
 */
function stubTransport(tools: Array<{ name: string; description?: string; inputSchema?: object }> = [{ name: "echo", inputSchema: { type: "object" } }]) {
  const t = {
    broken: false,
    closed: false,
    closeCalls: 0,
    onclose: undefined as (() => void) | undefined,
    onerror: undefined as ((err: Error) => void) | undefined,
    onmessage: undefined as ((msg: JSONRPCMessage) => void) | undefined,
    async start(): Promise<void> {},
    async send(msg: JSONRPCMessage): Promise<void> {
      if (t.broken) throw new Error("transport closed");
      const m = msg as { id?: number | string; method?: string };
      if (m.id !== undefined && m.method === "initialize") {
        t.onmessage?.({
          jsonrpc: "2.0",
          id: m.id,
          result: {
            protocolVersion: "2025-06-18",
            capabilities: { tools: { listChanged: true } },
            serverInfo: { name: "stub", version: "1" },
          },
        } as JSONRPCMessage);
      } else if (m.id !== undefined && m.method === "tools/list") {
        t.onmessage?.({ jsonrpc: "2.0", id: m.id, result: { tools } } as JSONRPCMessage);
      } else if (m.id !== undefined) {
        t.onmessage?.({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "stub" }] } } as JSONRPCMessage);
      }
    },
    async close(): Promise<void> {
      t.closeCalls++;
      t.closed = true;
      t.onclose?.();
    },
  };
  return t as Transport & { broken: boolean; closed: boolean; closeCalls: number; onmessage: ((msg: JSONRPCMessage) => void) | undefined; send: (msg: JSONRPCMessage) => Promise<void> };
}

function entry(overrides: Partial<DownstreamEntry> = {}): DownstreamEntry {
  return { command: "noop", timeout: 10, ...overrides };
}

async function waitStatus(conn: DownstreamConnection, want: string, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (conn.status !== want && Date.now() - start < timeoutMs) {
    await new Promise((r) => setTimeout(r, 2));
  }
}

describe("review fixes", () => {
  test("a list_changed from a dying downstream must not crash the process (#1)", async () => {
    const stub = stubTransport();
    const conn = new DownstreamConnection("alpha", entry(), () => stub);
    await waitStatus(conn, "connected");

    // Downstream announces a change, then dies before we can re-list.
    stub.broken = true;
    stub.onmessage?.({ jsonrpc: "2.0", method: "notifications/tools/list_changed" } as JSONRPCMessage);
    // Give the (previously orphaned) rejection chain time to fire.
    await new Promise((r) => setTimeout(r, 20));

    expect(conn.lastError).toContain("transport closed");
    expect(conn.status).toBe("connected"); // notification path doesn't drop the connection
    void conn.close();
  });

  test("reconnect success rebuilds the aggregator's tool map (#3)", async () => {
    vi.useFakeTimers();
    try {
      const stub = stubTransport([{ name: "echo", inputSchema: { type: "object" } }]);
      let calls = 0;
      const factory = () => {
        calls++;
        if (calls === 1) throw new Error("spawn failed");
        return stub;
      };
      const conn = new DownstreamConnection("alpha", entry(), factory);
      const agg = new Aggregator([conn]);
      let rebuilds = 0;
      agg.onToolsChanged = () => rebuilds++;

      await vi.advanceTimersByTimeAsync(1000); // reconnect backoff fires
      await waitStatus(conn, "connected");

      expect(conn.listTools().map((t) => t.name)).toEqual(["echo"]);
      expect(rebuilds).toBeGreaterThanOrEqual(1);
      expect(agg.listTools().map((t) => t.prefixedName)).toEqual(["alpha_echo"]);
      void conn.close();
    } finally {
      vi.useRealTimers();
    }
  });

  test("close() during an in-flight connect closes the late client (#4)", async () => {
    const stub = stubTransport();
    let resolveStart!: () => void;
    const gate = new Promise<void>((r) => (resolveStart = r));
    const slowFactory = (): Transport => {
      slowRef = stubTransport();
      slowRef.start = () => gate; // connect stays in flight until released
      return slowRef as Transport;
    };
    let slowRef: ReturnType<typeof stubTransport>;
    const conn = new DownstreamConnection("alpha", entry(), slowFactory);
    await new Promise((r) => setTimeout(r, 10)); // connect attempt in flight

    await conn.close(); // shutdown mid-connect
    resolveStart(); // the pending connect now completes
    await new Promise((r) => setTimeout(r, 20));

    expect(slowRef.closed).toBe(true); // the late-arriving client was closed, not leaked
    expect(conn.status).not.toBe("connected");
  });

  test("a downstream dying between status check and call yields isError, not a throw (#5)", async () => {
    const stub = stubTransport([{ name: "echo", inputSchema: { type: "object" } }]);
    const conn = new DownstreamConnection("alpha", entry(), () => stub);
    await waitStatus(conn, "connected");
    const agg = new Aggregator([conn]);
    await agg.refresh();

    stub.broken = true; // dies after the map is built
    const result = await agg.callTool("alpha_echo", {});
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain("Tool call failed");
    void conn.close();
  });

  test("forged Host header is rejected with 403 (#2)", async () => {
    const { request } = await import("node:http");
    const stub = stubTransport();
    const conn = new DownstreamConnection("alpha", entry(), () => stub);
    await waitStatus(conn, "connected");
    const agg = new Aggregator([conn]);
    await agg.refresh();
    const upstream = new UpstreamServer({ aggregator: agg, health: () => ({}) });
    const port = await upstream.start("127.0.0.1", 0);

    const forged = await new Promise<{ status?: number }>((resolve) => {
      const req = request({ host: "127.0.0.1", port, path: "/health", headers: { Host: "evil.example:443" } }, (res) =>
        resolve({ status: res.statusCode }),
      );
      req.end();
    });
    expect(forged.status).toBe(403);

    // The honest Host still works.
    const ok = await fetch(`http://127.0.0.1:${port}/health`);
    expect(ok.status).toBe(200);

    await upstream.stop();
    void conn.close();
  });
});
