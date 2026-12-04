import { useEffect, useState } from "react"
import { Bug, Check, Code2, Download, ExternalLink, Scale, Tag, Terminal } from "lucide-react"
import type { CliPathStatus } from "@shared/desktop-types"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { getDesktopBridge } from "@/lib/desktop-bridge"

const ABOUT_LINKS = [
  {
    label: "GitHub Repository",
    detail: "github.com/entomb/loreloom",
    href: "https://github.com/entomb/loreloom",
    icon: Code2,
  },
  {
    label: "Releases",
    detail: "github.com/entomb/loreloom/releases",
    href: "https://github.com/entomb/loreloom/releases",
    icon: Tag,
  },
  {
    label: "Report an Issue",
    detail: "github.com/entomb/loreloom/issues",
    href: "https://github.com/entomb/loreloom/issues",
    icon: Bug,
  },
  {
    label: "MIT License",
    detail: "github.com/entomb/loreloom/blob/main/LICENSE",
    href: "https://github.com/entomb/loreloom/blob/main/LICENSE",
    icon: Scale,
  },
] as const

export interface AboutSettingsSectionProps {
  runningVersionTag: string
  latestVersionTag: string | null
  hasAvailableUpdate: boolean
  runtimeModeLabel: string
  runtimeHostLabel: string | null
  onOpenUpdates: () => void
}

