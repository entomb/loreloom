import type { HealthResponse } from "@shared/api-contracts"
import type { BackendState, BackendTarget, DesktopBridge, DesktopOpenFileTarget } from "@shared/desktop-types"
import type { RecentWorkspace } from "@shared/domain-types"

declare global {
  interface Window {
    loreloomDesktop?: DesktopBridge
  }
}

/** Returns the preload-injected Electron desktop bridge when running inside Electron, or `null` in browser mode. */
export function getDesktopBridge(): DesktopBridge | null {
  if (typeof window === "undefined") {
    return null
  }
  const bridge = window.loreloomDesktop
  if (!bridge || bridge.isElectron !== true) {
    return null
  }
  return bridge
}

/** True when the UI is hosted inside the Electron desktop shell. */
export function isElectronDesktop(): boolean {
  return getDesktopBridge() !== null
}

/** Formats a Node `process.platform` identifier as a human-friendly OS label. */
export function formatPlatformName(platform: string): string {
  switch (platform) {
    case "win32": {
      return "Windows"
    }
    case "darwin": {
      return "macOS"
    }
    case "linux": {
      return "Linux"
    }
    default: {
      return platform
    }
  }
}

/** Formats a BackendTarget into a concise host label such as `Local (Windows)` or `WSL (Ubuntu)`. */
export function formatBackendTargetLabel(target: BackendTarget, platform: string): string {
  if (target.kind === "wsl") {
    return `WSL (${target.distro})`
  }
  return `Local (${formatPlatformName(platform)})`
}

/** Formats a subtle runtime host badge for browser mode when the server runs inside WSL. */
export function formatBrowserRuntimeHostLabel(health: HealthResponse | null): string | null {
  if (!health?.isWsl) {
    return null
  }
  return health.wslDistro ? `WSL · ${health.wslDistro}` : "WSL"
}

/** Formats the runtime host/platform summary shown in Settings → About. */
export function formatRuntimeHostLabel(
  isElectron: boolean,
  backendState: BackendState | null,
  health: HealthResponse | null
): string | null {
  if (isElectron && backendState) {
    return formatBackendTargetLabel(backendState.target, backendState.platform)
  }
  if (!health) {
    return null
  }
  if (health.isWsl) {
    return health.wslDistro ? `WSL (${health.wslDistro})` : "WSL"
  }
  return health.platform ? formatPlatformName(health.platform) : null
}

/** Returns true when two backend targets refer to the same runtime host. */
export function isSameBackendTarget(a: BackendTarget, b: BackendTarget): boolean {
  if (a.kind !== b.kind) {
    return false
  }
  if (a.kind === "wsl" && b.kind === "wsl") {
    return a.distro === b.distro
  }
  return true
}

/** Formats a descriptive tooltip for the active Electron backend state. */
export function formatBackendStateTooltip(state: BackendState): string {
  if (state.target.kind === "wsl") {
    return `Backend running in WSL (${state.target.distro}) · ${state.url}`
  }
  return `Backend running locally on ${formatPlatformName(state.platform)} · ${state.url}`
}

function normalizeComparablePath(rawPath: string): string {
  const slashes = rawPath.replace(/\\/g, "/").replace(/\/{2,}/g, "/")
  if (slashes.length > 1 && slashes.endsWith("/")) {
    return slashes.slice(0, -1)
  }
  return slashes
}

/**
 * Returns the workspace-relative POSIX path when `absoluteFilePath` resides inside `workspacePath`,
 * or `null` otherwise (handles both POSIX and Windows drive paths).
 */
export function resolveRelativePathInWorkspace(workspacePath: string, absoluteFilePath: string): string | null {
  const normWs = normalizeComparablePath(workspacePath)
  const normFile = normalizeComparablePath(absoluteFilePath)
  if (!normWs || !normFile) {
    return null
  }

  const isWindowsDrive = /^[a-z]:/i.test(normWs) && /^[a-z]:/i.test(normFile)
  const comparableWs = isWindowsDrive ? normWs.toLowerCase() : normWs
  const comparableFile = isWindowsDrive ? normFile.toLowerCase() : normFile
  const prefix = comparableWs === "/" ? "/" : `${comparableWs}/`

  if (!comparableFile.startsWith(prefix)) {
    return null
  }
  const relative = normFile.slice(prefix.length)
  return relative.length > 0 ? relative : null
}

/**
 * Chooses the best workspace + optional relative file path for an OS "Open With" or CLI target:
 * opens folders directly (`filePath: null`), and for Markdown files prefers the active workspace,
 * then the deepest matching recent workspace, then Electron's suggested root.
 */
export function resolveBestWorkspaceForOpenFile(
  target: DesktopOpenFileTarget,
  currentWorkspacePath: string | null,
  recents: readonly RecentWorkspace[]
): { workspacePath: string; filePath: string | null; needsWorkspaceSwitch: boolean } {
  if (target.relativeFilePath === null) {
    const needsWorkspaceSwitch =
      !currentWorkspacePath ||
      normalizeComparablePath(currentWorkspacePath) !== normalizeComparablePath(target.workspacePath)
    return {
      workspacePath: target.workspacePath,
      filePath: null,
      needsWorkspaceSwitch,
    }
  }

  if (currentWorkspacePath) {
    const inCurrent = resolveRelativePathInWorkspace(currentWorkspacePath, target.absoluteFilePath)
    if (inCurrent) {
      return { workspacePath: currentWorkspacePath, filePath: inCurrent, needsWorkspaceSwitch: false }
    }
  }

  let bestRecent: { workspacePath: string; filePath: string; depthLen: number } | null = null
  for (const recent of recents) {
    const inRecent = resolveRelativePathInWorkspace(recent.path, target.absoluteFilePath)
    if (inRecent) {
      const depthLen = normalizeComparablePath(recent.path).length
      if (!bestRecent || depthLen > bestRecent.depthLen) {
        bestRecent = { workspacePath: recent.path, filePath: inRecent, depthLen }
      }
    }
  }
  if (bestRecent) {
    return {
      workspacePath: bestRecent.workspacePath,
      filePath: bestRecent.filePath,
      needsWorkspaceSwitch: true,
    }
  }

  const needsWorkspaceSwitch =
    !currentWorkspacePath ||
    normalizeComparablePath(currentWorkspacePath) !== normalizeComparablePath(target.workspacePath)
  return {
    workspacePath: target.workspacePath,
    filePath: target.relativeFilePath,
    needsWorkspaceSwitch,
  }
}
