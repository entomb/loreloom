import { useMemo, useState } from "react"
import { Popover as BasePopover } from "@base-ui/react/popover"
import { Command } from "cmdk"
import { Brain, Check, ChevronDown, Clock, Loader2, Search, Settings2, Sparkles, Star, X, Zap } from "lucide-react"
import type { AgentModelOption, AgentModelRef } from "@shared/domain-types"
import { encodeModelKey } from "@/lib/studio-format"
import { cn } from "@/lib/utils"

export interface ModelPickerProps {
  models: readonly AgentModelOption[]
  selectedModel: AgentModelRef | null
  pinnedModels: readonly AgentModelRef[]
  recentModels?: readonly AgentModelRef[]
  disabledProviders?: readonly string[]
  isLoadingStatus: boolean
  isRuntimeReady: boolean
  disabled?: boolean
  side?: "top" | "bottom"
  align?: "start" | "center" | "end"
  variant?: "default" | "composer"
  onSelectModel: (model: AgentModelRef) => void
  onTogglePinModel: (model: AgentModelRef) => void
  onOpenAiSettings: () => void
}

export type ModelFilterChip = "all" | "free" | "flash"

const MAX_RECOMMENDED_MODELS = 6
const MAJOR_FAMILY_ORDER = [
  "Claude",
  "GPT",
  "Gemini",
  "DeepSeek",
  "Qwen",
  "GLM",
  "Kimi",
  "MiniMax",
  "HY",
  "Llama",
  "Grok",
  "Mistral",
] as const
const MAJOR_FAMILY_RANK = new Map<string, number>(MAJOR_FAMILY_ORDER.map((family, idx) => [family, idx]))
const SPOTLIGHT_FRONTIER_FAMILIES = new Set(["HY", "MiniMax", "Kimi", "GLM"])
const EXCLUDED_RECOMMENDED_PATTERN = /\bfable\b|\bastra\b/i

const ITEM_CLASS =
  "group/item flex cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-sm text-foreground outline-none transition-colors data-[selected=true]:bg-surface-hover"

const GROUP_CLASS =
  "mt-1 first:mt-0 [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:tracking-[0.06em] [&_[cmdk-group-heading]]:text-muted-foreground [&_[cmdk-group-heading]]:uppercase"

export function isFlashModel(model: Pick<AgentModelOption, "modelID" | "name">): boolean {
  const haystack = `${model.modelID} ${model.name}`.toLowerCase()
  return haystack.includes("flash")
}

export function filterPickerModels(
  models: readonly AgentModelOption[],
  filterChip: ModelFilterChip,
  isSearching: boolean
): AgentModelOption[] {
  return models.filter(model => {
    if (!isSearching && (model.status === "deprecated" || model.supportsTools === false)) {
      return false
    }
    if (filterChip === "free" && !model.free) {
      return false
    }
    if (filterChip === "flash" && !isFlashModel(model)) {
      return false
    }
    return true
  })
}

function isExcludedFromRecommended(model: Pick<AgentModelOption, "modelID" | "name" | "rawFamily">): boolean {
  return (
    EXCLUDED_RECOMMENDED_PATTERN.test(model.modelID) ||
    EXCLUDED_RECOMMENDED_PATTERN.test(model.name) ||
    (typeof model.rawFamily === "string" && EXCLUDED_RECOMMENDED_PATTERN.test(model.rawFamily))
  )
}

function findNewestSpotlightModel(eligible: readonly AgentModelOption[]): AgentModelOption | null {
  let best: AgentModelOption | null = null
  for (const candidate of eligible) {
    if (!SPOTLIGHT_FRONTIER_FAMILIES.has(candidate.family || "Other")) {
      continue
    }
    if (!best) {
      best = candidate
      continue
    }
    const candidateDate = candidate.releaseDate ?? null
    const bestDate = best.releaseDate ?? null
    if (candidateDate && (!bestDate || candidateDate > bestDate)) {
      best = candidate
    }
  }
  return best
}

function formatReleaseHint(releaseDate?: string | null): string | null {
  if (!releaseDate || releaseDate.length < 7) {
    return null
  }
  return releaseDate.slice(0, 7)
}

