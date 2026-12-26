import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CompatibilityCallToolResultSchema,
  ToolListChangedNotificationSchema,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { isHttpEntry, isStdioEntry, type DownstreamEntry } from "./config.js";

export type DownstreamStatus = "connecting" | "connected" | "disconnected" | "failed" | "disabled";

export type TransportFactory = (entry: DownstreamEntry) => Transport;

const RECONNECT_BASE_MS = 1000;
const RECONNECT_CAP_MS = 30000;
const CLIENT_INFO = { name: "pi-mcp-gateway", version: "0.1.0" };

export function defaultTransportFactory(entry: DownstreamEntry): Transport {
  if (isStdioEntry(entry)) {
    return new StdioClientTransport({
      command: entry.command,
      args: entry.args,
      env: entry.env,
      cwd: entry.cwd,
    });
  }
  if (isHttpEntry(entry)) {
    return new StreamableHTTPClientTransport(new URL(entry.url), {
      requestInit: { headers: entry.headers },
    });
  }
  throw new Error("entry has neither command nor url; cannot build transport");
}

export class DownstreamConnection {
  readonly name: string;
  readonly entry: DownstreamEntry;
  status: DownstreamStatus = "connecting";
  lastError?: string;
  onToolsChanged?: () => void;
  onStatus?: (status: DownstreamStatus, err?: string) => void;

  private readonly transportFactory: TransportFactory;
  private client?: Client;
  private toolsCache: Tool[] = [];
  private closing = false;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private reconnectDelayMs = RECONNECT_BASE_MS;

  constructor(name: string, entry: DownstreamEntry, transportFactory: TransportFactory = defaultTransportFactory) {
    this.name = name;
    this.entry = entry;
    this.transportFactory = transportFactory;
    if (entry.enabled === false) {
      this.setStatus("disabled");
      return;
    }
    void this.attemptConnect();
  }

  /** Cached tool list; refreshed on connect and on tool-list-change notifications. */
  listTools(): Tool[] {
    return this.toolsCache;
  }

  async callTool(toolName: string, args: Record<string, unknown> | undefined): Promise<CallToolResult> {
    // Capture once: onclose may null this.client between the check and the use.
    const client = this.client;
    if (!client) {
      throw new Error(`downstream ${this.name} is not connected`);
    }
    // SAFETY: CompatibilityCallToolResult includes CallToolResult; the other
    // union variant (structured toolResult) never occurs for classic servers,
    // and the aggregator passes the result through opaquely.
    return (await client.callTool(
      { name: toolName, arguments: args ?? {} },
      CompatibilityCallToolResultSchema,
      { timeout: (this.entry.timeout ?? 60) * 1000, resetTimeoutOnProgress: true },
    )) as CallToolResult;
  }

  async close(): Promise<void> {
    this.closing = true;
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    const client = this.client;
    this.client = undefined;
    if (client) {
      try {
        await client.close();
      } catch {
        // best-effort close of an already-broken connection
      }
    }
  }

  private setStatus(status: DownstreamStatus, err?: string): void {
    this.status = status;
    if (err !== undefined) this.lastError = err;
    this.onStatus?.(status, err);
  }

  private scheduleReconnect(): void {
    if (this.closing || this.reconnectTimer !== undefined) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, RECONNECT_CAP_MS);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.attemptConnect();
    }, delay);
  }

  private async attemptConnect(): Promise<void> {
    if (this.closing) return;
    let transport: Transport;
    try {
      transport = this.transportFactory(this.entry);
    } catch (err) {
      this.lastError = (err as Error).message;
      this.setStatus("disconnected", this.lastError);
      this.scheduleReconnect();
      return;
    }

    const client = new Client(CLIENT_INFO, { capabilities: {} });
    client.onclose = () => {
      this.client = undefined;
      if (!this.closing) {
        this.setStatus("disconnected", this.lastError ?? "connection closed");
        this.scheduleReconnect();
      }
    };
    client.onerror = (error) => {
      this.lastError = error.message;
    };
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      // Swallow rejections here: the SDK only catches what this handler RETURNS,
      // so a dying downstream during refreshTools would otherwise become an
      // unhandled rejection and kill the whole gateway process.
      void this.refreshTools()
        .then(() => this.onToolsChanged?.())
        .catch((err: unknown) => {
          this.lastError = (err as Error).message;
        });
    });

    try {
      await client.connect(transport);
    } catch (err) {
      this.lastError = (err as Error).message;
      this.client = undefined;
      void client.close().catch(() => {});
      this.setStatus("disconnected", this.lastError);
      this.scheduleReconnect();
      return;
    }

    // close() may have been called while the connect was in flight (reconnect
    // timer firing during shutdown): the freshly-spawned child would otherwise
    // outlive the gateway forever.
    if (this.closing) {
      this.client = undefined;
      void client.close().catch(() => {});
      return;
    }

    this.client = client;
    this.reconnectDelayMs = RECONNECT_BASE_MS;
    try {
      await this.refreshTools();
    } catch (err) {
      this.lastError = (err as Error).message;
    }
    this.setStatus("connected", undefined);
    this.lastError = undefined;
    // Reconnect success: the tool set may have changed while we were down, and
    // no list_changed notification will fire for changes made while offline —
    // rebuild the aggregator's map now.
    this.onToolsChanged?.();
  }

  private async refreshTools(): Promise<void> {
    if (!this.client) return;
    const tools: Tool[] = [];
    let cursor: string | undefined;
    do {
      const res = await this.client.listTools({ cursor });
      tools.push(...res.tools);
      cursor = res.nextCursor;
    } while (cursor !== undefined);
    this.toolsCache = tools;
  }
}
