import { useCallback, useEffect, useRef, useState } from "react"
import type { UpdateCheckResponse } from "@shared/api-contracts"
import type { UpdateSettings } from "@shared/domain-types"
import { useLoreloomApi } from "@/lib/api-context"

export interface UseUpdateCheckOptions {
  settings: UpdateSettings
  isLoadingSettings: boolean
  /** Host OS platform from Electron when available (so Windows + WSL resolves `win32`). */
  desktopPlatform?: string | null
  /** Current running app version fallback when constructing offline error responses. */
  currentVersion?: string | null
  /** Persists `updates.dismissedVersion` via SettingsController. */
  onDismissVersion: (version: string | null) => Promise<unknown>
}

export interface UpdateCheckController {
  updateInfo: UpdateCheckResponse | null
  isChecking: boolean
  hasAvailableUpdate: boolean
  isDismissed: boolean
  checkNow: (options?: { force?: boolean; includePrereleases?: boolean }) => Promise<UpdateCheckResponse | null>
  dismissCurrentUpdate: () => Promise<void>
  clearDismissedUpdate: () => Promise<void>
}

function detectBrowserPlatform(): string | undefined {
  if (typeof navigator === "undefined") {
    return undefined
  }
  const ua = navigator.userAgent ?? ""
  if (/windows/i.test(ua)) {
    return "win32"
  }
  if (/macintosh|mac os x/i.test(ua)) {
    return "darwin"
  }
  if (/linux/i.test(ua)) {
    return "linux"
  }
  return undefined
}

function resolveTargetPlatform(desktopPlatform?: string | null): string | undefined {
  const normalizedDesktop = desktopPlatform?.trim()
  if (normalizedDesktop) {
    return normalizedDesktop
  }
  return detectBrowserPlatform()
}

/**
 * Manages lightweight GitHub Releases update checks via LoreloomApiClient.
 * Runs at most one quiet background check on startup when enabled, re-checks cleanly
 * when `includePrereleases` changes after an initial check, and tracks skipped versions.
 */
