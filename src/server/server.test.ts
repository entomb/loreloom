import { EventEmitter } from "node:events"
import http from "node:http"
import type { AddressInfo } from "node:net"
import type { Request, Response } from "express"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { ApiErrorResponse, HealthResponse } from "../shared/api-contracts.js"
import { HostGuard, LORELOOM_CLIENT_HEADER, LORELOOM_CLIENT_HEADER_VALUE } from "./host-guard.js"
import { createApp, parseServerCliArgs, startServer } from "./index.js"
import type { Logger } from "./lib/logger.js"
import { SseHub } from "./sse-hub.js"

interface TestServerHandle {
  baseUrl: string
  port: number
  sseHub: SseHub
  mcpToken: string
  close: () => Promise<void>
}

const CLIENT_HEADERS = {
  [LORELOOM_CLIENT_HEADER]: LORELOOM_CLIENT_HEADER_VALUE,
}

async function startTestServer(
  options: { heartbeatIntervalMs?: number; logger?: Logger } = {}
): Promise<TestServerHandle> {
  const instance = createApp({
    mode: "production",
    heartbeatIntervalMs: options.heartbeatIntervalMs ?? 60_000,
    ...(options.logger ? { logger: options.logger } : {}),
  })
  const server = http.createServer(instance.app)

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject)
      resolve()
    })
  })

  const { port } = server.address() as AddressInfo
  instance.setBoundPort(port)

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    port,
    sseHub: instance.sseHub,
    mcpToken: instance.mcpServer.getAuthToken(),
    close: async () => {
      await instance.agentService.close()
      await instance.mcpServer.close()
      instance.articleStore.dispose()
      await instance.workspaceService.close()
      instance.sseHub.closeAll()
      await new Promise<void>((resolve, reject) => {
        server.close(err => (err ? reject(err) : resolve()))
        server.closeIdleConnections()
        server.closeAllConnections()
      })
    },
  }
}

function sendRawRequest(options: {
  port: number
  path: string
  method?: string
  headers?: Record<string, string>
  body?: string
}): Promise<{ statusCode: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: options.port,
        path: options.path,
        method: options.method ?? "GET",
        headers: options.headers,
      },
      res => {
        const chunks: Buffer[] = []
        res.on("data", chunk => chunks.push(Buffer.from(chunk)))
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
            headers: res.headers,
          })
        })
      }
    )

    req.on("error", reject)
    if (options.body !== undefined) {
      req.write(options.body)
    }
    req.end()
  })
}

class MockSseResponse extends EventEmitter {
  statusCode = 0
  writableEnded = false
  destroyed = false
  writableLength = 0
  readonly headers: Record<string, string> = {}
  readonly writes: string[] = []
  jsonPayload: unknown = null
  private readonly onWrite?: (chunk: string) => boolean

  constructor(onWrite?: (chunk: string) => boolean) {
    super()
    this.onWrite = onWrite
  }

  status(code: number): this {
    this.statusCode = code
    return this
  }

  setHeader(name: string, value: string): void {
    this.headers[name.toLowerCase()] = value
  }

  flushHeaders(): void {
    // No-op in unit mock.
  }

  json(payload: unknown): this {
    this.jsonPayload = payload
    this.writableEnded = true
    return this
  }

  write(chunk: string): boolean {
    if (this.onWrite) {
      return this.onWrite(chunk)
    }
    this.writes.push(chunk)
    return true
  }

  end(): void {
    this.writableEnded = true
  }

  destroy(): void {
    this.destroyed = true
    this.writableEnded = true
  }
}

