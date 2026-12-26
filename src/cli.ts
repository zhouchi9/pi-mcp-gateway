import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { loadConfig, type GatewayConfig } from "./config.js";
import { Gateway } from "./gateway.js";

export interface ResolvedSettings {
  configPath: string;
  port: number;
  host: string;
}

export interface FileDefaults {
  port?: number;
  host?: string;
}

const DEFAULT_CONFIG_PATH = "./gateway.json";
const DEFAULT_PORT = 8950;
const DEFAULT_HOST = "127.0.0.1";

/**
 * Merge CLI flags, env vars and config-file values into final settings.
 * Precedence: CLI flag > env var > config file value > default.
 * An invalid env port (non-integer, out of range, NaN) is ignored.
 */
export function resolveSettings(argv: string[], env: NodeJS.ProcessEnv, fileDefaults: FileDefaults = {}): ResolvedSettings {
  const flags = parseArgs({
    args: argv,
    options: {
      config: { type: "string" },
      port: { type: "string" },
      host: { type: "string" },
    },
    strict: false,
  });

  const configPath =
    (typeof flags.values.config === "string" ? flags.values.config : undefined) ??
    env.PI_MCP_GATEWAY_CONFIG ??
    DEFAULT_CONFIG_PATH;

  const flagPort = flags.values.port !== undefined ? parsePort(String(flags.values.port)) : undefined;
  const envPort = env.PI_MCP_GATEWAY_PORT !== undefined ? parsePort(env.PI_MCP_GATEWAY_PORT) : undefined;
  const port = flagPort ?? envPort ?? fileDefaults.port ?? DEFAULT_PORT;

  const host = (typeof flags.values.host === "string" ? flags.values.host : undefined) ??
    env.PI_MCP_GATEWAY_HOST ??
    fileDefaults.host ??
    DEFAULT_HOST;

  return { configPath, port, host };
}

/** Integer port in [0, 65535]; anything else → undefined (fall through precedence). */
function parsePort(value: string): number | undefined {
  if (value.trim() === "") return undefined; // Number("") is 0 — not a port
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 65535) return undefined;
  return n;
}

async function run(argv: string[], env: NodeJS.ProcessEnv): Promise<void> {
  const pre = resolveSettings(argv, env);
  let loaded: GatewayConfig;
  try {
    loaded = loadConfig(pre.configPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new Error(
        `config file not found: ${pre.configPath} — copy gateway.example.json to gateway.json to get started`,
      );
    }
    throw err;
  }
  const settings = resolveSettings(
    argv,
    env,
    { port: loaded.port, host: loaded.host },
  );
  // Apply the resolved port/host (flag > env > file > default) to the config
  // the Gateway actually starts with.
  const config: GatewayConfig = { ...loaded, port: settings.port, host: settings.host };
  for (const bad of config.invalid) {
    console.warn(`[gateway] skipping downstream "${bad.name}": ${bad.error}`);
  }
  const gateway = new Gateway(config);
  const { port, url } = await gateway.start();
  console.log(`pi-mcp-gateway listening on http://${settings.host}:${port}/mcp`);

  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) {
      // Second signal: something in shutdown is hung — force out so Ctrl-C works.
      console.error(`[gateway] ${signal} again, forcing exit`);
      process.exit(1);
    }
    stopping = true;
    console.log(`[gateway] ${signal} received, shutting down`);
    void gateway
      .stop()
      .catch((err: unknown) => console.error("[gateway] error during shutdown:", err))
      .finally(() => process.exit(0));
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

// Run only when executed directly (`node dist/cli.js` / `pnpm start`), not on import.
const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  void run(process.argv.slice(2), process.env).catch((err: unknown) => {
    console.error("[gateway] fatal:", err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
