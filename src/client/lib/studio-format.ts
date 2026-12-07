import type { AgentModelRef } from "@shared/domain-types"

const READING_WPM = 200

/** Returns the final path segment of a POSIX-style relative file path. */
export function getBasename(filePath: string): string {
  const slashIndex = filePath.lastIndexOf("/")
  return slashIndex === -1 ? filePath : filePath.slice(slashIndex + 1)
}

/** Returns the parent directory segment of a POSIX-style relative file path, or `""` at root. */
export function getDirname(filePath: string): string {
  const slashIndex = filePath.lastIndexOf("/")
  return slashIndex === -1 ? "" : filePath.slice(0, slashIndex)
}

/** Abbreviates a leading user home directory prefix (`$HOME` / `%USERPROFILE%`) to `~` for display. */
export function abbreviateHomePath(fullPath: string, homePath: string | null | undefined): string {
  if (!fullPath || !homePath) {
    return fullPath
  }

  const trimmedHome = homePath.replace(/[\\/]+$/, "")
  if (trimmedHome.length <= 1 || trimmedHome.endsWith(":")) {
    return fullPath
  }

  const isWindowsPath = trimmedHome.includes("\\") || /^[A-Za-z]:/.test(trimmedHome)
  if (isWindowsPath) {
    const normalizedHome = trimmedHome.replaceAll("/", "\\").toLowerCase()
    const normalizedPath = fullPath.replaceAll("/", "\\").toLowerCase()
    if (normalizedPath === normalizedHome) {
      return "~"
    }
    if (normalizedPath.startsWith(`${normalizedHome}\\`)) {
      return `~${fullPath.slice(trimmedHome.length)}`
    }
    return fullPath
  }

  if (fullPath === trimmedHome) {
    return "~"
  }
  if (fullPath.startsWith(`${trimmedHome}/`)) {
    return `~${fullPath.slice(trimmedHome.length)}`
  }
  return fullPath
}

/** Counts whitespace-delimited words in a Markdown or plain-text string. */
export function countWords(text: string): number {
  const trimmed = text.trim()
  if (!trimmed) {
    return 0
  }
  return trimmed.split(/\s+/).length
}

/** Estimates reading time in whole minutes at 200 WPM. */
export function estimateReadingMinutes(wordCount: number): number {
  if (wordCount <= 0) {
    return 0
  }
  return Math.max(1, Math.round(wordCount / READING_WPM))
}

/** Formats a raw semver string into a consistent `vX.Y.Z` tag. */
export function formatVersionTag(version: string | null | undefined): string {
  const cleaned = version?.trim().replace(/^v/i, "") ?? ""
  return cleaned ? `v${cleaned}` : "v0.1.0"
}

/** Encodes a `{ providerID, modelID }` reference into a stable composite key. */
export function encodeModelKey(model: AgentModelRef): string {
  return `${model.providerID}::${model.modelID}`
}

/** Decodes a composite `providerID::modelID` key back into an `AgentModelRef`. */
export function decodeModelKey(value: string): AgentModelRef | null {
  const idx = value.indexOf("::")
  if (idx === -1) {
    return null
  }
  const providerID = value.slice(0, idx)
  const modelID = value.slice(idx + 2)
  if (!providerID || !modelID) {
    return null
  }
  return { providerID, modelID }
}
