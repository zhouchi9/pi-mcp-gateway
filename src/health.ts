import type { DownstreamConnection } from "./downstream.js";
import type { ConflictRecord } from "./aggregate.js";
import type { InvalidEntry } from "./config.js";

export interface HealthDownstream {
  name: string;
  type: "stdio" | "http";
  enabled: boolean;
  status: string;
  toolCount: number;
  lastError?: string;
}

export interface HealthReport {
  status: "ok" | "degraded";
  version: string;
  startedAt: number;
  uptimeMs: number;
  tools: number;
  conflicts: ConflictRecord[];
  invalid: InvalidEntry[];
  downstreams: HealthDownstream[];
}

/** Entry type as `stdio` or `http` (explicit type field wins; else inferred from shape). */
function entryType(conn: DownstreamConnection): "stdio" | "http" {
  const t = conn.entry.type;
  if (t === "http" || t === "streamable-http") return "http";
  if (t === "stdio") return "stdio";
  return "url" in conn.entry ? "http" : "stdio";
}

export function buildHealth(parts: {
  version: string;
  startedAt: number;
  downstreams: DownstreamConnection[];
  invalid: InvalidEntry[];
  conflicts: { name: string; downstream: string }[];
  toolCount: number;
}): HealthReport {
  const downstreams: HealthDownstream[] = parts.downstreams.map((conn) => {
    const d: HealthDownstream = {
      name: conn.name,
      type: entryType(conn),
      enabled: conn.entry.enabled !== false,
      status: conn.status,
      toolCount: conn.listTools().length,
    };
    if (conn.lastError !== undefined) d.lastError = conn.lastError;
    return d;
  });
  const anyConnected = parts.downstreams.some((conn) => conn.status === "connected");
  return {
    status: anyConnected ? "ok" : "degraded",
    version: parts.version,
    startedAt: parts.startedAt,
    uptimeMs: Date.now() - parts.startedAt,
    tools: parts.toolCount,
    conflicts: parts.conflicts,
    invalid: parts.invalid,
    downstreams,
  };
}
