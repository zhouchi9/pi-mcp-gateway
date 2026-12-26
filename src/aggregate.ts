import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import type { DownstreamConnection } from "./downstream.js";

export interface AggregatedTool extends Tool {
  downstream: string;
  originalName: string;
  prefixedName: string;
}

export interface ConflictRecord {
  name: string;
  downstream: string;
}

function errorResult(text: string): CallToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

export class Aggregator {
  onToolsChanged?: () => void;
  conflicts: ConflictRecord[] = [];

  private readonly downstreams: DownstreamConnection[];
  private readonly toolMap = new Map<string, { conn: DownstreamConnection; originalName: string; tool: Tool }>();

  constructor(downstreams: DownstreamConnection[]) {
    this.downstreams = downstreams;
    for (const conn of downstreams) {
      conn.onToolsChanged = () => {
        void this.rebuildAndNotify();
      };
    }
  }

  /** Re-list every connected downstream and rebuild the prefixed-name map. */
  async refresh(): Promise<void> {
    this.conflicts = [];
    this.toolMap.clear();
    for (const conn of this.downstreams) {
      if (conn.status !== "connected") continue;
      for (const tool of conn.listTools()) {
        const prefixedName = `${conn.name}_${tool.name}`;
        if (this.toolMap.has(prefixedName)) {
          this.conflicts.push({ name: prefixedName, downstream: conn.name });
          console.warn(`[gateway] tool name conflict: "${prefixedName}" already provided by an earlier downstream; entry from "${conn.name}" dropped`);
          continue;
        }
        this.toolMap.set(prefixedName, { conn, originalName: tool.name, tool });
      }
    }
  }

  listTools(): AggregatedTool[] {
    return [...this.toolMap.entries()].map(([prefixedName, entry]) => ({
      ...entry.tool,
      downstream: entry.conn.name,
      originalName: entry.originalName,
      prefixedName,
    }));
  }

  async callTool(prefixedName: string, args: Record<string, unknown> | undefined): Promise<CallToolResult> {
    const entry = this.toolMap.get(prefixedName);
    if (!entry) {
      return errorResult(`Unknown tool: ${prefixedName}`);
    }
    if (entry.conn.status !== "connected") {
      return errorResult(`Downstream ${entry.conn.name} unavailable: ${entry.conn.lastError ?? "not connected"}`);
    }
    try {
      return await entry.conn.callTool(entry.originalName, args);
    } catch (err) {
      // A downstream dying between the status check and the call must surface
      // as a readable tool error, never as a JSON-RPC protocol error to pi.
      return errorResult(`Tool call failed: ${(err as Error).message}`);
    }
  }

  private async rebuildAndNotify(): Promise<void> {
    await this.refresh();
    this.onToolsChanged?.();
  }
}