function getNormalizedModelBaseKey(model: AgentModelOption): string {
  const withoutSuffix = model.modelID
    .trim()
    .toLowerCase()
    .replace(/(?::[a-z0-9._-]+|@[a-z0-9._-]+)+$/i, "")
  const segments = withoutSuffix.split("/").filter(Boolean)
  const base = segments[segments.length - 1] ?? withoutSuffix
  return `${model.family ?? "Other"}::${base.replace(/(\d)\.(\d)/g, "$1-$2")}`
}

/**
 * Selects up to `MAX_RECOMMENDED_MODELS` balanced recommendations across frontier families,
 * excluding internal `fable`/`astra` aliases and ensuring at least one slot from `HY`/`MiniMax`/`Kimi`/`GLM`.
 */
export function selectRecommendedModels(
  models: readonly AgentModelOption[],
  excludedKeys: ReadonlySet<string> = new Set()
): AgentModelOption[] {
  const eligible = models.filter(
    item =>
      !excludedKeys.has(encodeModelKey(item)) &&
      !isExcludedFromRecommended(item) &&
      item.status !== "deprecated" &&
      item.supportsTools !== false &&
      item.status !== "alpha"
  )
  if (eligible.length === 0) {
    return []
  }

  // Group eligible models by family (preserving server newest-first order inside each family).
  const byFamily = new Map<string, AgentModelOption[]>()
  for (const model of eligible) {
    const family = model.family || "Other"
    const list = byFamily.get(family)
    if (list) {
      list.push(model)
    } else {
      byFamily.set(family, [model])
    }
  }

  const orderedFamilies = [...byFamily.keys()].toSorted((a, b) => {
    if (a === "Other" || b === "Other") {
      return a === "Other" ? 1 : -1
    }
    const aMajor = MAJOR_FAMILY_RANK.has(a)
    const bMajor = MAJOR_FAMILY_RANK.has(b)
    if (aMajor !== bMajor) {
      return aMajor ? -1 : 1
    }
    const aDate = byFamily.get(a)?.[0]?.releaseDate ?? null
    const bDate = byFamily.get(b)?.[0]?.releaseDate ?? null
    if (aDate !== bDate) {
      if (aDate && bDate) {
        return bDate.localeCompare(aDate)
      }
      return aDate ? -1 : 1
    }
    const aRank = MAJOR_FAMILY_RANK.get(a) ?? Number.MAX_SAFE_INTEGER
    const bRank = MAJOR_FAMILY_RANK.get(b) ?? Number.MAX_SAFE_INTEGER
    if (aRank !== bRank) {
      return aRank - bRank
    }
    return a.localeCompare(b, undefined, { sensitivity: "base" })
  })

  const picked: AgentModelOption[] = []
  const pickedKeys = new Set<string>()
  const pickedBaseKeys = new Set<string>()
  const familyCursor = new Map<string, number>()

  // Round-robin across distinct families (up to 2 per family, capped at 6 total) for balanced diversity.
  for (let round = 0; round < 2 && picked.length < MAX_RECOMMENDED_MODELS; round += 1) {
    for (const family of orderedFamilies) {
      if (picked.length >= MAX_RECOMMENDED_MODELS) {
        break
      }
      if (round === 1 && !MAJOR_FAMILY_RANK.has(family)) {
        continue
      }
      const candidates = byFamily.get(family) ?? []
      let idx = familyCursor.get(family) ?? 0
      while (idx < candidates.length) {
        const candidate = candidates[idx]
        idx += 1
        if (!candidate) {
          continue
        }
        const key = encodeModelKey(candidate)
        const baseKey = getNormalizedModelBaseKey(candidate)
        if (!pickedKeys.has(key) && !pickedBaseKeys.has(baseKey)) {
          picked.push(candidate)
          pickedKeys.add(key)
          pickedBaseKeys.add(baseKey)
          break
        }
      }
      familyCursor.set(family, idx)
    }
  }

  // Guarantee at least one slot for the newest eligible HY/MiniMax/Kimi/GLM model when available.
  const hasSpotlightModel = picked.some(item => SPOTLIGHT_FRONTIER_FAMILIES.has(item.family || "Other"))
  if (!hasSpotlightModel) {
    const spotlightModel = findNewestSpotlightModel(eligible)
    if (spotlightModel) {
      if (picked.length < MAX_RECOMMENDED_MODELS) {
        picked.push(spotlightModel)
      } else {
        picked[picked.length - 1] = spotlightModel
      }
    }
  }

  return picked
}

