import { useEffect, useMemo, useRef, useState } from "react"
import { diffLines, diffWordsWithSpace } from "diff"
import type { Change } from "diff"
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronUp,
  Columns2,
  FileDiff,
  Loader2,
  MessageSquare,
  Rows2,
  X,
} from "lucide-react"
import type { ArticleSidecarResponse } from "@shared/api-contracts"
import type { DefaultDiffLayout, EditProposal } from "@shared/domain-types"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Tooltip } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"

type DiffViewMode = DefaultDiffLayout

// Shared Accept (high-contrast positive green) and Reject (softer red outline) styles used in both collapsed and expanded bars.
const ACCEPT_PROPOSAL_BUTTON_CLASS =
  "border-transparent bg-status-ok font-semibold text-white hover:bg-status-ok/90 dark:text-chrome-rail"
const REJECT_PROPOSAL_BUTTON_CLASS =
  "border-status-error/35 bg-status-error/10 text-status-error hover:border-status-error/55 hover:bg-status-error/20 hover:text-status-error"

export interface ProposalDiffReviewProps {
  proposals: EditProposal[]
  article: ArticleSidecarResponse | null
  selectedProposalId: string | null
  expanded: boolean
  defaultLayout?: DefaultDiffLayout
  processingProposalId: string | null
  error: string | null
  onExpandedChange: (expanded: boolean) => void
  onSelectProposal: (proposalId: string) => void
  onAcceptProposal: (proposalId: string) => Promise<void>
  onRejectProposal: (proposalId: string) => Promise<void>
  onReviseProposal: (proposal: EditProposal, targetLabel: string) => void
  onClearError: () => void
}

interface UnifiedDiffRow {
  key: string
  kind: "context" | "add" | "remove"
  oldLine: number | null
  newLine: number | null
  text: string
  wordParts?: Change[]
}

interface SplitDiffRow {
  key: string
  left: { line: number | null; text: string; kind: "context" | "remove" | "empty"; wordParts?: Change[] }
  right: { line: number | null; text: string; kind: "context" | "add" | "empty"; wordParts?: Change[] }
}

function splitChangeIntoLines(value: string): string[] {
  if (value.length === 0) {
    return []
  }
  const normalized = value.replaceAll("\r\n", "\n")
  const lines = normalized.split("\n")
  // Strip the artificial trailing empty slot created when diffLines ends a full-line chunk with a newline.
  if (normalized.endsWith("\n") && lines[lines.length - 1] === "") {
    lines.pop()
  }
  return lines
}

