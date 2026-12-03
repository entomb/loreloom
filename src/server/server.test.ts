import http from "node:http"
import type { AddressInfo } from "node:net"
import { afterEach, describe, expect, it } from "vitest"
import type { HealthResponse } from "../shared/api-contracts.js"
import { createApp, parseServerCliArgs } from "./index.js"
import type { SseHub } from "./sse-hub.js"

interface TestServerHandle {
  baseUrl: string
  port: number
  sseHub: SseHub
  close: () => Promise<void>
}

async function startTestServer(heartbeatIntervalMs = 60_000): Promise<TestServerHandle> {
  const { app, sseHub } = createApp({ mode: "production", heartbeatIntervalMs })
  const server = http.createServer(app)

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject)
      resolve()
    })
  })

  const { port } = server.address() as AddressInfo

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    port,
    sseHub,
    close: async () => {
      sseHub.closeAll()
      await new Promise<void>((resolve, reject) => {
        server.close(err => (err ? reject(err) : resolve()))
      })
    },
  }
}

function sendRawRequest(options: {
  port: number
  path: string
  headers?: Record<string, string>
}): Promise<{ statusCode: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: options.port,
        path: options.path,
        method: "GET",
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
    req.end()
  })
}

describe("Loreloom Express server", () => {
  const activeServers: TestServerHandle[] = []

  afterEach(async () => {
    while (activeServers.length > 0) {
      const handle = activeServers.pop()
      if (handle) {
        await handle.close()
      }
    }
  })

  it("returns 200 and health payload on GET /api/health", async () => {
    const handle = await startTestServer()
    activeServers.push(handle)

    const response = await fetch(`${handle.baseUrl}/api/health`)
    expect(response.status).toBe(200)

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

  it("returns 404 JSON for unknown /api routes", async () => {
    const handle = await startTestServer()
    activeServers.push(handle)

    const response = await fetch(`${handle.baseUrl}/api/does-not-exist`)
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: "API route not found" })
  })

  it("enforces loopback Host and Origin protection", async () => {
    const handle = await startTestServer()
    activeServers.push(handle)

    const badHost = await sendRawRequest({
      port: handle.port,
      path: "/api/health",
      headers: { host: "evil.example.com" },
    })
    expect(badHost.statusCode).toBe(403)
    expect(JSON.parse(badHost.body)).toEqual({ error: "Forbidden host header" })

    const badOrigin = await sendRawRequest({
      port: handle.port,
      path: "/api/health",
      headers: {
        host: `127.0.0.1:${handle.port}`,
        origin: "https://evil.example.com",
      },
    })
    expect(badOrigin.statusCode).toBe(403)
    expect(JSON.parse(badOrigin.body)).toEqual({ error: "Forbidden origin header" })

    const allowedLocalhostOrigin = await sendRawRequest({
      port: handle.port,
      path: "/api/health",
      headers: {
        host: `localhost:${handle.port}`,
        origin: "http://localhost:5173",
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
  })

  it("streams SSE headers and an initial connected event on GET /api/events", async () => {
    const handle = await startTestServer()
    activeServers.push(handle)

    const sseResult = await new Promise<{
      statusCode: number
      headers: http.IncomingHttpHeaders
      firstFrame: string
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
          res.setEncoding("utf8")
          res.on("data", chunk => {
            buffer += chunk
            if (buffer.includes("\n\n")) {
              req.destroy()
              resolve({
                statusCode: res.statusCode ?? 0,
                headers: res.headers,
                firstFrame: buffer,
              })
            }
          })
          res.on("error", err => {
            if (!buffer.includes("\n\n")) {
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
    expect(sseResult.firstFrame).toContain("event: connected\n")

    const dataLine = sseResult.firstFrame.split("\n").find(line => line.startsWith("data: "))
    expect(dataLine).toBeDefined()

    const payload = JSON.parse(dataLine!.slice("data: ".length)) as {
      clientId: string
      connectedAt: string
    }
    expect(payload.clientId).toMatch(/^[0-9a-f-]{36}$/i)
    expect(Number.isNaN(Date.parse(payload.connectedAt))).toBe(false)
  })
})
