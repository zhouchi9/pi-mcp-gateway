import { describe, expect, test } from "vitest";
import { resolveSettings } from "../src/cli.js";

describe("resolveSettings", () => {
  test("defaults with no flags, env, or file values", () => {
    expect(resolveSettings([], {})).toEqual({ configPath: "./gateway.json", port: 8950, host: "127.0.0.1" });
  });

  test("CLI flag beats env var", () => {
    const s = resolveSettings(["--port", "9000", "--host", "0.0.0.0", "--config", "a.json"], {
      PI_MCP_GATEWAY_PORT: "9001",
      PI_MCP_GATEWAY_HOST: "10.0.0.1",
      PI_MCP_GATEWAY_CONFIG: "b.json",
    });
    expect(s).toEqual({ configPath: "a.json", port: 9000, host: "0.0.0.0" });
  });

  test("env var beats config file value", () => {
    const s = resolveSettings([], { PI_MCP_GATEWAY_PORT: "9001" }, { port: 9100, host: "0.0.0.0" });
    expect(s.port).toBe(9001);
    expect(s.host).toBe("0.0.0.0");
  });

  test("config file value beats default", () => {
    const s = resolveSettings([], {}, { port: 9100, host: "0.0.0.0" });
    expect(s.port).toBe(9100);
    expect(s.host).toBe("0.0.0.0");
  });

  test("env var alone applies", () => {
    const s = resolveSettings([], {
      PI_MCP_GATEWAY_CONFIG: "b.json",
      PI_MCP_GATEWAY_PORT: "9001",
      PI_MCP_GATEWAY_HOST: "0.0.0.0",
    });
    expect(s).toEqual({ configPath: "b.json", port: 9001, host: "0.0.0.0" });
  });

  test("invalid env port values are ignored", () => {
    expect(resolveSettings([], { PI_MCP_GATEWAY_PORT: "abc" }).port).toBe(8950);
    expect(resolveSettings([], { PI_MCP_GATEWAY_PORT: "12.5" }).port).toBe(8950);
    expect(resolveSettings([], { PI_MCP_GATEWAY_PORT: "-1" }).port).toBe(8950);
    expect(resolveSettings([], { PI_MCP_GATEWAY_PORT: "70000" }).port).toBe(8950);
    expect(resolveSettings([], { PI_MCP_GATEWAY_PORT: "" }).port).toBe(8950);
    expect(resolveSettings([], { PI_MCP_GATEWAY_PORT: "0" }).port).toBe(0);
  });
});
