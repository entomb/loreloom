import type { ServerMode } from "../shared/api-contracts.js"

const READY_PREFIX = "LORELOOM_READY "
const IGNORED_WSL_DISTROS = new Set(["docker-desktop", "docker-desktop-data"])
const WIN_DRIVE_PATTERN = /^(?:\\\\\?\\)?([a-zA-Z]):(?:[\\/](.*))?$/
const WSL_UNC_PATTERN = /^(?:\\\\|\/\/)(?:wsl\.localhost|wsl\$)[\\/]([^\\/]+)(?:[\\/](.*))?$/i
const LOOPBACK_READY_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1", "[::1]"])

/** Options for validating Windows-to-WSL path conversion. */
export interface WindowsPathToWslOptions {
  /** When provided, rejects WSL UNC paths targeting a different distribution name. */
  expectedDistro?: string
}

/** Machine-parseable startup payload emitted on stdout by the Loreloom server CLI. */
export interface ServerReadyPayload {
  url: string
  port: number
  mode: ServerMode
}

const UTF16LE_BOM_FIRST = 255
const UTF16LE_BOM_SECOND = 254
const UTF8_BOM_FIRST = 239
const UTF8_BOM_SECOND = 187
const UTF8_BOM_THIRD = 191

function decodeWslBuffer(raw: Buffer): string {
  if (raw.length >= 2 && raw[0] === UTF16LE_BOM_FIRST && raw[1] === UTF16LE_BOM_SECOND) {
    return raw.subarray(2).toString("utf16le")
  }
  if (raw.length >= 3 && raw[0] === UTF8_BOM_FIRST && raw[1] === UTF8_BOM_SECOND && raw[2] === UTF8_BOM_THIRD) {
    return raw.subarray(3).toString("utf8")
  }

  // `wsl.exe -l -q` typically writes BOM-less UTF-16LE where ASCII chars alternate with 0x00 bytes.
  let hasNullByte = false
  for (const byte of raw) {
    if (byte === 0) {
      hasNullByte = true
      break
    }
  }
  return hasNullByte ? raw.toString("utf16le") : raw.toString("utf8")
}

/**
 * Decodes `wsl.exe -l -q` output (UTF-16LE with or without BOM, or UTF-8 fallback),
 * strips NUL/BOM/CR noise, filters internal Docker Desktop distros, and returns clean distro names.
 */
export function parseWslDistroList(rawBufferOrString: Buffer | string): string[] {
  const decoded = typeof rawBufferOrString === "string" ? rawBufferOrString : decodeWslBuffer(rawBufferOrString)
  // Strip BOM and stray NUL bytes in case UTF-16LE text was pre-decoded as UTF-8/latin1.
  const cleaned = decoded.replace(/\uFEFF/g, "").replace(/\0/g, "")
  const seen = new Set<string>()
  const distros: string[] = []

  for (const rawLine of cleaned.split(/\r?\n/)) {
    const name = rawLine.trim()
    if (!name) {
      continue
    }
    const lower = name.toLowerCase()
    if (IGNORED_WSL_DISTROS.has(lower) || seen.has(lower)) {
      continue
    }
    seen.add(lower)
    distros.push(name)
  }

  return distros
}

/** Extracts the WSL distribution name from a `\\wsl.localhost\<distro>\...` or `\\wsl$\<distro>\...` UNC path. */
export function extractWslDistroFromUncPath(winPath: string): string | null {
  const trimmed = winPath.trim()
  if (!trimmed) {
    return null
  }
  const match = WSL_UNC_PATTERN.exec(trimmed)
  const distro = match?.[1]?.trim()
  return distro || null
}

/**
 * Converts a Windows path (`C:\foo\bar`) or WSL UNC path (`\\wsl.localhost\Ubuntu\home\...`
 * or `\\wsl$\Ubuntu\home\...`) into its corresponding POSIX path inside WSL.
 * When `options.expectedDistro` is provided, cross-distro UNC paths are rejected.
 */
