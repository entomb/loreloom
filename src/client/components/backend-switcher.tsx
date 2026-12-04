import { Check, ChevronDown, Loader2, Monitor, RefreshCw, Terminal } from "lucide-react"
import type { BackendState, BackendTarget } from "@shared/desktop-types"
import {
  Menu,
  MenuContent,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from "@/components/ui/menu"
import { Tooltip } from "@/components/ui/tooltip"
import {
  formatBackendStateTooltip,
  formatBackendTargetLabel,
  formatPlatformName,
  isSameBackendTarget,
} from "@/lib/desktop-bridge"
import { cn } from "@/lib/utils"

export interface BackendSwitcherProps {
  backendState: BackendState
  wslDistros: string[]
  wslError: string | null
  isLoadingDistros: boolean
  isSwitching: boolean
  onSwitchBackend: (target: BackendTarget) => Promise<void>
  onRefreshDistros: () => Promise<void>
  variant: "header" | "statusbar"
}

/**
 * Compact Electron backend host switcher shown in the Workspace Picker header and Status Bar.
 * On Windows with WSL support, allows switching between Local (Windows) and any installed WSL distro;
 * on macOS and Linux, renders a quiet host indicator pill.
 */
export function BackendSwitcher({
  backendState,
  wslDistros,
  wslError,
  isLoadingDistros,
  isSwitching,
  onSwitchBackend,
  onRefreshDistros,
  variant,
}: BackendSwitcherProps) {
  const isWslActive = backendState.target.kind === "wsl"
  const isCrashed = backendState.status === "crashed"
  const activeLabel = formatBackendTargetLabel(backendState.target, backendState.platform)
  const localLabel = `Local (${formatPlatformName(backendState.platform)})`
  const tooltip = isCrashed
    ? (backendState.crashError ?? `${activeLabel} stopped unexpectedly.`)
    : formatBackendStateTooltip(backendState)
  const HostIcon = isWslActive ? Terminal : Monitor

  const canSwitchWsl = backendState.wslSupported && (wslDistros.length > 0 || isWslActive || isLoadingDistros)

  if (!canSwitchWsl) {
    return (
      <Tooltip content={tooltip} side={variant === "statusbar" ? "top" : "bottom"}>
        <span
          className={cn(
            "inline-flex shrink-0 items-center gap-1.5 font-mono text-muted-foreground",
            variant === "header"
              ? "rounded-md border border-border bg-background/70 px-2 py-1 text-[10px]"
              : "px-1 py-0.5 text-[10px]"
          )}
        >
          <HostIcon className={cn("size-2.5 shrink-0", isWslActive ? "text-accent-warm" : "text-muted-foreground")} />
          <span>{activeLabel}</span>
        </span>
      </Tooltip>
    )
  }

  return (
    <Menu
      onOpenChange={open => {
        if (open) {
          void onRefreshDistros()
        }
      }}
    >
      <Tooltip content={`${tooltip} (Click to switch Local / WSL)`} side={variant === "statusbar" ? "top" : "bottom"}>
        <MenuTrigger
          disabled={isSwitching}
          aria-label="Switch backend host"
          className={cn(
            "inline-flex shrink-0 items-center gap-1.5 font-mono transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-60",
            variant === "header"
              ? "rounded-md border border-border-strong bg-background/80 px-2 py-1 text-[11px] text-foreground hover:border-accent-warm/50 hover:bg-surface-hover"
              : "rounded px-1.5 py-0.5 text-[10px] text-muted-foreground hover:bg-surface-hover hover:text-foreground"
          )}
        >
          {isSwitching ? (
            <Loader2 className="size-2.5 shrink-0 animate-spin text-accent-warm" />
          ) : (
            <HostIcon
              className={cn(
                "size-2.5 shrink-0",
                isCrashed ? "text-destructive" : isWslActive ? "text-accent-warm" : "text-muted-foreground"
              )}
            />
          )}
          <span className={cn("max-w-36 truncate", isCrashed && "text-destructive")}>
            {isSwitching ? "Switching..." : isCrashed ? `${activeLabel} (stopped)` : activeLabel}
          </span>
          <ChevronDown className="size-2.5 shrink-0 opacity-70" />
        </MenuTrigger>
      </Tooltip>

      <MenuContent
        side={variant === "statusbar" ? "top" : "bottom"}
        align={variant === "statusbar" ? "start" : "end"}
        className="w-64"
      >
        <MenuGroup>
          <MenuGroupLabel>Local Host</MenuGroupLabel>
          <MenuItem
            disabled={isSwitching}
            onClick={() => void onSwitchBackend({ kind: "local" })}
            className={cn(!isWslActive && "bg-accent-warm-soft/75 font-medium")}
          >
            <span className="flex min-w-0 items-center gap-2">
              <Monitor className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0">
                <span className="block truncate">{localLabel}</span>
                <span className="block truncate text-[10px] font-normal text-foreground-subtle/75">
                  Windows folders and OpenCode
                </span>
              </span>
            </span>
            {!isWslActive ? <Check className="size-3.5 shrink-0 text-accent-warm" /> : null}
          </MenuItem>
        </MenuGroup>

        <MenuSeparator />

        <MenuGroup>
          <div className="flex items-center justify-between pr-1">
            <MenuGroupLabel>WSL Distributions</MenuGroupLabel>
            <button
              type="button"
              onClick={event => {
                event.stopPropagation()
                void onRefreshDistros()
              }}
              aria-label="Refresh WSL distributions"
              className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground"
            >
              <RefreshCw className={cn("size-3", isLoadingDistros && "animate-spin")} />
            </button>
          </div>

          {wslDistros.length > 0 ? (
            wslDistros.map(distro => {
              const target: BackendTarget = { kind: "wsl", distro }
              const isSelected = isSameBackendTarget(backendState.target, target)
              return (
                <MenuItem
                  key={distro}
                  disabled={isSwitching}
                  onClick={() => void onSwitchBackend(target)}
                  className={cn(isSelected && "bg-accent-warm-soft/75 font-medium")}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <Terminal className="size-3.5 shrink-0 text-accent-warm" />
                    <span className="min-w-0">
                      <span className="block truncate">WSL ({distro})</span>
                      <span className="block truncate text-[10px] font-normal text-foreground-subtle/75">
                        Linux folders and OpenCode in {distro}
                      </span>
                    </span>
                  </span>
                  {isSelected ? <Check className="size-3.5 shrink-0 text-accent-warm" /> : null}
                </MenuItem>
              )
            })
          ) : (
            <div className="px-2 py-1.5 text-[11px] text-foreground-subtle/70">
              {isLoadingDistros ? "Checking WSL distros..." : (wslError ?? "No WSL distros found.")}
            </div>
          )}
        </MenuGroup>
      </MenuContent>
    </Menu>
  )
}
