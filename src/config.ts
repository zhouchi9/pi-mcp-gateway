import { readFileSync } from "node:fs";

export interface StdioEntry {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export interface HttpEntry {
  url: string;
  headers?: Record<string, string>;
}

export type DownstreamEntry = (StdioEntry | HttpEntry) & {
  type?: "stdio" | "http" | "streamable-http";
  enabled?: boolean;
  timeout?: number;
};

export interface InvalidEntry {
  name: string;
  error: string;
}

export interface GatewayConfig {
  port: number;
  host: string;
  downstreams: Record<string, DownstreamEntry>;
  invalid: InvalidEntry[];
}

const NAME_RE = /^[A-Za-z0-9_-]+$/;
const DEFAULT_PORT = 8950;
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_TIMEOUT = 60;

export function isStdioEntry(e: unknown): e is StdioEntry & DownstreamEntry {
  return typeof e === "object" && e !== null && typeof (e as { command?: unknown }).command === "string";
}

export function isHttpEntry(e: unknown): e is HttpEntry & DownstreamEntry {
  return typeof e === "object" && e !== null && typeof (e as { url?: unknown }).url === "string";
}

/** Expand `${VAR}` from process.env. Throws Error naming the var if any is unset. */
function expandVars(value: string, what: string): string {
  const missing: string[] = [];
  const expanded = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name: string) => {
    const v = process.env[name];
    if (v === undefined) {
      missing.push(name);
      return "";
    }
    return v;
  });
  if (missing.length > 0) {
    throw new Error(`${what} reference undefined variable(s): ${missing.join(", ")}`);
  }
  return expanded;
}

function expandMap(
  map: Record<string, string> | undefined,
  what: string,
): Record<string, string> | undefined {
  if (map === undefined) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(map)) {
    out[k] = expandVars(v, what);
  }
  return out;
}

function validateEntry(name: string, raw: unknown): { entry?: DownstreamEntry; error?: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { error: "entry must be an object" };
  }
  const rawObj = raw as Record<string, unknown>;

  if (!NAME_RE.test(name)) {
    return { error: `invalid name "${name}": must match ${NAME_RE.source}` };
  }

  let entry: DownstreamEntry;
  if (isStdioEntry(rawObj)) {
    entry = rawObj;
  } else if (isHttpEntry(rawObj)) {
    entry = rawObj;
  } else {
    return { error: "entry must have either command (stdio) or url (http)" };
  }
  const stdioEnv = (entry as StdioEntry).env;
  const httpHeaders = (entry as HttpEntry).headers;
  let expandedEnv: Record<string, string> | undefined;
  let expandedHeaders: Record<string, string> | undefined;
  try {
    expandedEnv = expandMap(stdioEnv, "env");
    expandedHeaders = expandMap(httpHeaders, "headers");
  } catch (err) {
    return { error: (err as Error).message };
  }

  const clean: DownstreamEntry = { ...entry };
  if (stdioEnv !== undefined) (clean as StdioEntry).env = expandedEnv;
  if (httpHeaders !== undefined) (clean as HttpEntry).headers = expandedHeaders;
  if (clean.timeout === undefined) clean.timeout = DEFAULT_TIMEOUT;
  if (clean.enabled === undefined) clean.enabled = true;

  return { entry: clean };
}

export function loadConfig(filePath: string): GatewayConfig {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (err) {
    throw new Error(`cannot read config file ${filePath}: ${(err as Error).message}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`config file ${filePath} is not valid JSON: ${(err as Error).message}`);
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`config file ${filePath} must be a JSON object`);
  }
  const root = parsed as Record<string, unknown>;
  if (typeof root.mcpServers !== "object" || root.mcpServers === null || Array.isArray(root.mcpServers)) {
    throw new Error(`config file ${filePath} must have a top-level "mcpServers" object`);
  }

  const downstreams: Record<string, DownstreamEntry> = {};
  const invalid: InvalidEntry[] = [];

  for (const [name, rawEntry] of Object.entries(root.mcpServers as Record<string, unknown>)) {
    const { entry, error } = validateEntry(name, rawEntry);
    if (error !== undefined || entry === undefined) {
      invalid.push({ name, error: error ?? "unknown error" });
      continue;
    }
    downstreams[name] = entry;
  }

  const port = typeof root.port === "number" && Number.isInteger(root.port) && root.port >= 0 && root.port <= 65535 ? root.port : DEFAULT_PORT;
  const host = typeof root.host === "string" && root.host.length > 0 ? root.host : DEFAULT_HOST;

  return { port, host, downstreams, invalid };
}
