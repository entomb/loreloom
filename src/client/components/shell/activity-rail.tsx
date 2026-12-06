import { CircleQuestionMark, Files, History, Maximize2, Minimize2, Moon, Search, Settings, Sun } from "lucide-react"
import type { ThemeId } from "@shared/domain-types"
import { ThemeQuickPicker } from "@/components/shell/theme-quick-picker"
import { Tooltip } from "@/components/ui/tooltip"
import { ZEN_MODE_SHORTCUT_LABEL } from "@/hooks/use-studio-shortcuts"
import { getThemeDefinition } from "@/lib/themes/themes"
import { cn } from "@/lib/utils"

export type SidebarView = "explorer" | "search"

export interface ActivityRailProps {
  sidebarView: SidebarView
  isSidebarCollapsed: boolean
  isHistoryOpen: boolean
  isWorkspaceInitialized?: boolean
  hasActiveFile: boolean
  isZenMode: boolean
  activeTheme: ThemeId
  onSelectSidebarView: (view: SidebarView) => void
  onToggleHistory: () => void
  onToggleZenMode: () => void
  onSelectTheme: (themeId: ThemeId) => void
  onOpenSettings: () => void
  onOpenHelp: () => void
}

interface RailIconButtonProps {
  label: string
  tooltip: string
  active?: boolean
  disabled?: boolean
  onClick: () => void
  children: React.ReactNode
}

function RailIconButton({ label, tooltip, active = false, disabled = false, onClick, children }: RailIconButtonProps) {
  return (
    <Tooltip content={tooltip} side="right">
      <button
        type="button"
        aria-label={label}
        aria-pressed={active}
        disabled={disabled}
        onClick={onClick}
        className={cn(
          "relative flex size-9 items-center justify-center rounded-md transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring",
          active
            ? "bg-surface-hover/70 text-foreground"
            : "text-muted-foreground/75 hover:bg-surface-hover/55 hover:text-foreground",
          disabled && "pointer-events-none opacity-35"
        )}
      >
        {active ? (
          <span aria-hidden="true" className="absolute inset-y-1.5 -left-[5px] w-[2px] rounded-r-full bg-accent-warm" />
        ) : null}
        {children}
      </button>
    </Tooltip>
  )
}

/**
 * Compact 44px vertical IDE Activity Rail pinned to the far left edge of the shell.
 * Clicking the active sidebar view toggles left sidebar collapse cleanly.
 */
export function ActivityRail({
  sidebarView,
  isSidebarCollapsed,
  isHistoryOpen,
  isWorkspaceInitialized = true,
  hasActiveFile,
  isZenMode,
  activeTheme,
  onSelectSidebarView,
  onToggleHistory,
  onToggleZenMode,
  onSelectTheme,
  onOpenSettings,
  onOpenHelp,
}: ActivityRailProps) {
  const explorerActive = !isSidebarCollapsed && sidebarView === "explorer"
  const searchActive = !isSidebarCollapsed && sidebarView === "search"
  const themeDef = getThemeDefinition(activeTheme)

  return (
    <nav
      aria-label="Workspace Activity Rail"
      className="flex w-11 shrink-0 flex-col items-center justify-between border-r border-border/60 bg-chrome-rail py-2 select-none"
    >
      {/* Top Primary Views */}
      <div className="flex flex-col items-center gap-1">
        <RailIconButton
          label="Explorer"
          tooltip="Explorer (⌘B)"
          active={explorerActive}
          onClick={() => onSelectSidebarView("explorer")}
        >
          <Files className={cn("size-[17px]", explorerActive && "text-accent-warm")} />
        </RailIconButton>

        <RailIconButton
          label="Search Workspace"
          tooltip="Search Workspace (⇧⌘F)"
          active={searchActive}
          onClick={() => onSelectSidebarView("search")}
        >
          <Search className={cn("size-[17px]", searchActive && "text-accent-warm")} />
        </RailIconButton>

        {isWorkspaceInitialized ? (
          <RailIconButton
            label="Article History"
            tooltip={hasActiveFile ? "Article History (⌘H)" : "Article History — open a file first"}
            active={isHistoryOpen && hasActiveFile}
            disabled={!hasActiveFile}
            onClick={onToggleHistory}
          >
            <History className={cn("size-[17px]", isHistoryOpen && hasActiveFile && "text-accent-warm")} />
          </RailIconButton>
        ) : null}
      </div>

      {/* Bottom Focus, Theme Quick-Picker & Settings Controls */}
      <div className="flex flex-col items-center gap-1">
        <RailIconButton
          label={isZenMode ? "Exit Zen Focus Mode" : "Zen Focus Mode"}
          tooltip={
            isZenMode
              ? `Exit Zen Focus Mode (${ZEN_MODE_SHORTCUT_LABEL})`
              : `Zen Focus Mode (${ZEN_MODE_SHORTCUT_LABEL})`
          }
          active={isZenMode}
          onClick={onToggleZenMode}
        >
          {isZenMode ? <Minimize2 className="size-[17px] text-accent-warm" /> : <Maximize2 className="size-[17px]" />}
        </RailIconButton>

        <ThemeQuickPicker
          activeTheme={activeTheme}
          onSelectTheme={onSelectTheme}
          onOpenThemeStudio={onOpenSettings}
          tooltip={`Theme: ${themeDef.name} (Click to switch)`}
          tooltipSide="right"
          side="right"
          align="end"
          triggerLabel="Switch color theme"
          triggerClassName="relative flex size-9 items-center justify-center rounded-md text-muted-foreground/75 transition-colors outline-none hover:bg-surface-hover/55 hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
        >
          {themeDef.mode === "dark" ? (
            <Moon className="size-[17px]" />
          ) : (
            <Sun className="size-[17px] text-accent-warm" />
          )}
          <span
            aria-hidden="true"
            className="absolute right-1.5 bottom-1.5 size-1.5 rounded-full ring-1 ring-chrome-rail"
            style={{ backgroundColor: themeDef.swatches.accent }}
          />
        </ThemeQuickPicker>

        <RailIconButton label="Help" tooltip="Help" onClick={onOpenHelp}>
          <CircleQuestionMark className="size-[17px]" />
        </RailIconButton>

        <RailIconButton label="Settings" tooltip="Settings (⌘,)" onClick={onOpenSettings}>
          <Settings className="size-[17px]" />
        </RailIconButton>
      </div>
    </nav>
  )
}
