import { AlertCircle, CheckCircle2, Download, ExternalLink, RefreshCw } from "lucide-react"
import type { StudioSettingsPatch, UpdateSettings } from "@shared/domain-types"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import type { UpdateCheckController } from "@/hooks/use-update-check"
import { cn } from "@/lib/utils"

export interface UpdatesSettingsSectionProps {
  updateSettings: UpdateSettings
  updateController: UpdateCheckController
  currentVersion: string | null
  isSavingSettings: boolean
  onUpdateSettings: (patch: StudioSettingsPatch) => Promise<unknown>
}

function formatVersionTag(version: string | null | undefined): string {
  const cleaned = version?.trim().replace(/^v/i, "") ?? ""
  return cleaned ? `v${cleaned}` : "v0.1.0"
}

function formatFileSize(sizeBytes: number): string | null {
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    return null
  }
  const megabytes = sizeBytes / (1024 * 1024)
  if (megabytes >= 1) {
    return `${megabytes.toFixed(1)} MB`
  }
  const kilobytes = Math.round(sizeBytes / 1024)
  if (kilobytes >= 1) {
    return `${kilobytes} KB`
  }
  return `${sizeBytes} B`
}

function formatPublishedDate(iso: string | null): string | null {
  if (!iso) {
    return null
  }
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) {
    return null
  }
  return parsed.toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  })
}

function formatCheckedTimestamp(iso: string | null | undefined): string | null {
  if (!iso) {
    return null
  }
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) {
    return null
  }
  return parsed.toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  })
}

function UpdateToggleRow({
  checked,
  onCheckedChange,
  label,
  description,
  disabled = false,
}: {
  checked: boolean
  onCheckedChange: (next: boolean) => void
  label: string
  description: string
  disabled?: boolean
}) {
  return (
    <div className="flex items-center justify-between gap-4 rounded-md border border-border bg-panel/45 px-3.5 py-2.5">
      <div className="min-w-0">
        <div className="text-xs font-medium text-foreground">{label}</div>
        <p className="mt-0.5 text-[11px] leading-snug text-foreground-subtle/75">{description}</p>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        disabled={disabled}
        onClick={() => onCheckedChange(!checked)}
        className={cn(
          "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
          checked ? "border-accent-warm bg-accent-warm" : "border-border-strong bg-muted",
          disabled && "pointer-events-none opacity-45"
        )}
      >
        <span
          aria-hidden="true"
          className={cn(
            "inline-block size-3.5 rounded-full bg-white shadow-xs transition-transform",
            checked ? "translate-x-4" : "translate-x-0.5"
          )}
        />
      </button>
    </div>
  )
}

/**
 * Settings → Updates tab showing the running Loreloom version, lightweight GitHub Releases check status,
 * explicit platform download links, skip-version controls, and update preferences.
 */
