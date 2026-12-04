import {
  AlertTriangle,
  ArrowDownUp,
  Check,
  ChevronsDownUp,
  ChevronsUpDown,
  Filter,
  Loader2,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Sparkles,
  Wand2,
  X,
} from "lucide-react"
import { Button } from "@/components/ui/button"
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
import type { BlueprintFilterPill, BlueprintStatusFilter } from "@/hooks/use-blueprint-controller"
import { cn } from "@/lib/utils"

export interface BlueprintToolbarProps {
  totalNodeCount: number
  visibleItemCount: number
  generatableCount: number
  linkedSectionCount: number
  isSaving: boolean
  isReordering: boolean
  isReconciling: boolean
  isAgentBusy: boolean
  canRunAgentActions: boolean
  agentDisabledReason: string
  hasUnsavedText: boolean
  revisionConflict: string | null
  showOrderSyncAction: boolean
  isFiltered: boolean
  statusFilter: BlueprintStatusFilter
  filterPills: readonly BlueprintFilterPill[]
  activeFilterMeta: BlueprintFilterPill | null
  hasGenerateAllAction: boolean
  hasSmoothTransitionsAction: boolean
  onGenerateAll: () => void
  onSmoothTransitions: () => void
  onAddRootSection: () => void
  onSyncOrderToDraft: () => void
  onResyncFromDraft: () => void
  onSelectStatusFilter: (filter: BlueprintStatusFilter) => void
  onExpandAll: () => void
  onCollapseAll: () => void
}

