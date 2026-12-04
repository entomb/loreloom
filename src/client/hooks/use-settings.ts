import type { MutableRefObject } from "react"
import { useCallback, useEffect, useRef, useState } from "react"
import type {
  ResetSettingsRequest,
  SettingsResponse,
  SettingsScope,
  SseSettingsUpdatedPayload,
} from "@shared/api-contracts"
import type { StudioSettings, StudioSettingsPatch, ThemeId, UiScale } from "@shared/domain-types"
import {
  DEFAULT_LIGHT_THEME_ID,
  DEFAULT_STUDIO_SETTINGS,
  DEFAULT_THEME_ID,
  DEFAULT_UI_SCALE,
  LEGACY_THEME_STORAGE_KEY,
  mergeStudioSettings,
  normalizeUiScale,
  parseSettingsPatch,
  resolveLegacyThemeId,
  SETTINGS_CACHE_STORAGE_KEY,
  stepUiScale,
} from "@shared/settings-schema"
import type { LoreloomTransport } from "@/lib/api"
import { useLoreloomApi, useSseReconnect } from "@/lib/api-context"
import type { ThemeAppearanceMode } from "@/lib/themes"
import { applyStudioSettingsToDocument, getThemeDefinition } from "@/lib/themes"

function readCachedSettings(): StudioSettings {
  try {
    const raw = window.localStorage.getItem(SETTINGS_CACHE_STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as unknown
      return mergeStudioSettings(
        DEFAULT_STUDIO_SETTINGS,
        parseSettingsPatch(parsed, { strict: false, scope: "global" })
      )
    }

    const legacy = window.localStorage.getItem(LEGACY_THEME_STORAGE_KEY)
    const resolvedLegacy = resolveLegacyThemeId(legacy)
    if (resolvedLegacy) {
      return mergeStudioSettings(DEFAULT_STUDIO_SETTINGS, { theme: resolvedLegacy })
    }
  } catch {
    // Fall back to factory defaults when localStorage is restricted.
  }
  return DEFAULT_STUDIO_SETTINGS
}

function writeCachedSettings(settings: StudioSettings): void {
  try {
    window.localStorage.setItem(SETTINGS_CACHE_STORAGE_KEY, JSON.stringify(settings))
    window.localStorage.setItem(LEGACY_THEME_STORAGE_KEY, getThemeDefinition(settings.theme).mode)
  } catch {
    // Ignore storage quota or private-browsing errors.
  }
}

function resolveWorkspaceKeyFromSettingsPath(workspaceSettingsPath: string | null): string | null {
  if (!workspaceSettingsPath) {
    return null
  }
  const stripped = workspaceSettingsPath.replace(/[/\\]\.loreloom[/\\]settings\.json$/, "")
  return stripped.length > 0 && stripped !== workspaceSettingsPath ? stripped : null
}

function abortControllerRef(ref: MutableRefObject<AbortController | null>): void {
  ref.current?.abort()
}

type SseSettingsUpdatedPayloadWithOptionalMeta = SseSettingsUpdatedPayload & {
  hasWorkspaceOverrides?: boolean
  workspaceSettingsPath?: string | null
}

interface ExecuteSettingsFetchParams {
  api: LoreloomTransport
  targetWorkspaceKey?: string
  silentErrors?: boolean
  fetchAbortRef: MutableRefObject<AbortController | null>
  mutationSeqRef: MutableRefObject<number>
  inFlightMutationCountRef: MutableRefObject<number>
  isMountedRef: MutableRefObject<boolean>
  onResponse: (response: SettingsResponse, applyDisplay: boolean, targetWorkspaceKey?: string) => void
  onError: (message: string, targetWorkspaceKey?: string, silentErrors?: boolean) => void
}

