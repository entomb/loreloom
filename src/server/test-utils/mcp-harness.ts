import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import type { CreateMcpServerOptions, LoreloomMcpServer } from "../loreloom-mcp-server.js"

/** Shape returned by MCP `client.callTool()` across SDK transport variants. */
export interface McpToolRawResult {
  isError?: boolean
  content?: Array<{ type: string; text?: string }>
}

/** Connected in-memory MCP client handle returned by `connectInMemoryMcpClient()`. */
export interface InMemoryMcpClientHandle {
  client: Client
  mcp: McpServer
  callToolRaw: (name: string, args: Record<string, unknown>) => Promise<McpToolRawResult>
  callToolJson: <T>(name: string, args: Record<string, unknown>) => Promise<T>
  close: () => Promise<void>
}

/** Extracts the first text content block from a raw MCP tool response. */
export function extractMcpToolText(result: McpToolRawResult): string {
  const items = Array.isArray(result.content) ? result.content : []
  const textEntry = items.find(
    (entry): entry is { type: "text"; text: string } =>
      typeof entry === "object" && entry !== null && entry.type === "text" && typeof entry.text === "string"
  )
  return textEntry?.text ?? ""
}

/**
 * Connects an MCP SDK `Client` to a fresh `LoreloomMcpServer.createMcpServer()` instance via
 * `InMemoryTransport`, exposing `callToolJson<T>()` which throws the full server error text on `isError`.
 */
export async function connectInMemoryMcpClient(
  mcpServer: LoreloomMcpServer,
  options: { clientName?: string; serverOptions?: CreateMcpServerOptions } = {}
): Promise<InMemoryMcpClientHandle> {
  const mcp = mcpServer.createMcpServer(options.serverOptions)
  const client = new Client({ name: options.clientName ?? "loreloom-test-mcp-client", version: "0.1.0" })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await Promise.all([mcp.connect(serverTransport), client.connect(clientTransport)])

  const callToolRaw = async (name: string, args: Record<string, unknown>): Promise<McpToolRawResult> => {
    const raw = await client.callTool({ name, arguments: args })
    return raw as McpToolRawResult
  }

  const callToolJson = async <T>(name: string, args: Record<string, unknown>): Promise<T> => {
    const res = await callToolRaw(name, args)
    const text = extractMcpToolText(res)
    if (res.isError) {
      throw new Error(`MCP tool "${name}" failed unexpectedly: ${text || "(empty error text)"}`)
    }
    if (!text) {
      throw new Error(`MCP tool "${name}" returned empty text content`)
    }
    return JSON.parse(text) as T
  }

  let closed = false
  const close = async (): Promise<void> => {
    if (closed) {
      return
    }
    closed = true
    await Promise.all([client.close(), mcp.close()])
  }

  return {
    client,
    mcp,
    callToolRaw,
    callToolJson,
    close,
  }
}
