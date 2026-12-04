import type { MutableRefObject } from "react"
import { useCallback, useEffect, useRef, useState } from "react"
import type { UpdateCheckResponse } from "@shared/api-contracts"
import type { UpdateSettings } from "@shared/domain-types"
import type { LoreloomTransport } from "@/lib/api"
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

function abortStoredController(ref: MutableRefObject<AbortController | null>): void {
  ref.current?.abort()
}

function isStoredController(ref: MutableRefObject<AbortController | null>, controller: AbortController): boolean {
  return ref.current === controller
}

interface ExecuteUpdateCheckParams {
  api: LoreloomTransport
  desktopPlatform?: string | null
  force: boolean
  includePrereleases: boolean
  silentErrors: boolean
  activeAbortRef: MutableRefObject<AbortController | null>
  requestSeqRef: MutableRefObject<number>
  hasCheckedOnceRef: MutableRefObject<boolean>
  lastPrereleaseFlagRef: MutableRefObject<boolean | null>
  currentVersionRef: MutableRefObject<string | null>
  isMountedRef: MutableRefObject<boolean>
  onResult: (response: UpdateCheckResponse) => void
  onSettled: () => void
}

function executeUpdateCheck({
  api,
  desktopPlatform,
  force,
  includePrereleases,
  silentErrors,
  activeAbortRef,
  requestSeqRef,
  hasCheckedOnceRef,
  lastPrereleaseFlagRef,
  currentVersionRef,
  isMountedRef,
  onResult,
  onSettled,
}: ExecuteUpdateCheckParams): { controller: AbortController; promise: Promise<UpdateCheckResponse | null> } {
  const targetPlatform = resolveTargetPlatform(desktopPlatform)
  activeAbortRef.current?.abort()
  const controller = new AbortController()
  activeAbortRef.current = controller
  const seq = ++requestSeqRef.current

  hasCheckedOnceRef.current = true
  lastPrereleaseFlagRef.current = includePrereleases

  const promise = (async (): Promise<UpdateCheckResponse | null> => {
    try {
      const response = await api.checkForUpdates(
        {
          force,
          includePrereleases,
          ...(targetPlatform ? { platform: targetPlatform } : {}),
        },
        controller.signal
      )
      if (!isMountedRef.current || controller.signal.aborted || seq !== requestSeqRef.current) {
        return null
      }
      onResult(response)
      return response
    } catch (error) {
      if (!isMountedRef.current || controller.signal.aborted || seq !== requestSeqRef.current) {
        return null
      }
      if (silentErrors) {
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
      onResult(fallback)
      return fallback
    } finally {
      // Always clear isChecking when the latest sequenced request settles so superseding checks never wedge it.
      if (isMountedRef.current && seq === requestSeqRef.current) {
        onSettled()
      }
    }
  })()

  return { controller, promise }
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
  const isMountedRef = useRef(true)

  useEffect(() => {
    currentVersionRef.current = currentVersion ?? null
  }, [currentVersion])

  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
      requestSeqRef.current += 1
      abortStoredController(abortControllerRef)
    }
  }, [])

  const handleCheckSettled = useCallback((): void => {
    setIsChecking(false)
  }, [])

  // Auto-check once on startup after persisted settings finish loading.
  useEffect(() => {
    if (isLoadingSettings || hasRunStartupCheckRef.current) {
      return
    }
    hasRunStartupCheckRef.current = true
    if (!settings.checkOnStartup) {
      return
    }

    let settled = false
    const { controller, promise } = executeUpdateCheck({
      api,
      desktopPlatform,
      force: false,
      includePrereleases: settings.includePrereleases,
      silentErrors: true,
      activeAbortRef: abortControllerRef,
      requestSeqRef,
      hasCheckedOnceRef,
      lastPrereleaseFlagRef,
      currentVersionRef,
      isMountedRef,
      onResult: setUpdateInfo,
      onSettled: handleCheckSettled,
    })
    void promise.finally(() => {
      settled = true
    })

    return () => {
      // Reset startup guard if StrictMode or an early unmount aborted the startup check before completion.
      if (!settled && isStoredController(abortControllerRef, controller)) {
        controller.abort()
        hasRunStartupCheckRef.current = false
        hasCheckedOnceRef.current = false
        lastPrereleaseFlagRef.current = null
      }
    }
  }, [
    api,
    desktopPlatform,
    handleCheckSettled,
    isLoadingSettings,
    settings.checkOnStartup,
    settings.includePrereleases,
  ])

  // Re-check cleanly when the pre-release preference changes after a check has already occurred.
  useEffect(() => {
    if (isLoadingSettings || !hasCheckedOnceRef.current) {
      return
    }
    if (lastPrereleaseFlagRef.current === settings.includePrereleases) {
      return
    }

    const { controller } = executeUpdateCheck({
      api,
      desktopPlatform,
      force: false,
      includePrereleases: settings.includePrereleases,
      silentErrors: false,
      activeAbortRef: abortControllerRef,
      requestSeqRef,
      hasCheckedOnceRef,
      lastPrereleaseFlagRef,
      currentVersionRef,
      isMountedRef,
      onResult: setUpdateInfo,
      onSettled: handleCheckSettled,
    })

    return () => {
      if (isStoredController(abortControllerRef, controller)) {
        controller.abort()
      }
    }
  }, [api, desktopPlatform, handleCheckSettled, isLoadingSettings, settings.includePrereleases])

  const checkNow = useCallback(
    async (options: { force?: boolean; includePrereleases?: boolean } = {}): Promise<UpdateCheckResponse | null> => {
      const effectiveIncludePrereleases = options.includePrereleases ?? settings.includePrereleases
      setIsChecking(true)
      const { promise } = executeUpdateCheck({
        api,
        desktopPlatform,
        force: options.force ?? true,
        includePrereleases: effectiveIncludePrereleases,
        silentErrors: false,
        activeAbortRef: abortControllerRef,
        requestSeqRef,
        hasCheckedOnceRef,
        lastPrereleaseFlagRef,
        currentVersionRef,
        isMountedRef,
        onResult: setUpdateInfo,
        onSettled: handleCheckSettled,
      })
      return promise
    },
    [api, desktopPlatform, handleCheckSettled, settings.includePrereleases]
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