interface ModelRowProps {
  model: AgentModelOption
  valuePrefix: "pinned" | "recent" | "recommended" | "family"
  isSelected: boolean
  isPinned: boolean
  showProviderName?: boolean
  onSelect: () => void
  onTogglePin: () => void
}

function ModelOptionRow({
  model,
  valuePrefix,
  isSelected,
  isPinned,
  showProviderName = false,
  onSelect,
  onTogglePin,
}: ModelRowProps) {
  const flash = isFlashModel(model)
  const releaseHint = formatReleaseHint(model.releaseDate)
  const isDeprecated = model.status === "deprecated"
  const noTools = model.supportsTools === false
  const searchValue = `${valuePrefix} ${model.name} ${model.modelID} ${model.providerName} ${model.providerID}${
    model.family ? ` ${model.family}` : ""
  }${model.rawFamily ? ` ${model.rawFamily}` : ""}${model.free ? " free" : ""}${flash ? " flash" : ""}${
    model.reasoning ? " reasoning" : ""
  }${isDeprecated ? " deprecated" : ""}`

  return (
    <Command.Item value={searchValue} onSelect={onSelect} className={ITEM_CLASS}>
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        <span className="flex size-3.5 shrink-0 items-center justify-center">
          {isSelected ? <Check className="size-3.5 text-accent-warm" /> : null}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span
              className={cn(
                "truncate text-xs",
                isSelected ? "font-semibold text-foreground" : "font-medium",
                isDeprecated && "text-muted-foreground"
              )}
            >
              {model.name}
            </span>
            {model.reasoning ? (
              <span title="Reasoning model" className="inline-flex shrink-0 items-center text-foreground-subtle/60">
                <Brain className="size-2.5" />
              </span>
            ) : null}
          </div>
          <div className="flex items-center gap-1 truncate font-mono text-xs text-muted-foreground">
            {showProviderName ? (
              <>
                <span className="shrink-0 text-foreground/75">{model.providerName}</span>
                <span className="opacity-50">·</span>
              </>
            ) : null}
            <span className="truncate">{model.modelID}</span>
            {releaseHint ? <span className="shrink-0 text-foreground-subtle/60">· {releaseHint}</span> : null}
          </div>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {isDeprecated ? (
          <span className="rounded border border-border bg-muted/65 px-1 py-0.2 font-mono text-xs text-foreground-subtle/70">
            deprecated
          </span>
        ) : null}
        {noTools ? (
          <span className="rounded border border-border bg-muted/65 px-1 py-0.2 font-mono text-xs text-foreground-subtle/70">
            no tools
          </span>
        ) : null}
        {model.free ? (
          <span className="rounded border border-status-ok/35 bg-status-ok/10 px-1 py-0.2 font-mono text-xs font-medium text-status-ok">
            free
          </span>
        ) : null}
        {flash ? (
          <span className="inline-flex items-center gap-0.5 rounded border border-accent-warm/35 bg-accent-warm-soft px-1 py-0.2 font-mono text-xs font-medium text-accent-warm">
            <Zap className="size-2.5" />
            <span>flash</span>
          </span>
        ) : null}

        <button
          type="button"
          tabIndex={-1}
          aria-label={isPinned ? `Unpin ${model.name}` : `Pin ${model.name} to favorites`}
          aria-pressed={isPinned}
          title={isPinned ? "Remove from pinned favorites" : "Pin to favorites"}
          onMouseDown={event => {
            // Keep focus in the cmdk search input so keyboard filtering is uninterrupted.
            event.preventDefault()
          }}
          onClick={event => {
            event.stopPropagation()
            onTogglePin()
          }}
          className={cn(
            "flex size-5 items-center justify-center rounded transition-colors hover:bg-background/80",
            isPinned
              ? "text-accent-warm"
              : "text-muted-foreground/45 opacity-60 hover:text-foreground group-hover/item:opacity-100"
          )}
        >
          <Star className={cn("size-3", isPinned && "fill-current")} />
        </button>
      </div>
    </Command.Item>
  )
}

/**
 * Searchable, keyboard-navigable `cmdk` popover for selecting an OpenCode provider/model,
 * organized by Pinned, Recent, Recommended, and Family groups with quick filters.
 */
