import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { z } from "zod";

export interface FixtureToolSpec {
  name: string;
  description: string;
  inputSchema: z.ZodRawShape;
  run(args: Record<string, unknown>): Promise<string> | string;
}

const registeredTools = new WeakMap<McpServer, { remove(): void }[]>();

function registerAll(server: McpServer, tools: FixtureToolSpec[]): void {
  registeredTools.set(
    server,
    tools.map((tool) =>
      server.tool(tool.name, tool.description, tool.inputSchema, async (args) => ({
        content: [{ type: "text", text: await tool.run(args as Record<string, unknown>) }],
      })),
    ),
  );
}

/**
 * Build a real MCP server speaking over an InMemoryTransport pair and return
 * the client side of the pair, ready for a `Client` (or DownstreamConnection's
 * transport factory) to connect to.
 */
export async function createPairedServer(
  tools: FixtureToolSpec[],
): Promise<{ clientTransport: Transport; serverTransport: Transport; server: McpServer }> {
  const server = new McpServer({ name: "fixture", version: "1.0.0" });
  registerAll(server, tools);

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  return { clientTransport, serverTransport, server };
}

/** Swap the tool set on a fixture server and notify listeners. */
export async function changeServerTools(server: McpServer, tools: FixtureToolSpec[]): Promise<void> {
  for (const old of registeredTools.get(server) ?? []) {
    old.remove();
  }
  registerAll(server, tools);
  await server.sendToolListChanged();
}