function executeSettingsFetch({
  api,
  targetWorkspaceKey,
  silentErrors = false,
  fetchAbortRef,
  mutationSeqRef,
  inFlightMutationCountRef,
  isMountedRef,
  onResponse,
  onError,
}: ExecuteSettingsFetchParams): { controller: AbortController; promise: Promise<void> } {
  fetchAbortRef.current?.abort()
  const controller = new AbortController()
  fetchAbortRef.current = controller
  const requestSeq = mutationSeqRef.current

  const promise = (async () => {
    try {
      const response = await api.getSettings(controller.signal)
      if (!isMountedRef.current || controller.signal.aborted) {
        return
      }
      const canApplyDisplay = requestSeq === mutationSeqRef.current && inFlightMutationCountRef.current === 0
      onResponse(response, canApplyDisplay, targetWorkspaceKey)
    } catch (loadError) {
      if (!isMountedRef.current || controller.signal.aborted) {
        return
      }
      onError(
        loadError instanceof Error ? loadError.message : "Failed to load studio settings",
        targetWorkspaceKey,
        silentErrors
      )
    }
  })()

  return { controller, promise }
}

export interface UseSettingsOptions {
  /** Active workspace path so workspace-level `.loreloom/settings.json` overrides reload cleanly on switch. */
  workspacePath?: string | null
  /** Defers the initial fetch while workspace bootstrap/switching is in flight to prevent duplicate boot calls. */
  isWorkspaceLoading?: boolean
}

export interface SettingsController {
  settings: StudioSettings
  themeMode: ThemeAppearanceMode
  isLoading: boolean
  isSaving: boolean
  error: string | null
  globalSettingsPath: string | null
  workspaceSettingsPath: string | null
  hasWorkspaceOverrides: boolean
  updateSettings: (patch: StudioSettingsPatch, scope?: SettingsScope) => Promise<SettingsResponse | null>
  resetSettings: (scope?: ResetSettingsRequest["scope"]) => Promise<SettingsResponse | null>
  refreshSettings: () => Promise<void>
  setTheme: (themeId: ThemeId) => Promise<void>
  toggleThemeMode: () => Promise<void>
  setUiScale: (scale: UiScale) => Promise<void>
  zoomIn: () => Promise<void>
  zoomOut: () => Promise<void>
  resetZoom: () => Promise<void>
  clearError: () => void
  handleSettingsUpdated: (payload: SseSettingsUpdatedPayload) => void
}

/**
 * Manages persisted StudioSettings synced via LoreloomApiClient with an instant localStorage
 * boot cache, optimistic DOM/CSS application, sequential write ordering, and live SSE `settings:updated` synchronization.
 */
