import { useMemo, useState } from "react"
import { Popover as BasePopover } from "@base-ui/react/popover"
import { Command } from "cmdk"
import { Check, ChevronDown, Loader2, Search, Settings2, Star, X, Zap } from "lucide-react"
import type { AgentModelOption, AgentModelRef } from "@shared/domain-types"
import { cn } from "@/lib/utils"

export interface ModelPickerProps {
  models: readonly AgentModelOption[]
  selectedModel: AgentModelRef | null
  pinnedModels: readonly AgentModelRef[]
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

const ITEM_CLASS =
  "group/item flex cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-xs text-foreground outline-none transition-colors data-[selected=true]:bg-surface-hover"

const GROUP_CLASS =
  "mt-1 first:mt-0 [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-[10px] [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:tracking-[0.06em] [&_[cmdk-group-heading]]:text-muted-foreground [&_[cmdk-group-heading]]:uppercase"

function encodeModelKey(model: AgentModelRef): string {
  return `${model.providerID}::${model.modelID}`
}

function isFlashModel(model: Pick<AgentModelOption, "modelID" | "name">): boolean {
  const haystack = `${model.modelID} ${model.name}`.toLowerCase()
  return haystack.includes("flash")
}

interface ModelRowProps {
  model: AgentModelOption
  valuePrefix: "pinned" | "provider"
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
  const searchValue = `${valuePrefix} ${model.name} ${model.modelID} ${model.providerName} ${model.providerID}${
    model.free ? " free" : ""
  }${flash ? " flash" : ""}`