function buildDiffRows(
  originalText: string,
  proposedText: string
): {
  unified: UnifiedDiffRow[]
  split: SplitDiffRow[]
  additions: number
  deletions: number
} {
  const changes = diffLines(originalText, proposedText)
  const unified: UnifiedDiffRow[] = []
  const split: SplitDiffRow[] = []
  let oldLine = 1
  let newLine = 1
  let additions = 0
  let deletions = 0
  let rowIndex = 0

  for (let idx = 0; idx < changes.length; idx += 1) {
    const current = changes[idx]
    if (!current) {
      continue
    }

    // Pair adjacent remove+add blocks so split view aligns them side-by-side and inline prose gets word-level highlights.
    const next = changes[idx + 1]
    if (current.removed && next?.added) {
      const removedLines = splitChangeIntoLines(current.value)
      const addedLines = splitChangeIntoLines(next.value)
      deletions += removedLines.length
      additions += addedLines.length

      const pairCount = Math.max(removedLines.length, addedLines.length)
      const pairWordDiffs: Array<Change[] | undefined> = []

      for (let i = 0; i < pairCount; i += 1) {
        const leftText = removedLines[i]
        const rightText = addedLines[i]
        if (leftText !== undefined && rightText !== undefined) {
          pairWordDiffs.push(diffWordsWithSpace(leftText, rightText))
        } else {
          pairWordDiffs.push(undefined)
        }
      }

      for (let i = 0; i < removedLines.length; i += 1) {
        const text = removedLines[i] ?? ""
        unified.push({
          key: `u-${rowIndex++}`,
          kind: "remove",
          oldLine: oldLine + i,
          newLine: null,
          text,
          wordParts: pairWordDiffs[i],
        })
      }

      for (let i = 0; i < addedLines.length; i += 1) {
        const text = addedLines[i] ?? ""
        unified.push({
          key: `u-${rowIndex++}`,
          kind: "add",
          oldLine: null,
          newLine: newLine + i,
          text,
          wordParts: pairWordDiffs[i],
        })
      }

      for (let i = 0; i < pairCount; i += 1) {
        const leftText = removedLines[i]
        const rightText = addedLines[i]
        const wordParts = pairWordDiffs[i]
        split.push({
          key: `s-${rowIndex++}`,
          left:
            leftText !== undefined
              ? { line: oldLine + i, text: leftText, kind: "remove", wordParts }
              : { line: null, text: "", kind: "empty" },
          right:
            rightText !== undefined
              ? { line: newLine + i, text: rightText, kind: "add", wordParts }
              : { line: null, text: "", kind: "empty" },
        })
      }

      oldLine += removedLines.length
      newLine += addedLines.length
      idx += 1
      continue
    }

    const lines = splitChangeIntoLines(current.value)
    if (current.removed) {
      deletions += lines.length
      for (const text of lines) {
        unified.push({
          key: `u-${rowIndex++}`,
          kind: "remove",
          oldLine,
          newLine: null,
          text,
        })
        split.push({
          key: `s-${rowIndex++}`,
          left: { line: oldLine, text, kind: "remove" },
          right: { line: null, text: "", kind: "empty" },
        })
        oldLine += 1
      }
    } else if (current.added) {
      additions += lines.length
      for (const text of lines) {
        unified.push({
          key: `u-${rowIndex++}`,
          kind: "add",
          oldLine: null,
          newLine,
          text,
        })
        split.push({
          key: `s-${rowIndex++}`,
          left: { line: null, text: "", kind: "empty" },
          right: { line: newLine, text, kind: "add" },
        })
        newLine += 1
      }
    } else {
      for (const text of lines) {
        unified.push({
          key: `u-${rowIndex++}`,
          kind: "context",
          oldLine,
          newLine,
          text,
        })
        split.push({
          key: `s-${rowIndex++}`,
          left: { line: oldLine, text, kind: "context" },
          right: { line: newLine, text, kind: "context" },
        })
        oldLine += 1
        newLine += 1
      }
    }
  }

  return { unified, split, additions, deletions }
}

