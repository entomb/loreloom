import type { NextFunction, Request, RequestHandler, Response } from "express"
import type { ApiErrorResponse } from "../shared/api-contracts.js"

const ALLOWED_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]", "::1"])
const HOST_HEADER_PATTERN = /^(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/i

/**
 * Guards the local loopback Express server against DNS rebinding and cross-origin browser requests.
 * Allows only localhost / 127.0.0.1 / [::1] Host and Origin headers.
 */
export class HostGuard {
  /** Validates the HTTP Host header value against allowed loopback hosts. */
  isAllowedHost(hostHeader: string | undefined): boolean {
    if (!hostHeader) {
      return false
    }

    const trimmed = hostHeader.trim()
    const match = HOST_HEADER_PATTERN.exec(trimmed)
    if (!match) {
      return false
    }

    const portSegment = match[2]
    if (!portSegment) {
      return true
    }

    const port = Number(portSegment.slice(1))
    return Number.isInteger(port) && port >= 1 && port <= 65535
  }

  /** Validates an optional Origin header value; requests without Origin pass Host validation only. */
  isAllowedOrigin(originHeader: string | undefined): boolean {
    if (!originHeader) {
      return true
    }

    try {
      const parsed = new URL(originHeader)
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return false
      }
      return ALLOWED_HOSTNAMES.has(parsed.hostname.toLowerCase())
    } catch {
      return false
    }
  }

  /** Express middleware enforcing loopback Host and Origin checks on every request. */
  createMiddleware(): RequestHandler {
    return (req: Request, res: Response<ApiErrorResponse>, next: NextFunction): void => {
      if (!this.isAllowedHost(req.headers.host)) {
        res.status(403).json({ error: "Forbidden host header" })
        return
      }

      if (!this.isAllowedOrigin(req.headers.origin)) {
        res.status(403).json({ error: "Forbidden origin header" })
        return
      }

      next()
    }
  }
}