/** Single-row Blueprint toolbar with authoring actions, sync status, status filter, and expand/collapse controls. */
export function BlueprintToolbar({
  totalNodeCount,
  visibleItemCount,
  generatableCount,
  linkedSectionCount,
  isSaving,
  isReordering,
  isReconciling,
  isAgentBusy,
  canRunAgentActions,
  agentDisabledReason,
  hasUnsavedText,
  revisionConflict,
  showOrderSyncAction,
  isFiltered,
  statusFilter,
  filterPills,
  activeFilterMeta,
  hasGenerateAllAction,
  hasSmoothTransitionsAction,
  onGenerateAll,
  onSmoothTransitions,
  onAddRootSection,
  onSyncOrderToDraft,
  onResyncFromDraft,
  onSelectStatusFilter,
  onExpandAll,
  onCollapseAll,
}: BlueprintToolbarProps) {
  return (
    <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-border/60 bg-background px-2.5 py-1.5 @[480px]:gap-2 @[480px]:px-3">
      {/* Left: Primary & Authoring Text+Icon Actions */}
      <div className="flex min-w-0 flex-wrap items-center gap-1">
        {hasGenerateAllAction ? (
          <Tooltip
            content={
              !canRunAgentActions
                ? agentDisabledReason
                : generatableCount === 0
                  ? "All sections are synced"
                  : `Draft ${generatableCount} pending ${generatableCount === 1 ? "section" : "sections"}`
            }
            side="bottom"
          >
            <Button
              variant={generatableCount > 0 && canRunAgentActions ? "accent" : "ghost"}
              size="sm"
              disabled={!canRunAgentActions || generatableCount === 0}
              onClick={onGenerateAll}
              className="h-7 px-2.5 text-xs font-medium"
            >
              {isAgentBusy ? <Loader2 className="size-3.5 animate-spin" /> : <Sparkles className="size-3.5" />}
              <span>Generate all{generatableCount > 0 ? ` (${generatableCount})` : ""}</span>
            </Button>
          </Tooltip>
        ) : null}

        <Button variant="ghost" size="xs" onClick={onAddRootSection}>
          <Plus className="size-3" />
          <span>Add section</span>
        </Button>

        {hasSmoothTransitionsAction ? (
          <div className="hidden items-center @[480px]:flex">
            <Tooltip
              content={
                !canRunAgentActions
                  ? agentDisabledReason
                  : linkedSectionCount < 2
                    ? "Draft at least two sections first"
                    : "Smooth transitions between sections"
              }
              side="bottom"
            >
              <Button
                variant="ghost"
                size="xs"
                disabled={!canRunAgentActions || linkedSectionCount < 2}
                onClick={onSmoothTransitions}
              >
                <Wand2 className="size-3" />
                <span>Smooth transitions</span>
              </Button>
            </Tooltip>
          </div>
        ) : null}

        {showOrderSyncAction ? (
          <Tooltip content="Reorder headings in Markdown to match outline" side="bottom">
            <Button variant="accent" size="xs" disabled={isReordering} onClick={onSyncOrderToDraft}>
              {isReordering ? <Loader2 className="size-3 animate-spin" /> : <ArrowDownUp className="size-3" />}
              <span>Sync order to Draft</span>
            </Button>
          </Tooltip>
        ) : null}

        {hasSmoothTransitionsAction ? (
          <div className="inline-flex items-center @[480px]:hidden">
            <Menu>
              <Tooltip content="More actions" side="bottom">
                <MenuTrigger
                  aria-label="More blueprint actions"
                  className="inline-flex h-6 w-6 items-center justify-center rounded-md border border-transparent text-muted-foreground/80 transition-colors outline-none hover:bg-surface-hover hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <MoreHorizontal className="size-3.5" />
                </MenuTrigger>
              </Tooltip>

              <MenuContent align="start" className="w-52">
                <MenuItem
                  disabled={!canRunAgentActions || linkedSectionCount < 2}
                  title="Smooth transitions between sections"
                  onClick={onSmoothTransitions}
                >
                  <span className="flex items-center gap-2">
                    <Wand2 className="size-3.5 text-muted-foreground" />
                    <span>Smooth transitions</span>
                  </span>
                </MenuItem>
              </MenuContent>
            </Menu>
          </div>
        ) : null}
      </div>

      {/* Right: Sync Status + Re-sync + Compact Filter Popover + Expand/Collapse Icons */}
      <div className="flex shrink-0 items-center gap-1">
        <div className="flex items-center gap-1">
          {revisionConflict ? (
            <span className="inline-flex items-center gap-1 font-mono text-[10px] font-medium text-status-warn">
              <AlertTriangle className="size-2.5" />
              <span>Conflict</span>
            </span>
          ) : isSaving ? (
            <span className="inline-flex items-center gap-1 font-mono text-[10px] text-muted-foreground">
              <Loader2 className="size-2.5 animate-spin" />
              <span>Saving…</span>
            </span>
          ) : hasUnsavedText ? (
            <span className="inline-flex items-center gap-1 font-mono text-[10px] text-status-warn">
              <span className="size-1.5 rounded-full bg-status-warn" />
              <span>Unsaved</span>
            </span>
          ) : showOrderSyncAction ? (
            <span className="hidden items-center gap-1 font-mono text-[10px] text-accent-warm @[480px]:inline-flex">
              <span className="size-1.5 rounded-full bg-accent-warm" />
              <span>Order changed</span>
            </span>
          ) : (
            <span className="hidden items-center gap-1 font-mono text-[10px] text-status-ok/90 @[480px]:inline-flex">
              <span className="size-1.5 rounded-full bg-status-ok" />
              <span>Synced</span>
            </span>
          )}

          <Tooltip content="Reload outline from Draft" side="bottom">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Re-sync from Draft"
              disabled={isReconciling}
              onClick={onResyncFromDraft}
            >
              <RefreshCw className={cn("size-3.5", isReconciling && "animate-spin")} />
            </Button>
          </Tooltip>
        </div>

        <span aria-hidden="true" className="mx-0.5 h-3.5 w-px bg-border/60" />

        {isFiltered && activeFilterMeta ? (
          <button
            type="button"
            onClick={() => onSelectStatusFilter("all")}
            title="Clear filter"
            className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full border border-accent-warm/40 bg-accent-warm-soft px-2 font-mono text-[10px] font-medium text-accent-warm transition-colors hover:bg-accent-warm/20"
          >
            <span>
              {activeFilterMeta.label} ({visibleItemCount})
            </span>
            <X className="size-2.5" />
          </button>
        ) : null}

        {totalNodeCount > 0 ? (
          <Menu>
            <Tooltip
              content={
                isFiltered && activeFilterMeta
                  ? `Filtered: ${activeFilterMeta.label} (${visibleItemCount}/${totalNodeCount})`
                  : "Filter by status"
              }
              side="bottom"
            >
              <MenuTrigger
                aria-label="Filter blueprint sections by status"
                className={cn(
                  "relative inline-flex size-6 items-center justify-center rounded-md transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring",
                  isFiltered
                    ? "bg-accent-warm-soft text-accent-warm hover:bg-accent-warm/20"
                    : "text-muted-foreground/85 hover:bg-surface-hover/80 hover:text-foreground"
                )}
              >
                <Filter className="size-3.5" />
                {isFiltered ? (
                  <span
                    aria-hidden="true"
                    className="absolute top-0.5 right-0.5 size-1.5 rounded-full bg-accent-warm"
                  />
                ) : null}
              </MenuTrigger>
            </Tooltip>

            <MenuContent align="end" className="w-48">
              <MenuGroup>
                <MenuGroupLabel>Filter by status</MenuGroupLabel>
                {filterPills.map(pill => {
                  const isSelected = statusFilter === pill.id
                  return (
                    <MenuItem key={pill.id} onClick={() => onSelectStatusFilter(pill.id)}>
                      <span className="flex items-center gap-2">
                        <Check className={cn("size-3 text-accent-warm", !isSelected && "opacity-0")} />
                        <span className={cn(isSelected && "font-medium text-foreground")}>{pill.label}</span>
                      </span>
                      <span className="font-mono text-[10px] text-muted-foreground tabular-nums">{pill.count}</span>
                    </MenuItem>
                  )
                })}
              </MenuGroup>
              {isFiltered ? (
                <>
                  <MenuSeparator />
                  <MenuItem onClick={() => onSelectStatusFilter("all")}>
                    <span className="flex items-center gap-2 text-accent-warm">
                      <X className="size-3" />
                      <span>Clear filter</span>
                    </span>
                  </MenuItem>
                </>
              ) : null}
            </MenuContent>
          </Menu>
        ) : null}

        <div className="flex items-center gap-0.5">
          <Tooltip content="Expand all sections" side="bottom">
            <Button variant="ghost" size="icon-sm" aria-label="Expand all sections" onClick={onExpandAll}>
              <ChevronsUpDown className="size-3.5" />
            </Button>
          </Tooltip>
          <Tooltip content="Collapse all sections" side="bottom">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Collapse all sections"
              disabled={isFiltered}
              onClick={onCollapseAll}
            >
              <ChevronsDownUp className="size-3.5" />
            </Button>
          </Tooltip>
        </div>
      </div>
    </div>
  )
}
