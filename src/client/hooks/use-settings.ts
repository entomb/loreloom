import { useCallback, useEffect, useRef, useState } from "react"
import type {
  ResetSettingsRequest,
  SettingsResponse,
  SettingsScope,
  SseSettingsUpdatedPayload,
} from "@shared/api-contracts"
import type { StudioSettings, StudioSettingsPatch, ThemeId } from "@shared/domain-types"
import { loreloomApi } from "@/lib/api"
import type { ThemeAppearanceMode } from "@/lib/themes"
import {
  applyStudioSettingsToDocument,
  DEFAULT_STUDIO_SETTINGS,
  getThemeDefinition,
  isThemeId,
  LEGACY_THEME_STORAGE_KEY,
  SETTINGS_CACHE_STORAGE_KEY,
} from "@/lib/themes"

function mergeClientSettings(base: StudioSettings, patch: StudioSettingsPatch): StudioSettings {
  return {
    theme: patch.theme ?? base.theme,
    editor: {
      ...base.editor,
      ...patch.editor,
    },
    agent: {
      ...base.agent,
      ...patch.agent,
      defaultModel:
        patch.agent?.defaultModel !== undefined
          ? patch.agent.defaultModel
            ? { ...patch.agent.defaultModel }
            : null
          : base.agent.defaultModel,
      pinnedModels:
        patch.agent?.pinnedModels !== undefined && Array.isArray(patch.agent.pinnedModels)
          ? patch.agent.pinnedModels.map(item => ({ ...item }))
          : base.agent.pinnedModels,
      recentModels:
        patch.agent?.recentModels !== undefined && Array.isArray(patch.agent.recentModels)
          ? patch.agent.recentModels.map(item => ({ ...item }))
          : base.agent.recentModels,
      disabledProviders:
        patch.agent?.disabledProviders !== undefined && Array.isArray(patch.agent.disabledProviders)
          ? patch.agent.disabledProviders
              .filter((item): item is string => typeof item === "string")
              .map(item => item.trim().toLowerCase())
              .filter(Boolean)
          : base.agent.disabledProviders,
      enabledSkillIds:
        patch.agent?.enabledSkillIds !== undefined && Array.isArray(patch.agent.enabledSkillIds)
          ? [
              ...new Set(
                patch.agent.enabledSkillIds
                  .filter((item): item is string => typeof item === "string")
                  .map(item => item.trim())
                  .filter(Boolean)
              ),
            ]
          : base.agent.enabledSkillIds,
    },
    updates: {
      checkOnStartup:
        typeof patch.updates?.checkOnStartup === "boolean" ? patch.updates.checkOnStartup : base.updates.checkOnStartup,
      includePrereleases:
        typeof patch.updates?.includePrereleases === "boolean"
          ? patch.updates.includePrereleases
          : base.updates.includePrereleases,
      dismissedVersion:
        patch.updates?.dismissedVersion !== undefined
          ? typeof patch.updates.dismissedVersion === "string" && patch.updates.dismissedVersion.trim().length > 0
            ? patch.updates.dismissedVersion.trim().replace(/^v/i, "")
            : null
          : base.updates.dismissedVersion,
    },
  }
}

function readCachedSettings(): StudioSettings {
  try {
    const raw = window.localStorage.getItem(SETTINGS_CACHE_STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<StudioSettings>
      const theme: ThemeId = isThemeId(parsed.theme) ? parsed.theme : DEFAULT_STUDIO_SETTINGS.theme
      return mergeClientSettings(DEFAULT_STUDIO_SETTINGS, {
        theme,
        editor: parsed.editor,
        agent: parsed.agent,
        updates: parsed.updates,
      })
    }

    const legacy = window.localStorage.getItem(LEGACY_THEME_STORAGE_KEY)
    if (legacy === "light") {
      return { ...DEFAULT_STUDIO_SETTINGS, theme: "warm-paper" }
    }
    if (isThemeId(legacy)) {
      return { ...DEFAULT_STUDIO_SETTINGS, theme: legacy }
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

    void loreloomApi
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
  }, [applyServerResponse, isWorkspaceLoading, workspaceKey])

  const isLoading = isWorkspaceLoading || loadedWorkspaceKey !== workspaceKey

  const updateSettings = useCallback(
    async (patch: StudioSettingsPatch, scope?: SettingsScope): Promise<SettingsResponse | null> => {
      const seq = ++mutationSeqRef.current
      const previous = settingsRef.current
      const optimistic = mergeClientSettings(previous, patch)

      settingsRef.current = optimistic
      setSettings(optimistic)
      setIsSaving(true)
      setError(null)

      try {
        const response = await loreloomApi.updateSettings({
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
    [applyServerResponse]
  )

  const resetSettings = useCallback(
    async (scope: ResetSettingsRequest["scope"] = "all"): Promise<SettingsResponse | null> => {
      const seq = ++mutationSeqRef.current
      setIsSaving(true)
      setError(null)
      try {
        const response = await loreloomApi.resetSettings(scope)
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
    [applyServerResponse]
  )

  const setTheme = useCallback(
    async (themeId: ThemeId): Promise<void> => {
      await updateSettings({ theme: themeId })
    },
    [updateSettings]
  )

  const toggleThemeMode = useCallback(async (): Promise<void> => {
    const currentDef = getThemeDefinition(settingsRef.current.theme)
    const nextTheme: ThemeId = currentDef.mode === "dark" ? "loreloom-light" : "nord"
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
    setTheme,
    toggleThemeMode,
    clearError,
    handleSettingsUpdated,
  }
}