export function useSettings(options: UseSettingsOptions = {}): SettingsController {
  const api = useLoreloomApi()
  const workspaceKey = options.workspacePath ?? "__global__"
  const isWorkspaceLoading = options.isWorkspaceLoading ?? false
  const [settings, setSettings] = useState<StudioSettings>(() => readCachedSettings())
  const [loadedWorkspaceKey, setLoadedWorkspaceKey] = useState<string | null>(null)
  const [isSaving, setIsSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [globalSettingsPath, setGlobalSettingsPath] = useState<string | null>(null)
  const [workspaceSettingsPath, setWorkspaceSettingsPath] = useState<string | null>(null)
  const [hasWorkspaceOverrides, setHasWorkspaceOverrides] = useState(false)

  const settingsRef = useRef(settings)
  // Last server-confirmed snapshot used as the rollback floor when overlapping optimistic writes fail.
  const confirmedSettingsRef = useRef(settings)
  const mutationSeqRef = useRef(0)
  const inFlightMutationCountRef = useRef(0)
  const mutationQueueRef = useRef<Promise<void>>(Promise.resolve())
  const deferredSsePayloadRef = useRef<SseSettingsUpdatedPayload | null>(null)
  const fetchAbortRef = useRef<AbortController | null>(null)
  const lastFetchedWorkspaceKeyRef = useRef<string | null>(null)
  const isMountedRef = useRef(true)

  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
      abortControllerRef(fetchAbortRef)
    }
  }, [])

  useEffect(() => {
    settingsRef.current = settings
    applyStudioSettingsToDocument(settings)
    writeCachedSettings(settings)
  }, [settings])

  const applyServerResponse = useCallback((response: SettingsResponse, applyDisplay = true): void => {
    confirmedSettingsRef.current = response.settings
    setGlobalSettingsPath(response.globalSettingsPath)
    setWorkspaceSettingsPath(response.workspaceSettingsPath)
    setHasWorkspaceOverrides(response.hasWorkspaceOverrides)
    if (applyDisplay) {
      settingsRef.current = response.settings
      setSettings(response.settings)
      setError(null)
    }
  }, [])

  const handleFetchResponse = useCallback(
    (response: SettingsResponse, canApplyDisplay: boolean, targetWorkspaceKey?: string): void => {
      if (canApplyDisplay) {
        applyServerResponse(response, true)
      } else {
        // Keep metadata synced even if a newer local optimistic edit is currently in flight.
        setGlobalSettingsPath(response.globalSettingsPath)
        setWorkspaceSettingsPath(response.workspaceSettingsPath)
        setHasWorkspaceOverrides(response.hasWorkspaceOverrides)
      }
      if (targetWorkspaceKey !== undefined) {
        const resolvedKey = resolveWorkspaceKeyFromSettingsPath(response.workspaceSettingsPath) ?? targetWorkspaceKey
        lastFetchedWorkspaceKeyRef.current = resolvedKey
        setLoadedWorkspaceKey(resolvedKey)
      }
    },
    [applyServerResponse]
  )

  const handleFetchError = useCallback((message: string, targetWorkspaceKey?: string, silentErrors?: boolean): void => {
    if (!silentErrors) {
      setError(message)
    }
    if (targetWorkspaceKey !== undefined) {
      setLoadedWorkspaceKey(targetWorkspaceKey)
    }
  }, [])

  // Fetch authoritative merged settings once on boot (after workspace hydration) and whenever the workspace changes.
  useEffect(() => {
    if (isWorkspaceLoading) {
      return
    }
    if (lastFetchedWorkspaceKeyRef.current === workspaceKey) {
      return
    }
    const { controller } = executeSettingsFetch({
      api,
      targetWorkspaceKey: workspaceKey,
      fetchAbortRef,
      mutationSeqRef,
      inFlightMutationCountRef,
      isMountedRef,
      onResponse: handleFetchResponse,
      onError: handleFetchError,
    })
    return () => {
      controller.abort()
    }
  }, [api, handleFetchError, handleFetchResponse, isWorkspaceLoading, workspaceKey])

  const isLoading = isWorkspaceLoading || loadedWorkspaceKey !== workspaceKey

  const refreshSettings = useCallback(async (): Promise<void> => {
    await executeSettingsFetch({
      api,
      fetchAbortRef,
      mutationSeqRef,
      inFlightMutationCountRef,
      isMountedRef,
      onResponse: handleFetchResponse,
      onError: handleFetchError,
    }).promise
  }, [api, handleFetchError, handleFetchResponse])

  const handleSseReconnect = useCallback((): void => {
    if (inFlightMutationCountRef.current === 0) {
      void executeSettingsFetch({
        api,
        silentErrors: true,
        fetchAbortRef,
        mutationSeqRef,
        inFlightMutationCountRef,
        isMountedRef,
        onResponse: handleFetchResponse,
        onError: handleFetchError,
      }).promise
    }
  }, [api, handleFetchError, handleFetchResponse])

  useSseReconnect(handleSseReconnect)

  const applySsePayload = useCallback(
    (payload: SseSettingsUpdatedPayload): void => {
      mutationSeqRef.current += 1
      confirmedSettingsRef.current = payload.settings
      settingsRef.current = payload.settings
      setSettings(payload.settings)

      const withMeta = payload as SseSettingsUpdatedPayloadWithOptionalMeta
      let hasInlineMeta = false
      if (typeof withMeta.hasWorkspaceOverrides === "boolean") {
        setHasWorkspaceOverrides(withMeta.hasWorkspaceOverrides)
        hasInlineMeta = true
      }
      if (withMeta.workspaceSettingsPath !== undefined) {
        setWorkspaceSettingsPath(withMeta.workspaceSettingsPath)
        hasInlineMeta = true
      }
      // Refetch metadata when workspace overrides may have changed and SSE frame omitted override flags.
      if (!hasInlineMeta && (payload.scope === "workspace" || payload.scope === "all")) {
        void executeSettingsFetch({
          api,
          silentErrors: true,
          fetchAbortRef,
          mutationSeqRef,
          inFlightMutationCountRef,
          isMountedRef,
          onResponse: handleFetchResponse,
          onError: handleFetchError,
        }).promise
      }
    },
    [api, handleFetchError, handleFetchResponse]
  )

  const enqueueMutation = useCallback(async <T>(task: () => Promise<T>): Promise<T> => {
    const previousTail = mutationQueueRef.current
    let releaseTail: () => void = () => {}
    const nextTail = new Promise<void>(resolve => {
      releaseTail = resolve
    })
    mutationQueueRef.current = previousTail.then(() => nextTail)

    await previousTail
    try {
      return await task()
    } finally {
      releaseTail()
    }
  }, [])

  const updateSettings = useCallback(
    async (patch: StudioSettingsPatch, scope?: SettingsScope): Promise<SettingsResponse | null> => {
      const seq = ++mutationSeqRef.current
      inFlightMutationCountRef.current += 1
      const sanitizedPatch = parseSettingsPatch(patch, { strict: false, scope: scope ?? "global" })
      const optimistic = mergeStudioSettings(settingsRef.current, sanitizedPatch)

      settingsRef.current = optimistic
      setSettings(optimistic)
      setIsSaving(true)
      setError(null)

      const result = await enqueueMutation(async () => {
        try {
          const response = await api.updateSettings({
            ...patch,
            ...(scope ? { scope } : {}),
          })
          if (!isMountedRef.current) {
            return response
          }
          const isLatest = seq === mutationSeqRef.current
          // Always advance confirmed server snapshot; only overwrite optimistic display when this is the latest mutation.
          applyServerResponse(response, isLatest)
          if (isLatest) {
            deferredSsePayloadRef.current = null
          }
          return response
        } catch (saveError) {
          if (isMountedRef.current && seq === mutationSeqRef.current) {
            // Roll back to the last server-confirmed snapshot rather than an unpersisted earlier optimistic edit.
            const rollbackTarget = confirmedSettingsRef.current
            settingsRef.current = rollbackTarget
            setSettings(rollbackTarget)
            setError(saveError instanceof Error ? saveError.message : "Failed to save studio settings")
          }
          return null
        } finally {
          inFlightMutationCountRef.current = Math.max(0, inFlightMutationCountRef.current - 1)
          if (isMountedRef.current && inFlightMutationCountRef.current === 0) {
            setIsSaving(false)
          }
        }
      })

      if (isMountedRef.current && inFlightMutationCountRef.current === 0 && deferredSsePayloadRef.current !== null) {
        deferredSsePayloadRef.current = null
        // Reconcile authoritatively with server if SSE frames arrived while a failed mutation was in flight.
        void executeSettingsFetch({
          api,
          silentErrors: true,
          fetchAbortRef,
          mutationSeqRef,
          inFlightMutationCountRef,
          isMountedRef,
          onResponse: handleFetchResponse,
          onError: handleFetchError,
        }).promise
      }

      return result
    },
    [api, applyServerResponse, enqueueMutation, handleFetchError, handleFetchResponse]
  )

  const resetSettings = useCallback(
    async (scope: ResetSettingsRequest["scope"] = "all"): Promise<SettingsResponse | null> => {
      const seq = ++mutationSeqRef.current
      inFlightMutationCountRef.current += 1
      setIsSaving(true)
      setError(null)

      const result = await enqueueMutation(async () => {
        try {
          const response = await api.resetSettings(scope)
          if (!isMountedRef.current) {
            return response
          }
          const isLatest = seq === mutationSeqRef.current
          applyServerResponse(response, isLatest)
          if (isLatest) {
            deferredSsePayloadRef.current = null
          }
          return response
        } catch (resetError) {
          if (isMountedRef.current && seq === mutationSeqRef.current) {
            const rollbackTarget = confirmedSettingsRef.current
            settingsRef.current = rollbackTarget
            setSettings(rollbackTarget)
            setError(resetError instanceof Error ? resetError.message : "Failed to reset studio settings")
          }
          return null
        } finally {
          inFlightMutationCountRef.current = Math.max(0, inFlightMutationCountRef.current - 1)
          if (isMountedRef.current && inFlightMutationCountRef.current === 0) {
            setIsSaving(false)
          }
        }
      })

      if (isMountedRef.current && inFlightMutationCountRef.current === 0 && deferredSsePayloadRef.current !== null) {
        deferredSsePayloadRef.current = null
        void executeSettingsFetch({
          api,
          silentErrors: true,
          fetchAbortRef,
          mutationSeqRef,
          inFlightMutationCountRef,
          isMountedRef,
          onResponse: handleFetchResponse,
          onError: handleFetchError,
        }).promise
      }

      return result
    },
    [api, applyServerResponse, enqueueMutation, handleFetchError, handleFetchResponse]
  )

  const setTheme = useCallback(
    async (themeId: ThemeId): Promise<void> => {
      await updateSettings({ theme: themeId })
    },
    [updateSettings]
  )

  const toggleThemeMode = useCallback(async (): Promise<void> => {
    const currentDef = getThemeDefinition(settingsRef.current.theme)
    const nextTheme: ThemeId = currentDef.mode === "dark" ? DEFAULT_LIGHT_THEME_ID : DEFAULT_THEME_ID
    await updateSettings({ theme: nextTheme })
  }, [updateSettings])

  const setUiScale = useCallback(
    async (scale: UiScale): Promise<void> => {
      const normalized = normalizeUiScale(scale)
      if (normalized === settingsRef.current.editor.uiScale) {
        return
      }
      await updateSettings({ editor: { uiScale: normalized } })
    },
    [updateSettings]
  )

  const zoomIn = useCallback(async (): Promise<void> => {
    const next = stepUiScale(settingsRef.current.editor.uiScale, 1)
    if (next === settingsRef.current.editor.uiScale) {
      return
    }
    await updateSettings({ editor: { uiScale: next } })
  }, [updateSettings])

  const zoomOut = useCallback(async (): Promise<void> => {
    const next = stepUiScale(settingsRef.current.editor.uiScale, -1)
    if (next === settingsRef.current.editor.uiScale) {
      return
    }
    await updateSettings({ editor: { uiScale: next } })
  }, [updateSettings])

  const resetZoom = useCallback(async (): Promise<void> => {
    if (settingsRef.current.editor.uiScale === DEFAULT_UI_SCALE) {
      return
    }
    await updateSettings({ editor: { uiScale: DEFAULT_UI_SCALE } })
  }, [updateSettings])

  const clearError = useCallback((): void => {
    setError(null)
  }, [])

  const handleSettingsUpdated = useCallback(
    (payload: SseSettingsUpdatedPayload): void => {
      if (inFlightMutationCountRef.current > 0) {
        // Defer SSE overwrites while local mutations are in flight so optimistic edits are never clobbered.
        deferredSsePayloadRef.current = payload
        return
      }
      applySsePayload(payload)
    },
    [applySsePayload]
  )

  const themeMode = getThemeDefinition(settings.theme).mode

  return {
    settings,
    themeMode,
    isLoading,
    isSaving,
    error,
    globalSettingsPath,
    workspaceSettingsPath,
    hasWorkspaceOverrides,
    updateSettings,
    resetSettings,
    refreshSettings,
    setTheme,
    toggleThemeMode,
    setUiScale,
    zoomIn,
    zoomOut,
    resetZoom,
    clearError,
    handleSettingsUpdated,
  }
}
