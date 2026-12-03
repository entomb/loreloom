import { useMemo, useState } from "react"
import type { FormEvent } from "react"
import {
  AlertCircle,
  Check,
  ChevronRight,
  Download,
  ExternalLink,
  FileText,
  Loader2,
  RefreshCw,
  Search,
  Trash2,
  X,
} from "lucide-react"
import type { DiscoveredSkill, RemoteSkillResult } from "@shared/domain-types"
import { Button } from "@/components/ui/button"
import type { SkillsController } from "@/hooks/use-skills"
import { cn } from "@/lib/utils"

const WRITING_QUICK_CHIPS: readonly string[] = ["anti ai", "writing", "copywriting", "editorial", "markdown"]

export interface SkillsSettingsSectionProps {
  skillsController: SkillsController
  enabledSkillIds: readonly string[]
  isSavingSettings: boolean
  onToggleSkill: (skillId: string, enabled: boolean) => void
}

function formatInstalls(installs: number | null): string | null {
  if (installs === null || !Number.isFinite(installs)) {
    return null
  }
  if (installs >= 1_000_000) {
    return `${(installs / 1_000_000).toFixed(1).replace(/\.0$/, "")}M installs`
  }
  if (installs >= 1_000) {
    return `${(installs / 1_000).toFixed(1).replace(/\.0$/, "")}k installs`
  }
  return `${installs} ${installs === 1 ? "install" : "installs"}`
}

function getSourceTagLabel(skill: DiscoveredSkill): string {
  switch (skill.source) {
    case "loreloom": {
      return "Installed"
    }
    case "workspace": {
      return "Workspace"
    }
    case "local": {
      return "Local"
    }
  }
}

function SkillSwitch({
  checked,
  onCheckedChange,
  ariaLabel,
  disabled = false,
}: {
  checked: boolean
  onCheckedChange: (next: boolean) => void
  ariaLabel: string
  disabled?: boolean
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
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
  )
}

interface SkillPreviewState {
  content: string | null
  isLoading: boolean
  error: string | null
}