/** Settings → About tab displaying app version, runtime environment, and project links. */
export function AboutSettingsSection({
  runningVersionTag,
  latestVersionTag,
  hasAvailableUpdate,
  runtimeModeLabel,
  runtimeHostLabel,
  onOpenUpdates,
}: AboutSettingsSectionProps) {
  const [cliStatus, setCliStatus] = useState<CliPathStatus | null>(null)
  const [isInstallingCli, setIsInstallingCli] = useState(false)
  const [cliError, setCliError] = useState<string | null>(null)

  useEffect(() => {
    const bridge = getDesktopBridge()
    if (!bridge || typeof bridge.getCliPathStatus !== "function") {
      return
    }
    let cancelled = false
    void bridge
      .getCliPathStatus()
      .then(status => {
        if (!cancelled) {
          setCliStatus(status)
        }
      })
      .catch(() => {
        // Ignore unavailable CLI status on unsupported builds.
      })
    return () => {
      cancelled = true
    }
  }, [])

  const handleInstallCli = async (): Promise<void> => {
    const bridge = getDesktopBridge()
    if (!bridge || typeof bridge.installCliInPath !== "function") {
      return
    }
    setIsInstallingCli(true)
    setCliError(null)
    try {
      const next = await bridge.installCliInPath()
      setCliStatus(next)
    } catch (error) {
      setCliError(error instanceof Error ? error.message : "Could not install loreloom command in PATH.")
    } finally {
      setIsInstallingCli(false)
    }
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-4 rounded-lg border border-border bg-panel/45 p-4">
        <div className="flex min-w-0 items-start gap-3.5">
          <img src="/logo.png" alt="Loreloom" className="size-12 shrink-0 rounded-full border border-border/70" />
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-base font-semibold tracking-tight text-foreground">Loreloom</h3>
              <Badge variant="outline" className="font-mono text-xs">
                {runningVersionTag}
              </Badge>
              {hasAvailableUpdate && latestVersionTag ? (
                <button
                  type="button"
                  onClick={onOpenUpdates}
                  className="inline-flex items-center gap-1 rounded border border-accent-warm/35 bg-accent-warm-soft px-1.5 py-0.5 font-mono text-xs font-medium text-accent-warm transition-colors hover:border-accent-warm/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <Download className="size-2.5 shrink-0" />
                  <span>{latestVersionTag} available</span>
                </button>
              ) : null}
            </div>
            <p className="text-sm leading-relaxed text-foreground-subtle/75">
              Local-first AI writing studio for plain Markdown folders.
            </p>
          </div>
        </div>

        <Button variant="outline" size="xs" onClick={onOpenUpdates} className="shrink-0">
          <Download className="size-3" />
          <span>Check for updates</span>
        </Button>
      </div>

      <section className="space-y-1.5">
        <h3 className="font-mono text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground">Runtime</h3>
        <div className="divide-y divide-border/60 rounded-md border border-border bg-panel/45 text-sm">
          <div className="flex items-center justify-between gap-3 px-3.5 py-2">
            <span className="text-muted-foreground">Version</span>
            <span className="font-mono text-foreground">{runningVersionTag}</span>
          </div>
          <div className="flex items-center justify-between gap-3 px-3.5 py-2">
            <span className="text-muted-foreground">Mode</span>
            <span className="font-medium text-foreground">{runtimeModeLabel}</span>
          </div>
          {runtimeHostLabel ? (
            <div className="flex items-center justify-between gap-3 px-3.5 py-2">
              <span className="text-muted-foreground">Host</span>
              <span className="font-mono text-foreground">{runtimeHostLabel}</span>
            </div>
          ) : null}
          <div className="flex items-center justify-between gap-3 px-3.5 py-2">
            <span className="text-muted-foreground">License</span>
            <span className="font-mono text-foreground">MIT</span>
          </div>
          {cliStatus?.supported ? (
            <div className="space-y-1.5 px-3.5 py-2.5">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <span className="text-muted-foreground">Shell command</span>
                  {cliStatus.installed && cliStatus.commandPath ? (
                    <span className="block truncate font-mono text-xs text-foreground-subtle/65">
                      {cliStatus.commandPath}
                    </span>
                  ) : null}
                </div>
                {cliStatus.installed ? (
                  <span className="inline-flex shrink-0 items-center gap-1 font-mono text-xs text-foreground-subtle/80">
                    <Check className="size-3 text-status-ok" />
                    <span>Installed</span>
                  </span>
                ) : (
                  <Button
                    variant="outline"
                    size="xs"
                    disabled={isInstallingCli}
                    onClick={() => void handleInstallCli()}
                    className="shrink-0 gap-1.5"
                  >
                    <Terminal className="size-3" />
                    <span>{isInstallingCli ? "Installing..." : "Install 'loreloom' in PATH"}</span>
                  </Button>
                )}
              </div>
              {cliStatus.installed && cliStatus.needsPathExport && cliStatus.commandPath ? (
                <p className="text-xs text-foreground-subtle/65">
                  Add the folder containing <code className="font-mono">loreloom</code> to your shell{" "}
                  <code className="font-mono">PATH</code> if the command is not found in new terminals.
                </p>
              ) : null}
              {cliError ? <p className="text-xs text-status-error">{cliError}</p> : null}
            </div>
          ) : null}
        </div>
      </section>

      <section className="space-y-1.5">
        <h3 className="font-mono text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground">Links</h3>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {ABOUT_LINKS.map(link => {
            const Icon = link.icon
            return (
              <a
                key={link.href}
                href={link.href}
                target="_blank"
                rel="noopener noreferrer"
                className="group flex items-center justify-between gap-2.5 rounded-md border border-border bg-panel/45 px-3.5 py-2.5 text-sm transition-colors hover:border-border-strong hover:bg-surface-hover/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                <span className="flex min-w-0 items-center gap-2.5">
                  <Icon className="size-3.5 shrink-0 text-muted-foreground transition-colors group-hover:text-accent-warm" />
                  <span className="min-w-0">
                    <span className="block truncate font-medium text-foreground">{link.label}</span>
                    <span className="block truncate font-mono text-xs text-foreground-subtle/65">{link.detail}</span>
                  </span>
                </span>
                <ExternalLink className="size-3.5 shrink-0 text-foreground-subtle/60 transition-colors group-hover:text-foreground-subtle" />
              </a>
            )
          })}
        </div>
      </section>
    </div>
  )
}
