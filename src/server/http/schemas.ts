import type { NextFunction, Request, Response } from "express"
import { z } from "zod"

/** Wraps an async Express route handler so rejected promises always forward to error middleware. */
export function asyncRoute<ResBody>(
  handler: (req: Request, res: Response<ResBody>) => Promise<void>
): (req: Request, res: Response<ResBody>, next: NextFunction) => void {
  return (req, res, next) => {
    void handler(req, res).catch(next)
  }
}

/** Shared non-empty string validator rejecting NUL bytes and blank whitespace. */
export const nonEmptyTrimmedString = z
  .string()
  .refine(value => !value.includes("\0") && value.trim().length > 0, "Expected a non-empty string.")

/** Shared optional query string validator treating empty strings as omitted. */
export const optionalQueryString = z.preprocess(
  value => (value === "" || value === undefined ? undefined : value),
  z.string().optional()
)

/** Shared boolean query flag parser accepting `"1"`, `"true"`, `"0"`, and `"false"`. */
export const booleanQueryFlag = z
  .preprocess(value => {
    if (value === undefined || value === "") {
      return false
    }
    if (value === "1" || value === "true") {
      return true
    }
    if (value === "0" || value === "false") {
      return false
    }
    return value
  }, z.boolean())
  .default(false)

/** Shared optional positive integer query parameter parser. */
export const optionalPositiveIntQuery = z.preprocess(value => {
  if (value === undefined || value === "") {
    return undefined
  }
  if (typeof value === "string") {
    const trimmed = value.trim()
    if (/^\d+$/.test(trimmed)) {
      return Number(trimmed)
    }
  }
  return value
}, z.number().int().min(1).optional())

/** Shared provider/model reference validator reused across agent and UI-state routes. */
export const agentModelRefSchema = z.object({
  providerID: z.string().trim().min(1),
  modelID: z.string().trim().min(1),
})

/** Shared route param validator for `:id` endpoints. */
export const idParamSchema = z.object({
  id: nonEmptyTrimmedString,
})

/** Shared query validator for endpoints requiring a single workspace-relative `path`. */
export const filePathQuerySchema = z.object({
  path: nonEmptyTrimmedString,
})
