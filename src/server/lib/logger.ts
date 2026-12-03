/** Supported severity levels for Loreloom's structured server logger. */
export type LogLevel = "debug" | "info" | "warn" | "error" | "silent"

const LOG_LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 50,
}

/** Minimal injectable logger contract shared across backend services. */
export interface Logger {
  debug: (message: string, context?: Record<string, unknown>) => void
  info: (message: string, context?: Record<string, unknown>) => void
  warn: (message: string, context?: Record<string, unknown>) => void
  error: (message: string, context?: Record<string, unknown>) => void
  child: (scope: string) => Logger
}

/** Options for constructing the default console-backed `Logger`. */
export interface ConsoleLoggerOptions {
  level?: LogLevel
  scope?: string
  sink?: Pick<Console, "info" | "warn" | "error">
}

function isLogLevel(value: string | undefined): value is LogLevel {
  return value === "debug" || value === "info" || value === "warn" || value === "error" || value === "silent"
}

function resolveDefaultLogLevel(): LogLevel {
  const configured = process.env.LORELOOM_LOG_LEVEL?.trim().toLowerCase()
  if (isLogLevel(configured)) {
    return configured
  }
  // Keep unit tests quiet by default unless LORELOOM_LOG_LEVEL explicitly opts in.
  if (process.env.VITEST === "true" || process.env.NODE_ENV === "test") {
    return "silent"
  }
  return "info"
}

function formatPrefix(level: Exclude<LogLevel, "silent">, scope: string | undefined): string {
  const tag = scope ? `[${scope}]` : "[loreloom]"
  return `${tag} ${level.toUpperCase()}:`
}

class ConsoleLogger implements Logger {
  private readonly level: LogLevel
  private readonly scope: string | undefined
  private readonly sink: Pick<Console, "info" | "warn" | "error">

  constructor(options: ConsoleLoggerOptions = {}) {
    this.level = options.level ?? resolveDefaultLogLevel()
    this.scope = options.scope?.trim() || undefined
    this.sink = options.sink ?? console
  }

  debug(message: string, context?: Record<string, unknown>): void {
    this.emit("debug", message, context)
  }

  info(message: string, context?: Record<string, unknown>): void {
    this.emit("info", message, context)
  }

  warn(message: string, context?: Record<string, unknown>): void {
    this.emit("warn", message, context)
  }

  error(message: string, context?: Record<string, unknown>): void {
    this.emit("error", message, context)
  }

  child(scope: string): Logger {
    const trimmed = scope.trim()
    const nextScope = trimmed ? (this.scope ? `${this.scope}:${trimmed}` : trimmed) : this.scope
    return new ConsoleLogger({
      level: this.level,
      scope: nextScope,
      sink: this.sink,
    })
  }

  private emit(level: Exclude<LogLevel, "silent">, message: string, context?: Record<string, unknown>): void {
    if (LOG_LEVEL_PRIORITY[level] < LOG_LEVEL_PRIORITY[this.level]) {
      return
    }
    const method: "info" | "warn" | "error" = level === "debug" ? "info" : level
    const prefix = formatPrefix(level, this.scope)
    if (context && Object.keys(context).length > 0) {
      this.sink[method](prefix, message, context)
    } else {
      this.sink[method](prefix, message)
    }
  }
}

class NoopLogger implements Logger {
  debug(): void {
    // Intentionally silent.
  }

  info(): void {
    // Intentionally silent.
  }

  warn(): void {
    // Intentionally silent.
  }

  error(): void {
    // Intentionally silent.
  }

  child(): Logger {
    return this
  }
}

const SHARED_NOOP_LOGGER = new NoopLogger()

/** Creates a lightweight console-backed logger with level filtering and scope prefixing. */
export function createLogger(options: ConsoleLoggerOptions = {}): Logger {
  return new ConsoleLogger(options)
}

/** Returns a silent no-op logger suitable for tests or disabled diagnostics. */
export function createNoopLogger(): Logger {
  return SHARED_NOOP_LOGGER
}

/** Shared default console logger configured from `LORELOOM_LOG_LEVEL` / test environment. */
export const defaultLogger: Logger = createLogger()
