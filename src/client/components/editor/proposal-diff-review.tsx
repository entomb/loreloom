import { useEffect, useMemo, useRef, useState } from "react"
import type { Change } from "diff"
import {
  AlertCircle,
  AppWindow,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronUp,
  Columns2,
  FileDiff,
  Loader2,
  MessageSquare,
  PanelBottom,
  PanelRight,
  Rows2,
  X,
} from "lucide-react"
import type { ArticleSidecarResponse } from "@shared/api-contracts"
import type { DefaultDiffLayout, DiffReviewDisplay, EditProposal } from "@shared/domain-types"
import { formatSectionHeadingLabel, parseSectionMarkerLine } from "@shared/domain-types"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { Tooltip } from "@/components/ui/tooltip"
import { buildDiffRows } from "@/lib/diff-rows"
import { cn } from "@/lib/utils"

type DiffViewMode = DefaultDiffLayout

// Shared Accept (high-contrast positive green) and Reject (softer red outline) styles used in both collapsed and expanded bars.
const ACCEPT_PROPOSAL_BUTTON_CLASS =
  "border-transparent bg-status-ok font-semibold text-white hover:bg-status-ok/90 dark:text-chrome-rail"
const REJECT_PROPOSAL_BUTTON_CLASS =
  "border-status-error/35 bg-status-error/10 text-status-error hover:border-status-error/55 hover:bg-status-error/20 hover:text-status-error"

const DIFF_DISPLAY_CYCLE: readonly DiffReviewDisplay[] = ["bottom", "drawer", "modal"]

const DIFF_DISPLAY_META: Readonly<
  Record<DiffReviewDisplay, { label: string; shortLabel: string; icon: typeof PanelBottom }>
> = {
  bottom: { label: "Bottom panel", shortLabel: "Bottom", icon: PanelBottom },
  drawer: { label: "Side drawer", shortLabel: "Side", icon: PanelRight },
  modal: { label: "Modal dialog", shortLabel: "Modal", icon: AppWindow },
}

export interface ProposalDiffReviewProps {
  proposals: EditProposal[]
  article: ArticleSidecarResponse | null
  selectedProposalId: string | null
  expanded: boolean
  surface?: DiffReviewDisplay
  defaultLayout?: DefaultDiffLayout
  processingProposalId: string | null
  isAcceptingAll?: boolean
  error: string | null
  onExpandedChange: (expanded: boolean) => void
  onChangeDisplayMode?: (display: DiffReviewDisplay) => void
  onSelectProposal: (proposalId: string) => void
  onAcceptProposal: (proposalId: string) => Promise<void>
  onAcceptAllProposals?: () => Promise<void>
  onRejectProposal: (proposalId: string) => Promise<void>
  onReviseProposal: (proposal: EditProposal, targetLabel: string) => void
  onClearError: () => void
}

interface ProposalDisplayParts {
  badge: string | null
  title: string
}