/** Resolves a concise human-readable scope label for an EditProposal. */
export function resolveProposalTargetLabel(proposal: EditProposal, article: ArticleSidecarResponse | null): string {
  if (proposal.kind === "section" && proposal.nodeId) {
    const node = article?.sidecar.nodes.find(item => item.id === proposal.nodeId)
    const gutter = article?.sectionGutter.find(item => item.nodeId === proposal.nodeId)
    if (node) {
      const level = gutter?.headingLevel ?? node.anchor?.headingLevel ?? 2
      return `H${level} · ${node.title || "Untitled section"}`
    }
    return `Section ${proposal.nodeId}`
  }
  if (proposal.kind === "selection") {
    const preview = proposal.originalText.trim().replace(/\s+/g, " ")
    if (!preview) {
      return "Selected text"
    }
    return `Selection: "${preview.length > 42 ? `${preview.slice(0, 41)}…` : preview}"`
  }
  return "Full reorder"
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
  defaultLayout = "unified",
  processingProposalId,
  error,
  onExpandedChange,
  onSelectProposal,
  onAcceptProposal,
  onRejectProposal,
  onReviseProposal,
  onClearError,
}: ProposalDiffReviewProps) {
  const [viewMode, setViewMode] = useState<DiffViewMode>(defaultLayout)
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
  const isAnyProcessing = processingProposalId !== null

  return (
    <section
      aria-label="Pending AI diff review"
      className={cn(
        "border-t border-accent-warm/35 bg-surface/95 text-foreground shadow-xs",
        expanded ? "flex h-full min-h-0 flex-col" : "shrink-0"
      )}
    >
      {/* Collapsible Banner Header */}
      <div className="loreloom-diff-review-header flex shrink-0 items-center justify-between gap-2 px-3 py-1.5">
        <button
          type="button"
          onClick={() => onExpandedChange(!expanded)}
          aria-expanded={expanded}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          {expanded ? (
            <ChevronDown className="size-3.5 shrink-0 text-accent-warm" />
          ) : (
            <ChevronUp className="size-3.5 shrink-0 text-accent-warm" />
          )}
          <FileDiff className="size-3.5 shrink-0 text-accent-warm" />
          <span className="shrink-0 whitespace-nowrap text-xs font-semibold text-foreground">Pending Diff Review</span>
          <Badge variant="warm" className="shrink-0 whitespace-nowrap font-mono text-[10px]">
            {pendingProposals.length} pending
          </Badge>
          <span className="hidden min-w-0 truncate font-mono text-[11px] text-muted-foreground sm:inline">
            {targetLabel}
          </span>
          <span className="hidden shrink-0 whitespace-nowrap items-center gap-1 font-mono text-[10px] md:inline-flex">
            <span className="text-status-ok">+{diffData.additions}</span>
            <span className="text-status-error">-{diffData.deletions}</span>
          </span>
        </button>

        {/* Compact Actions visible even while collapsed */}
        <div className="flex shrink-0 items-center gap-1">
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
                    "inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-[10px] font-medium transition-colors",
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
                    "inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-[10px] font-medium transition-colors",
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
          )}
        </div>
      </div>

      {/* Conflict / Action Error Banner (always visible even when collapsed) */}
      {error ? (
        <div
          role="alert"
          className="flex shrink-0 items-center justify-between gap-2 border-t border-status-error/30 bg-status-error/10 px-3 py-1.5 text-[11px] text-status-error"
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
          {/* Multi-Proposal Switcher Strip */}
          {pendingProposals.length > 1 ? (
            <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-t border-border/70 bg-panel/60 px-3 py-1.5">
              {pendingProposals.map((item, idx) => {
                const isSelected = item.id === activeProposal.id
                const label = resolveProposalTargetLabel(item, article)
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onSelectProposal(item.id)}
                    className={cn(
                      "flex max-w-60 shrink-0 items-center gap-1.5 rounded border px-2 py-0.5 text-[11px] transition-colors",
                      isSelected
                        ? "border-accent-warm/50 bg-accent-warm-soft font-medium text-foreground"
                        : "border-border bg-surface text-muted-foreground hover:border-border-strong hover:text-foreground"
                    )}
                  >
                    <span className="font-mono text-[9px] text-accent-warm">#{idx + 1}</span>
                    <span className="truncate">{label}</span>
                  </button>
                )
              })}
            </div>
          ) : null}

          {/* Metadata & Full-Width Rationale Sub-Header */}
          <div className="shrink-0 border-t border-border/70 bg-panel/35 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5">
              <div className="flex min-w-0 items-center gap-2">
                <span className="truncate font-medium text-foreground">{targetLabel}</span>
                {isNewSection ? (
                  <Badge variant="warm" className="shrink-0 font-mono text-[10px]">
                    New section
                  </Badge>
                ) : activeProposal.kind === "selection" ? (
                  <Badge variant="outline" className="shrink-0 font-mono text-[10px] text-foreground-subtle">
                    Selection
                  </Badge>
                ) : null}
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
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
              </div>
            </div>

            {activeProposal.rationale ? (
              <div className="mx-4 mb-3 rounded-md border border-border/50 bg-panel/60 px-3.5 py-2.5 text-xs leading-relaxed text-foreground-muted">
                {activeProposal.rationale}
              </div>
            ) : null}
          </div>

          {/* Diff Code / Prose Canvas */}
          <div className="min-h-0 flex-1 overflow-y-auto border-t border-border bg-background/85 font-mono text-[11px] leading-relaxed">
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
                    <span className="w-8 shrink-0 select-none border-r border-border/50 px-1.5 py-0.5 text-right text-[10px] text-muted-foreground/70">
                      {row.oldLine ?? ""}
                    </span>
                    <span className="w-8 shrink-0 select-none border-r border-border/50 px-1.5 py-0.5 text-right text-[10px] text-muted-foreground/70">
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
                <div className="border-b border-border bg-panel/50 px-2.5 py-1 text-[10px] font-semibold text-foreground-subtle uppercase">
                  Current
                </div>
                <div className="border-b border-border bg-panel/50 px-2.5 py-1 text-[10px] font-semibold text-foreground-subtle uppercase">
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
                      <span className="w-8 shrink-0 select-none border-r border-border/50 px-1.5 py-0.5 text-right text-[10px] text-muted-foreground/70">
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
                      <span className="w-8 shrink-0 select-none border-r border-border/50 px-1.5 py-0.5 text-right text-[10px] text-muted-foreground/70">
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
