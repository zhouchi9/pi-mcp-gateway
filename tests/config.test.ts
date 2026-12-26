import { afterEach, describe, expect, test } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.js";

async function writeTempConfig(json: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "gw-config-"));
  const file = path.join(dir, "gateway.json");
  await writeFile(file, json, "utf8");
  return file;
}

const cleanup: string[] = [];

afterEach(async () => {
  delete process.env.GW_TEST_TOKEN;
  while (cleanup.length) {
    await rm(cleanup.pop()!, { recursive: true, force: true });
  }
});

async function temp(json: string): Promise<string> {
  const file = await writeTempConfig(json);
  cleanup.push(path.dirname(file));
  return file;
}

describe("loadConfig", () => {
  test("applies defaults: port 8950, host 127.0.0.1", async () => {
    const file = await temp(JSON.stringify({ mcpServers: {} }));
    const cfg = loadConfig(file);
    expect(cfg.port).toBe(8950);
    expect(cfg.host).toBe("127.0.0.1");
    expect(cfg.downstreams).toEqual({});
    expect(cfg.invalid).toEqual([]);
  });

  test("stdio entry lands in downstreams with default timeout 60", async () => {
    const file = await temp(
      JSON.stringify({
        mcpServers: { playwright: { command: "npx", args: ["-y", "x"] } },
      }),
    );
    const cfg = loadConfig(file);
    expect(cfg.downstreams.playwright).toMatchObject({
      command: "npx",
      args: ["-y", "x"],
      timeout: 60,
      enabled: true,
    });
  });

  test("http entry headers expand ${VAR} from process.env", async () => {
    process.env.GW_TEST_TOKEN = "sekret";
    const file = await temp(
      JSON.stringify({
        mcpServers: {
          remote: {
            url: "http://example.com/mcp",
            headers: { Authorization: "Bearer ${GW_TEST_TOKEN}" },
          },
        },
      }),
    );
    const cfg = loadConfig(file);
    const entry = cfg.downstreams.remote!;
    expect(entry).toMatchObject({ url: "http://example.com/mcp" });
    expect((entry as { headers?: Record<string, string> }).headers).toEqual({
      Authorization: "Bearer sekret",
    });
  });

  test("header referencing undefined var moves entry to invalid", async () => {
    const file = await temp(
      JSON.stringify({
        mcpServers: {
          remote: {
            url: "http://example.com/mcp",
            headers: { Authorization: "Bearer ${GW_TEST_NOPE_VAR}" },
          },
        },
      }),
    );
    const cfg = loadConfig(file);
    expect(cfg.downstreams.remote).toBeUndefined();
    expect(cfg.invalid).toEqual([
      { name: "remote", error: expect.stringContaining("GW_TEST_NOPE_VAR") },
    ]);
  });

  test("entry with neither command nor url is invalid", async () => {
    const file = await temp(
      JSON.stringify({ mcpServers: { broken: { timeout: 5 } } }),
    );
    const cfg = loadConfig(file);
    expect(cfg.downstreams.broken).toBeUndefined();
    expect(cfg.invalid).toEqual([
      { name: "broken", error: expect.stringContaining("command") },
    ]);
  });

  test("invalid name charset is rejected", async () => {
    const file = await temp(
      JSON.stringify({
        mcpServers: { "bad name!": { command: "node", args: ["x.js"] } },
      }),
    );
    const cfg = loadConfig(file);
    expect(cfg.downstreams["bad name!"]).toBeUndefined();
    expect(cfg.invalid).toEqual([
      { name: "bad name!", error: expect.stringContaining("name") },
    ]);
  });

  test("enabled:false entry stays in downstreams, not invalid", async () => {
    const file = await temp(
      JSON.stringify({
        mcpServers: { off: { command: "node", enabled: false } },
      }),
    );
    const cfg = loadConfig(file);
    expect(cfg.invalid).toEqual([]);
    expect(cfg.downstreams.off).toMatchObject({ enabled: false });
  });

  test("missing file throws", () => {
    expect(() => loadConfig("Z:/definitely/missing/gateway.json")).toThrow();
  });

  test("malformed JSON throws", async () => {
    const file = await temp("{ not json !!!");
    expect(() => loadConfig(file)).toThrow();
  });

  test("top-level mcpServers missing or not an object throws", async () => {
    const file = await temp(JSON.stringify({ port: 9000 }));
    expect(() => loadConfig(file)).toThrow(/mcpServers/);
  });
});