export function useUpdateCheck({
  settings,
  isLoadingSettings,
  desktopPlatform,
  currentVersion,
  onDismissVersion,
}: UseUpdateCheckOptions): UpdateCheckController {
  const api = useLoreloomApi()
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResponse | null>(null)
  const [isChecking, setIsChecking] = useState(false)

  const hasRunStartupCheckRef = useRef(false)
  const hasCheckedOnceRef = useRef(false)
  const lastPrereleaseFlagRef = useRef<boolean | null>(null)
  const requestSeqRef = useRef(0)
  const abortControllerRef = useRef<AbortController | null>(null)
  const currentVersionRef = useRef(currentVersion ?? null)

  useEffect(() => {
    currentVersionRef.current = currentVersion ?? null
  }, [currentVersion])

  useEffect(
    () => () => {
      abortControllerRef.current?.abort()
    },
    []
  )

  // Auto-check once on startup after persisted settings finish loading.
  useEffect(() => {
    if (isLoadingSettings || hasRunStartupCheckRef.current) {
      return
    }
    hasRunStartupCheckRef.current = true
    if (!settings.checkOnStartup) {
      return
    }

    const targetPlatform = resolveTargetPlatform(desktopPlatform)
    abortControllerRef.current?.abort()
    const controller = new AbortController()
    abortControllerRef.current = controller
    const seq = ++requestSeqRef.current
    hasCheckedOnceRef.current = true
    lastPrereleaseFlagRef.current = settings.includePrereleases

    void api
      .checkForUpdates(
        {
          force: false,
          includePrereleases: settings.includePrereleases,
          ...(targetPlatform ? { platform: targetPlatform } : {}),
        },
        controller.signal
      )
      .then(response => {
        if (controller.signal.aborted || seq !== requestSeqRef.current) {
          return
        }
        setUpdateInfo(response)
      })
      .catch(() => {
        // Startup checks stay completely silent on transport failure.
      })
  }, [api, desktopPlatform, isLoadingSettings, settings.checkOnStartup, settings.includePrereleases])

  // Re-check cleanly when the pre-release preference changes after a check has already occurred.
  useEffect(() => {
    if (isLoadingSettings || !hasCheckedOnceRef.current) {
      return
    }
    if (lastPrereleaseFlagRef.current === settings.includePrereleases) {
      return
    }

    const targetPlatform = resolveTargetPlatform(desktopPlatform)
    abortControllerRef.current?.abort()
    const controller = new AbortController()
    abortControllerRef.current = controller
    const seq = ++requestSeqRef.current
    lastPrereleaseFlagRef.current = settings.includePrereleases

    void api
      .checkForUpdates(
        {
          force: false,
          includePrereleases: settings.includePrereleases,
          ...(targetPlatform ? { platform: targetPlatform } : {}),
        },
        controller.signal
      )
      .then(response => {
        if (controller.signal.aborted || seq !== requestSeqRef.current) {
          return
        }
        setUpdateInfo(response)
      })
      .catch(error => {
        if (controller.signal.aborted || seq !== requestSeqRef.current) {
          return
        }
        setUpdateInfo({
          status: "error",
          currentVersion: currentVersionRef.current ?? "0.1.0",
          latest: null,
          checkedAt: new Date().toISOString(),
          cached: false,
          error: error instanceof Error ? error.message : "Could not check for updates.",
        })
      })
  }, [api, desktopPlatform, isLoadingSettings, settings.includePrereleases])

  const checkNow = useCallback(
    async (options: { force?: boolean; includePrereleases?: boolean } = {}): Promise<UpdateCheckResponse | null> => {
      const effectiveIncludePrereleases = options.includePrereleases ?? settings.includePrereleases
      const targetPlatform = resolveTargetPlatform(desktopPlatform)

      abortControllerRef.current?.abort()
      const controller = new AbortController()
      abortControllerRef.current = controller
      const seq = ++requestSeqRef.current

      hasCheckedOnceRef.current = true
      lastPrereleaseFlagRef.current = effectiveIncludePrereleases
      setIsChecking(true)

      try {
        const response = await api.checkForUpdates(
          {
            force: options.force ?? true,
            includePrereleases: effectiveIncludePrereleases,
            ...(targetPlatform ? { platform: targetPlatform } : {}),
          },
          controller.signal
        )
        if (controller.signal.aborted || seq !== requestSeqRef.current) {
          return null
        }
        setUpdateInfo(response)
        return response
      } catch (error) {
        if (controller.signal.aborted || seq !== requestSeqRef.current) {
          return null
        }
        const fallback: UpdateCheckResponse = {
          status: "error",
          currentVersion: currentVersionRef.current ?? "0.1.0",
          latest: null,
          checkedAt: new Date().toISOString(),
          cached: false,
          error: error instanceof Error ? error.message : "Could not check for updates.",
        }
        setUpdateInfo(fallback)
        return fallback
      } finally {
        if (seq === requestSeqRef.current) {
          setIsChecking(false)
        }
      }
    },
    [api, desktopPlatform, settings.includePrereleases]
  )

  const dismissCurrentUpdate = useCallback(async (): Promise<void> => {
    const version = updateInfo?.latest?.version
    if (!version) {
      return
    }
    await onDismissVersion(version)
  }, [onDismissVersion, updateInfo?.latest?.version])

  const clearDismissedUpdate = useCallback(async (): Promise<void> => {
    await onDismissVersion(null)
  }, [onDismissVersion])

  const latestVersion = updateInfo?.latest?.version ?? null
  const isNewerAvailable = updateInfo?.status === "update-available" && latestVersion !== null
  const isDismissed = isNewerAvailable && settings.dismissedVersion === latestVersion
  const hasAvailableUpdate = isNewerAvailable && !isDismissed

  return {
    updateInfo,
    isChecking,
    hasAvailableUpdate,
    isDismissed,
    checkNow,
    dismissCurrentUpdate,
    clearDismissedUpdate,
  }
}
