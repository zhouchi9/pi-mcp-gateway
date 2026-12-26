import { describe, expect, test } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Gateway } from "../src/gateway.js";
import { createPairedServer } from "./fixtures/memory-server.js";
import type { GatewayConfig } from "../src/config.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

describe("Gateway", () => {
  test("start/stop end-to-end: client connects, health reflects disabled + invalid entries", async () => {
    const alphaPair = await createPairedServer([
      { name: "list_files", description: "l", inputSchema: { dir: "string" }, run: () => "ok" },
    ]);

    const config: GatewayConfig = {
      port: 0,
      host: "127.0.0.1",
      downstreams: {
        alpha: { command: "noop", type: "stdio", timeout: 10 },
        off: { command: "noop", type: "stdio", enabled: false },
      },
      invalid: [{ name: "bad_env", error: "headers reference undefined variable(s): GW_NOPE" }],
    };

    const gateway = new Gateway(config, {
      transportFactory: (entry): Transport => {
        if (entry === config.downstreams.alpha) return alphaPair.clientTransport;
        throw new Error(`unexpected factory call for ${String((entry as { command?: string }).command)}`);
      },
    });

    const { port, url } = await gateway.start();
    expect(port).toBeGreaterThan(0);
    expect(url).toBe(`http://127.0.0.1:${port}/mcp`);

    const client = new Client({ name: "test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(url)));
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name)).toEqual(["alpha_list_files"]);
    await client.close();

    const res = await fetch(`http://127.0.0.1:${port}/health`);
    expect(res.status).toBe(200);
    const health = (await res.json()) as {
      status: string;
      version: string;
      uptimeMs: number;
      tools: number;
      conflicts: unknown[];
      invalid: unknown[];
      downstreams: Array<{ name: string; type: string; enabled: boolean; status: string; toolCount: number; lastError?: string }>;
    };
    expect(health.status).toBe("ok");
    expect(typeof health.version).toBe("string");
    expect(health.version.length).toBeGreaterThan(0);
    expect(typeof health.uptimeMs).toBe("number");
    expect(health.tools).toBe(1);
    expect(health.conflicts).toEqual([]);
    expect(health.invalid).toEqual(config.invalid);
    const off = health.downstreams.find((d) => d.name === "off");
    expect(off).toMatchObject({ type: "stdio", enabled: false, status: "disabled", toolCount: 0 });
    const alpha = health.downstreams.find((d) => d.name === "alpha");
    expect(alpha).toMatchObject({ type: "stdio", enabled: true, status: "connected", toolCount: 1 });

    await gateway.stop();
    // Give the event loop a beat: if stop() leaked handles, vitest hangs here.
    await new Promise((r) => setTimeout(r, 20));
  });

  test("config file with an undefined ${VAR} entry: gateway starts, invalid entry in health", async () => {
    const { mkdtemp, writeFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const dir = await mkdtemp(join(tmpdir(), "gateway-test-"));
    const cfgPath = join(dir, "gateway.json");
    await writeFile(
      cfgPath,
      JSON.stringify({
        mcpServers: {
          good: { command: "noop" },
          bad: { command: "node", env: { TOKEN: "${GW_UNDEFINED_VAR_XYZ}" } },
        },
      }),
      "utf8",
    );
    const { loadConfig } = await import("../src/config.js");
    const config = loadConfig(cfgPath);
    expect(config.invalid.map((i) => i.name)).toEqual(["bad"]);
    expect(Object.keys(config.downstreams)).toEqual(["good"]);

    const pair = await createPairedServer([]);
    const gateway = new Gateway(config, {
      transportFactory: () => pair.clientTransport,
    });
    const { port } = await gateway.start();
    const health = (await (await fetch(`http://127.0.0.1:${port}/health`)).json()) as { invalid: unknown[] };
    expect(health.invalid).toEqual(config.invalid);
    await gateway.stop();
  });
});
