import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { CliPathStatus } from "../shared/desktop-types.js"

/** Options for injecting platform, packaging, and filesystem paths into `CliPathInstaller`. */
export interface CliPathInstallerOptions {
  platform?: NodeJS.Platform
  isPackaged?: boolean
  resourcesPath?: string
  appImagePath?: string | null
  homeDir?: string
  env?: NodeJS.ProcessEnv
  /** Ordered candidate bin directories for macOS/Linux symlink installation (first writable wins). */
  candidateBinDirs?: readonly string[]
}

function splitPathDirs(rawPath: string | undefined): string[] {
  if (!rawPath) {
    return []
  }
  return rawPath
    .split(":")
    .map(entry => entry.trim())
    .filter(Boolean)
    .map(entry => path.resolve(entry))
}

async function isExecutable(filePath: string): Promise<boolean> {
  try {
    const stat = await fsp.stat(filePath)
    if (!stat.isFile()) {
      return false
    }
    await fsp.access(filePath, fsp.constants.X_OK)
    return true
  } catch {
    return false
  }
}

async function canWriteToDir(dirPath: string): Promise<boolean> {
  try {
    const stat = await fsp.stat(dirPath)
    if (!stat.isDirectory()) {
      return false
    }
    await fsp.access(dirPath, fsp.constants.W_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Manages optional in-app `loreloom` CLI installation on packaged desktop builds that do not
 * run an OS installer script (macOS `.dmg` drag-to-Applications and Linux `.AppImage`).
 * Windows NSIS and Linux `.deb` install `loreloom` into `PATH` directly during installation.
 */
export class CliPathInstaller {
  private readonly platform: NodeJS.Platform
  private readonly isPackaged: boolean
  private readonly resourcesPath: string
  private readonly appImagePath: string | null
  private readonly homeDir: string
  private readonly env: NodeJS.ProcessEnv
  private readonly candidateBinDirs: readonly string[]

  constructor(options: CliPathInstallerOptions = {}) {
    this.platform = options.platform ?? process.platform
    this.isPackaged = options.isPackaged ?? false
    this.resourcesPath = options.resourcesPath ?? process.resourcesPath ?? ""
    this.env = options.env ?? process.env
    this.appImagePath = options.appImagePath !== undefined ? options.appImagePath : this.env.APPIMAGE?.trim() || null
    this.homeDir = options.homeDir ?? os.homedir()
    this.candidateBinDirs =
      options.candidateBinDirs ??
      (this.platform === "darwin"
        ? ["/usr/local/bin", path.join(this.homeDir, ".local", "bin")]
        : [path.join(this.homeDir, ".local", "bin")])
  }

  /** Returns true only on packaged macOS or Linux AppImage builds where no OS installer manages `PATH`. */
  isSupported(): boolean {
    if (!this.isPackaged) {
      return false
    }
    if (this.platform === "darwin") {
      return Boolean(this.resourcesPath)
    }
    if (this.platform === "linux") {
      return Boolean(this.appImagePath)
    }
    return false
  }

  private resolveSourceCommandPath(): string | null {
    if (this.platform === "darwin") {
      return this.resourcesPath ? path.join(this.resourcesPath, "bin", "loreloom") : null
    }
    if (this.platform === "linux") {
      return this.appImagePath
    }
    return null
  }

  private async pickInstallBinDir(): Promise<string> {
    for (const dir of this.candidateBinDirs) {
      if (await canWriteToDir(dir)) {
        return dir
      }
    }
    return this.candidateBinDirs[this.candidateBinDirs.length - 1] ?? path.join(this.homeDir, ".local", "bin")
  }

  /** Detects whether `loreloom` is already on `PATH` or installed in a managed user bin directory. */
  async getStatus(): Promise<CliPathStatus> {
    if (!this.isSupported()) {
      return {
        supported: false,
        installed: false,
        commandPath: null,
        needsPathExport: false,
      }
    }

    const pathDirs = splitPathDirs(this.env.PATH)
    const pathDirSet = new Set(pathDirs)

    for (const dir of pathDirs) {
      const candidate = path.join(dir, "loreloom")
      if (await isExecutable(candidate)) {
        return {
          supported: true,
          installed: true,
          commandPath: candidate,
          needsPathExport: false,
        }
      }
    }

    for (const dir of this.candidateBinDirs) {
      const normalizedDir = path.resolve(dir)
      const candidate = path.join(normalizedDir, "loreloom")
      if (await isExecutable(candidate)) {
        return {
          supported: true,
          installed: true,
          commandPath: candidate,
          needsPathExport: !pathDirSet.has(normalizedDir),
        }
      }
    }

    const targetDir = path.resolve(await this.pickInstallBinDir())
    return {
      supported: true,
      installed: false,
      commandPath: path.join(targetDir, "loreloom"),
      needsPathExport: !pathDirSet.has(targetDir),
    }
  }

  /** Symlinks the packaged `loreloom` CLI shim into the first writable target bin directory. */
  async install(): Promise<CliPathStatus> {
    if (!this.isSupported()) {
      throw new Error("In-app PATH installation is only available for packaged macOS and Linux AppImage builds.")
    }

    const sourcePath = this.resolveSourceCommandPath()
    if (!sourcePath) {
      throw new Error("Could not locate the packaged Loreloom CLI launcher.")
    }
    try {
      await fsp.access(sourcePath, fsp.constants.R_OK)
    } catch {
      throw new Error(`Packaged Loreloom CLI launcher was not found at ${sourcePath}.`)
    }

    // Ensure the bundled macOS shim has execute bits even if copied without preserving permissions.
    try {
      await fsp.chmod(sourcePath, 0o755)
    } catch {
      // App bundles on read-only volumes may already be executable; ignore chmod permission errors.
    }

    const targetDir = path.resolve(await this.pickInstallBinDir())
    await fsp.mkdir(targetDir, { recursive: true })
    const linkPath = path.join(targetDir, "loreloom")

    try {
      const existingStat = await fsp.lstat(linkPath)
      if (!existingStat.isSymbolicLink()) {
        throw new Error(`Refusing to overwrite existing non-symlink file at ${linkPath}.`)
      }
      await fsp.unlink(linkPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error
      }
    }

    await fsp.symlink(sourcePath, linkPath)
    return this.getStatus()
  }
}
