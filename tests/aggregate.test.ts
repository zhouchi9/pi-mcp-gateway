import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { Aggregator } from "../src/aggregate.js";
import { DownstreamConnection } from "../src/downstream.js";
import { changeServerTools, createPairedServer, type FixtureToolSpec } from "./fixtures/memory-server.js";
import type { DownstreamEntry } from "../src/config.js";

function entry(overrides: Partial<DownstreamEntry> = {}): DownstreamEntry {
  return { command: "noop", timeout: 10, ...overrides };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

async function connectedConn(name: string, tools: FixtureToolSpec[]): Promise<{ conn: DownstreamConnection; serverTransport: import("@modelcontextprotocol/sdk/shared/transport.js").Transport; server: import("@modelcontextprotocol/sdk/server/mcp.js").McpServer }> {
  const pair = await createPairedServer(tools);
  const conn = new DownstreamConnection(name, entry(), () => pair.clientTransport);
  await new Promise<void>((resolve) => {
    if (conn.status === "connected") return resolve();
    const prev = conn.onStatus;
    conn.onStatus = (s) => {
      if (s === "connected") resolve();
      else if (prev) prev(s);
    };
  });
  return { conn, serverTransport: pair.serverTransport, server: pair.server };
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

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.map((c) => ("text" in c ? c.text : "")).join("");
}

describe("Aggregator", () => {
  test("prefixes tools per downstream with metadata", async () => {
    const a = await connectedConn("alpha", alphaTools);
    const b = await connectedConn("beta", betaTools);
    const agg = new Aggregator([a.conn, b.conn]);
    await agg.refresh();

    const tools = agg.listTools();
    expect(tools.map((t) => t.prefixedName).sort()).toEqual(["alpha_list_files", "beta_navigate"]);
    const alphaTool = tools.find((t) => t.prefixedName === "alpha_list_files")!;
    expect(alphaTool.downstream).toBe("alpha");
    expect(alphaTool.originalName).toBe("list_files");
  });

  test("callTool routes to the right downstream with the original name", async () => {
    const a = await connectedConn("alpha", alphaTools);
    const b = await connectedConn("beta", betaTools);
    const agg = new Aggregator([a.conn, b.conn]);
    await agg.refresh();

    const result = await agg.callTool("beta_navigate", { url: "https://x" });
    expect(textOf(result)).toBe("beta nav to https://x");
  });

  test("exact-string name collision: first downstream wins, conflict recorded", async () => {
    const a = await connectedConn("a", [{ name: "b_x", description: "d", inputSchema: {}, run: () => "from a" }]);
    const ab = await connectedConn("a_b", [{ name: "x", description: "d", inputSchema: {}, run: () => "from a_b" }]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const agg = new Aggregator([a.conn, ab.conn]);
    await agg.refresh();

    expect(agg.listTools().filter((t) => t.prefixedName === "a_b_x")).toHaveLength(1);
    expect(agg.conflicts).toEqual([{ name: "a_b_x", downstream: "a_b" }]);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  test("unknown tool yields isError result, never throws", async () => {
    const a = await connectedConn("alpha", alphaTools);
    const agg = new Aggregator([a.conn]);
    await agg.refresh();
    const result = await agg.callTool("nope_tool", {});
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Unknown tool");
  });

  test("disconnected downstream yields isError result mentioning unavailable", async () => {
    const a = await connectedConn("alpha", alphaTools);
    const agg = new Aggregator([a.conn]);
    await agg.refresh();

    const disconnected = new Promise<void>((resolve) => {
      a.conn.onStatus = (s) => {
        if (s === "disconnected") resolve();
      };
    });
    await a.serverTransport.close();
    await disconnected;

    const result = await agg.callTool("alpha_list_files", { dir: "x" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("unavailable");
  });

  test("1 MB tool output passes through unmodified", async () => {
    const big = "x".repeat(1_000_000);
    const a = await connectedConn("alpha", [
      { name: "big", description: "big output", inputSchema: {}, run: () => big },
    ]);
    const agg = new Aggregator([a.conn]);
    await agg.refresh();
    const result = await agg.callTool("alpha_big", {});
    expect(textOf(result)).toBe(big);
    expect(textOf(result).length).toBeGreaterThanOrEqual(1_000_000);
  });

  test("downstream change event triggers aggregator onToolsChanged; refresh reveals new tool", async () => {
    const a = await connectedConn("alpha", alphaTools);
    const agg = new Aggregator([a.conn]);
    await agg.refresh();

    const fired = new Promise<void>((resolve) => {
      agg.onToolsChanged = () => resolve();
    });
    await changeServerTools(a.server, [
      { name: "extra", description: "new tool", inputSchema: {}, run: () => "extra" },
    ]);
    await fired;

    await agg.refresh();
    expect(agg.listTools().map((t) => t.prefixedName)).toContain("alpha_extra");
  });
});