export function ModelPicker({
  models,
  selectedModel,
  pinnedModels,
  recentModels = [],
  disabledProviders = [],
  isLoadingStatus,
  isRuntimeReady,
  disabled = false,
  side = "top",
  align = "start",
  variant = "default",
  onSelectModel,
  onTogglePinModel,
  onOpenAiSettings,
}: ModelPickerProps) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState("")
  const [filterChip, setFilterChip] = useState<ModelFilterChip>("all")

  const disabledProviderSet = useMemo(
    () => new Set(disabledProviders.map(id => id.trim().toLowerCase()).filter(Boolean)),
    [disabledProviders]
  )

  const enabledModels = useMemo(
    () => models.filter(item => !disabledProviderSet.has(item.providerID.trim().toLowerCase())),
    [disabledProviderSet, models]
  )

  const isSearching = search.trim().length > 0

  const filteredModels = useMemo(
    () => filterPickerModels(enabledModels, filterChip, isSearching),
    [enabledModels, filterChip, isSearching]
  )

  const allProvidersDisabled = isRuntimeReady && models.length > 0 && enabledModels.length === 0
  const selectedKey = selectedModel ? encodeModelKey(selectedModel) : null

  const activeModelOption = useMemo(() => {
    if (!selectedModel) {
      return null
    }
    return (
      enabledModels.find(
        item => item.providerID === selectedModel.providerID && item.modelID === selectedModel.modelID
      ) ?? null
    )
  }, [enabledModels, selectedModel])

  const pinnedKeySet = useMemo(() => new Set(pinnedModels.map(encodeModelKey)), [pinnedModels])

  const pinnedModelOptions = useMemo(() => {
    if (pinnedModels.length === 0 || filteredModels.length === 0) {
      return []
    }
    const byKey = new Map(filteredModels.map(item => [encodeModelKey(item), item]))
    const resolved: AgentModelOption[] = []
    for (const ref of pinnedModels) {
      const match = byKey.get(encodeModelKey(ref))
      if (match) {
        resolved.push(match)
      }
    }
    return resolved
  }, [filteredModels, pinnedModels])

  const recentModelOptions = useMemo(() => {
    if (isSearching || recentModels.length === 0 || filteredModels.length === 0) {
      return []
    }
    const byKey = new Map(filteredModels.map(item => [encodeModelKey(item), item]))
    const resolved: AgentModelOption[] = []
    for (const ref of recentModels) {
      const key = encodeModelKey(ref)
      if (pinnedKeySet.has(key)) {
        continue
      }
      const match = byKey.get(key)
      if (match) {
        resolved.push(match)
      }
    }
    return resolved
  }, [filteredModels, isSearching, pinnedKeySet, recentModels])

  const recommendedModelOptions = useMemo(() => {
    if (isSearching || filteredModels.length === 0) {
      return []
    }
    const excludedKeys = new Set<string>(pinnedModelOptions.map(encodeModelKey))
    for (const item of recentModelOptions) {
      excludedKeys.add(encodeModelKey(item))
    }
    return selectRecommendedModels(filteredModels, excludedKeys)
  }, [filteredModels, isSearching, pinnedModelOptions, recentModelOptions])

  const familyGroups = useMemo(() => {
    const groups = new Map<string, { id: string; label: string; items: AgentModelOption[] }>()
    for (const model of filteredModels) {
      const familyLabel = model.family || "Other"
      const existing = groups.get(familyLabel)
      if (existing) {
        existing.items.push(model)
      } else {
        groups.set(familyLabel, {
          id: familyLabel,
          label: familyLabel,
          items: [model],
        })
      }
    }

    return [...groups.values()].toSorted((a, b) => {
      if (a.label === "Other" || b.label === "Other") {
        return a.label === "Other" ? 1 : -1
      }
      const aMajor = MAJOR_FAMILY_RANK.has(a.label)
      const bMajor = MAJOR_FAMILY_RANK.has(b.label)
      if (aMajor !== bMajor) {
        return aMajor ? -1 : 1
      }
      const aNewestDate = a.items[0]?.releaseDate ?? null
      const bNewestDate = b.items[0]?.releaseDate ?? null
      if (aNewestDate !== bNewestDate) {
        if (aNewestDate && bNewestDate) {
          return bNewestDate.localeCompare(aNewestDate)
        }
        return aNewestDate ? -1 : 1
      }
      const aRank = MAJOR_FAMILY_RANK.get(a.label) ?? Number.MAX_SAFE_INTEGER
      const bRank = MAJOR_FAMILY_RANK.get(b.label) ?? Number.MAX_SAFE_INTEGER
      if (aRank !== bRank) {
        return aRank - bRank
      }
      return a.label.localeCompare(b.label, undefined, { sensitivity: "base" })
    })
  }, [filteredModels])

  const isTriggerDisabled = disabled || !isRuntimeReady || (models.length === 0 && !allProvidersDisabled)
  const activeIsFlash = activeModelOption ? isFlashModel(activeModelOption) : false

  const handleOpenChange = (nextOpen: boolean): void => {
    setOpen(nextOpen)
    if (!nextOpen) {
      setSearch("")
    }
  }

  const handleSelect = (model: AgentModelOption): void => {
    onSelectModel({ providerID: model.providerID, modelID: model.modelID })
    handleOpenChange(false)
  }

  const isComposerVariant = variant === "composer"
  const triggerTitle = activeModelOption
    ? `${activeModelOption.providerName} · ${activeModelOption.name}`
    : selectedModel
      ? `${selectedModel.providerID} · ${selectedModel.modelID}`
      : allProvidersDisabled
        ? "All providers disabled — enable one in Settings"
        : undefined

  return (
    <BasePopover.Root open={open} onOpenChange={handleOpenChange}>
      <BasePopover.Trigger
        type="button"
        disabled={isTriggerDisabled}
        title={triggerTitle}
        aria-label="Select OpenCode model"
        aria-expanded={open}
        className={cn(
          "flex min-w-0 items-center justify-between gap-1.5 rounded-md border text-left text-xs text-foreground transition-colors outline-none",
          "focus-visible:border-accent-warm focus-visible:ring-1 focus-visible:ring-ring",
          "disabled:cursor-not-allowed disabled:opacity-60",
          isComposerVariant
            ? cn(
                "h-6 max-w-full border-transparent bg-transparent px-1.5 text-muted-foreground hover:border-border/70 hover:bg-surface-hover/75 hover:text-foreground",
                open && "border-accent-warm/70 bg-surface-hover/70 text-foreground"
              )
            : cn(
                "h-7 flex-1 border-border bg-surface px-2 hover:border-border-strong hover:bg-surface-hover/70",
                open && "border-accent-warm/80 bg-surface-hover/60"
              )
        )}
      >
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {isLoadingStatus && models.length === 0 ? (
            <>
              <Loader2 className="size-3 shrink-0 animate-spin text-muted-foreground" />
              <span className="truncate font-mono text-xs text-muted-foreground">Loading models...</span>
            </>
          ) : allProvidersDisabled ? (
            <span
              title="All providers disabled — enable one in Settings"
              className="truncate text-xs text-muted-foreground"
            >
              {isComposerVariant ? "No providers enabled" : "All providers disabled — enable one in Settings"}
            </span>
          ) : activeModelOption ? (
            <>
              {!isComposerVariant ? (
                <span className="shrink-0 rounded bg-muted px-1 py-0.2 font-mono text-xs text-muted-foreground">
                  {activeModelOption.providerName}
                </span>
              ) : null}
              <span
                className={cn(
                  "min-w-0 truncate font-medium",
                  isComposerVariant ? "text-foreground/90" : "text-foreground"
                )}
              >
                {activeModelOption.name}
              </span>
            </>
          ) : selectedModel ? (
            <span className="min-w-0 truncate font-mono text-xs text-foreground">{selectedModel.modelID}</span>
          ) : (
            <span className="truncate font-mono text-xs text-muted-foreground">
              {isRuntimeReady ? "Select model..." : "No models available"}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {activeModelOption?.free ? (
            <span className="rounded border border-status-ok/35 bg-status-ok/10 px-1 py-0.2 font-mono text-xs font-medium text-status-ok">
              free
            </span>
          ) : null}
          {!isComposerVariant && activeIsFlash ? (
            <span className="hidden items-center gap-0.5 rounded border border-accent-warm/35 bg-accent-warm-soft px-1 py-0.2 font-mono text-xs font-medium text-accent-warm sm:inline-flex">
              <Zap className="size-2.5" />
              <span>flash</span>
            </span>
          ) : null}
          <ChevronDown
            className={cn(
              "size-3 shrink-0 text-muted-foreground transition-transform duration-150",
              open && "rotate-180"
            )}
          />
        </div>
      </BasePopover.Trigger>

      <BasePopover.Portal>
        <BasePopover.Positioner side={side} align={align} sideOffset={6} collisionPadding={8} className="z-50">
          <BasePopover.Popup
            className={cn(
              "w-[360px] max-w-[calc(100vw-1.5rem)] overflow-hidden rounded-lg border border-border-strong bg-surface text-foreground shadow-2xl outline-none transition-all duration-100",
              "data-[starting-style]:scale-[0.98] data-[starting-style]:opacity-0",
              "data-[ending-style]:scale-[0.98] data-[ending-style]:opacity-0"
            )}
          >
            {open && allProvidersDisabled ? (
              <div className="flex flex-col items-center gap-2.5 bg-surface px-4 py-6 text-center text-foreground">
                <p className="text-sm font-medium text-foreground">All providers disabled</p>
                <p className="text-xs leading-relaxed text-foreground-subtle/75">
                  Enable a provider in Settings to use chat.
                </p>
                <button
                  type="button"
                  onClick={() => {
                    handleOpenChange(false)
                    onOpenAiSettings()
                  }}
                  className="inline-flex items-center gap-1.5 rounded-md border border-border bg-panel px-2.5 py-1.5 text-sm font-medium text-foreground transition-colors hover:border-border-strong hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <Settings2 className="size-3.5 text-muted-foreground" />
                  <span>Open AI &amp; Providers Settings</span>
                </button>
              </div>
            ) : open ? (
              <Command className="flex flex-col bg-surface text-foreground">
                {/* Search Input Row */}
                <div className="flex items-center gap-2 border-b border-border px-2.5">
                  <Search className="size-3.5 shrink-0 text-muted-foreground" />
                  <Command.Input
                    autoFocus
                    value={search}
                    onValueChange={setSearch}
                    onKeyDown={event => {
                      // Preserve native input text-selection/cursor navigation instead of cmdk's root Home/End handling.
                      if (
                        event.key === "Home" ||
                        event.key === "End" ||
                        (event.shiftKey &&
                          (event.key === "ArrowLeft" ||
                            event.key === "ArrowRight" ||
                            event.key === "ArrowUp" ||
                            event.key === "ArrowDown"))
                      ) {
                        event.stopPropagation()
                      }
                    }}
                    placeholder="Search models..."
                    aria-label="Search OpenCode models"
                    className="h-9 w-full bg-transparent text-sm text-foreground placeholder:text-foreground-subtle/50 focus:outline-none"
                  />
                  {search ? (
                    <button
                      type="button"
                      aria-label="Clear model search"
                      onClick={() => setSearch("")}
                      className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground"
                    >
                      <X className="size-3" />
                    </button>
                  ) : (
                    <span className="shrink-0 font-mono text-xs text-muted-foreground">{filteredModels.length}</span>
                  )}
                </div>

                {/* Compact Filter Bar */}
                <div className="flex items-center justify-between gap-2 border-b border-border/70 bg-panel/45 px-2.5 py-1.5">
                  <div role="group" aria-label="Filter models" className="flex items-center gap-1">
                    {(
                      [
                        { id: "all", label: "All" },
                        { id: "free", label: "Free" },
                        { id: "flash", label: "Flash" },
                      ] as const
                    ).map(chip => {
                      const active = filterChip === chip.id
                      return (
                        <button
                          key={chip.id}
                          type="button"
                          aria-pressed={active}
                          onMouseDown={event => event.preventDefault()}
                          onClick={() => setFilterChip(chip.id)}
                          className={cn(
                            "rounded px-1.5 py-0.5 text-xs font-medium transition-colors",
                            active
                              ? "bg-accent-warm-soft text-accent-warm"
                              : "text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                          )}
                        >
                          {chip.label}
                        </button>
                      )
                    })}
                  </div>
                </div>

                {/* Grouped Model List */}
                <Command.List className="max-h-[min(20rem,calc(100vh-12rem))] overflow-y-auto p-1.5">
                  <Command.Empty className="py-8 text-center text-sm text-foreground-subtle/65">
                    No matching models.
                  </Command.Empty>

                  {pinnedModelOptions.length > 0 ? (
                    <Command.Group
                      heading={
                        <span className="flex items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-1 text-accent-warm">
                            <Star className="size-2.5 fill-current" />
                            <span>Pinned</span>
                          </span>
                          <span className="font-mono text-xs text-muted-foreground">{pinnedModelOptions.length}</span>
                        </span>
                      }
                      className={GROUP_CLASS}
                    >
                      {pinnedModelOptions.map(model => {
                        const key = encodeModelKey(model)
                        return (
                          <ModelOptionRow
                            key={`pinned::${key}`}
                            model={model}
                            valuePrefix="pinned"
                            isSelected={key === selectedKey}
                            isPinned
                            showProviderName
                            onSelect={() => handleSelect(model)}
                            onTogglePin={() =>
                              onTogglePinModel({ providerID: model.providerID, modelID: model.modelID })
                            }
                          />
                        )
                      })}
                    </Command.Group>
                  ) : null}

                  {recentModelOptions.length > 0 ? (
                    <Command.Group
                      heading={
                        <span className="flex items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-1">
                            <Clock className="size-2.5" />
                            <span>Recent</span>
                          </span>
                          <span className="font-mono text-xs text-muted-foreground">{recentModelOptions.length}</span>
                        </span>
                      }
                      className={GROUP_CLASS}
                    >
                      {recentModelOptions.map(model => {
                        const key = encodeModelKey(model)
                        return (
                          <ModelOptionRow
                            key={`recent::${key}`}
                            model={model}
                            valuePrefix="recent"
                            isSelected={key === selectedKey}
                            isPinned={pinnedKeySet.has(key)}
                            showProviderName
                            onSelect={() => handleSelect(model)}
                            onTogglePin={() =>
                              onTogglePinModel({ providerID: model.providerID, modelID: model.modelID })
                            }
                          />
                        )
                      })}
                    </Command.Group>
                  ) : null}

                  {recommendedModelOptions.length > 0 ? (
                    <Command.Group
                      heading={
                        <span className="flex items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-1">
                            <Sparkles className="size-2.5 text-accent-warm" />
                            <span>Recommended</span>
                          </span>
                          <span className="font-mono text-xs text-muted-foreground">
                            {recommendedModelOptions.length}
                          </span>
                        </span>
                      }
                      className={GROUP_CLASS}
                    >
                      {recommendedModelOptions.map(model => {
                        const key = encodeModelKey(model)
                        return (
                          <ModelOptionRow
                            key={`recommended::${key}`}
                            model={model}
                            valuePrefix="recommended"
                            isSelected={key === selectedKey}
                            isPinned={pinnedKeySet.has(key)}
                            showProviderName
                            onSelect={() => handleSelect(model)}
                            onTogglePin={() =>
                              onTogglePinModel({ providerID: model.providerID, modelID: model.modelID })
                            }
                          />
                        )
                      })}
                    </Command.Group>
                  ) : null}

                  {familyGroups.map(group => {
                    const freeCount = group.items.filter(item => item.free).length
                    return (
                      <Command.Group
                        key={`family::${group.id}`}
                        heading={
                          <span className="flex items-center justify-between gap-2">
                            <span className="truncate">{group.label}</span>
                            <span className="shrink-0 font-mono text-xs font-normal normal-case text-muted-foreground">
                              {group.items.length}
                              {freeCount > 0 ? ` · ${freeCount} free` : ""}
                            </span>
                          </span>
                        }
                        className={GROUP_CLASS}
                      >
                        {group.items.map(model => {
                          const key = encodeModelKey(model)
                          return (
                            <ModelOptionRow
                              key={`family::${key}`}
                              model={model}
                              valuePrefix="family"
                              isSelected={key === selectedKey}
                              isPinned={pinnedKeySet.has(key)}
                              showProviderName
                              onSelect={() => handleSelect(model)}
                              onTogglePin={() =>
                                onTogglePinModel({ providerID: model.providerID, modelID: model.modelID })
                              }
                            />
                          )
                        })}
                      </Command.Group>
                    )
                  })}
                </Command.List>

                {/* Settings Footer */}
                <div className="border-t border-border bg-panel/70 p-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      handleOpenChange(false)
                      onOpenAiSettings()
                    }}
                    className="flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  >
                    <span className="flex items-center gap-2">
                      <Settings2 className="size-3.5 text-accent-warm" />
                      <span>Configure AI &amp; Providers…</span>
                    </span>
                    <kbd className="rounded border border-border bg-muted px-1 py-0.5 font-mono text-xs text-muted-foreground">
                      ⌘,
                    </kbd>
                  </button>
                </div>
              </Command>
            ) : null}
          </BasePopover.Popup>
        </BasePopover.Positioner>
      </BasePopover.Portal>
    </BasePopover.Root>
  )
}
