import type { ApiErrorCode, WorkspaceFileResponse } from "../../shared/api-contracts.js"

/** Domain error carrying an HTTP status code and optional machine-readable `ApiErrorCode`. */
export class AppError extends Error {
  readonly statusCode: number
  readonly code?: ApiErrorCode

  constructor(message: string, statusCode = 400, code?: ApiErrorCode) {
    super(message)
    this.name = "AppError"
    this.statusCode = statusCode
    this.code = code
  }
}

/** Conflict error raised when an optimistic save fails because the file changed on disk. */
export class FileConflictError extends AppError {
  readonly latestFile: WorkspaceFileResponse
  override readonly code = "FILE_CONFLICT" as const

  constructor(message: string, latestFile: WorkspaceFileResponse) {
    super(message, 409, "FILE_CONFLICT")
    this.name = "FileConflictError"
    this.latestFile = latestFile
  }
}