describe("Loreloom Express server", () => {
  const activeServers: Array<{ close: () => Promise<void> }> = []

  afterEach(async () => {
    while (activeServers.length > 0) {
      const handle = activeServers.pop()
      if (handle) {
        await handle.close()
      }
    }
  })

  it("returns 200 and health payload on GET /api/health without X-Loreloom-Client", async () => {
    const handle = await startTestServer()
    activeServers.push(handle)

    const response = await fetch(`${handle.baseUrl}/api/health`)
    expect(response.status).toBe(200)
    expect(response.headers.get("x-content-type-options")).toBe("nosniff")
    expect(response.headers.get("x-frame-options")).toBe("DENY")
    expect(response.headers.get("referrer-policy")).toBe("no-referrer")

    const payload = (await response.json()) as HealthResponse
    expect(payload.status).toBe("ok")
    expect(payload.app).toBe("loreloom")
    expect(payload.mode).toBe("production")
    expect(typeof payload.uptimeSeconds).toBe("number")
    expect(Number.isNaN(Date.parse(payload.timestamp))).toBe(false)
    expect(payload.platform).toBe(process.platform)
    expect(typeof payload.isWsl).toBe("boolean")
    expect(payload.wslDistro).toBe(process.env.WSL_DISTRO_NAME?.trim() || null)
  })

  it("reports WSL metadata on GET /api/health when WSL_DISTRO_NAME is set and parses CLI flags", async () => {
    const previousDistro = process.env.WSL_DISTRO_NAME
    process.env.WSL_DISTRO_NAME = "Ubuntu-24.04"
    try {
      const handle = await startTestServer()
      activeServers.push(handle)

      const response = await fetch(`${handle.baseUrl}/api/health`)
      expect(response.status).toBe(200)

      const payload = (await response.json()) as HealthResponse
      expect(payload).toMatchObject({
        isWsl: true,
        wslDistro: "Ubuntu-24.04",
      })
    } finally {
      if (previousDistro === undefined) {
        delete process.env.WSL_DISTRO_NAME
      } else {
        process.env.WSL_DISTRO_NAME = previousDistro
      }
    }

    expect(parseServerCliArgs(["--port", "0", "--host", "127.0.0.1", "--mode", "production"])).toEqual({
      port: 0,
      host: "127.0.0.1",
      mode: "production",
    })
    expect(parseServerCliArgs(["--port=4123", "--host=localhost", "--mode=development"])).toEqual({
      port: 4123,
      host: "localhost",
      mode: "development",
    })
    expect(() => parseServerCliArgs(["--host", "0.0.0.0"])).toThrow(/non-loopback/i)
    expect(() => parseServerCliArgs(["--mode", "invalid"])).toThrow(/Invalid --mode/i)
  })

  it("returns 404 JSON for unknown /api routes when authenticated with X-Loreloom-Client", async () => {
    const handle = await startTestServer()
    activeServers.push(handle)

    const response = await fetch(`${handle.baseUrl}/api/does-not-exist`, {
      headers: CLIENT_HEADERS,
    })
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: "API route not found", code: "NOT_FOUND" })

    // GET /api/updates/check is no longer exposed (updates checks require POST with X-Loreloom-Client).
    const getUpdatesRes = await fetch(`${handle.baseUrl}/api/updates/check`, {
      headers: CLIENT_HEADERS,
    })
    expect(getUpdatesRes.status).toBe(404)
  })

  it("enforces exact-port Host/Origin pinning, Sec-Fetch-Site, X-Loreloom-Client exemptions, and security headers", async () => {
    const handle = await startTestServer()
    activeServers.push(handle)

    const badHost = await sendRawRequest({
      port: handle.port,
      path: "/api/health",
      headers: { host: "evil.example.com" },
    })
    expect(badHost.statusCode).toBe(403)
    expect(badHost.headers["x-content-type-options"]).toBe("nosniff")
    expect(badHost.headers["x-frame-options"]).toBe("DENY")
    expect(badHost.headers["referrer-policy"]).toBe("no-referrer")
    expect(JSON.parse(badHost.body)).toEqual({ error: "Forbidden host header", code: "FORBIDDEN" })

    const wrongPortHost = await sendRawRequest({
      port: handle.port,
      path: "/api/health",
      headers: { host: "127.0.0.1:9999" },
    })
    expect(wrongPortHost.statusCode).toBe(403)
    expect(JSON.parse(wrongPortHost.body)).toEqual({ error: "Forbidden host header", code: "FORBIDDEN" })

    const badOrigin = await sendRawRequest({
      port: handle.port,
      path: "/api/health",
      headers: {
        host: `127.0.0.1:${handle.port}`,
        origin: "https://evil.example.com",
      },
    })
    expect(badOrigin.statusCode).toBe(403)
    expect(JSON.parse(badOrigin.body)).toEqual({ error: "Forbidden origin header", code: "FORBIDDEN" })

    // Different loopback port Origin (cross-port CSRF) MUST be rejected.
    const crossPortOrigin = await sendRawRequest({
      port: handle.port,
      path: "/api/health",
      headers: {
        host: `127.0.0.1:${handle.port}`,
        origin: "http://127.0.0.1:9999",
      },
    })
    expect(crossPortOrigin.statusCode).toBe(403)
    expect(JSON.parse(crossPortOrigin.body)).toEqual({ error: "Forbidden origin header", code: "FORBIDDEN" })

    // Same-port localhost and 127.0.0.1 Origins pass.
    const allowedLocalhostOrigin = await sendRawRequest({
      port: handle.port,
      path: "/api/health",
      headers: {
        host: `localhost:${handle.port}`,
        origin: `http://localhost:${handle.port}`,
      },
    })
    expect(allowedLocalhostOrigin.statusCode).toBe(200)

    const allowedLoopbackOrigin = await sendRawRequest({
      port: handle.port,
      path: "/api/health",
      headers: {
        host: `127.0.0.1:${handle.port}`,
        origin: `http://127.0.0.1:${handle.port}`,
      },
    })
    expect(allowedLoopbackOrigin.statusCode).toBe(200)

    // Sec-Fetch-Site: cross-site MUST be rejected even on /api/health and with X-Loreloom-Client.
    const crossSiteFetch = await sendRawRequest({
      port: handle.port,
      path: "/api/health",
      headers: {
        host: `127.0.0.1:${handle.port}`,
        "sec-fetch-site": "cross-site",
      },
    })
    expect(crossSiteFetch.statusCode).toBe(403)
    expect(JSON.parse(crossSiteFetch.body)).toEqual({ error: "Forbidden cross-site request", code: "FORBIDDEN" })

    // /api/* routes missing X-Loreloom-Client: 1 MUST be rejected with 403.
    const missingClientGet = await fetch(`${handle.baseUrl}/api/workspace`)
    expect(missingClientGet.status).toBe(403)
    expect(await missingClientGet.json()).toMatchObject({ code: "FORBIDDEN" })

    const missingClientPost = await fetch(`${handle.baseUrl}/api/updates/check`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    })
    expect(missingClientPost.status).toBe(403)

    // Providing X-Loreloom-Client: 1 unlocks /api/workspace.
    const validClientGet = await fetch(`${handle.baseUrl}/api/workspace`, {
      headers: CLIENT_HEADERS,
    })
    expect(validClientGet.status).toBe(200)

    // /api/mcp is exempt from X-Loreloom-Client (enforces Bearer token instead).
    const mcpRes = await fetch(`${handle.baseUrl}/api/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${handle.mcpToken}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "host-guard-test", version: "1.0.0" },
        },
      }),
    })
    expect(mcpRes.status).toBe(200)

    // Direct HostGuard unit check for optional allowedDevPorts.
    const devGuard = new HostGuard({ getBoundPort: () => 3141, allowedDevPorts: [5173] })
    expect({
      devOrigin: devGuard.isAllowedOrigin("http://localhost:5173"),
      otherOrigin: devGuard.isAllowedOrigin("http://localhost:9999"),
      boundHost: devGuard.isAllowedHost("localhost:3141"),
      devHost: devGuard.isAllowedHost("localhost:5173"),
    }).toEqual({
      devOrigin: true,
      otherOrigin: false,
      boundHost: true,
      devHost: false,
    })
  })

  it("validates route payloads with Zod, maps >2MB bodies to 413, and redacts unexpected 500 errors", async () => {
    const loggedErrors: Array<{ message: string; context?: Record<string, unknown> }> = []
    const spyLogger: Logger = {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: (message, context) => {
        loggedErrors.push({ message, context })
      },
      child: () => spyLogger,
    }

    const handle = await startTestServer({ logger: spyLogger })
    activeServers.push(handle)

    const jsonHeaders = {
      "Content-Type": "application/json",
      ...CLIENT_HEADERS,
    }

    // 1. Malformed POST /api/agent/chat: target kind="node" missing nodeId & title -> 400 VALIDATION_ERROR.
    const badTargetRes = await fetch(`${handle.baseUrl}/api/agent/chat`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        path: "posts/essay.md",
        message: "Draft this section",
        target: { kind: "node" },
      }),
    })
    expect(badTargetRes.status).toBe(400)
    expect(await badTargetRes.json()).toMatchObject({ code: "VALIDATION_ERROR" })

    // 2. Malformed POST /api/agent/chat: invalid model shape -> 400 VALIDATION_ERROR.
    const badModelRes = await fetch(`${handle.baseUrl}/api/agent/chat`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        path: "posts/essay.md",
        message: "Draft this section",
        model: { providerID: "", modelID: 123 },
      }),
    })
    expect(badModelRes.status).toBe(400)
    expect(await badModelRes.json()).toMatchObject({ code: "VALIDATION_ERROR" })

    // 3. Malformed PUT /api/workspace/file: missing or non-string content -> 400 VALIDATION_ERROR.
    const badWriteRes = await fetch(`${handle.baseUrl}/api/workspace/file`, {
      method: "PUT",
      headers: jsonHeaders,
      body: JSON.stringify({
        path: "posts/essay.md",
        content: 42,
      }),
    })
    expect(badWriteRes.status).toBe(400)
    expect(await badWriteRes.json()).toMatchObject({ code: "VALIDATION_ERROR" })

    // 4. Oversized >2MB JSON payload returns 413 PAYLOAD_TOO_LARGE (never 500).
    const oversizedPayload = JSON.stringify({
      path: "posts/essay.md",
      content: "x".repeat(2 * 1024 * 1024 + 1024),
    })
    const tooLargeRes = await fetch(`${handle.baseUrl}/api/workspace/file`, {
      method: "PUT",
      headers: jsonHeaders,
      body: oversizedPayload,
    })
    expect(tooLargeRes.status).toBe(413)
    expect(await tooLargeRes.json()).toMatchObject({ code: "PAYLOAD_TOO_LARGE" })

    // 5. Unexpected internal error is logged via Logger and redacted in the 500 response body.
    const errorInstance = createApp({
      mode: "production",
      logger: spyLogger,
    })
    vi.spyOn(errorInstance.workspaceService, "getState").mockRejectedValueOnce(
      new Error("SENSITIVE_SQLITE_INTERNAL_TOKEN_XYZ")
    )
    const errorServer = http.createServer(errorInstance.app)
    await new Promise<void>((resolve, reject) => {
      errorServer.once("error", reject)
      errorServer.listen(0, "127.0.0.1", () => {
        errorServer.off("error", reject)
        resolve()
      })
    })
    const { port: errPort } = errorServer.address() as AddressInfo
    errorInstance.setBoundPort(errPort)
    activeServers.push({
      close: async () => {
        await errorInstance.agentService.close()
        await errorInstance.mcpServer.close()
        errorInstance.articleStore.dispose()
        await errorInstance.workspaceService.close()
        errorInstance.sseHub.closeAll()
        await new Promise<void>((resolve, reject) => {
          errorServer.close(err => (err ? reject(err) : resolve()))
          errorServer.closeIdleConnections()
          errorServer.closeAllConnections()
        })
      },
    })

    const internalErrRes = await fetch(`http://127.0.0.1:${errPort}/api/workspace`, {
      headers: CLIENT_HEADERS,
    })
    expect(internalErrRes.status).toBe(500)
    const internalErrBody = (await internalErrRes.json()) as ApiErrorResponse
    expect(internalErrBody).toEqual({ error: "Internal server error", code: "INTERNAL_ERROR" })
    expect(JSON.stringify(internalErrBody)).not.toContain("SENSITIVE_SQLITE_INTERNAL_TOKEN_XYZ")
    expect(JSON.stringify(loggedErrors)).toContain("SENSITIVE_SQLITE_INTERNAL_TOKEN_XYZ")
  })

  it("streams SSE headers, monotonic id frames, and initial connected event on GET /api/events", async () => {
    const handle = await startTestServer()
    activeServers.push(handle)

    const sseResult = await new Promise<{
      statusCode: number
      headers: http.IncomingHttpHeaders
      frames: string
    }>((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: handle.port,
          path: "/api/events",
          method: "GET",
        },
        res => {
          let buffer = ""
          let broadcasted = false
          res.setEncoding("utf8")
          res.on("data", chunk => {
            buffer += chunk
            if (!broadcasted && buffer.includes("event: connected\n")) {
              broadcasted = true
              handle.sseHub.broadcast("heartbeat", { timestamp: "2026-01-01T00:00:00.000Z" })
            }
            if (buffer.includes("event: heartbeat\n") && buffer.endsWith("\n\n")) {
              req.destroy()
              resolve({
                statusCode: res.statusCode ?? 0,
                headers: res.headers,
                frames: buffer,
              })
            }
          })
          res.on("error", err => {
            if (!buffer.includes("event: heartbeat\n")) {
              reject(err)
            }
          })
        }
      )

      req.on("error", err => {
        if ((err as NodeJS.ErrnoException).code !== "ECONNRESET") {
          reject(err)
        }
      })
      req.end()
    })

    expect(sseResult.statusCode).toBe(200)
    expect(sseResult.headers["content-type"]).toContain("text/event-stream")
    expect(sseResult.headers["cache-control"]).toBe("no-cache, no-transform")
    expect(sseResult.headers.connection).toBe("keep-alive")
    expect(sseResult.frames).toContain("id: 1\nevent: connected\n")
    expect(sseResult.frames).toContain("id: 2\nevent: heartbeat\n")

    const dataLine = sseResult.frames.split("\n").find(line => line.startsWith("data: "))
    expect(dataLine).toBeDefined()

    const payload = JSON.parse(dataLine!.slice("data: ".length)) as {
      clientId: string
      connectedAt: string
    }
    expect(payload.clientId).toMatch(/^[0-9a-f-]{36}$/i)
    expect(Number.isNaN(Date.parse(payload.connectedAt))).toBe(false)
  })

  it("hardens SseHub against write throws, backpressure/buffer overflow, response errors, and maxClients caps", () => {
    const hub = new SseHub({
      heartbeatIntervalMs: 0,
      maxClients: 3,
      maxClientBufferBytes: 1024,
      maxConsecutiveBackpressure: 2,
    })

    let shouldThrow = false
    const throwingReq = new EventEmitter() as unknown as Request
    const throwingRes = new MockSseResponse(chunk => {
      if (shouldThrow) {
        throw new Error("socket write EPIPE")
      }
      throwingRes.writes.push(chunk)
      return true
    })

    const stalledReq = new EventEmitter() as unknown as Request
    const stalledRes = new MockSseResponse(() => false)

    const healthyReq = new EventEmitter() as unknown as Request
    const healthyRes = new MockSseResponse()

    hub.handleConnection(throwingReq, throwingRes as unknown as Response)
    hub.handleConnection(stalledReq, stalledRes as unknown as Response)
    hub.handleConnection(healthyReq, healthyRes as unknown as Response)
    expect(hub.getClientCount()).toBe(3)

    // 4th subscriber exceeds maxClients -> rejected with 503 cleanly.
    const overflowReq = new EventEmitter() as unknown as Request
    const overflowRes = new MockSseResponse()
    hub.handleConnection(overflowReq, overflowRes as unknown as Response)
    expect(overflowRes.statusCode).toBe(503)
    expect(hub.getClientCount()).toBe(3)

    // Broadcast #1: throwingRes throws and is dropped; stalledRes hits consecutive backpressure limit (2: connected + broadcast) and is dropped; healthyRes still receives frame!
    shouldThrow = true
    hub.broadcast("heartbeat", { timestamp: "2026-01-01T00:00:01.000Z" })

    expect(throwingRes).toMatchObject({ destroyed: true })
    expect(stalledRes).toMatchObject({ destroyed: true })
    expect(hub.getClientCount()).toBe(1)
    expect(healthyRes.writes.at(-1)).toContain("id: 4\nevent: heartbeat\n")

    // Buffer overflow check: subscriber whose writableLength exceeds maxClientBufferBytes is evicted before write.
    const bufferedReq = new EventEmitter() as unknown as Request
    const bufferedRes = new MockSseResponse()
    hub.handleConnection(bufferedReq, bufferedRes as unknown as Response)
    expect(hub.getClientCount()).toBe(2)

    bufferedRes.writableLength = 2048
    hub.broadcast("heartbeat", { timestamp: "2026-01-01T00:00:02.000Z" })
    expect(bufferedRes).toMatchObject({ destroyed: true })
    expect(hub.getClientCount()).toBe(1)
    expect(healthyRes.writes.at(-1)).toContain("id: 6\nevent: heartbeat\n")

    // Response error event cleans up subscriber cleanly without throwing.
    healthyRes.emit("error", new Error("ECONNRESET"))
    expect(hub.getClientCount()).toBe(0)
    expect(hub.getLastEventId()).toBe(6)
  })

  it("resolves startServer().close() promptly even with an open HTTP keep-alive socket", async () => {
    const running = await startServer({ mode: "production", port: 0, heartbeatIntervalMs: 0 })

    const agent = new http.Agent({ keepAlive: true, keepAliveMsecs: 30_000 })
    try {
      // Open a keep-alive connection and leave it idle on the server.
      await new Promise<void>((resolve, reject) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port: running.port,
            path: "/api/health",
            method: "GET",
            agent,
            headers: { Connection: "keep-alive" },
          },
          res => {
            res.resume()
            res.on("end", resolve)
          }
        )
        req.on("error", reject)
        req.end()
      })

      const closeStartedAt = Date.now()
      await running.close()
      const elapsedMs = Date.now() - closeStartedAt

      // Must complete far faster than Node's default 5s keepAliveTimeout and Electron's 3s shutdown window.
      expect(elapsedMs).toBeLessThan(1500)
    } finally {
      agent.destroy()
    }
  })
})