function resolveProposalDisplayParts(
  proposal: EditProposal,
  article: ArticleSidecarResponse | null
): ProposalDisplayParts {
  if (proposal.kind === "section" && proposal.nodeId) {
    const node = article?.sidecar.nodes.find(item => item.id === proposal.nodeId)
    const gutter = article?.sectionGutter.find(item => item.nodeId === proposal.nodeId)
    if (node) {
      const level = node.headingLevel ?? gutter?.headingLevel ?? node.anchor?.headingLevel ?? 2
      return { badge: formatSectionHeadingLabel(level), title: node.title || "Untitled section" }
    }
    // Fall back to the proposed marker or heading when the original sidecar node is no longer present.
    const firstProposedLine = proposal.proposedText.trimStart().split(/\r?\n/, 1)[0] ?? ""
    const markerTitle = parseSectionMarkerLine(firstProposedLine)
    if (markerTitle !== null) {
      return { badge: "P", title: markerTitle }
    }
    const headingMatch = proposal.proposedText.match(/^\s*(#{1,6})\s+(.+?)\s*$/m)
    if (headingMatch?.[1] && headingMatch[2]) {
      return { badge: `H${headingMatch[1].length}`, title: headingMatch[2] }
    }
    return { badge: "Section", title: proposal.nodeId }
  }
  if (proposal.kind === "selection") {
    const preview = proposal.originalText.trim().replace(/\s+/g, " ")
    if (!preview) {
      return { badge: "Selection", title: "Selected text" }
    }
    return {
      badge: "Selection",
      title: `"${preview.length > 42 ? `${preview.slice(0, 41)}…` : preview}"`,
    }
  }
  return { badge: null, title: "Full reorder" }
}

/** Resolves a concise human-readable scope label for an EditProposal. */
export function resolveProposalTargetLabel(proposal: EditProposal, article: ArticleSidecarResponse | null): string {
  const { badge, title } = resolveProposalDisplayParts(proposal, article)
  if (proposal.kind === "section") {
    if (badge === "Section") {
      return `Section ${title}`
    }
    return `${badge} · ${title}`
  }
  if (proposal.kind === "selection") {
    return title === "Selected text" ? title : `Selection: ${title}`
  }
  return title
}

function renderWordHighlightedLine(parts: Change[], side: "remove" | "add") {
  return parts.map((part, idx) => {
    if (side === "remove" && part.added) {
      return null
    }
    if (side === "add" && part.removed) {
      return null
    }
    const isEmphasized = (side === "remove" && part.removed) || (side === "add" && part.added)
    return (
      <span
        key={idx}
        className={cn(
          isEmphasized &&
            (side === "remove"
              ? "rounded-[2px] loreloom-diff-remove-word text-foreground"
              : "rounded-[2px] loreloom-diff-add-word text-foreground")
        )}
      >
        {part.value}
      </span>
    )
  })
}

/**
 * Collapsible Accept/Reject Diff Review panel displaying pending AI EditProposals with
 * unified or side-by-side color-coded diffs, rationale, and Accept / Reject / Revise actions.
 */
export function ProposalDiffReview({
  proposals,
  article,
  selectedProposalId,
  expanded,
  surface = "bottom",
  defaultLayout = "unified",
  processingProposalId,
  isAcceptingAll = false,
  error,
  onExpandedChange,
  onChangeDisplayMode,
  onSelectProposal,
  onAcceptProposal,
  onAcceptAllProposals,
  onRejectProposal,
  onReviseProposal,
  onClearError,
}: ProposalDiffReviewProps) {
  const [viewMode, setViewMode] = useState<DiffViewMode>(defaultLayout)
  const [confirmAcceptAllOpen, setConfirmAcceptAllOpen] = useState(false)
  const prevDefaultLayoutRef = useRef<DiffViewMode>(defaultLayout)

  useEffect(() => {
    if (prevDefaultLayoutRef.current !== defaultLayout) {
      prevDefaultLayoutRef.current = defaultLayout
      setViewMode(defaultLayout)
    }
  }, [defaultLayout])

  const pendingProposals = useMemo(() => proposals.filter(item => item.status === "pending"), [proposals])

  const activeProposal = useMemo(() => {
    if (pendingProposals.length === 0) {
      return null
    }
    if (selectedProposalId) {
      const matched = pendingProposals.find(item => item.id === selectedProposalId)
      if (matched) {
        return matched
      }
    }
    return pendingProposals[pendingProposals.length - 1] ?? null
  }, [pendingProposals, selectedProposalId])

  const diffData = useMemo(() => {
    if (!activeProposal) {
      return null
    }
    return buildDiffRows(activeProposal.originalText, activeProposal.proposedText)
  }, [activeProposal])

  if (!activeProposal || !diffData) {
    return null
  }

  const targetLabel = resolveProposalTargetLabel(activeProposal, article)
  const isNewSection = activeProposal.kind === "section" && activeProposal.originalText.trim().length === 0
  const isProcessingActive = processingProposalId === activeProposal.id
  const isAnyProcessing = processingProposalId !== null || isAcceptingAll

  const isOverlaySurface = expanded && surface !== "bottom"
  const surfaceIndex = DIFF_DISPLAY_CYCLE.indexOf(surface)
  const nextSurface = DIFF_DISPLAY_CYCLE[(surfaceIndex + 1) % DIFF_DISPLAY_CYCLE.length] ?? "bottom"
  const currentSurfaceMeta = DIFF_DISPLAY_META[surface]
  const nextSurfaceMeta = DIFF_DISPLAY_META[nextSurface]
  const SurfaceIcon = currentSurfaceMeta.icon

  return (
    <section
      aria-label="Pending AI diff review"
      className={cn(
        "bg-surface/95 text-foreground shadow-xs",
        !isOverlaySurface && "border-t border-status-warn/40",
        expanded ? "flex h-full min-h-0 flex-col" : "shrink-0"
      )}
    >
      {/* Collapsible Banner Header */}
      <div className="loreloom-diff-review-header flex shrink-0 items-center justify-between gap-2 px-3 py-1.5">
        {isOverlaySurface ? (
          <div className="flex min-w-0 flex-1 items-center gap-2 text-left">
            <FileDiff className="size-3.5 shrink-0 text-status-warn" />
            <span className="shrink-0 whitespace-nowrap text-sm font-semibold text-foreground">
              Pending Diff Review
            </span>
            {pendingProposals.length > 1 ? (
              <Badge
                variant="outline"
                className="shrink-0 whitespace-nowrap border-status-warn/45 bg-status-warn/12 font-mono text-xs text-status-warn"
              >
                {pendingProposals.length} pending
              </Badge>
            ) : null}
            <span className="hidden min-w-0 truncate font-mono text-xs text-muted-foreground sm:inline">
              {targetLabel}
            </span>
            <span className="hidden shrink-0 whitespace-nowrap items-center gap-1 font-mono text-xs md:inline-flex">
              <span className="text-status-ok">+{diffData.additions}</span>
              <span className="text-status-error">-{diffData.deletions}</span>
            </span>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => onExpandedChange(!expanded)}
            aria-expanded={expanded}
            className="flex min-w-0 flex-1 items-center gap-2 text-left"
          >
            {expanded ? (
              <ChevronDown className="size-3.5 shrink-0 text-status-warn" />
            ) : (
              <ChevronUp className="size-3.5 shrink-0 text-status-warn" />
            )}
            <FileDiff className="size-3.5 shrink-0 text-status-warn" />
            <span className="shrink-0 whitespace-nowrap text-sm font-semibold text-foreground">
              Pending Diff Review
            </span>
            {pendingProposals.length > 1 ? (
              <Badge
                variant="outline"
                className="shrink-0 whitespace-nowrap border-status-warn/45 bg-status-warn/12 font-mono text-xs text-status-warn"
              >
                {pendingProposals.length} pending
              </Badge>
            ) : null}
            <span className="hidden min-w-0 truncate font-mono text-xs text-muted-foreground sm:inline">
              {targetLabel}
            </span>
            <span className="hidden shrink-0 whitespace-nowrap items-center gap-1 font-mono text-xs md:inline-flex">
              <span className="text-status-ok">+{diffData.additions}</span>
              <span className="text-status-error">-{diffData.deletions}</span>
            </span>
          </button>
        )}

        {/* Compact Actions visible even while collapsed */}
        <div className="flex shrink-0 items-center gap-1.5">
          {!expanded ? (
            <>
              <Button
                variant="default"
                size="xs"
                disabled={isAnyProcessing}
                onClick={() => void onAcceptProposal(activeProposal.id)}
                className={ACCEPT_PROPOSAL_BUTTON_CLASS}
              >
                {isProcessingActive ? <Loader2 className="size-3 animate-spin" /> : <Check className="size-3" />}
                <span>Accept</span>
              </Button>
              <Button
                variant="outline"
                size="xs"
                disabled={isAnyProcessing}
                onClick={() => void onRejectProposal(activeProposal.id)}
                className={REJECT_PROPOSAL_BUTTON_CLASS}
              >
                <X className="size-3" />
                <span>Reject</span>
              </Button>
            </>
          ) : (
            <>
              {onChangeDisplayMode ? (
                <Tooltip
                  content={`Display: ${currentSurfaceMeta.label} — click for ${nextSurfaceMeta.label}`}
                  side="top"
                >
                  <button
                    type="button"
                    onClick={() => onChangeDisplayMode(nextSurface)}
                    aria-label={`Switch diff display to ${nextSurfaceMeta.label}`}
                    className="inline-flex h-6 items-center gap-1 rounded-md border border-border bg-panel px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  >
                    <SurfaceIcon className="size-3" />
                    <span>{currentSurfaceMeta.shortLabel}</span>
                  </button>
                </Tooltip>
              ) : null}
              <div
                role="group"
                aria-label="Diff layout"
                className="flex items-center gap-0.5 rounded-md border border-border bg-panel p-0.5"
              >
                <Tooltip content="Unified diff view" side="top">
                  <button
                    type="button"
                    onClick={() => setViewMode("unified")}
                    aria-pressed={viewMode === "unified"}
                    className={cn(
                      "inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-xs font-medium transition-colors",
                      viewMode === "unified"
                        ? "bg-surface text-foreground shadow-2xs"
                        : "text-muted-foreground hover:text-foreground"
                    )}
                  >
                    <Rows2 className="size-3" />
                    <span>Unified</span>
                  </button>
                </Tooltip>
                <Tooltip content="Side-by-side diff view" side="top">
                  <button
                    type="button"
                    onClick={() => setViewMode("split")}
                    aria-pressed={viewMode === "split"}
                    className={cn(
                      "inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-xs font-medium transition-colors",
                      viewMode === "split"
                        ? "bg-surface text-foreground shadow-2xs"
                        : "text-muted-foreground hover:text-foreground"
                    )}
                  >
                    <Columns2 className="size-3" />
                    <span>Split</span>
                  </button>
                </Tooltip>
              </div>
              {isOverlaySurface ? (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Close diff review"
                  onClick={() => onExpandedChange(false)}
                >
                  <X className="size-3.5" />
                </Button>
              ) : null}
            </>
          )}
        </div>
      </div>

      {/* Conflict / Action Error Banner (always visible even when collapsed) */}
      {error ? (
        <div
          role="alert"
          className="flex shrink-0 items-center justify-between gap-2 border-t border-status-error/30 bg-status-error/10 px-3 py-1.5 text-xs text-status-error"
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <AlertCircle className="size-3.5 shrink-0" />
            <span className="break-words">{error}</span>
          </div>
          <button
            type="button"
            aria-label="Dismiss proposal error"
            onClick={onClearError}
            className="shrink-0 rounded p-0.5 hover:bg-status-error/15"
          >
            <X className="size-3" />
          </button>
        </div>
      ) : null}

      {expanded ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {/* Multi-Proposal Switcher Strip with batch Accept all */}
          {pendingProposals.length > 1 ? (
            <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border/70 bg-panel/60 px-3 py-1.5">
              <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
                {pendingProposals.map((item, idx) => {
                  const isSelected = item.id === activeProposal.id
                  const label = resolveProposalTargetLabel(item, article)
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => onSelectProposal(item.id)}
                      className={cn(
                        "flex max-w-60 shrink-0 items-center gap-1.5 rounded border px-2 py-0.5 text-xs transition-colors",
                        isSelected
                          ? "border-status-warn/50 bg-status-warn/12 font-medium text-foreground"
                          : "border-border bg-surface text-muted-foreground hover:border-border-strong hover:text-foreground"
                      )}
                    >
                      <span className="font-mono text-xs text-status-warn">#{idx + 1}</span>
                      <span className="truncate">{label}</span>
                    </button>
                  )
                })}
              </div>
              {onAcceptAllProposals ? (
                <div className="flex shrink-0 items-center gap-1.5 pl-2 border-l border-border/60">
                  <Button
                    variant="outline"
                    size="xs"
                    disabled={isAnyProcessing}
                    onClick={() => setConfirmAcceptAllOpen(true)}
                    className="border-status-ok/40 text-status-ok hover:bg-status-ok/12"
                  >
                    {isAcceptingAll ? <Loader2 className="size-3 animate-spin" /> : <CheckCheck className="size-3" />}
                    <span>Accept all ({pendingProposals.length})</span>
                  </Button>
                </div>
              ) : null}
            </div>
          ) : null}
          {onAcceptAllProposals ? (
            <Dialog open={confirmAcceptAllOpen} onOpenChange={setConfirmAcceptAllOpen}>
              <DialogContent className="max-w-lg p-0" aria-label="Confirm accept all proposals">
                <div className="px-5 pt-5 pb-3.5">
                  <DialogTitle className="text-base font-semibold text-foreground">
                    Accept all {pendingProposals.length} pending edits?
                  </DialogTitle>
                  <DialogDescription className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
                    All compatible edits apply in order. Loreloom saves one history checkpoint first so you can undo the
                    batch in one step.
                  </DialogDescription>
                </div>
                <div className="px-5 pb-4">
                  <ul className="max-h-64 divide-y divide-border/50 overflow-y-auto rounded-md border border-border bg-panel/60">
                    {pendingProposals.map((item, idx) => {
                      const { badge, title } = resolveProposalDisplayParts(item, article)
                      return (
                        <li key={item.id} className="flex items-center gap-2.5 px-3 py-2 text-xs">
                          <span className="w-6 shrink-0 font-mono text-foreground-subtle">#{idx + 1}</span>
                          {badge ? (
                            <span className="shrink-0 rounded border border-border bg-surface px-1.5 py-0.5 font-mono text-[11px] leading-none text-muted-foreground">
                              {badge}
                            </span>
                          ) : null}
                          <span className="min-w-0 flex-1 truncate font-medium text-foreground">{title}</span>
                        </li>
                      )
                    })}
                  </ul>
                </div>
                <div className="flex items-center justify-between gap-2 border-t border-border bg-panel/50 px-5 py-3">
                  <Button variant="ghost" size="sm" onClick={() => setConfirmAcceptAllOpen(false)}>
                    <span>Cancel</span>
                  </Button>
                  <Button
                    variant="default"
                    size="sm"
                    disabled={isAnyProcessing}
                    onClick={() => {
                      setConfirmAcceptAllOpen(false)
                      void onAcceptAllProposals()
                    }}
                    className={ACCEPT_PROPOSAL_BUTTON_CLASS}
                  >
                    {isAcceptingAll ? (
                      <Loader2 className="size-3.5 animate-spin" />
                    ) : (
                      <CheckCheck className="size-3.5" />
                    )}
                    <span>Accept all {pendingProposals.length}</span>
                  </Button>
                </div>
              </DialogContent>
            </Dialog>
          ) : null}

          {/* Metadata & Full-Width Rationale Sub-Header */}
          <div className="shrink-0 border-t border-border/70 bg-panel/35 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5">
              <div className="flex min-w-0 items-center gap-2">
                <span className="truncate font-medium text-foreground">{targetLabel}</span>
                {isNewSection ? (
                  <Badge variant="warm" className="shrink-0 font-mono text-xs">
                    New section
                  </Badge>
                ) : activeProposal.kind === "selection" ? (
                  <Badge variant="outline" className="shrink-0 font-mono text-xs text-foreground-subtle">
                    Selection
                  </Badge>
                ) : null}
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <Tooltip content="Ask chat to revise this edit" side="top">
                  <Button
                    variant="ghost"
                    size="xs"
                    disabled={isAnyProcessing}
                    onClick={() => onReviseProposal(activeProposal, targetLabel)}
                  >
                    <MessageSquare className="size-3" />
                    <span>Revise in chat</span>
                  </Button>
                </Tooltip>

                <Tooltip content="Apply edit and save a history snapshot" side="top">
                  <Button
                    variant="default"
                    size="xs"
                    disabled={isAnyProcessing}
                    onClick={() => void onAcceptProposal(activeProposal.id)}
                    className={ACCEPT_PROPOSAL_BUTTON_CLASS}
                  >
                    {isProcessingActive ? <Loader2 className="size-3 animate-spin" /> : <Check className="size-3" />}
                    <span>Accept</span>
                  </Button>
                </Tooltip>

                <Tooltip content="Discard this proposal" side="top">
                  <Button
                    variant="outline"
                    size="xs"
                    disabled={isAnyProcessing}
                    onClick={() => void onRejectProposal(activeProposal.id)}
                    className={REJECT_PROPOSAL_BUTTON_CLASS}
                  >
                    <X className="size-3" />
                    <span>Reject</span>
                  </Button>
                </Tooltip>
              </div>
            </div>

            {activeProposal.rationale ? (
              <div className="mx-4 mb-3 rounded-md border border-border/50 bg-panel/60 px-3.5 py-2.5 text-sm leading-relaxed text-foreground-muted">
                {activeProposal.rationale}
              </div>
            ) : null}
          </div>

          {/* Diff Code / Prose Canvas */}
          <div className="min-h-0 flex-1 overflow-y-auto border-t border-border bg-background/85 loreloom-content-mono leading-relaxed">
            {viewMode === "unified" ? (
              <div className="divide-y divide-border/25">
                {diffData.unified.map(row => (
                  <div
                    key={row.key}
                    className={cn(
                      "flex items-stretch",
                      row.kind === "add" && "loreloom-diff-add",
                      row.kind === "remove" && "loreloom-diff-remove"
                    )}
                  >
                    <span className="w-8 shrink-0 select-none border-r border-border/50 px-1.5 py-0.5 text-right text-xs text-muted-foreground/70">
                      {row.oldLine ?? ""}
                    </span>
                    <span className="w-8 shrink-0 select-none border-r border-border/50 px-1.5 py-0.5 text-right text-xs text-muted-foreground/70">
                      {row.newLine ?? ""}
                    </span>
                    <span
                      className={cn(
                        "w-5 shrink-0 select-none py-0.5 text-center font-semibold",
                        row.kind === "add"
                          ? "text-status-ok"
                          : row.kind === "remove"
                            ? "text-status-error"
                            : "text-muted-foreground/60"
                      )}
                    >
                      {row.kind === "add" ? "+" : row.kind === "remove" ? "-" : " "}
                    </span>
                    <div className="min-w-0 flex-1 whitespace-pre-wrap break-words px-2 py-0.5 text-foreground">
                      {row.wordParts && (row.kind === "add" || row.kind === "remove")
                        ? renderWordHighlightedLine(row.wordParts, row.kind)
                        : row.text || " "}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="grid grid-cols-2 divide-x divide-border">
                <div className="border-b border-border bg-panel/50 px-2.5 py-1 text-xs font-semibold text-foreground-subtle uppercase">
                  Current
                </div>
                <div className="border-b border-border bg-panel/50 px-2.5 py-1 text-xs font-semibold text-foreground-subtle uppercase">
                  Proposed
                </div>
                {diffData.split.map(row => (
                  <div
                    key={row.key}
                    className="col-span-2 grid grid-cols-2 divide-x divide-border border-b border-border/25"
                  >
                    <div
                      className={cn(
                        "flex min-w-0 items-stretch",
                        row.left.kind === "remove" && "loreloom-diff-remove",
                        row.left.kind === "empty" && "bg-muted/35"
                      )}
                    >
                      <span className="w-8 shrink-0 select-none border-r border-border/50 px-1.5 py-0.5 text-right text-xs text-muted-foreground/70">
                        {row.left.line ?? ""}
                      </span>
                      <div className="min-w-0 flex-1 whitespace-pre-wrap break-words px-2 py-0.5 text-foreground">
                        {row.left.kind === "remove" && row.left.wordParts
                          ? renderWordHighlightedLine(row.left.wordParts, "remove")
                          : row.left.text || " "}
                      </div>
                    </div>
                    <div
                      className={cn(
                        "flex min-w-0 items-stretch",
                        row.right.kind === "add" && "loreloom-diff-add",
                        row.right.kind === "empty" && "bg-muted/35"
                      )}
                    >
                      <span className="w-8 shrink-0 select-none border-r border-border/50 px-1.5 py-0.5 text-right text-xs text-muted-foreground/70">
                        {row.right.line ?? ""}
                      </span>
                      <div className="min-w-0 flex-1 whitespace-pre-wrap break-words px-2 py-0.5 text-foreground">
                        {row.right.kind === "add" && row.right.wordParts
                          ? renderWordHighlightedLine(row.right.wordParts, "add")
                          : row.right.text || " "}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      ) : null}
    </section>
  )
}
