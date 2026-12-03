import { Bug, Code2, Download, ExternalLink, Scale, Tag, X } from "lucide-react"
import type { HealthResponse } from "@shared/api-contracts"
import type { BackendState } from "@shared/desktop-types"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { formatBackendTargetLabel, formatPlatformName } from "@/lib/desktop-bridge"

export interface AboutModalProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  currentVersion: string | null
  latestVersion: string | null
  hasAvailableUpdate: boolean
  isElectron: boolean
  backendState: BackendState | null
  health: HealthResponse | null
  onOpenUpdates: () => void
}

const ABOUT_LINKS = [
  {
    label: "GitHub Repository",
    href: "https://github.com/entomb/loreloom",
    icon: Code2,
  },
  {
    label: "Releases",
    href: "https://github.com/entomb/loreloom/releases",
    icon: Tag,
  },
  {
    label: "Report an Issue",
    href: "https://github.com/entomb/loreloom/issues",
    icon: Bug,
  },
  {
    label: "MIT License",
    href: "https://github.com/entomb/loreloom/blob/main/LICENSE",
    icon: Scale,
  },
] as const

function formatVersionTag(version: string | null | undefined): string {
  const cleaned = version?.trim().replace(/^v/i, "") ?? ""
  return cleaned ? `v${cleaned}` : "v0.1.0"
}

function formatRuntimeHost(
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

/**
 * Concise About Loreloom dialog displaying version, update shortcut, runtime summary,
 * and external repository links.
 */
export function AboutModal({
  open,
  onOpenChange,
  currentVersion,
  latestVersion,
  hasAvailableUpdate,
  isElectron,
  backendState,
  health,
  onOpenUpdates,
}: AboutModalProps) {
  const runningVersionTag = formatVersionTag(currentVersion)
  const latestVersionTag = latestVersion ? formatVersionTag(latestVersion) : null
  const runtimeModeLabel = isElectron ? "Desktop" : "Web"
  const runtimeHostLabel = formatRuntimeHost(isElectron, backendState, health)

  const handleOpenUpdates = (): void => {
    onOpenChange(false)
    onOpenUpdates()
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md p-0" aria-label="About Loreloom">
        <div className="p-5">
          {/* Header: Brand mark, version badge, and close button */}
          <div className="flex items-start justify-between gap-3">
            <div className="flex min-w-0 items-start gap-3">
              <img
                src="/logo.png"
                alt=""
                aria-hidden="true"
                className="mt-0.5 size-10 shrink-0 rounded-full border border-border/70"
              />
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <DialogTitle className="text-base font-semibold tracking-tight text-foreground">Loreloom</DialogTitle>
                  <button
                    type="button"
                    onClick={handleOpenUpdates}
                    title="Open Settings → Updates"
                    className="inline-flex items-center rounded border border-border bg-panel px-1.5 py-0.5 font-mono text-[10px] font-medium text-muted-foreground transition-colors hover:border-border-strong hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  >
                    {runningVersionTag}
                  </button>
                  {hasAvailableUpdate && latestVersionTag ? (
                    <button
                      type="button"
                      onClick={handleOpenUpdates}
                      className="inline-flex items-center gap-1 rounded border border-accent-warm/35 bg-accent-warm-soft px-1.5 py-0.5 font-mono text-[10px] font-medium text-accent-warm transition-colors hover:border-accent-warm/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    >
                      <Download className="size-2.5 shrink-0" />
                      <span>{latestVersionTag} available</span>
                    </button>
                  ) : null}
                </div>
                <DialogDescription className="mt-1 text-xs leading-relaxed text-foreground-subtle/75">
                  Local-first AI writing studio for plain Markdown folders.
                </DialogDescription>
              </div>
            </div>

            <Button
              variant="ghost"
              size="icon"
              aria-label="Close About dialog"
              onClick={() => onOpenChange(false)}
              className="shrink-0 text-muted-foreground hover:text-foreground"
            >
              <X className="size-3.5" />
            </Button>
          </div>

          {/* Runtime summary row */}
          <div className="mt-4 flex flex-wrap items-center gap-x-2.5 gap-y-1 rounded-md border border-border bg-panel/45 px-3 py-2 font-mono text-[11px] text-muted-foreground">
            <span className="text-foreground/90">{runtimeModeLabel}</span>
            {runtimeHostLabel ? (
              <>
                <span className="text-border-strong">·</span>
                <span>{runtimeHostLabel}</span>
              </>
            ) : null}
            <span className="text-border-strong">·</span>
            <span>MIT License</span>
          </div>

          {/* External links */}
          <div className="mt-3.5 grid grid-cols-1 gap-1.5 sm:grid-cols-2">
            {ABOUT_LINKS.map(link => {
              const Icon = link.icon
              return (
                <a
                  key={link.href}
                  href={link.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="group flex items-center justify-between gap-2 rounded-md border border-border/80 bg-panel/35 px-3 py-2 text-xs text-foreground/90 transition-colors hover:border-border-strong hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <Icon className="size-3.5 shrink-0 text-muted-foreground transition-colors group-hover:text-accent-warm" />
                    <span className="truncate">{link.label}</span>
                  </span>
                  <ExternalLink className="size-3 shrink-0 text-foreground-subtle/55 transition-colors group-hover:text-foreground-subtle" />
                </a>
              )
            })}
          </div>
        </div>

        {/* Footer: Credit & update check link */}
        <div className="flex items-center justify-between gap-3 border-t border-border/70 bg-panel/35 px-5 py-2.5">
          <span className="text-[11px] text-foreground-subtle/60">Made with ♥ by Jonathan Tavares</span>
          <button
            type="button"
            onClick={handleOpenUpdates}
            className="text-[11px] font-medium text-muted-foreground transition-colors hover:text-accent-warm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            {hasAvailableUpdate ? "View update" : "Check for updates"}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
