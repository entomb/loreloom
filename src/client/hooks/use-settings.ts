import { useCallback, useEffect, useRef, useState } from "react"
import type {
  ResetSettingsRequest,
  SettingsResponse,
  SettingsScope,
  SseSettingsUpdatedPayload,
} from "@shared/api-contracts"
import type { StudioSettings, StudioSettingsPatch, ThemeId } from "@shared/domain-types"
import {
  DEFAULT_LIGHT_THEME_ID,
  DEFAULT_STUDIO_SETTINGS,
  DEFAULT_THEME_ID,
  LEGACY_THEME_STORAGE_KEY,
  mergeStudioSettings,
  parseSettingsPatch,
  resolveLegacyThemeId,
  SETTINGS_CACHE_STORAGE_KEY,
} from "@shared/settings-schema"
import { useLoreloomApi } from "@/lib/api-context"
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
  clearError: () => void
  handleSettingsUpdated: (payload: SseSettingsUpdatedPayload) => void
}

/**
 * Manages persisted StudioSettings synced via LoreloomApiClient with an instant localStorage
 * boot cache, optimistic DOM/CSS application, and live SSE `settings:updated` synchronization.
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
  const mutationSeqRef = useRef(0)
  const lastFetchedWorkspaceKeyRef = useRef<string | null>(null)

  useEffect(() => {
    settingsRef.current = settings
    applyStudioSettingsToDocument(settings)
    writeCachedSettings(settings)
  }, [settings])

  const applyServerResponse = useCallback((response: SettingsResponse): void => {
    settingsRef.current = response.settings
    setSettings(response.settings)
    setGlobalSettingsPath(response.globalSettingsPath)
    setWorkspaceSettingsPath(response.workspaceSettingsPath)
    setHasWorkspaceOverrides(response.hasWorkspaceOverrides)
    setError(null)
  }, [])

  // Fetch authoritative merged settings once on boot (after workspace hydration) and whenever the workspace changes.
  useEffect(() => {
    if (isWorkspaceLoading) {
      return
    }
    if (lastFetchedWorkspaceKeyRef.current === workspaceKey) {
      return
    }

    const controller = new AbortController()
    const requestSeq = mutationSeqRef.current
    const targetWorkspaceKey = workspaceKey

    void api
      .getSettings(controller.signal)
      .then(response => {
        if (controller.signal.aborted) {
          return
        }
        if (requestSeq === mutationSeqRef.current) {
          applyServerResponse(response)
        }
        const resolvedKey = resolveWorkspaceKeyFromSettingsPath(response.workspaceSettingsPath) ?? targetWorkspaceKey
        lastFetchedWorkspaceKeyRef.current = resolvedKey
        setLoadedWorkspaceKey(resolvedKey)
      })
      .catch(loadError => {
        if (controller.signal.aborted) {
          return
        }
        setError(loadError instanceof Error ? loadError.message : "Failed to load studio settings")
        setLoadedWorkspaceKey(targetWorkspaceKey)
      })

    return () => {
      controller.abort()
    }
  }, [api, applyServerResponse, isWorkspaceLoading, workspaceKey])

  const isLoading = isWorkspaceLoading || loadedWorkspaceKey !== workspaceKey

  const refreshSettings = useCallback(async (): Promise<void> => {
    const requestSeq = mutationSeqRef.current
    try {
      const response = await api.getSettings()
      if (requestSeq === mutationSeqRef.current) {
        applyServerResponse(response)
      }
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "Failed to load studio settings")
    }
  }, [api, applyServerResponse])

  const updateSettings = useCallback(
    async (patch: StudioSettingsPatch, scope?: SettingsScope): Promise<SettingsResponse | null> => {
      const seq = ++mutationSeqRef.current
      const previous = settingsRef.current
      const sanitizedPatch = parseSettingsPatch(patch, { strict: false, scope: scope ?? "global" })
      const optimistic = mergeStudioSettings(previous, sanitizedPatch)

      settingsRef.current = optimistic
      setSettings(optimistic)
      setIsSaving(true)
      setError(null)

      try {
        const response = await api.updateSettings({
          ...patch,
          ...(scope ? { scope } : {}),
        })
        if (seq === mutationSeqRef.current) {
          applyServerResponse(response)
        }
        return response
      } catch (saveError) {
        if (seq === mutationSeqRef.current) {
          settingsRef.current = previous
          setSettings(previous)
          setError(saveError instanceof Error ? saveError.message : "Failed to save studio settings")
        }
        return null
      } finally {
        if (seq === mutationSeqRef.current) {
          setIsSaving(false)
        }
      }
    },
    [api, applyServerResponse]
  )

  const resetSettings = useCallback(
    async (scope: ResetSettingsRequest["scope"] = "all"): Promise<SettingsResponse | null> => {
      const seq = ++mutationSeqRef.current
      setIsSaving(true)
      setError(null)
      try {
        const response = await api.resetSettings(scope)
        if (seq === mutationSeqRef.current) {
          applyServerResponse(response)
        }
        return response
      } catch (resetError) {
        if (seq === mutationSeqRef.current) {
          setError(resetError instanceof Error ? resetError.message : "Failed to reset studio settings")
        }
        return null
      } finally {
        if (seq === mutationSeqRef.current) {
          setIsSaving(false)
        }
      }
    },
    [api, applyServerResponse]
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

  const clearError = useCallback((): void => {
    setError(null)
  }, [])

  const handleSettingsUpdated = useCallback((payload: SseSettingsUpdatedPayload): void => {
    settingsRef.current = payload.settings
    setSettings(payload.settings)
  }, [])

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
    clearError,
    handleSettingsUpdated,
  }
}
