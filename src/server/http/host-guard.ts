import type { NextFunction, Request, RequestHandler, Response } from "express"
import type { ApiErrorResponse } from "../../shared/api-contracts.js"

const ALLOWED_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]", "::1"])
const HOST_HEADER_PATTERN = /^(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/i

/** Custom request header required on browser-reachable `/api/*` routes to block cross-site CSRF. */
export const LORELOOM_CLIENT_HEADER = "X-Loreloom-Client"
export const LORELOOM_CLIENT_HEADER_VALUE = "1"

export interface HostGuardOptions {
  /** Returns the active loopback listening port once bound so Host and Origin are pinned to that exact port. */
  getBoundPort?: () => number | null
  /** Optional extra loopback Origin ports allowed during standalone dev setups. */
  allowedDevPorts?: readonly number[]
}

function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535
}

function readSingleHeader(value: string | string[] | undefined): string | undefined {
  if (typeof value === "string") {
    return value
  }
  return undefined
}

function hasCrossSiteFetchHeader(value: string | string[] | undefined): boolean {
  if (typeof value === "string") {
    return value.trim().toLowerCase() === "cross-site"
  }
  if (Array.isArray(value)) {
    return value.some(entry => entry.trim().toLowerCase() === "cross-site")
  }
  return false
}

/**
 * Guards the local loopback Express server against DNS rebinding, cross-port loopback CSRF,
 * cross-site fetches, and clickjacking/MIME-sniffing.
 */
export class HostGuard {
  private readonly getBoundPort: (() => number | null) | null
  private readonly allowedDevPorts: ReadonlySet<number>

  constructor(options: HostGuardOptions = {}) {
    this.getBoundPort = options.getBoundPort ?? null
    this.allowedDevPorts = new Set((options.allowedDevPorts ?? []).filter(isValidPort))
  }

  /** Validates the HTTP Host header against loopback hosts and (when known) the exact bound port. */
  isAllowedHost(hostHeader: string | undefined, expectedPort?: number | null): boolean {
    if (!hostHeader) {
      return false
    }

    const trimmed = hostHeader.trim()
    const match = HOST_HEADER_PATTERN.exec(trimmed)
    if (!match) {
      return false
    }

    const portSegment = match[2]
    const port = portSegment ? Number(portSegment.slice(1)) : 80
    if (!isValidPort(port)) {
      return false
    }

    const boundPort = expectedPort !== undefined ? expectedPort : (this.getBoundPort?.() ?? null)
    if (boundPort !== null && isValidPort(boundPort)) {
      return port === boundPort
    }

    return true
  }

  /** Validates an optional Origin header against loopback hosts and (when known) the exact bound port. */
  isAllowedOrigin(originHeader: string | undefined, expectedPort?: number | null): boolean {
    if (!originHeader) {
      return true
    }

    try {
      const parsed = new URL(originHeader)
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return false
      }
      if (!ALLOWED_HOSTNAMES.has(parsed.hostname.toLowerCase())) {
        return false
      }

      const originPort = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80
      if (!isValidPort(originPort)) {
        return false
      }

      const boundPort = expectedPort !== undefined ? expectedPort : (this.getBoundPort?.() ?? null)
      if (boundPort !== null && isValidPort(boundPort)) {
        return originPort === boundPort || this.allowedDevPorts.has(originPort)
      }

      return true
    } catch {
      return false
    }
  }

  /** Returns true when the route does not require the `X-Loreloom-Client: 1` header. */
  isClientHeaderExempt(method: string, reqPath: string): boolean {
    if (reqPath !== "/api" && !reqPath.startsWith("/api/")) {
      return true
    }
    const upperMethod = method.toUpperCase()
    if ((upperMethod === "GET" || upperMethod === "HEAD") && reqPath === "/api/health") {
      return true
    }
    if ((upperMethod === "GET" || upperMethod === "HEAD") && reqPath === "/api/workspace/asset") {
      return true
    }
    if (upperMethod === "GET" && reqPath === "/api/events") {
      return true
    }
    if (reqPath === "/api/mcp") {
      return true
    }
    return false
  }

  /** Express middleware enforcing security headers, loopback Host/Origin pinning, Sec-Fetch-Site, and client header checks. */
  createMiddleware(): RequestHandler {
    return (req: Request, res: Response<ApiErrorResponse>, next: NextFunction): void => {
      res.setHeader("X-Content-Type-Options", "nosniff")
      res.setHeader("X-Frame-Options", "DENY")
      res.setHeader("Referrer-Policy", "no-referrer")

      const configuredPort = this.getBoundPort?.() ?? null
      const socketPort = typeof req.socket?.localPort === "number" ? req.socket.localPort : null
      const expectedPort = configuredPort ?? socketPort

      if (!this.isAllowedHost(req.headers.host, expectedPort)) {
        res.status(403).json({ error: "Forbidden host header", code: "FORBIDDEN" })
        return
      }

      if (!this.isAllowedOrigin(req.headers.origin, expectedPort)) {
        res.status(403).json({ error: "Forbidden origin header", code: "FORBIDDEN" })
        return
      }

      if (hasCrossSiteFetchHeader(req.headers["sec-fetch-site"])) {
        res.status(403).json({ error: "Forbidden cross-site request", code: "FORBIDDEN" })
        return
      }

      if (!this.isClientHeaderExempt(req.method, req.path)) {
        const clientHeader = readSingleHeader(req.headers[LORELOOM_CLIENT_HEADER.toLowerCase()])
        if (clientHeader?.trim() !== LORELOOM_CLIENT_HEADER_VALUE) {
          res.status(403).json({
            error: `Missing or invalid ${LORELOOM_CLIENT_HEADER} header`,
            code: "FORBIDDEN",
          })
          return
        }
      }

      next()
    }
  }
}
