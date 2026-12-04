import { useState } from "react"
import {
  AlertCircle,
  BookOpen,
  Check,
  Download,
  Info,
  Keyboard,
  Loader2,
  Palette,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
  X,
} from "lucide-react"
import type { AgentStatusResponse } from "@shared/api-contracts"
import type { StudioSettings, StudioSettingsPatch } from "@shared/domain-types"
import { AboutSettingsSection } from "@/components/settings/about-settings-section"
import { AiSettingsSection } from "@/components/settings/ai-settings-section"
import { AppearanceSettingsSection } from "@/components/settings/appearance-settings-section"
import { EditorSettingsSection } from "@/components/settings/editor-settings-section"
import { ShortcutsSettingsSection } from "@/components/settings/shortcuts-settings-section"
import { SkillsSettingsSection } from "@/components/skills-settings-section"
import { UpdatesSettingsSection } from "@/components/updates-settings-section"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import type { SkillsController } from "@/hooks/use-skills"
import type { UpdateCheckController } from "@/hooks/use-update-check"
import { formatVersionTag } from "@/lib/studio-format"
import { THEME_DEFINITIONS } from "@/lib/themes"
import { cn } from "@/lib/utils"

export type SettingsSection = "appearance" | "editor" | "ai" | "skills" | "updates" | "shortcuts" | "about"

export interface SettingsModalProps {
  open: boolean
  initialSection?: SettingsSection
  onOpenChange: (open: boolean) => void
  settings: StudioSettings
  isSaving: boolean
  error: string | null
  globalSettingsPath: string | null
  workspaceSettingsPath: string | null
  hasWorkspaceOverrides: boolean
  agentStatus: AgentStatusResponse | null
  isLoadingAgentStatus: boolean
  isReconnectingAgent: boolean
  skillsController: SkillsController
  updateController: UpdateCheckController
  appVersion: string | null
  isElectron?: boolean
  runtimeHostLabel?: string | null
  onUpdateSettings: (patch: StudioSettingsPatch) => Promise<unknown>
  onResetSettings: () => Promise<unknown>
  onReconnectAgent: () => Promise<AgentStatusResponse>
  onClearError: () => void
}

const NAV_ITEMS: ReadonlyArray<{
  id: SettingsSection
  label: string
  subtitle: string
  icon: typeof Palette
}> = [
  {
    id: "appearance",
    label: "Appearance",
    subtitle: `${THEME_DEFINITIONS.length} themes, fonts, and width`,
    icon: Palette,
  },
  {
    id: "editor",
    label: "Editor & Workflow",
    subtitle: "Autosave, views, and checkpoints",
    icon: SlidersHorizontal,
  },
  {
    id: "ai",
    label: "AI & Providers",
    subtitle: "Providers, default model, and OpenCode",
    icon: Sparkles,
  },
  {
    id: "skills",
    label: "Skills",
    subtitle: "Installed and local writing skills",
    icon: BookOpen,
  },
  {
    id: "updates",
    label: "Updates",
    subtitle: "Version status and release downloads",
    icon: Download,
  },
  {
    id: "shortcuts",
    label: "Keyboard Shortcuts",
    subtitle: "Studio hotkeys",
    icon: Keyboard,
  },
  {
    id: "about",
    label: "About",
    subtitle: "Version, runtime, and project links",
    icon: Info,
  },
]

/**
 * 2-column IDE Settings Dialog (`Cmd/Ctrl+,`) composing focused section modules
 * (Appearance, Editor, AI, Skills, Updates, Shortcuts, About). Mounts its body only while open.
 */
export function SettingsModal(props: SettingsModalProps) {
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogContent
        viewportClassName="items-center pt-4"
        className="flex h-[86vh] max-h-[760px] max-w-4xl flex-col p-0"
        aria-label="Studio Settings"
      >
        <DialogTitle className="sr-only">Loreloom Studio Settings</DialogTitle>
        <DialogDescription className="sr-only">
          Configure color themes, typography, editor behavior, OpenCode AI runtime providers, and keyboard shortcuts.
        </DialogDescription>

        {props.open ? <SettingsModalBody key={props.initialSection ?? "appearance"} {...props} /> : null}
      </DialogContent>
    </Dialog>
  )
}