export function windowsPathToWslPath(winPath: string, options: WindowsPathToWslOptions = {}): string {
  const trimmed = winPath.trim()
  if (!trimmed) {
    throw new Error("Windows path cannot be empty")
  }

  const uncMatch = WSL_UNC_PATTERN.exec(trimmed)
  if (uncMatch) {
    const uncDistro = uncMatch[1] ?? ""
    const expectedDistro = options.expectedDistro?.trim()
    if (expectedDistro && uncDistro.toLowerCase() !== expectedDistro.toLowerCase()) {
      throw new Error(`WSL UNC path belongs to distro "${uncDistro}", expected "${expectedDistro}".`)
    }
    const rest = (uncMatch[2] ?? "")
      .replace(/\\/g, "/")
      .replace(/^\/+/, "")
      .replace(/\/{2,}/g, "/")
    return rest ? `/${rest}` : "/"
  }

  const driveMatch = WIN_DRIVE_PATTERN.exec(trimmed)
  if (driveMatch?.[1]) {
    const drive = driveMatch[1].toLowerCase()
    const rest = (driveMatch[2] ?? "")
      .replace(/\\/g, "/")
      .replace(/^\/+/, "")
      .replace(/\/{2,}/g, "/")
    return rest ? `/mnt/${drive}/${rest}` : `/mnt/${drive}`
  }

  if (trimmed.startsWith("/")) {
    return trimmed.replace(/\/{2,}/g, "/")
  }

  throw new Error(`Unable to convert Windows path to WSL path: ${winPath}`)
}

/**
 * Extracts `{ url, port, mode }` from a single `LORELOOM_READY {...}` stdout line.
 * Requires strictly loopback `http://` URLs whose explicit port matches `port`.
 * Returns `null` for unrelated, non-loopback, or malformed log lines.
 */
export function parseServerReadyLine(line: string): ServerReadyPayload | null {
  const trimmed = line.trim()
  const prefixIndex = trimmed.indexOf(READY_PREFIX)
  if (prefixIndex === -1) {
    return null
  }

  const jsonText = trimmed.slice(prefixIndex + READY_PREFIX.length).trim()
  if (!jsonText.startsWith("{")) {
    return null
  }

  try {
    const parsed = JSON.parse(jsonText) as Partial<ServerReadyPayload>
    if (typeof parsed.url !== "string") {
      return null
    }
    if (typeof parsed.port !== "number" || !Number.isInteger(parsed.port) || parsed.port <= 0 || parsed.port > 65535) {
      return null
    }
    if (parsed.mode !== "production" && parsed.mode !== "development") {
      return null
    }

    const parsedUrl = new URL(parsed.url)
    if (parsedUrl.protocol !== "http:") {
      return null
    }
    if (!LOOPBACK_READY_HOSTNAMES.has(parsedUrl.hostname.toLowerCase())) {
      return null
    }
    if (
      parsedUrl.username !== "" ||
      parsedUrl.password !== "" ||
      parsedUrl.pathname !== "/" ||
      parsedUrl.search !== "" ||
      parsedUrl.hash !== ""
    ) {
      return null
    }
    if (!parsedUrl.port || Number(parsedUrl.port) !== parsed.port) {
      return null
    }

    return {
      url: parsedUrl.origin,
      port: parsed.port,
      mode: parsed.mode,
    }
  } catch {
    return null
  }
}

/**
 * Maps an `app.asar` path to its real on-disk `app.asar.unpacked` counterpart so external
 * runtimes such as WSL Node.js can execute unpacked files directly.
 */
export function resolveAsarUnpackedPath(filePath: string): string {
  return filePath.replace(/(^|[\\/])app\.asar(?=[\\/]|$)/, "$1app.asar.unpacked")
}

/** Wraps a string in POSIX single quotes so paths containing spaces or apostrophes pass safely to `bash -lc`. */
export function quotePosixShellArg(value: string): string {
  return `'${value.replace(/'/g, String.raw`'\''`)}'`
}
