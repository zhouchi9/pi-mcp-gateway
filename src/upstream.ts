import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  isInitializeRequest,
} from "@modelcontextprotocol/sdk/types.js";
import type { AggregatedTool, Aggregator } from "./aggregate.js";

/** The wire shape of a tool as seen by pi: aggregator internals stripped, everything else (title, annotations, outputSchema…) passed through. */
function wireTool(tv: AggregatedTool): Record<string, unknown> {
  const { downstream: _d, originalName: _o, ...tool } = tv;
  tool.name = tv.prefixedName;
  return tool;
}

interface Session {
  id: string;
  transport: StreamableHTTPServerTransport;
  server: Server;
}

export interface UpstreamServerOptions {
  aggregator: Aggregator;
  /** Serializable health snapshot served at GET /health. */
  health: () => unknown;
  /** ServerInfo advertised during initialize. */
  serverInfo?: { name: string; version: string };
}

/**
 * HTTP-facing half of the gateway: one low-level MCP Server + a
 * StreamableHTTPServerTransport per client session, mounted at POST/GET/DELETE
 * /mcp, plus a plain-JSON GET /health endpoint for pi's cockpit.
 *
 * Aggregator changes are pushed to connected clients via
 * notifications/tools/list_changed (notifyToolsChanged).
 */
export class UpstreamServer {
  private readonly aggregator: Aggregator;
  private readonly healthFn: () => unknown;
  private readonly serverInfo: { name: string; version: string };
  private readonly sessions = new Map<string, Session>();
  private boundPort?: number;
  private readonly httpServer = createServer((req, res) => {
    void this.handle(req, res).catch((err: unknown) => {
      console.error("[gateway] request handling failed:", err);
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "internal error" }));
      } else {
        res.end();
      }
    });
  });

  constructor(opts: UpstreamServerOptions) {
    this.aggregator = opts.aggregator;
    this.healthFn = opts.health;
    this.serverInfo = opts.serverInfo ?? { name: "pi-mcp-gateway", version: "0.1.0" };
  }

  /** Begin listening; resolves with the actual bound port (pass 0 for ephemeral). */
  async start(host: string, port: number): Promise<number> {
    return new Promise((resolve, reject) => {
      this.httpServer.once("error", reject);
      this.httpServer.listen(port, host, () => {
        const addr = this.httpServer.address() as AddressInfo;
        this.boundPort = addr.port;
        resolve(addr.port);
      });
    });
  }

  /** Host header allowlist: our bound endpoint on loopback aliases (full-string match; Host must carry the port). */
  private isAllowedHost(host: string | string[] | undefined): boolean {
    if (typeof host !== "string" || this.boundPort === undefined) return false;
    const lower = host.toLowerCase();
    const p = this.boundPort;
    return lower === `127.0.0.1:${p}` || lower === `localhost:${p}` || lower === `[::1]:${p}` || lower === `::1:${p}`;
  }

  /** Close every client session and the HTTP listener. Idempotent-safe to call once. */
  async stop(): Promise<void> {
    for (const session of [...this.sessions.values()]) {
      try {
        await session.transport.close();
      } catch {
        // session already dead; nothing to salvage
      }
    }
    this.sessions.clear();
    this.httpServer.closeAllConnections();
    await new Promise<void>((resolve) => this.httpServer.close(() => resolve()));
  }

  /**
   * Push notifications/tools/list_changed to every live session. Fire-and-forget:
   * failures are logged, never thrown — a dead SSE stream must not break callers.
   */
  notifyToolsChanged(): void {
    for (const session of this.sessions.values()) {
      session.server
        .notification({ method: "notifications/tools/list_changed" })
        .catch((err: unknown) => console.error("[gateway] list_changed notify failed:", err));
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // DNS-rebinding shield: the gateway has no auth by design, so any browser
    // page that can hit it via a rebound hostname could drive every downstream
    // tool. Only accept Host headers naming our own bound endpoint.
    if (!this.isAllowedHost(headerValue(req, "host"))) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unrecognized Host header" }));
      return;
    }

    const url = new URL(req.url ?? "/", "http://localhost");

    if (url.pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(this.healthFn()));
      return;
    }

    if (url.pathname !== "/mcp") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
      return;
    }

    if (req.method === "POST") {
      const raw = await readBody(req);
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32700, message: "Parse error" }, id: null }));
        return;
      }
      const sessionId = headerValue(req, "mcp-session-id");
      if (typeof sessionId === "string") {
        const session = this.sessions.get(sessionId);
        if (!session) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message: "Session not found" }, id: null }));
          return;
        }
        await session.transport.handleRequest(req, res, parsed);
        return;
      }
      // Session-less POST: only an initialize request is acceptable.
      if (isInitializeRequest(parsed)) {
        await this.createSession(req, res, parsed);
        return;
      }
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Bad Request: Mcp-Session-Id header is required" }, id: null }));
      return;
    }

    if (req.method === "GET" || req.method === "DELETE") {
      const sessionId = headerValue(req, "mcp-session-id");
      const session = typeof sessionId === "string" ? this.sessions.get(sessionId) : undefined;
      if (!session) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message: "Session not found" }, id: null }));
        return;
      }
      // The transport serves the standalone SSE stream (GET) and session
      // termination (DELETE) itself; onclose drops the session from the map.
      await session.transport.handleRequest(req, res);
      return;
    }

    res.writeHead(405, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "method not allowed" }));
  }

  private async createSession(req: IncomingMessage, res: ServerResponse, initMessage: unknown): Promise<void> {
    let capturedId = "";
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => {
        const id = randomUUID();
        capturedId = id;
        return id;
      },
      onsessioninitialized: (id: string) => {
        capturedId = id;
      },
    });

    const server = new Server(this.serverInfo, { capabilities: { tools: { listChanged: true } } });
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const tools = this.aggregator.listTools().map(wireTool);
      return { tools };
    });
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args } = request.params;
      return await this.aggregator.callTool(name, args);
    });

    transport.onclose = () => {
      const id = capturedId || "";
      if (id) this.sessions.delete(id);
    };
    transport.onerror = (err: unknown) => console.error("[gateway] transport error:", err);
    server.onerror = (err: unknown) => console.error("[gateway] server error:", err);

    await server.connect(transport);
    await transport.handleRequest(req, res, initMessage);
    if (capturedId) this.sessions.set(capturedId, { id: capturedId, transport, server });
  }
}

function headerValue(req: IncomingMessage, name: string): string | string[] | undefined {
  const value = req.headers[name];
  if (Array.isArray(value)) return value[0];
  return value;
}

function readBody(req: IncomingMessage, limitBytes = 10 * 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