function SkillRow({
  skill,
  isPreviewOpen,
  preview,
  isRemoving,
  disabledToggle,
  onTogglePreview,
  onToggleEnabled,
  onRemove,
}: {
  skill: DiscoveredSkill
  isPreviewOpen: boolean
  preview: SkillPreviewState | undefined
  isRemoving: boolean
  disabledToggle: boolean
  onTogglePreview: () => void
  onToggleEnabled: (next: boolean) => void
  onRemove?: () => void
}) {
  const sourceTag = getSourceTagLabel(skill)

  return (
    <div className={cn("transition-opacity", !skill.enabled && "opacity-80")}>
      <div className="flex items-start justify-between gap-3 px-3.5 py-2.5">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={onTogglePreview}
              aria-expanded={isPreviewOpen}
              className="truncate text-left text-xs font-medium text-foreground transition-colors hover:text-accent-warm focus-visible:underline focus-visible:outline-none"
            >
              {skill.name}
            </button>
            <span
              title={skill.sourceLabel}
              className="rounded border border-border bg-muted/50 px-1.5 py-0 font-mono text-[10px] text-muted-foreground"
            >
              {sourceTag}
            </span>
            {skill.packageRef ? (
              <span className="truncate font-mono text-[10px] text-muted-foreground/85">{skill.packageRef}</span>
            ) : skill.source === "local" ? (
              <span className="truncate font-mono text-[10px] text-muted-foreground/75">{skill.sourceLabel}</span>
            ) : null}
          </div>
          {skill.description ? (
            <p className="mt-0.5 line-clamp-2 text-[11px] leading-snug text-muted-foreground">{skill.description}</p>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1.5 pt-0.5">
          <button
            type="button"
            onClick={onTogglePreview}
            aria-label={`${isPreviewOpen ? "Hide" : "Preview"} SKILL.md for ${skill.name}`}
            aria-expanded={isPreviewOpen}
            title="Preview SKILL.md"
            className={cn(
              "inline-flex size-6 items-center justify-center rounded border transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring",
              isPreviewOpen
                ? "border-border-strong bg-surface text-foreground"
                : "border-transparent text-muted-foreground hover:border-border hover:bg-surface-hover/70 hover:text-foreground"
            )}
          >
            <FileText className="size-3.5" />
          </button>

          {skill.removable && onRemove ? (
            <button
              type="button"
              onClick={onRemove}
              disabled={isRemoving}
              aria-label={`Remove ${skill.name}`}
              title="Remove installed skill"
              className="inline-flex size-6 items-center justify-center rounded border border-transparent text-muted-foreground transition-colors outline-none hover:border-status-error/30 hover:bg-status-error/10 hover:text-status-error focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-45"
            >
              {isRemoving ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
            </button>
          ) : null}

          <SkillSwitch
            checked={skill.enabled}
            onCheckedChange={onToggleEnabled}
            ariaLabel={`Enable skill ${skill.name}`}
            disabled={disabledToggle}
          />
        </div>
      </div>

      {isPreviewOpen ? (
        <div className="border-t border-border/60 bg-background/60 px-3.5 py-2.5">
          <div className="mb-1.5 flex items-center justify-between gap-2 font-mono text-[10px] text-muted-foreground">
            <span title={skill.filePath} className="truncate">
              {skill.filePath}
            </span>
            <span className="shrink-0">SKILL.md</span>
          </div>
          {preview?.isLoading ? (
            <div className="flex items-center gap-1.5 py-3 text-[11px] text-muted-foreground">
              <Loader2 className="size-3 animate-spin" />
              <span>Loading SKILL.md...</span>
            </div>
          ) : preview?.error ? (
            <div className="py-1 text-[11px] text-status-error">{preview.error}</div>
          ) : (
            <pre className="max-h-56 overflow-y-auto whitespace-pre-wrap break-words rounded border border-border/70 bg-panel/50 p-2.5 font-mono text-[11px] leading-relaxed text-foreground/90">
              {preview?.content ?? ""}
            </pre>
          )}
        </div>
      ) : null}
    </div>
  )
}

/**
 * Calm monochrome Skills tab inside SettingsModal for toggling installed/workspace/local skills,
 * previewing SKILL.md instructions, and searching/installing writing skills from skills.sh.
 */
export function SkillsSettingsSection({
  skillsController,
  enabledSkillIds,
  isSavingSettings,
  onToggleSkill,
}: SkillsSettingsSectionProps) {
  const {
    skills,
    isLoading,
    error,
    searchQuery,
    searchResults,
    isSearching,
    searchError,
    installingRef,
    removingId,
    refreshSkills,
    searchSkills,
    installSkill,
    removeSkill,
    readSkillContent,
    clearError,
    clearSearchError,
  } = skillsController

  const [localSearch, setLocalSearch] = useState("")
  const [catalogInput, setCatalogInput] = useState(searchQuery)
  const [localDisclosureOpen, setLocalDisclosureOpen] = useState(false)
  const [openPreviewId, setOpenPreviewId] = useState<string | null>(null)
  const [previewById, setPreviewById] = useState<Record<string, SkillPreviewState>>({})

  const installedAndWorkspaceSkills = useMemo(
    () => skills.filter(skill => skill.source === "loreloom" || skill.source === "workspace"),
    [skills]
  )

  const localSkills = useMemo(() => skills.filter(skill => skill.source === "local"), [skills])
  const enabledLocalCount = useMemo(() => localSkills.filter(skill => skill.enabled).length, [localSkills])

  const filteredLocalSkills = useMemo(() => {
    const needle = localSearch.trim().toLowerCase()
    if (!needle) {
      return localSkills
    }
    return localSkills.filter(
      skill =>
        skill.name.toLowerCase().includes(needle) ||
        skill.description.toLowerCase().includes(needle) ||
        skill.sourceLabel.toLowerCase().includes(needle) ||
        skill.id.toLowerCase().includes(needle)
    )
  }, [localSearch, localSkills])

  const installedPackageRefs = useMemo(() => {
    const refs = new Set<string>()
    for (const skill of skills) {
      if (skill.source === "loreloom" && skill.packageRef) {
        refs.add(skill.packageRef.toLowerCase())
      }
    }
    return refs
  }, [skills])

  const isRemoteResultInstalled = (result: RemoteSkillResult): boolean =>
    installedPackageRefs.has(result.packageRef.toLowerCase())

  const handleTogglePreview = async (skill: DiscoveredSkill): Promise<void> => {
    if (openPreviewId === skill.id) {
      setOpenPreviewId(null)
      return
    }
    setOpenPreviewId(skill.id)

    const existing = previewById[skill.id]
    if (existing && (existing.content !== null || existing.isLoading)) {
      return
    }

    setPreviewById(prev => ({
      ...prev,
      [skill.id]: { content: null, isLoading: true, error: null },
    }))
    try {
      const response = await readSkillContent(skill.id)
      setPreviewById(prev => ({
        ...prev,
        [skill.id]: { content: response.content, isLoading: false, error: null },
      }))
    } catch (readError) {
      setPreviewById(prev => ({
        ...prev,
        [skill.id]: {
          content: null,
          isLoading: false,
          error: readError instanceof Error ? readError.message : "Failed to read SKILL.md",
        },
      }))
    }
  }

  const handleCatalogSubmit = (event: FormEvent): void => {
    event.preventDefault()
    void searchSkills(catalogInput)
  }

  const handleQuickChip = (chip: string): void => {
    setCatalogInput(chip)
    void searchSkills(chip)
  }

  const handleRemoveSkill = async (skill: DiscoveredSkill): Promise<void> => {
    if (openPreviewId === skill.id) {
      setOpenPreviewId(null)
    }
    await removeSkill(skill.id)
  }

  const activeSkillsCount = enabledSkillIds.length
  const localSummary = localSkills.length === 0 ? "None found" : `${enabledLocalCount}/${localSkills.length} enabled`

  return (
    <div className="space-y-6">
      {error ? (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 rounded-md border border-status-error/30 bg-status-error/10 px-3.5 py-2 text-xs text-status-error"
        >
          <div className="flex min-w-0 items-center gap-2">
            <AlertCircle className="size-3.5 shrink-0" />
            <span className="break-words">{error}</span>
          </div>
          <button
            type="button"
            aria-label="Dismiss skills error"
            onClick={clearError}
            className="shrink-0 rounded p-0.5 hover:bg-status-error/15"
          >
            <X className="size-3.5" />
          </button>
        </div>
      ) : null}

      {/* Active & Installed Skills */}
      <section className="space-y-2.5">
        <div className="flex items-baseline justify-between gap-2">
          <div>
            <h3 className="text-xs font-semibold text-foreground">Active &amp; Installed Skills</h3>
            <p className="mt-0.5 text-[11px] text-muted-foreground">
              Enabled skills guide the writing assistant on every turn. Disabled skills never enter agent context.
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <span className="font-mono text-[11px] text-muted-foreground">{activeSkillsCount} active</span>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Refresh skills list"
              disabled={isLoading}
              onClick={() => void refreshSkills()}
            >
              <RefreshCw className={cn("size-3.5", isLoading && "animate-spin")} />
            </Button>
          </div>
        </div>

        {installedAndWorkspaceSkills.length > 0 ? (
          <div className="divide-y divide-border/70 overflow-hidden rounded-md border border-border bg-panel/35">
            {installedAndWorkspaceSkills.map(skill => (
              <SkillRow
                key={skill.id}
                skill={skill}
                isPreviewOpen={openPreviewId === skill.id}
                preview={previewById[skill.id]}
                isRemoving={removingId === skill.id}
                disabledToggle={isSavingSettings}
                onTogglePreview={() => void handleTogglePreview(skill)}
                onToggleEnabled={next => onToggleSkill(skill.id, next)}
                onRemove={skill.removable ? () => void handleRemoveSkill(skill) : undefined}
              />
            ))}
          </div>
        ) : (
          <div className="rounded-md border border-dashed border-border bg-panel/30 px-3.5 py-3 text-[11px] text-muted-foreground">
            {isLoading
              ? "Scanning installed and workspace skills..."
              : "No Loreloom-installed or workspace skills yet. Install a writing skill from skills.sh below or enable a local skill."}
          </div>
        )}

        {/* Collapsible Local Auto-Discovered Skills */}
        <div className="overflow-hidden rounded-md border border-border bg-panel/35">
          <button
            type="button"
            aria-expanded={localDisclosureOpen}
            aria-controls="settings-local-skills-list"
            onClick={() => setLocalDisclosureOpen(open => !open)}
            className="flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-surface-hover/50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <div className="flex min-w-0 items-center gap-2">
              <ChevronRight
                className={cn(
                  "size-3.5 shrink-0 text-muted-foreground transition-transform duration-150",
                  localDisclosureOpen && "rotate-90"
                )}
              />
              <div className="min-w-0">
                <div className="truncate text-xs font-medium text-foreground">Local Auto-Discovered Skills</div>
                <div className="truncate text-[11px] text-muted-foreground">
                  Off by default — enable only the writing skills you want
                </div>
              </div>
            </div>
            <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{localSummary}</span>
          </button>

          {localDisclosureOpen ? (
            <div id="settings-local-skills-list" className="space-y-2.5 border-t border-border/70 px-3.5 py-3">
              {localSkills.length > 0 ? (
                <>
                  <div className="relative">
                    <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
                    <input
                      type="text"
                      value={localSearch}
                      onChange={event => setLocalSearch(event.target.value)}
                      placeholder="Filter local skills by name, description, or source..."
                      aria-label="Filter local skills"
                      className="h-8 w-full rounded-md border border-border bg-background pr-3 pl-8 text-xs text-foreground placeholder:text-muted-foreground outline-none focus:border-ring"
                    />
                  </div>

                  {filteredLocalSkills.length === 0 ? (
                    <div className="py-4 text-center text-[11px] text-muted-foreground">
                      No local skills match &ldquo;{localSearch}&rdquo;.
                    </div>
                  ) : (
                    <div className="max-h-72 divide-y divide-border/60 overflow-y-auto rounded-md border border-border bg-background/45">
                      {filteredLocalSkills.map(skill => (
                        <SkillRow
                          key={skill.id}
                          skill={skill}
                          isPreviewOpen={openPreviewId === skill.id}
                          preview={previewById[skill.id]}
                          isRemoving={false}
                          disabledToggle={isSavingSettings}
                          onTogglePreview={() => void handleTogglePreview(skill)}
                          onToggleEnabled={next => onToggleSkill(skill.id, next)}
                        />
                      ))}
                    </div>
                  )}
                </>
              ) : (
                <p className="text-[11px] text-muted-foreground">
                  No local skills found in <code className="font-mono text-[10px]">~/.agents/skills</code>,{" "}
                  <code className="font-mono text-[10px]">~/.config/opencode/skills</code>,{" "}
                  <code className="font-mono text-[10px]">~/.claude/skills</code>, or{" "}
                  <code className="font-mono text-[10px]">~/.gemini/config/skills</code>.
                </p>
              )}
            </div>
          ) : null}
        </div>
      </section>

      {/* Discover on skills.sh */}
      <section className="space-y-3 border-t border-border/80 pt-5">
        <div>
          <h3 className="text-xs font-semibold text-foreground">Discover on skills.sh</h3>
          <p className="mt-0.5 text-[11px] text-muted-foreground">
            Search open writing skills and install them cleanly into Loreloom without altering your other tools.
          </p>
        </div>

        <form onSubmit={handleCatalogSubmit} className="flex items-center gap-2">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <input
              type="text"
              value={catalogInput}
              onChange={event => setCatalogInput(event.target.value)}
              placeholder="Search skills.sh (e.g. anti ai, copywriting, editorial)..."
              aria-label="Search skills.sh"
              className="h-8 w-full rounded-md border border-border bg-background pr-3 pl-8 text-xs text-foreground placeholder:text-muted-foreground outline-none focus:border-ring"
            />
          </div>
          <Button type="submit" variant="outline" size="sm" disabled={isSearching || !catalogInput.trim()}>
            {isSearching ? <Loader2 className="size-3.5 animate-spin" /> : <Search className="size-3.5" />}
            <span>Search</span>
          </Button>
        </form>

        {/* Quick Writing Chips */}
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-mono text-[10px] text-muted-foreground">Try:</span>
          {WRITING_QUICK_CHIPS.map(chip => {
            const isActiveChip = searchQuery.trim().toLowerCase() === chip
            return (
              <button
                key={chip}
                type="button"
                onClick={() => handleQuickChip(chip)}
                className={cn(
                  "rounded-md border px-2 py-0.5 font-mono text-[10px] transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring",
                  isActiveChip
                    ? "border-border-strong bg-surface text-foreground"
                    : "border-border bg-panel/45 text-muted-foreground hover:border-border-strong hover:text-foreground"
                )}
              >
                {chip}
              </button>
            )
          })}
        </div>

        {searchError ? (
          <div
            role="alert"
            className="flex items-center justify-between gap-2 rounded-md border border-status-error/30 bg-status-error/10 px-3 py-2 text-[11px] text-status-error"
          >
            <div className="flex min-w-0 items-center gap-2">
              <AlertCircle className="size-3.5 shrink-0" />
              <span className="break-words">{searchError}</span>
            </div>
            <button
              type="button"
              aria-label="Dismiss search error"
              onClick={clearSearchError}
              className="shrink-0 rounded p-0.5 hover:bg-status-error/15"
            >
              <X className="size-3" />
            </button>
          </div>
        ) : null}

        {isSearching ? (
          <div className="flex items-center gap-2 rounded-md border border-border bg-panel/35 px-3.5 py-4 text-xs text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin" />
            <span>Searching skills.sh for &ldquo;{catalogInput.trim()}&rdquo;...</span>
          </div>
        ) : searchResults.length > 0 ? (
          <div className="divide-y divide-border/70 overflow-hidden rounded-md border border-border bg-panel/35">
            {searchResults.map(result => {
              const alreadyInstalled = isRemoteResultInstalled(result)
              const isInstallingThis = installingRef === result.packageRef
              const installsLabel = formatInstalls(result.installs)

              return (
                <div key={result.packageRef} className="flex items-start justify-between gap-3 px-3.5 py-2.5">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-baseline gap-2">
                      <span className="truncate text-xs font-medium text-foreground">{result.name}</span>
                      <span className="truncate font-mono text-[10px] text-muted-foreground">
                        {result.owner}/{result.repo}
                      </span>
                      {installsLabel ? (
                        <span className="shrink-0 font-mono text-[10px] text-muted-foreground/80">{installsLabel}</span>
                      ) : null}
                    </div>
                    {result.description ? (
                      <p className="mt-0.5 line-clamp-2 text-[11px] leading-snug text-muted-foreground">
                        {result.description}
                      </p>
                    ) : null}
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <a
                      href={result.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label={`Open ${result.name} on skills.sh`}
                      title="View on skills.sh"
                      className="inline-flex size-7 items-center justify-center rounded-md border border-transparent text-muted-foreground transition-colors hover:border-border hover:bg-surface-hover/70 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    >
                      <ExternalLink className="size-3.5" />
                    </a>
                    <Button
                      variant={alreadyInstalled ? "secondary" : "outline"}
                      size="xs"
                      disabled={alreadyInstalled || installingRef !== null}
                      onClick={() => void installSkill(result.packageRef, true)}
                    >
                      {isInstallingThis ? (
                        <>
                          <Loader2 className="size-3 animate-spin" />
                          <span>Installing...</span>
                        </>
                      ) : alreadyInstalled ? (
                        <>
                          <Check className="size-3" />
                          <span>Installed</span>
                        </>
                      ) : (
                        <>
                          <Download className="size-3" />
                          <span>Install</span>
                        </>
                      )}
                    </Button>
                  </div>
                </div>
              )
            })}
          </div>
        ) : searchQuery.trim() && !searchError ? (
          <div className="rounded-md border border-dashed border-border bg-panel/30 px-3.5 py-4 text-center text-[11px] text-muted-foreground">
            No skills found on skills.sh for &ldquo;{searchQuery.trim()}&rdquo;.
          </div>
        ) : null}
      </section>
    </div>
  )
}
