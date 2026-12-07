import http from "node:http"
import os from "node:os"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { AcceptAllProposalsResponse, ApiErrorResponse, HealthResponse } from "../shared/api-contracts.js"
import { parseServerCliArgs, startServer } from "./index.js"
import type { Logger } from "./lib/logger.js"
import {
  createCleanupStack,
  createTempWorkspaceHarness,
  sendRawLoopbackRequest,
  startTestHttpServer,
  TEST_CLIENT_HEADERS,
} from "./test-utils/server-harness.js"

describe("Loreloom Express server", () => {
  const cleanups = createCleanupStack()

  afterEach(async () => {
    vi.unstubAllEnvs()
    await cleanups.run()
  })

  it("returns 200 and deterministic health payload on GET /api/health without X-Loreloom-Client", async () => {
    vi.stubEnv("WSL_DISTRO_NAME", "")
    const handle = await startTestHttpServer()
    cleanups.add(handle.close)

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
    expect(payload.wslDistro).toBeNull()
    expect(payload.homePath).toBe(os.homedir())
  })

  it("reports WSL metadata on GET /api/health when WSL_DISTRO_NAME is stubbed and parses CLI flags", async () => {
    vi.stubEnv("WSL_DISTRO_NAME", "Ubuntu-24.04")
    const handle = await startTestHttpServer()
    cleanups.add(handle.close)

    const response = await fetch(`${handle.baseUrl}/api/health`)
    expect(response.status).toBe(200)
    expect((await response.json()) as HealthResponse).toMatchObject({
      isWsl: true,
      wslDistro: "Ubuntu-24.04",
    })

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
    const handle = await startTestHttpServer()
    cleanups.add(handle.close)

    const response = await handle.fetchApi("/api/does-not-exist")
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: "API route not found", code: "NOT_FOUND" })

    // GET /api/updates/check is no longer exposed (updates checks require POST with X-Loreloom-Client).
    const getUpdatesRes = await handle.fetchApi("/api/updates/check")
    expect(getUpdatesRes.status).toBe(404)
  })

  it("enforces exact-port Host/Origin pinning, Sec-Fetch-Site, X-Loreloom-Client exemptions, and security headers over HTTP", async () => {
    const handle = await startTestHttpServer()
    cleanups.add(handle.close)

    const badHost = await sendRawLoopbackRequest({
      port: handle.port,
      path: "/api/health",
      headers: { host: "evil.example.com" },
    })
    expect(badHost.statusCode).toBe(403)
    expect(badHost.headers["x-content-type-options"]).toBe("nosniff")
    expect(badHost.headers["x-frame-options"]).toBe("DENY")
    expect(badHost.headers["referrer-policy"]).toBe("no-referrer")
    expect(JSON.parse(badHost.body)).toEqual({ error: "Forbidden host header", code: "FORBIDDEN" })

    const wrongPortHost = await sendRawLoopbackRequest({
      port: handle.port,
      path: "/api/health",
      headers: { host: "127.0.0.1:9999" },
    })
    expect(wrongPortHost.statusCode).toBe(403)
    expect(JSON.parse(wrongPortHost.body)).toEqual({ error: "Forbidden host header", code: "FORBIDDEN" })

    const badOrigin = await sendRawLoopbackRequest({
      port: handle.port,
      path: "/api/health",
      headers: { host: `127.0.0.1:${handle.port}`, origin: "https://evil.example.com" },
    })
    expect(badOrigin.statusCode).toBe(403)

    const crossPortOrigin = await sendRawLoopbackRequest({
      port: handle.port,
      path: "/api/health",
      headers: { host: `127.0.0.1:${handle.port}`, origin: "http://127.0.0.1:9999" },
    })
    expect(crossPortOrigin.statusCode).toBe(403)

    const allowedLocalhostOrigin = await sendRawLoopbackRequest({
      port: handle.port,
      path: "/api/health",
      headers: { host: `localhost:${handle.port}`, origin: `http://localhost:${handle.port}` },
    })
    expect(allowedLocalhostOrigin.statusCode).toBe(200)

    const crossSiteFetch = await sendRawLoopbackRequest({
      port: handle.port,
      path: "/api/health",
      headers: { host: `127.0.0.1:${handle.port}`, "sec-fetch-site": "cross-site" },
    })
    expect(crossSiteFetch.statusCode).toBe(403)
    expect(JSON.parse(crossSiteFetch.body)).toEqual({ error: "Forbidden cross-site request", code: "FORBIDDEN" })

    // Protected /api/* routes require X-Loreloom-Client: 1.
    const missingClientGet = await fetch(`${handle.baseUrl}/api/workspace`)
    expect(missingClientGet.status).toBe(403)
    const missingClientPost = await fetch(`${handle.baseUrl}/api/updates/check`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    })
    expect(missingClientPost.status).toBe(403)
    const validClientGet = await handle.fetchApi("/api/workspace")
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

    const handle = await startTestHttpServer({ logger: spyLogger })
    cleanups.add(handle.close)

    const badTargetRes = await handle.fetchApi("/api/agent/chat", {
      method: "POST",
      body: JSON.stringify({ path: "posts/essay.md", message: "Draft this section", target: { kind: "node" } }),
    })
    expect(badTargetRes.status).toBe(400)
    expect(await badTargetRes.json()).toMatchObject({ code: "VALIDATION_ERROR" })

    const badModelRes = await handle.fetchApi("/api/agent/chat", {
      method: "POST",
      body: JSON.stringify({
        path: "posts/essay.md",
        message: "Draft this section",
        model: { providerID: "", modelID: 123 },
      }),
    })
    expect(badModelRes.status).toBe(400)
    expect(await badModelRes.json()).toMatchObject({ code: "VALIDATION_ERROR" })

    const badWriteRes = await handle.fetchApi("/api/workspace/file", {
      method: "PUT",
      body: JSON.stringify({ path: "posts/essay.md", content: 42 }),
    })
    expect(badWriteRes.status).toBe(400)
    expect(await badWriteRes.json()).toMatchObject({ code: "VALIDATION_ERROR" })

    // Oversized >2MB JSON payload returns 413 PAYLOAD_TOO_LARGE (never 500).
    const tooLargeRes = await handle.fetchApi("/api/workspace/file", {
      method: "PUT",
      body: JSON.stringify({ path: "posts/essay.md", content: "x".repeat(2 * 1024 * 1024 + 1024) }),
    })
    expect(tooLargeRes.status).toBe(413)
    expect(await tooLargeRes.json()).toMatchObject({ code: "PAYLOAD_TOO_LARGE" })

    // Unexpected internal error is logged via Logger and redacted in the 500 response body.
    vi.spyOn(handle.instance.workspaceService, "getState").mockRejectedValueOnce(
      new Error("SENSITIVE_SQLITE_INTERNAL_TOKEN_XYZ")
    )
    const internalErrRes = await fetch(`${handle.baseUrl}/api/workspace`, { headers: TEST_CLIENT_HEADERS })
    expect(internalErrRes.status).toBe(500)
    const internalErrBody = (await internalErrRes.json()) as ApiErrorResponse
    expect(internalErrBody).toEqual({ error: "Internal server error", code: "INTERNAL_ERROR" })
    expect(JSON.stringify(internalErrBody)).not.toContain("SENSITIVE_SQLITE_INTERNAL_TOKEN_XYZ")
    expect(JSON.stringify(loggedErrors)).toContain("SENSITIVE_SQLITE_INTERNAL_TOKEN_XYZ")
  })

  it("streams SSE headers, monotonic id frames, and initial connected event on GET /api/events", async () => {
    const handle = await startTestHttpServer({ heartbeatIntervalMs: 60_000 })
    cleanups.add(handle.close)

    const sseResult = await new Promise<{
      statusCode: number
      headers: http.IncomingHttpHeaders
      frames: string
    }>((resolve, reject) => {
      const req = http.request(
        { hostname: "127.0.0.1", port: handle.port, path: "/api/events", method: "GET" },
        res => {
          let buffer = ""
          let broadcasted = false
          res.setEncoding("utf8")
          res.on("data", chunk => {
            buffer += chunk
            if (!broadcasted && buffer.includes("event: connected\n")) {
              broadcasted = true
              handle.instance.sseHub.broadcast("heartbeat", { timestamp: "2026-01-01T00:00:00.000Z" })
            }
            if (buffer.includes("event: heartbeat\n") && buffer.endsWith("\n\n")) {
              req.destroy()
              resolve({ statusCode: res.statusCode ?? 0, headers: res.headers, frames: buffer })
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
    const payload = JSON.parse(dataLine!.slice("data: ".length)) as { clientId: string; connectedAt: string }
    expect(payload.clientId).toMatch(/^[0-9a-f-]{36}$/i)
    expect(Number.isNaN(Date.parse(payload.connectedAt))).toBe(false)
  })

  it("accepts pending proposals via POST /api/proposals/accept-all and validates missing path", async () => {
    const harness = await createTempWorkspaceHarness({
      prefix: "loreloom-accept-all-route-",
      files: {
        "posts/batch.md": ["# Batch", "", "## Section One", "", "Original body copy.", ""].join("\n"),
      },
      mcpAuthToken: "accept-all-route-token",
    })
    cleanups.add(harness.cleanup)
    const httpHandle = await startTestHttpServer({
      sseHub: harness.sseHub,
      workspaceService: harness.workspaceService,
      articleStore: harness.articleStore,
      historyService: harness.historyService,
      proposalStore: harness.proposalStore,
      settingsService: harness.settingsService,
      articleDocumentService: harness.articleDocumentService,
      mcpServer: harness.mcpServer,
    })
    cleanups.add(httpHandle.close)

    const article = await harness.articleStore.ensureSidecar("posts/batch.md")
    const node = article.sidecar.nodes[0]!
    await harness.proposalStore.createProposal({
      articleId: article.sidecar.articleId,
      filePath: "posts/batch.md",
      kind: "section",
      nodeId: node.id,
      originalText: "## Section One\n\nOriginal body copy.",
      proposedText: "## Section One\n\nBatch-accepted body copy.",
      rationale: "Route smoke test",
    })

    const missingPathRes = await httpHandle.fetchApi("/api/proposals/accept-all", {
      method: "POST",
      body: JSON.stringify({}),
    })
    expect(missingPathRes.status).toBe(400)

    const acceptRes = await httpHandle.fetchApi("/api/proposals/accept-all", {
      method: "POST",
      body: JSON.stringify({ path: "posts/batch.md" }),
    })
    expect(acceptRes.status).toBe(200)
    const acceptBody = (await acceptRes.json()) as AcceptAllProposalsResponse
    expect(acceptBody.accepted).toHaveLength(1)
    expect(acceptBody.failed).toEqual([])
    expect(acceptBody.file.content).toContain("Batch-accepted body copy.")
  })

  it("resolves startServer().close() promptly even with an open HTTP keep-alive socket", async () => {
    const running = await startServer({ mode: "production", port: 0, heartbeatIntervalMs: 0 })

    const agent = new http.Agent({ keepAlive: true, keepAliveMsecs: 30_000 })
    try {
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
      expect(Date.now() - closeStartedAt).toBeLessThan(1500)
    } finally {
      agent.destroy()
    }
  })
})
