import type { NextFunction, Request, Response } from "express"
import { describe, expect, it } from "vitest"
import { HostGuard, LORELOOM_CLIENT_HEADER, LORELOOM_CLIENT_HEADER_VALUE } from "./host-guard.js"

interface MockMiddlewareRes {
  statusCode: number
  headers: Record<string, string>
  body: unknown
  res: Response
}

function createMockMiddlewareResponse(): MockMiddlewareRes {
  const state: Omit<MockMiddlewareRes, "res"> = {
    statusCode: 200,
    headers: {},
    body: undefined,
  }
  const res = {
    setHeader(name: string, value: string) {
      state.headers[name.toLowerCase()] = value
    },
    status(code: number) {
      state.statusCode = code
      return res
    },
    json(payload: unknown) {
      state.body = payload
      return res
    },
  } as unknown as Response
  return {
    ...state,
    get statusCode() {
      return state.statusCode
    },
    get body() {
      return state.body
    },
    headers: state.headers,
    res,
  }
}

function createMockRequest(options: {
  method?: string
  path?: string
  headers?: Record<string, string | string[] | undefined>
  localPort?: number
}): Request {
  return {
    method: options.method ?? "GET",
    path: options.path ?? "/api/workspace",
    headers: options.headers ?? {},
    socket: { localPort: options.localPort },
  } as unknown as Request
}

function createNextSpy(): { getCallCount: () => number; next: NextFunction } {
  let calls = 0
  const fn = () => {
    calls += 1
  }
  return { getCallCount: () => calls, next: fn as unknown as NextFunction }
}

