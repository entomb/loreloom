import crypto from "node:crypto"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"

/** Options controlling JSON serialization for `atomicWriteJsonFile`. */
export interface AtomicWriteJsonOptions {
  /** Number of spaces for pretty-printing JSON (defaults to 2; pass `0` for compact output). */
  indent?: number
}

/** Resolves the XDG configuration base directory (`$XDG_CONFIG_HOME` or `~/.config`). */
export function resolveXdgConfigBase(): string {
  return process.env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), ".config")
}

/** Resolves a path inside Loreloom's user config directory (`~/.config/loreloom/...`). */
export function resolveUserConfigPath(...segments: string[]): string {
  return path.join(resolveXdgConfigBase(), "loreloom", ...segments)
}

/**
 * Writes UTF-8 text to `targetPath` atomically via a sibling temp file and rename.
 * Ensures parent directories exist and removes the temp file if writing or renaming fails.
 */
export async function atomicWriteTextFile(targetPath: string, content: string): Promise<void> {
  const parentDir = path.dirname(targetPath)
  await fs.mkdir(parentDir, { recursive: true })
  const tempPath = path.join(
    parentDir,
    `.${path.basename(targetPath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`
  )

  try {
    await fs.writeFile(tempPath, content, "utf8")
    await fs.rename(tempPath, targetPath)
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => undefined)
    throw error
  }
}

/** Serializes a JSON payload with a trailing newline and writes it atomically to `targetPath`. */
export async function atomicWriteJsonFile(
  targetPath: string,
  payload: unknown,
  options: AtomicWriteJsonOptions = {}
): Promise<void> {
  const indent = options.indent ?? 2
  const serialized = indent > 0 ? `${JSON.stringify(payload, null, indent)}\n` : `${JSON.stringify(payload)}\n`
  await atomicWriteTextFile(targetPath, serialized)
}
