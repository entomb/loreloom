import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronsDownUp,
  ChevronsUpDown,
  Eraser,
  Filter,
  ListTree,
  Loader2,
  Plus,
  ScanSearch,
  Scissors,
  Search,
  Sparkles,
  Wand2,
  X,
} from "lucide-react"
import type { BlueprintArticleCommandId } from "@/context/article-session-context"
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
  isAgentBusy: boolean
  canRunAgentActions: boolean
  agentDisabledReason: string
  hasUnsavedText?: boolean
  revisionConflict?: string | null
  isFiltered: boolean
  statusFilter: BlueprintStatusFilter
  isSearchOpen?: boolean
  hasSearchQuery?: boolean
  filterPills: readonly BlueprintFilterPill[]
  activeFilterMeta: BlueprintFilterPill | null
  hasGenerateAllAction: boolean
  hasSmoothTransitionsAction: boolean
  hasArticleCommandAction?: boolean
  onGenerateAll: () => void
  onSmoothTransitions: () => void
  onRunArticleCommand?: (commandId: BlueprintArticleCommandId) => void
  onAddRootSection: () => void
  onSelectStatusFilter: (filter: BlueprintStatusFilter) => void
  onToggleSearch?: () => void
  onExpandAll: () => void
  onCollapseAll: () => void
}

