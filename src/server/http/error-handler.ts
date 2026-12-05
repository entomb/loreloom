import type { ErrorRequestHandler, NextFunction, Request, Response } from "express"
import { ZodError } from "zod"
import type { ApiErrorResponse, FileConflictResponse } from "../../shared/api-contracts.js"
import { AppError, FileConflictError } from "../lib/app-error.js"
import type { Logger } from "../lib/logger.js"

function formatZodValidationMessage(error: ZodError): string {
  const firstIssue = error.issues[0]
  if (!firstIssue) {
    return "Invalid request payload"
  }
  const pathPrefix = firstIssue.path.length > 0 ? `${firstIssue.path.join(".")}: ` : ""
  return `Invalid request (${pathPrefix}${firstIssue.message})`
}

function getHttpErrorMetadata(error: unknown): { status: number | null; type: string | null } {
  if (typeof error !== "object" || error === null) {
    return { status: null, type: null }
  }
  const record = error as { status?: unknown; statusCode?: unknown; type?: unknown }
  const status =
    typeof record.status === "number" ? record.status : typeof record.statusCode === "number" ? record.statusCode : null
  const type = typeof record.type === "string" ? record.type : null
  return { status, type }
}

/**
 * Returns the canonical Express 4-argument `/api` error-handling middleware mapping
 * `FileConflictError`, `ZodError`, `AppError`, body-parser limits, and unexpected errors to JSON envelopes.
 */
export function createApiErrorHandler(logger: Logger): ErrorRequestHandler {
  // Express requires 4-parameter signatures to recognize error-handling middleware.
  // oxlint-disable-next-line eslint/max-params
  return (
    error: unknown,
    req: Request,
    res: Response<ApiErrorResponse | FileConflictResponse>,
    _next: NextFunction
  ) => {
    if (error instanceof FileConflictError) {
      res.status(409).json({
        error: error.message,
        code: "FILE_CONFLICT",
        latestFile: error.latestFile,
      })
      return
    }
    if (error instanceof ZodError) {
      res.status(400).json({
        error: formatZodValidationMessage(error),
        code: "VALIDATION_ERROR",
      })
      return
    }
    if (error instanceof AppError) {
      const code = error.code && error.code !== "FILE_CONFLICT" ? error.code : undefined
      res.status(error.statusCode).json({
        error: error.message,
        ...(code ? { code } : {}),
      })
      return
    }

    const httpMeta = getHttpErrorMetadata(error)
    if (httpMeta.status === 413 || httpMeta.type === "entity.too.large") {
      res.status(413).json({
        error: "Request payload exceeds the 2 MB limit.",
        code: "PAYLOAD_TOO_LARGE",
      })
      return
    }
    if (httpMeta.status === 400 || httpMeta.type === "entity.parse.failed") {
      res.status(400).json({
        error: "Invalid request payload",
        code: "VALIDATION_ERROR",
      })
      return
    }

    logger.error("Unhandled API error", {
      method: req.method,
      path: req.path,
      error: error instanceof Error ? { name: error.name, message: error.message, stack: error.stack } : String(error),
    })
    res.status(500).json({
      error: "Internal server error",
      code: "INTERNAL_ERROR",
    })
  }
}
