import { describe, expect, test } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Gateway } from "../src/gateway.js";
import { loadConfig } from "../src/config.js";

describe("e2e: gateway with a real stdio downstream", () => {
  test("spawns echo-server.mjs, serves its tool over HTTP, stops the child", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gateway-e2e-"));
    const cfgPath = join(dir, "gateway.json");
    const fixturePath = resolve(import.meta.dirname, "fixtures", "echo-server.mjs");
    await writeFile(
      cfgPath,
      JSON.stringify({
        port: 0,
        host: "127.0.0.1",
        mcpServers: {
          echoer: { command: process.execPath, args: [fixturePath], timeout: 10 },
        },
      }),
      "utf8",
    );

    const config = loadConfig(cfgPath);
    const gateway = new Gateway(config);
    const { port, url } = await gateway.start();
    expect(port).toBeGreaterThan(0);

    const client = new Client({ name: "e2e-client", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(url)));

    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name)).toContain("echoer_echo");

    const result = await client.callTool({ name: "echoer_echo", arguments: { text: "hi gateway" } });
    expect(result.content[0]).toMatchObject({ type: "text", text: "hi gateway" });

    // Child alive and healthy before shutdown.
    const health = (await (await fetch(`http://127.0.0.1:${port}/health`)).json()) as {
      status: string;
      downstreams: Array<{ name: string; status: string; toolCount: number }>;
    };
    expect(health.status).toBe("ok");
    expect(health.downstreams).toEqual([
      { name: "echoer", type: "stdio", enabled: true, status: "connected", toolCount: 1 },
    ]);

    await client.close();
    await gateway.stop();
    await new Promise((r) => setTimeout(r, 50));
  });
});