describe("HostGuard unit matrix", () => {
  it("validates loopback Host headers across IPv4, localhost, IPv6 [::1], port bounds, and bound port pinning", () => {
    const unboundGuard = new HostGuard()

    // Allowed loopback forms without bound port pinning.
    const allowedUnboundHosts = ["localhost", "LOCALHOST:3141", "127.0.0.1:1", "127.0.0.1:65535", "[::1]", "[::1]:3141"]
    expect(allowedUnboundHosts.map(host => unboundGuard.isAllowedHost(host))).toEqual(
      allowedUnboundHosts.map(() => true)
    )

    // Missing, non-loopback, and out-of-range ports rejected.
    const rejectedUnboundHosts = [
      undefined,
      "",
      "   ",
      "evil.example.com",
      "localhost.evil.com:3141",
      "127.0.0.1:0",
      "127.0.0.1:65536",
      "[::1]:99999",
      "::1:3141",
    ]
    expect(rejectedUnboundHosts.map(host => unboundGuard.isAllowedHost(host))).toEqual(
      rejectedUnboundHosts.map(() => false)
    )

    // Bound port pinning accepts only the exact active port (and implicit port 80 when bound to 80).
    const pinnedGuard = new HostGuard({ getBoundPort: () => 3141 })
    expect({
      ipv4Match: pinnedGuard.isAllowedHost("127.0.0.1:3141"),
      localhostMatch: pinnedGuard.isAllowedHost("localhost:3141"),
      ipv6Match: pinnedGuard.isAllowedHost("[::1]:3141"),
      wrongPort: pinnedGuard.isAllowedHost("127.0.0.1:9999"),
      omittedPort: pinnedGuard.isAllowedHost("localhost"),
      implicit80Localhost: pinnedGuard.isAllowedHost("localhost", 80),
      implicit80Ipv6: pinnedGuard.isAllowedHost("[::1]", 80),
    }).toEqual({
      ipv4Match: true,
      localhostMatch: true,
      ipv6Match: true,
      wrongPort: false,
      omittedPort: false,
      implicit80Localhost: true,
      implicit80Ipv6: true,
    })
  })

  it("validates Origin headers across loopback hosts, disallowed schemes, null, cross-port CSRF, and allowedDevPorts", () => {
    const guard = new HostGuard({ getBoundPort: () => 3141, allowedDevPorts: [5173, 0, 70000] })

    const allowedOrigins = [
      undefined,
      "http://127.0.0.1:3141",
      "http://localhost:3141",
      "http://[::1]:3141",
      "https://localhost:3141",
      "http://localhost:5173",
      "http://[::1]:5173",
    ]
    expect(allowedOrigins.map(origin => guard.isAllowedOrigin(origin))).toEqual(allowedOrigins.map(() => true))

    const jsOrigin = `${"javascript"}:alert(1)`
    const rejectedOrigins = [
      "http://127.0.0.1:9999",
      "http://localhost:80",
      "https://evil.example.com",
      "file:///etc/passwd",
      jsOrigin,
      "null",
      "not-a-valid-origin",
      "http://localhost:0",
      "http://localhost:70000",
    ]
    expect(rejectedOrigins.map(origin => guard.isAllowedOrigin(origin))).toEqual(rejectedOrigins.map(() => false))

    // Default ports (http -> 80, https -> 443) match when bound to those ports.
    const unbound = new HostGuard()
    expect({
      http80: unbound.isAllowedOrigin("http://127.0.0.1", 80),
      https443: unbound.isAllowedOrigin("https://localhost", 443),
      http443: unbound.isAllowedOrigin("http://127.0.0.1", 443),
    }).toEqual({
      http80: true,
      https443: true,
      http443: false,
    })
  })

  it("exempts only non-API routes, GET/HEAD /api/health, GET /api/events, and /api/mcp from X-Loreloom-Client", () => {
    const guard = new HostGuard()

    const exemptCases: Array<[string, string]> = [
      ["GET", "/"],
      ["GET", "/assets/main.js"],
      ["GET", "/api/health"],
      ["HEAD", "/api/health"],
      ["GET", "/api/events"],
      ["POST", "/api/mcp"],
      ["GET", "/api/mcp"],
    ]
    expect(exemptCases.map(([method, reqPath]) => guard.isClientHeaderExempt(method, reqPath))).toEqual(
      exemptCases.map(() => true)
    )

    const protectedCases: Array<[string, string]> = [
      ["POST", "/api/health"],
      ["POST", "/api/events"],
      ["GET", "/api/workspace"],
      ["POST", "/api/agent/chat"],
      ["GET", "/api"],
    ]
    expect(protectedCases.map(([method, reqPath]) => guard.isClientHeaderExempt(method, reqPath))).toEqual(
      protectedCases.map(() => false)
    )
  })

  it("enforces security headers, Host/Origin/Sec-Fetch-Site, and X-Loreloom-Client in Express middleware", () => {
    const guard = new HostGuard({ getBoundPort: () => 4123 })
    const middleware = guard.createMiddleware()

    // 1. Missing Host -> 403 + security headers still applied.
    const noHostRes = createMockMiddlewareResponse()
    const next1 = createNextSpy()
    middleware(createMockRequest({ path: "/api/health", headers: {} }), noHostRes.res, next1.next)
    expect(noHostRes.statusCode).toBe(403)
    expect(noHostRes.body).toEqual({ error: "Forbidden host header", code: "FORBIDDEN" })
    expect(noHostRes.headers).toMatchObject({
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
    })
    expect(next1.getCallCount()).toBe(0)

    // 2. Array Sec-Fetch-Site containing cross-site -> 403.
    const crossSiteRes = createMockMiddlewareResponse()
    const next2 = createNextSpy()
    middleware(
      createMockRequest({
        path: "/api/health",
        headers: { host: "[::1]:4123", "sec-fetch-site": ["same-origin", "Cross-Site"] },
      }),
      crossSiteRes.res,
      next2.next
    )
    expect(crossSiteRes.statusCode).toBe(403)
    expect(crossSiteRes.body).toEqual({ error: "Forbidden cross-site request", code: "FORBIDDEN" })
    expect(next2.getCallCount()).toBe(0)

    // 3. Protected API route without X-Loreloom-Client: 1 -> 403; wrong value -> 403.
    for (const badHeader of [undefined, "0", ["1", "1"]]) {
      const badClientRes = createMockMiddlewareResponse()
      const nextBad = createNextSpy()
      middleware(
        createMockRequest({
          method: "POST",
          path: "/api/updates/check",
          headers: {
            host: "127.0.0.1:4123",
            origin: "http://127.0.0.1:4123",
            [LORELOOM_CLIENT_HEADER.toLowerCase()]: badHeader,
          },
        }),
        badClientRes.res,
        nextBad.next
      )
      expect(badClientRes.statusCode).toBe(403)
      expect(badClientRes.body).toMatchObject({ code: "FORBIDDEN" })
      expect(nextBad.getCallCount()).toBe(0)
    }

    // 4. Valid IPv6 Host + Origin + X-Loreloom-Client: 1 passes through to next().
    const okRes = createMockMiddlewareResponse()
    const nextOk = createNextSpy()
    middleware(
      createMockRequest({
        method: "POST",
        path: "/api/updates/check",
        headers: {
          host: "[::1]:4123",
          origin: "http://[::1]:4123",
          "sec-fetch-site": "same-origin",
          [LORELOOM_CLIENT_HEADER.toLowerCase()]: LORELOOM_CLIENT_HEADER_VALUE,
        },
      }),
      okRes.res,
      nextOk.next
    )
    expect(nextOk.getCallCount()).toBe(1)
  })
})