export function UpdatesSettingsSection({
  updateSettings,
  updateController,
  currentVersion,
  isSavingSettings,
  onUpdateSettings,
}: UpdatesSettingsSectionProps) {
  const { updateInfo, isChecking, isDismissed, checkNow, dismissCurrentUpdate, clearDismissedUpdate } = updateController

  const runningVersionTag = formatVersionTag(updateInfo?.currentVersion ?? currentVersion)
  const latest = updateInfo?.latest ?? null
  const latestVersionTag = latest ? formatVersionTag(latest.version) : null
  const isUpdateAvailable = updateInfo?.status === "update-available" && latest !== null
  const checkedTimeLabel = formatCheckedTimestamp(updateInfo?.checkedAt)
  const publishedDateLabel = latest ? formatPublishedDate(latest.publishedAt) : null

  const recommendedAsset = latest?.recommendedAsset ?? null
  const recommendedSize = recommendedAsset ? formatFileSize(recommendedAsset.sizeBytes) : null
  const primaryDownloadUrl = recommendedAsset?.downloadUrl ?? latest?.releaseUrl ?? null

  const otherAssets = latest
    ? recommendedAsset
      ? latest.assets.filter(asset => asset.downloadUrl !== recommendedAsset.downloadUrl)
      : latest.assets
    : []

  const hasUnmatchedDismissedVersion = Boolean(updateSettings.dismissedVersion) && (!isUpdateAvailable || !isDismissed)

  return (
    <div className="space-y-5">
      {/* Running Version & Check Status Card */}
      <section className="rounded-md border border-border bg-panel/45 px-3.5 py-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-semibold text-foreground">Loreloom {runningVersionTag}</span>

              {updateInfo?.status === "up-to-date" ? (
                <Badge variant="default" className="border-status-ok/30 bg-status-ok/10 text-status-ok">
                  <CheckCircle2 className="size-3" />
                  <span>Up to date</span>
                </Badge>
              ) : isUpdateAvailable && latestVersionTag ? (
                <Badge variant="warm">{latestVersionTag} available</Badge>
              ) : updateInfo?.status === "unavailable" ? (
                <Badge variant="muted">Unavailable</Badge>
              ) : updateInfo?.status === "error" ? (
                <Badge variant="outline" className="border-status-error/35 text-status-error">
                  <AlertCircle className="size-3" />
                  <span>Check failed</span>
                </Badge>
              ) : (
                <Badge variant="muted">Not checked</Badge>
              )}
            </div>

            <p className="text-[11px] text-foreground-subtle/70">
              {isChecking
                ? "Checking GitHub Releases..."
                : checkedTimeLabel
                  ? `Last checked at ${checkedTimeLabel}`
                  : "Manual by default. Click Check Now to query GitHub Releases."}
            </p>
          </div>

          <Button
            variant="outline"
            size="xs"
            disabled={isChecking}
            onClick={() => void checkNow({ force: true })}
            className="shrink-0"
          >
            <RefreshCw className={cn("size-3", isChecking && "animate-spin")} />
            <span>{isChecking ? "Checking..." : "Check Now"}</span>
          </Button>
        </div>

        {updateInfo?.error ? (
          <p
            className={cn(
              "mt-2 border-t border-border/60 pt-2 text-[11px] leading-snug",
              updateInfo.status === "error" ? "text-status-error" : "text-foreground-subtle/75"
            )}
          >
            {updateInfo.error}
          </p>
        ) : null}
      </section>

      {/* Available Release Card */}
      {isUpdateAvailable && latest && latestVersionTag && primaryDownloadUrl ? (
        <section className="space-y-3 rounded-md border border-accent-warm/35 bg-panel/50 p-3.5">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0 space-y-0.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <h3 className="text-xs font-semibold text-foreground">Loreloom {latestVersionTag}</h3>
                {latest.prerelease ? <Badge variant="muted">Pre-release</Badge> : null}
                {isDismissed ? <Badge variant="muted">Skipped</Badge> : null}
              </div>
              {publishedDateLabel ? (
                <p className="font-mono text-[10px] text-foreground-subtle/70">Published {publishedDateLabel}</p>
              ) : null}
            </div>

            {isDismissed ? (
              <div className="flex items-center gap-1.5">
                <span className="font-mono text-[10px] text-foreground-subtle/70">Skipped {latestVersionTag}</span>
                <Button
                  variant="ghost"
                  size="xs"
                  disabled={isSavingSettings}
                  onClick={() => void clearDismissedUpdate()}
                >
                  Restore
                </Button>
              </div>
            ) : (
              <Button
                variant="ghost"
                size="xs"
                disabled={isSavingSettings}
                onClick={() => void dismissCurrentUpdate()}
                className="text-muted-foreground hover:text-foreground"
              >
                Skip this version
              </Button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <a
              href={primaryDownloadUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex h-7 items-center justify-center gap-1.5 rounded-md border border-accent-warm/40 bg-accent-warm-soft px-2.5 text-[11px] font-medium text-accent-warm shadow-xs transition-colors outline-none hover:bg-accent-warm/20 focus-visible:ring-1 focus-visible:ring-ring"
            >
              <Download className="size-3.5 shrink-0" />
              <span>Download {latestVersionTag}</span>
            </a>

            <a
              href={latest.releaseUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex h-7 items-center justify-center gap-1.5 rounded-md border border-border/70 bg-transparent px-2.5 text-[11px] font-medium text-foreground transition-colors outline-none hover:bg-surface-hover focus-visible:ring-1 focus-visible:ring-ring"
            >
              <span>Release Notes</span>
              <ExternalLink className="size-3 shrink-0 text-muted-foreground" />
            </a>
          </div>

          {recommendedAsset ? (
            <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-foreground-subtle/75">
              <span className="truncate">{recommendedAsset.name}</span>
              {recommendedSize ? (
                <>
                  <span className="text-border-strong">·</span>
                  <span className="shrink-0">{recommendedSize}</span>
                </>
              ) : null}
            </div>
          ) : null}

          {otherAssets.length > 0 ? (
            <div className="space-y-1.5 border-t border-border/70 pt-2.5">
              <div className="font-mono text-[10px] uppercase tracking-[0.06em] text-foreground-subtle/70">
                {recommendedAsset ? "Other platform downloads" : "Platform downloads"}
              </div>
              <div className="divide-y divide-border/60 overflow-hidden rounded-md border border-border bg-background/45">
                {otherAssets.map(asset => {
                  const assetSize = formatFileSize(asset.sizeBytes)
                  return (
                    <a
                      key={asset.downloadUrl}
                      href={asset.downloadUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-[11px] text-foreground transition-colors hover:bg-surface-hover/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
                    >
                      <span className="truncate font-mono">{asset.name}</span>
                      <span className="flex shrink-0 items-center gap-1.5 font-mono text-[10px] text-foreground-subtle/70">
                        {assetSize ? <span>{assetSize}</span> : null}
                        <Download className="size-3 text-muted-foreground" />
                      </span>
                    </a>
                  )
                })}
              </div>
            </div>
          ) : null}
        </section>
      ) : null}

      {/* Update Preferences */}
      <section className="space-y-2.5 border-t border-border/80 pt-5">
        <h3 className="text-xs font-semibold text-foreground">Update Preferences</h3>

        <UpdateToggleRow
          checked={updateSettings.checkOnStartup}
          disabled={isSavingSettings}
          onCheckedChange={next => void onUpdateSettings({ updates: { checkOnStartup: next } })}
          label="Check for updates on startup"
          description="Off by default. Check GitHub Releases once when Loreloom opens."
        />

        <UpdateToggleRow
          checked={updateSettings.includePrereleases}
          disabled={isSavingSettings}
          onCheckedChange={next => void onUpdateSettings({ updates: { includePrereleases: next } })}
          label="Include pre-releases"
          description="Include beta and pre-release builds when checking for updates."
        />

        {hasUnmatchedDismissedVersion && updateSettings.dismissedVersion ? (
          <div className="flex items-center justify-between gap-3 rounded-md border border-border bg-panel/35 px-3.5 py-2">
            <span className="text-[11px] text-foreground-subtle/75">
              Skipped reminder for{" "}
              <span className="font-mono text-foreground">{formatVersionTag(updateSettings.dismissedVersion)}</span>.
            </span>
            <Button variant="ghost" size="xs" disabled={isSavingSettings} onClick={() => void clearDismissedUpdate()}>
              Clear
            </Button>
          </div>
        ) : null}
      </section>

      <p className="text-[11px] leading-snug text-foreground-subtle/60">
        Downloads open GitHub Releases directly. Loreloom never downloads or installs updates automatically.
      </p>
    </div>
  )
}
