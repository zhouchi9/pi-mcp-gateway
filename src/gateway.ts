import { readFileSync } from "node:fs";
import { DownstreamConnection, defaultTransportFactory, type TransportFactory } from "./downstream.js";
import { Aggregator } from "./aggregate.js";
import { UpstreamServer } from "./upstream.js";
import { buildHealth } from "./health.js";
import type { GatewayConfig } from "./config.js";

export interface GatewayOptions {
  /** Override transport creation (tests inject in-memory transports). */
  transportFactory?: TransportFactory;
}

const PACKAGE_VERSION: string = (() => {
  try {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    const pkg: { version?: string } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
})();

/**
 * Owns the whole gateway: downstream connections, aggregator, upstream HTTP
 * server and the /health snapshot. `start()` brings everything up; `stop()`
 * tears it down in reverse order (upstream first, then downstreams).
 */
export class Gateway {
  private readonly config: GatewayConfig;
  private readonly transportFactory: TransportFactory;
  private readonly conns: DownstreamConnection[] = [];
  private aggregator?: Aggregator;
  private upstream?: UpstreamServer;
  private readonly startedAt = Date.now();

  constructor(config: GatewayConfig, opts: GatewayOptions = {}) {
    this.config = config;
    this.transportFactory = opts.transportFactory ?? defaultTransportFactory;
  }

  async start(): Promise<{ port: number; url: string }> {
    for (const [name, entry] of Object.entries(this.config.downstreams)) {
      this.conns.push(new DownstreamConnection(name, entry, this.transportFactory));
    }
    await Promise.all(this.conns.map((conn) => settleConnected(conn)));

    try {
      const aggregator = new Aggregator(this.conns);
      await aggregator.refresh();
      this.aggregator = aggregator;

      const upstream = new UpstreamServer({
        aggregator,
        health: () =>
          buildHealth({
            version: PACKAGE_VERSION,
            startedAt: this.startedAt,
            downstreams: this.conns,
            invalid: this.config.invalid,
            conflicts: aggregator.conflicts,
            toolCount: aggregator.listTools().length,
          }),
      });
      // Rebuilds fan out to connected pi clients as list_changed notifications.
      aggregator.onToolsChanged = () => upstream.notifyToolsChanged();
      const port = await upstream.start(this.config.host, this.config.port);
      this.upstream = upstream;
      return { port, url: `http://${this.config.host}:${port}/mcp` };
    } catch (err) {
      // A failed start (e.g. port already in use) must not leave live
      // downstream connections with reconnect timers behind.
      await Promise.all(this.conns.splice(0).map((conn) => conn.close()));
      throw err;
    }
  }

  async stop(): Promise<void> {
    if (this.upstream) {
      await this.upstream.stop();
      this.upstream = undefined;
    }
    await Promise.all(this.conns.splice(0).map((conn) => conn.close()));
  }
}

/** Wait until a conn leaves "connecting" — connected, failed or otherwise. */
function settleConnected(conn: DownstreamConnection): Promise<void> {
  if (conn.status !== "connecting") return Promise.resolve();
  return new Promise((resolve) => {
    const prev = conn.onStatus;
    conn.onStatus = (status, err) => {
      if (status !== "connecting") resolve();
      if (prev) prev(status, err);
    };
  });
}