function SettingsModalBody({
  initialSection = "appearance",
  onOpenChange,
  settings,
  isSaving,
  error,
  globalSettingsPath,
  workspaceSettingsPath,
  hasWorkspaceOverrides,
  agentStatus,
  isLoadingAgentStatus,
  isReconnectingAgent,
  skillsController,
  updateController,
  appVersion,
  isElectron = false,
  runtimeHostLabel = null,
  onUpdateSettings,
  onResetSettings,
  onReconnectAgent,
  onClearError,
}: SettingsModalProps) {
  const [section, setSection] = useState<SettingsSection>(initialSection)
  const [confirmReset, setConfirmReset] = useState(false)

  const handleToggleSkill = (skillId: string, enabled: boolean): void => {
    const existing = settings.agent.enabledSkillIds
    const nextEnabled = enabled
      ? existing.includes(skillId)
        ? existing
        : [...existing, skillId]
      : existing.filter(id => id !== skillId)
    void onUpdateSettings({ agent: { enabledSkillIds: nextEnabled } })
  }

  const handleResetConfirmed = async (): Promise<void> => {
    setConfirmReset(false)
    await onResetSettings()
  }

  const activeNavMeta = NAV_ITEMS.find(item => item.id === section) ?? NAV_ITEMS[0]
  const runningVersionTag = formatVersionTag(updateController.updateInfo?.currentVersion ?? appVersion)
  const latestVersionTag = updateController.updateInfo?.latest?.version
    ? formatVersionTag(updateController.updateInfo.latest.version)
    : null
  const runtimeModeLabel = isElectron ? "Desktop" : "Web"

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      {/* Left Navigation Column */}
      <aside className="flex w-52 shrink-0 flex-col justify-between border-r border-border bg-panel/80 p-3 select-none">
        <div>
          <div className="mb-3 flex items-center gap-2 px-2 py-1">
            <img src="/logo.png" alt="" aria-hidden="true" className="size-5 shrink-0 rounded-full" />
            <div className="min-w-0">
              <div className="text-xs font-semibold text-foreground">Studio Settings</div>
              <div className="font-mono text-[10px] text-foreground-subtle/70">⌘, to toggle</div>
            </div>
          </div>

          <nav aria-label="Settings sections" className="space-y-1">
            {NAV_ITEMS.map(item => {
              const Icon = item.icon
              const isActive = section === item.id
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setSection(item.id)}
                  aria-current={isActive ? "page" : undefined}
                  className={cn(
                    "relative flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-xs transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring",
                    isActive
                      ? "bg-surface font-medium text-foreground shadow-2xs"
                      : "text-muted-foreground hover:bg-surface-hover/70 hover:text-foreground"
                  )}
                >
                  {isActive ? (
                    <span
                      aria-hidden="true"
                      className="absolute inset-y-1.5 left-0 w-[2px] rounded-r-full bg-accent-warm"
                    />
                  ) : null}
                  <Icon className={cn("size-3.5 shrink-0", isActive && "text-accent-warm")} />
                  <span className="min-w-0 flex-1 truncate">{item.label}</span>
                  {item.id === "skills" && settings.agent.enabledSkillIds.length > 0 ? (
                    <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                      {settings.agent.enabledSkillIds.length}
                    </span>
                  ) : null}
                  {item.id === "updates" && updateController.hasAvailableUpdate ? (
                    <span aria-label="Update available" className="size-1.5 shrink-0 rounded-full bg-accent-warm" />
                  ) : null}
                </button>
              )
            })}
          </nav>
        </div>

        <div className="space-y-1.5 border-t border-border/80 pt-3 px-1.5">
          <div className="flex items-center justify-between gap-1 text-[10px] text-muted-foreground">
            <span className="font-mono uppercase tracking-[0.06em]">Storage</span>
            {hasWorkspaceOverrides ? (
              <Badge variant="warm" className="px-1.5 py-0 font-mono text-[9px]">
                Workspace override
              </Badge>
            ) : null}
          </div>
          {globalSettingsPath ? (
            <p title={globalSettingsPath} className="truncate font-mono text-[10px] text-muted-foreground/85">
              {globalSettingsPath}
            </p>
          ) : null}
          {workspaceSettingsPath && hasWorkspaceOverrides ? (
            <p title={workspaceSettingsPath} className="truncate font-mono text-[10px] text-accent-warm/90">
              {workspaceSettingsPath}
            </p>
          ) : null}
        </div>
      </aside>

      {/* Right Scrollable Settings Content */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-surface">
        <header className="flex shrink-0 items-center justify-between gap-3 border-b border-border px-5 py-3.5">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-foreground">{activeNavMeta?.label}</h2>
            <p className="text-[11px] text-foreground-subtle/75">{activeNavMeta?.subtitle}</p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {isSaving ? (
              <span className="inline-flex items-center gap-1 font-mono text-[10px] text-muted-foreground">
                <Loader2 className="size-3 animate-spin" />
                <span>Saving...</span>
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 font-mono text-[10px] text-status-ok">
                <Check className="size-3" />
                <span>Synced</span>
              </span>
            )}
            <Button variant="ghost" size="icon-sm" aria-label="Close settings" onClick={() => onOpenChange(false)}>
              <X className="size-4" />
            </Button>
          </div>
        </header>

        {error ? (
          <div
            role="alert"
            className="flex shrink-0 items-center justify-between gap-2 border-b border-status-error/30 bg-status-error/10 px-5 py-2 text-xs text-status-error"
          >
            <div className="flex min-w-0 items-center gap-2">
              <AlertCircle className="size-3.5 shrink-0" />
              <span className="break-words">{error}</span>
            </div>
            <button
              type="button"
              aria-label="Dismiss settings error"
              onClick={onClearError}
              className="shrink-0 rounded p-0.5 hover:bg-status-error/15"
            >
              <X className="size-3.5" />
            </button>
          </div>
        ) : null}

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {section === "appearance" ? (
            <AppearanceSettingsSection settings={settings} onUpdateSettings={onUpdateSettings} />
          ) : null}

          {section === "editor" ? (
            <EditorSettingsSection settings={settings} onUpdateSettings={onUpdateSettings} />
          ) : null}

          {section === "ai" ? (
            <AiSettingsSection
              settings={settings}
              isSaving={isSaving}
              agentStatus={agentStatus}
              isLoadingAgentStatus={isLoadingAgentStatus}
              isReconnectingAgent={isReconnectingAgent}
              onUpdateSettings={onUpdateSettings}
              onReconnectAgent={onReconnectAgent}
            />
          ) : null}

          {section === "skills" ? (
            <SkillsSettingsSection
              skillsController={skillsController}
              enabledSkillIds={settings.agent.enabledSkillIds}
              isSavingSettings={isSaving}
              onToggleSkill={handleToggleSkill}
            />
          ) : null}

          {section === "updates" ? (
            <UpdatesSettingsSection
              updateSettings={settings.updates}
              updateController={updateController}
              currentVersion={appVersion}
              isSavingSettings={isSaving}
              onUpdateSettings={onUpdateSettings}
            />
          ) : null}

          {section === "shortcuts" ? <ShortcutsSettingsSection /> : null}

          {section === "about" ? (
            <AboutSettingsSection
              runningVersionTag={runningVersionTag}
              latestVersionTag={latestVersionTag}
              hasAvailableUpdate={updateController.hasAvailableUpdate}
              runtimeModeLabel={runtimeModeLabel}
              runtimeHostLabel={runtimeHostLabel}
              onOpenUpdates={() => setSection("updates")}
            />
          ) : null}
        </div>

        <footer className="flex shrink-0 items-center justify-between gap-3 border-t border-border bg-panel/70 px-5 py-2.5">
          <div className="flex items-center gap-2">
            {confirmReset ? (
              <>
                <span className="text-[11px] text-status-warn">Reset all settings to defaults?</span>
                <Button variant="destructive" size="xs" disabled={isSaving} onClick={() => void handleResetConfirmed()}>
                  Confirm Reset
                </Button>
                <Button variant="ghost" size="xs" onClick={() => setConfirmReset(false)}>
                  Cancel
                </Button>
              </>
            ) : (
              <Button
                variant="ghost"
                size="xs"
                disabled={isSaving}
                onClick={() => setConfirmReset(true)}
                className="text-muted-foreground hover:text-foreground"
              >
                <RotateCcw className="size-3" />
                <span>Reset to Defaults</span>
              </Button>
            )}
          </div>

          <Button variant="default" size="sm" onClick={() => onOpenChange(false)}>
            Done
          </Button>
        </footer>
      </div>
    </div>
  )
}