  return (
    <Command.Item value={searchValue} onSelect={onSelect} className={ITEM_CLASS}>
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        <span className="flex size-3.5 shrink-0 items-center justify-center">
          {isSelected ? <Check className="size-3.5 text-accent-warm" /> : null}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className={cn("truncate text-[11px]", isSelected ? "font-semibold text-foreground" : "font-medium")}>
              {model.name}
            </span>
          </div>
          <div className="flex items-center gap-1 truncate font-mono text-[10px] text-muted-foreground">
            {showProviderName ? (
              <>
                <span className="shrink-0 text-foreground/75">{model.providerName}</span>
                <span className="opacity-50">·</span>
              </>
            ) : null}
            <span className="truncate">{model.modelID}</span>
          </div>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {model.free ? (
          <span className="rounded border border-status-ok/35 bg-status-ok/10 px-1 py-0.2 font-mono text-[9px] font-medium text-status-ok">
            free
          </span>
        ) : null}
        {flash ? (
          <span className="inline-flex items-center gap-0.5 rounded border border-accent-warm/35 bg-accent-warm-soft px-1 py-0.2 font-mono text-[9px] font-medium text-accent-warm">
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
 * managing pinned favorites synced with StudioSettings, and jumping to AI & Provider settings.
 */
export function ModelPicker({
  models,
  selectedModel,
  pinnedModels,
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

  const disabledProviderSet = useMemo(
    () => new Set(disabledProviders.map(id => id.trim().toLowerCase()).filter(Boolean)),
    [disabledProviders]
  )

  const enabledModels = useMemo(
    () => models.filter(item => !disabledProviderSet.has(item.providerID.trim().toLowerCase())),
    [disabledProviderSet, models]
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
    if (pinnedModels.length === 0 || enabledModels.length === 0) {
      return []
    }
    const byKey = new Map(enabledModels.map(item => [encodeModelKey(item), item]))
    const resolved: AgentModelOption[] = []
    for (const ref of pinnedModels) {
      const match = byKey.get(encodeModelKey(ref))
      if (match) {
        resolved.push(match)
      }
    }
    return resolved
  }, [enabledModels, pinnedModels])

  const providerGroups = useMemo(() => {
    const groups = new Map<string, { providerID: string; providerName: string; items: AgentModelOption[] }>()
    for (const model of enabledModels) {
      const existing = groups.get(model.providerID)
      if (existing) {
        existing.items.push(model)
      } else {
        groups.set(model.providerID, {
          providerID: model.providerID,
          providerName: model.providerName,
          items: [model],
        })
      }
    }
    return [...groups.values()]
  }, [enabledModels])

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
          "flex min-w-0 items-center justify-between gap-1.5 rounded-md border text-left text-[11px] text-foreground transition-colors outline-none",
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
              <span className="truncate font-mono text-[11px] text-muted-foreground">Loading models...</span>
            </>
          ) : allProvidersDisabled ? (
            <span
              title="All providers disabled — enable one in Settings"
              className="truncate text-[11px] text-muted-foreground"
            >
              {isComposerVariant ? "No providers enabled" : "All providers disabled — enable one in Settings"}
            </span>
          ) : activeModelOption ? (
            <>
              {!isComposerVariant ? (
                <span className="shrink-0 rounded bg-muted px-1 py-0.2 font-mono text-[9px] text-muted-foreground">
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
            <span className="min-w-0 truncate font-mono text-[11px] text-foreground">{selectedModel.modelID}</span>
          ) : (
            <span className="truncate font-mono text-[11px] text-muted-foreground">
              {isRuntimeReady ? "Select model..." : "No models available"}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {activeModelOption?.free ? (
            <span className="rounded border border-status-ok/35 bg-status-ok/10 px-1 py-0.2 font-mono text-[9px] font-medium text-status-ok">
              free
            </span>
          ) : null}
          {!isComposerVariant && activeIsFlash ? (
            <span className="hidden items-center gap-0.5 rounded border border-accent-warm/35 bg-accent-warm-soft px-1 py-0.2 font-mono text-[9px] font-medium text-accent-warm sm:inline-flex">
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
              "w-[340px] max-w-[calc(100vw-1.5rem)] overflow-hidden rounded-lg border border-border-strong bg-surface text-foreground shadow-2xl outline-none transition-all duration-100",
              "data-[starting-style]:scale-[0.98] data-[starting-style]:opacity-0",
              "data-[ending-style]:scale-[0.98] data-[ending-style]:opacity-0"
            )}
          >
            {open && allProvidersDisabled ? (
              <div className="flex flex-col items-center gap-2.5 bg-surface px-4 py-6 text-center text-foreground">
                <p className="text-xs font-medium text-foreground">All providers disabled</p>
                <p className="text-[11px] leading-relaxed text-muted-foreground">
                  All providers disabled — enable one in Settings
                </p>
                <button
                  type="button"
                  onClick={() => {
                    handleOpenChange(false)
                    onOpenAiSettings()
                  }}
                  className="inline-flex items-center gap-1.5 rounded-md border border-border bg-panel px-2.5 py-1.5 text-xs font-medium text-foreground transition-colors hover:border-border-strong hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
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
                    placeholder="Search models, IDs, or providers..."
                    aria-label="Search OpenCode models"
                    className="h-9 w-full bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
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
                    <span className="shrink-0 font-mono text-[10px] text-muted-foreground">{enabledModels.length}</span>
                  )}
                </div>

                {/* Grouped Model List */}
                <Command.List className="max-h-[min(18rem,calc(100vh-11rem))] overflow-y-auto p-1.5">
                  <Command.Empty className="py-8 text-center text-xs text-muted-foreground">
                    No matching models found.
                  </Command.Empty>

                  {pinnedModelOptions.length > 0 ? (
                    <Command.Group
                      heading={
                        <span className="flex items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-1 text-accent-warm">
                            <Star className="size-2.5 fill-current" />
                            <span>Pinned Favorites</span>
                          </span>
                          <span className="font-mono text-[9px] text-muted-foreground">
                            {pinnedModelOptions.length}
                          </span>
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

                  {providerGroups.map(group => {
                    const freeCount = group.items.filter(item => item.free).length
                    return (
                      <Command.Group
                        key={group.providerID}
                        heading={
                          <span className="flex items-center justify-between gap-2">
                            <span className="truncate">{group.providerName}</span>
                            <span className="shrink-0 font-mono text-[9px] font-normal normal-case text-muted-foreground">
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
                              key={`provider::${key}`}
                              model={model}
                              valuePrefix="provider"
                              isSelected={key === selectedKey}
                              isPinned={pinnedKeySet.has(key)}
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
                    className="flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  >
                    <span className="flex items-center gap-2">
                      <Settings2 className="size-3.5 text-accent-warm" />
                      <span>Configure AI &amp; Providers…</span>
                    </span>
                    <kbd className="rounded border border-border bg-muted px-1 py-0.5 font-mono text-[9px] text-muted-foreground">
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
