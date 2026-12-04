import { createContext, useCallback, useContext, useMemo } from "react"
import type { ReactNode } from "react"
import type { HealthResponse } from "@shared/api-contracts"
import { useWorkspaceContext } from "@/context/workspace-context"
import type { DesktopBackendController } from "@/hooks/use-desktop-backend"
import { useDesktopBackend } from "@/hooks/use-desktop-backend"
import type { ConnectionState } from "@/hooks/use-server-status"
import { useServerStatus } from "@/hooks/use-server-status"
import type { SettingsController } from "@/hooks/use-settings"
import { useSettings } from "@/hooks/use-settings"
import type { SkillsController } from "@/hooks/use-skills"
import { useSkills } from "@/hooks/use-skills"
import type { UpdateCheckController } from "@/hooks/use-update-check"
import { useUpdateCheck } from "@/hooks/use-update-check"
import { useSseEvent, useSseReconnect } from "@/lib/api-context"
import { getDesktopBridge } from "@/lib/desktop-bridge"

export interface StudioSettingsContextValue {
  settingsController: SettingsController
  skillsController: SkillsController
  updateController: UpdateCheckController
  desktopBackend: DesktopBackendController
  connection: ConnectionState
  health: HealthResponse | null
}

/** Context providing infrequently-changing studio settings, skills, update checks, desktop IPC, and server health. */
export const StudioSettingsContext = createContext<StudioSettingsContextValue | null>(null)

export interface StudioSettingsProviderProps {
  /** Optional injected value for isolated component tests. */
  value?: StudioSettingsContextValue
  children: ReactNode
}

function LiveStudioSettingsProvider({ children }: { children: ReactNode }) {
  const { workspace, isLoadingWorkspace } = useWorkspaceContext()
  const desktopBackend = useDesktopBackend()
  const { connection, health } = useServerStatus()

  const settingsController = useSettings({
    workspacePath: workspace?.path ?? null,
    isWorkspaceLoading: isLoadingWorkspace,
  })

  const skillsController = useSkills({
    workspacePath: workspace?.path ?? null,
    enabledSkillIds: settingsController.settings.agent.enabledSkillIds,
  })

  const { updateSettings, handleSettingsUpdated } = settingsController
  const { refreshSkills, handleSkillsUpdated } = skillsController

  const handleDismissUpdateVersion = useCallback(
    (version: string | null) => updateSettings({ updates: { dismissedVersion: version } }),
    [updateSettings]
  )

  const updateController = useUpdateCheck({
    settings: settingsController.settings.updates,
    isLoadingSettings: settingsController.isLoading,
    desktopPlatform: desktopBackend.backendState?.platform ?? getDesktopBridge()?.platform ?? null,
    currentVersion: health?.version ?? null,
    onDismissVersion: handleDismissUpdateVersion,
  })

  useSseEvent("settings:updated", handleSettingsUpdated)
  useSseEvent("skills:updated", handleSkillsUpdated)

  const handleSseReconnect = useCallback((): void => {
    void refreshSkills()
  }, [refreshSkills])

  useSseReconnect(handleSseReconnect)

  const contextValue = useMemo<StudioSettingsContextValue>(
    () => ({
      settingsController,
      skillsController,
      updateController,
      desktopBackend,
      connection,
      health,
    }),
    [connection, desktopBackend, health, settingsController, skillsController, updateController]
  )

  return <StudioSettingsContext.Provider value={contextValue}>{children}</StudioSettingsContext.Provider>
}

/** Provides studio settings, discovered skills, update checks, desktop backend state, and server health. */
export function StudioSettingsProvider({ value, children }: StudioSettingsProviderProps) {
  if (value) {
    return <StudioSettingsContext.Provider value={value}>{children}</StudioSettingsContext.Provider>
  }
  return <LiveStudioSettingsProvider>{children}</LiveStudioSettingsProvider>
}

/** Returns the active `StudioSettingsContextValue`. Must be called inside `StudioSettingsProvider`. */
export function useStudioSettings(): StudioSettingsContextValue {
  const ctx = useContext(StudioSettingsContext)
  if (!ctx) {
    throw new Error("useStudioSettings must be used inside a StudioSettingsProvider")
  }
  return ctx
}
