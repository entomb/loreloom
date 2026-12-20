import fs from "node:fs"
import path from "node:path"

export type DesktopErrorLogLevel = "info" | "warn" | "error"

export interface DesktopErrorLogEntry {
  timestamp: string
  level: DesktopErrorLogLevel
  source: string
  message: string
}

export interface DesktopErrorLogOptions {
  /** Optional file path for durable append-only logging; `null` disables disk writes (useful in tests). */
  filePath?: string | null
  /** Maximum entries retained in memory for error reports. */
  maxEntries?: number
  /** Maximum characters retained per entry message. */
  maxMessageLength?: number
  /** Inject a clock for deterministic tests. */
  now?: () => Date
}

const DEFAULT_MAX_ENTRIES = 500
const DEFAULT_MAX_MESSAGE_LENGTH = 16_384
const MAX_LOG_FILE_BYTES = 2 * 1024 * 1024

function stringifyValue(value: unknown): string {
  if (value instanceof Error) {
    const header = value.message ? `${value.name}: ${value.message}` : value.name
    return value.stack && !value.stack.startsWith(header) ? `${header}\n${value.stack}` : (value.stack ?? header)
  }
  if (typeof value === "string") {
    return value
  }
  if (value === undefined) {
    return "undefined"
  }
  try {
    return JSON.stringify(value, null, 2) ?? String(value)
  } catch {
    return String(value)
  }
}

function formatEntryLine(entry: DesktopErrorLogEntry): string {
  const lines = entry.message.split(/\r?\n/)
  const [first = "", ...rest] = lines
  const head = `${entry.timestamp} [${entry.level}] [${entry.source}] ${first}`
  return rest.length > 0 ? `${head}\n${rest.map(line => `    ${line}`).join("\n")}` : head
}

/**
 * Main-process diagnostic log shared by the Electron shell and the crash recovery screen.
 * Keeps a bounded in-memory ring buffer for copyable reports and mirrors entries to a log file
 * so catastrophic failures remain inspectable even when the renderer never mounts.
 */
export class DesktopErrorLog {
  private readonly entries: DesktopErrorLogEntry[] = []
  private readonly maxEntries: number
  private readonly maxMessageLength: number
  private readonly now: () => Date
  private readonly filePath: string | null

  constructor(options: DesktopErrorLogOptions = {}) {
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES
    this.maxMessageLength = options.maxMessageLength ?? DEFAULT_MAX_MESSAGE_LENGTH
    this.now = options.now ?? (() => new Date())
    this.filePath = options.filePath ?? null
    if (this.filePath) {
      this.prepareLogFile(this.filePath)
    }
  }

  getFilePath(): string | null {
    return this.filePath
  }

  info(source: string, ...values: unknown[]): void {
    this.append("info", source, ...values)
  }

  warn(source: string, ...values: unknown[]): void {
    this.append("warn", source, ...values)
  }

  error(source: string, ...values: unknown[]): void {
    this.append("error", source, ...values)
  }

  append(level: DesktopErrorLogLevel, source: string, ...values: unknown[]): DesktopErrorLogEntry {
    let text = values.map(value => stringifyValue(value)).join("\n")
    if (text.length === 0) {
      text = "(empty)"
    }
    if (text.length > this.maxMessageLength) {
      text = `${text.slice(0, this.maxMessageLength)}\n... (truncated ${text.length - this.maxMessageLength} chars)`
    }
    const entry: DesktopErrorLogEntry = {
      timestamp: this.now().toISOString(),
      level,
      source: source.slice(0, 80),
      message: text,
    }
    this.entries.push(entry)
    if (this.entries.length > this.maxEntries) {
      this.entries.splice(0, this.entries.length - this.maxEntries)
    }
    const line = formatEntryLine(entry)
    if (level === "error") {
      console.error(`[Loreloom] ${line}`)
    } else if (level === "warn") {
      console.warn(`[Loreloom] ${line}`)
    }
    if (this.filePath) {
      try {
        fs.appendFileSync(this.filePath, `${line}\n`, "utf8")
      } catch {
        // Logging must never crash the app; memory buffer still holds the entry.
      }
    }
    return entry
  }

  getEntries(): readonly DesktopErrorLogEntry[] {
    return this.entries
  }

  toText(): string {
    return this.entries.map(formatEntryLine).join("\n")
  }

  private prepareLogFile(filePath: string): void {
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true })
      const stat = fs.statSync(filePath, { throwIfNoEntry: false })
      if (stat && stat.isFile() && stat.size > MAX_LOG_FILE_BYTES) {
        fs.truncateSync(filePath, 0)
      }
    } catch {
      // Ignore filesystem errors; disk logging is best-effort.
    }
  }
}