/** Single-row Blueprint view bar: section creation, filtering, collapse/expand, and subdued AI actions menu. */
export function BlueprintToolbar({
  totalNodeCount,
  visibleItemCount,
  generatableCount,
  linkedSectionCount,
  isAgentBusy,
  canRunAgentActions,
  agentDisabledReason,
  hasUnsavedText = false,
  revisionConflict = null,
  isFiltered,
  statusFilter,
  isSearchOpen = false,
  hasSearchQuery = false,
  filterPills,
  activeFilterMeta,
  hasGenerateAllAction,
  hasSmoothTransitionsAction,
  hasArticleCommandAction = false,
  onGenerateAll,
  onSmoothTransitions,
  onRunArticleCommand,
  onAddRootSection,
  onSelectStatusFilter,
  onToggleSearch,
  onExpandAll,
  onCollapseAll,
}: BlueprintToolbarProps) {
  const showAiMenu = hasGenerateAllAction || hasSmoothTransitionsAction || hasArticleCommandAction
  const isStatusFiltered = statusFilter !== "all"

  return (
    <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border/80 bg-panel/40 px-3">
      {/* Left: Add Section & Expand/Collapse */}
      <div className="flex min-w-0 items-center gap-1">
        <Button variant="ghost" size="xs" onClick={onAddRootSection} className="h-6 px-2">
          <Plus className="size-3" />
          <span>Add section</span>
        </Button>

        {totalNodeCount > 0 ? (
          <>
            <span aria-hidden="true" className="mx-0.5 h-3.5 w-px bg-border/60" />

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
          </>
        ) : null}
      </div>

      {/* Right: Transient Status, AI Menu, Status Filter & Search */}
      <div className="flex shrink-0 items-center gap-1">
        {revisionConflict ? (
          <span className="mr-0.5 inline-flex items-center gap-1 font-mono text-xs font-medium text-status-warn">
            <AlertTriangle className="size-2.5" />
            <span>Conflict</span>
          </span>
        ) : hasUnsavedText ? (
          <span className="mr-0.5 inline-flex items-center gap-1 font-mono text-xs text-status-warn">
            <span className="size-1.5 rounded-full bg-status-warn" />
            <span>Unsaved</span>
          </span>
        ) : null}

        {isStatusFiltered && activeFilterMeta ? (
          <button
            type="button"
            onClick={() => onSelectStatusFilter("all")}
            title="Clear status filter"
            className="inline-flex h-5 shrink-0 items-center gap-1 rounded-full border border-accent-warm/40 bg-accent-warm-soft px-2 font-mono text-xs font-medium text-accent-warm transition-colors hover:bg-accent-warm/20"
          >
            <span>
              {activeFilterMeta.label} ({visibleItemCount})
            </span>
            <X className="size-2.5" />
          </button>
        ) : null}

        {showAiMenu ? (
          <Menu>
            <Tooltip content={canRunAgentActions ? "Blueprint AI actions" : agentDisabledReason} side="bottom">
              <MenuTrigger
                aria-label="Blueprint AI actions"
                disabled={!canRunAgentActions}
                className="inline-flex h-6 items-center gap-1 rounded-md border border-border/60 bg-surface/65 px-2 text-xs font-medium text-foreground-muted transition-colors outline-none hover:border-border-strong hover:bg-surface-hover hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-45"
              >
                {isAgentBusy ? (
                  <Loader2 className="size-3 animate-spin text-accent-warm" />
                ) : (
                  <Sparkles className="size-3 text-accent-warm" />
                )}
                <span>AI</span>
                {generatableCount > 0 ? (
                  <span className="font-mono text-xs text-muted-foreground">{generatableCount}</span>
                ) : null}
                <ChevronDown className="size-3 opacity-70" />
              </MenuTrigger>
            </Tooltip>

            <MenuContent align="end" className="w-56">
              {hasGenerateAllAction ? (
                <MenuItem
                  disabled={!canRunAgentActions || generatableCount === 0}
                  title={
                    !canRunAgentActions
                      ? agentDisabledReason
                      : generatableCount === 0
                        ? "All sections are synced"
                        : `Draft ${generatableCount} pending ${generatableCount === 1 ? "section" : "sections"}`
                  }
                  onClick={onGenerateAll}
                >
                  <span className="flex items-center gap-2">
                    <Sparkles className="size-3.5 text-accent-warm" />
                    <span>Generate all{generatableCount > 0 ? ` (${generatableCount})` : ""}</span>
                  </span>
                </MenuItem>
              ) : null}
              {hasArticleCommandAction && onRunArticleCommand ? (
                <MenuItem
                  disabled={!canRunAgentActions}
                  title="Refine the Blueprint structure from thesis and context"
                  onClick={() => onRunArticleCommand("outline")}
                >
                  <span className="flex items-center gap-2">
                    <ListTree className="size-3.5 text-muted-foreground" />
                    <span>Propose outline</span>
                  </span>
                </MenuItem>
              ) : null}
              {hasSmoothTransitionsAction ? (
                <MenuItem
                  disabled={!canRunAgentActions || linkedSectionCount < 2}
                  title={
                    !canRunAgentActions
                      ? agentDisabledReason
                      : linkedSectionCount < 2
                        ? "Draft at least two sections first"
                        : "Smooth transitions between sections"
                  }
                  onClick={onSmoothTransitions}
                >
                  <span className="flex items-center gap-2">
                    <Wand2 className="size-3.5 text-muted-foreground" />
                    <span>Smooth transitions</span>
                  </span>
                </MenuItem>
              ) : null}
              {hasArticleCommandAction && onRunArticleCommand ? (
                <>
                  <MenuSeparator />
                  <MenuItem
                    disabled={!canRunAgentActions}
                    title="Critique argument flow, gaps, and weak claims"
                    onClick={() => onRunArticleCommand("analyze")}
                  >
                    <span className="flex items-center gap-2">
                      <ScanSearch className="size-3.5 text-muted-foreground" />
                      <span>Analyze structure</span>
                    </span>
                  </MenuItem>
                  <MenuItem
                    disabled={!canRunAgentActions || linkedSectionCount === 0}
                    title="Strip AI writing tells while keeping voice and facts"
                    onClick={() => onRunArticleCommand("de-slop")}
                  >
                    <span className="flex items-center gap-2">
                      <Eraser className="size-3.5 text-muted-foreground" />
                      <span>De-slop prose</span>
                    </span>
                  </MenuItem>
                  <MenuItem
                    disabled={!canRunAgentActions || linkedSectionCount === 0}
                    title="Trim filler by ~20–30% while keeping voice"
                    onClick={() => onRunArticleCommand("tighten")}
                  >
                    <span className="flex items-center gap-2">
                      <Scissors className="size-3.5 text-muted-foreground" />
                      <span>Tighten prose</span>
                    </span>
                  </MenuItem>
                </>
              ) : null}
            </MenuContent>
          </Menu>
        ) : null}

        {totalNodeCount > 0 ? (
          <Menu>
            <Tooltip
              content={
                isStatusFiltered && activeFilterMeta
                  ? `Filtered: ${activeFilterMeta.label} (${visibleItemCount}/${totalNodeCount})`
                  : "Filter by status"
              }
              side="bottom"
            >
              <MenuTrigger
                aria-label="Filter blueprint sections by status"
                className={cn(
                  "relative inline-flex size-6 items-center justify-center rounded-md transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring",
                  isStatusFiltered
                    ? "bg-accent-warm-soft text-accent-warm hover:bg-accent-warm/20"
                    : "text-muted-foreground/85 hover:bg-surface-hover/80 hover:text-foreground"
                )}
              >
                <Filter className="size-3.5" />
                {isStatusFiltered ? (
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
                      <span className="font-mono text-xs text-muted-foreground tabular-nums">{pill.count}</span>
                    </MenuItem>
                  )
                })}
              </MenuGroup>
              {isStatusFiltered ? (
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

        {totalNodeCount > 0 && onToggleSearch ? (
          <Tooltip content={isSearchOpen ? "Close section search" : "Search sections"} side="bottom">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Search blueprint sections"
              aria-pressed={isSearchOpen}
              onClick={onToggleSearch}
              className={cn("relative", (isSearchOpen || hasSearchQuery) && "bg-surface-hover text-foreground")}
            >
              <Search className="size-3.5" />
              {hasSearchQuery ? (
                <span aria-hidden="true" className="absolute top-0.5 right-0.5 size-1.5 rounded-full bg-accent-warm" />
              ) : null}
            </Button>
          </Tooltip>
        ) : null}
      </div>
    </div>
  )
}
