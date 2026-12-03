import { useMemo, useState } from "react"
import type { FormEvent } from "react"
import { Dialog as BaseDialog } from "@base-ui/react/dialog"
import { AlertTriangle, Check, Clock, GitCommitHorizontal, History, Loader2, Plus, RotateCcw, X } from "lucide-react"
import type { HistoryDiffAgainst, HistoryDiffResponse } from "@shared/api-contracts"
import type { HistoryEntry } from "@shared/domain-types"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

export interface HistoryDrawerProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  activeFilePath: string | null
  isDraftDirty: boolean
  entries: HistoryEntry[]
  selectedSha: string | null
  against: HistoryDiffAgainst
  diff: HistoryDiffResponse | null
  isLoadingList: boolean
  isLoadingDiff: boolean
  isCreatingCheckpoint: boolean
  isRestoring: boolean
  error: string | null
  statusMessage: string | null
  onSelectSha: (sha: string) => void
  onChangeAgainst: (against: HistoryDiffAgainst) => void
  onSaveCheckpoint: (message?: string) => Promise<void>
  onRestoreRevision: (sha: string) => Promise<void>
  onClearError: () => void
  onClearStatusMessage: () => void
}

interface ParsedDiffLine {
  kind: "hunk" | "add" | "remove" | "context"
  prefix: string
  content: string
}

function parseUnifiedDiffLines(unifiedDiff: string): ParsedDiffLine[] {
  const rawLines = unifiedDiff.split("\n")
  const parsed: ParsedDiffLine[] = []
  let inHunk = false

  for (const line of rawLines) {
    if (line.startsWith("@@")) {
      inHunk = true
      parsed.push({ kind: "hunk", prefix: "", content: line })
      continue
    }
    if (!inHunk) {
      continue
    }
    if (line.startsWith("+")) {
      parsed.push({ kind: "add", prefix: "+", content: line.slice(1) })
    } else if (line.startsWith("-")) {
      parsed.push({ kind: "remove", prefix: "-", content: line.slice(1) })
    } else if (line.startsWith("\\")) {
      parsed.push({ kind: "context", prefix: "", content: line })
    } else if (line.length > 0) {
      parsed.push({ kind: "context", prefix: " ", content: line.startsWith(" ") ? line.slice(1) : line })
    }
  }

  return parsed
}

function formatRelativeTime(isoTimestamp: string): string {
  const timestampMs = Date.parse(isoTimestamp)
  if (Number.isNaN(timestampMs)) {
    return isoTimestamp
  }

  const diffSeconds = Math.max(0, Math.floor((Date.now() - timestampMs) / 1000))
  if (diffSeconds < 45) {
    return "Just now"
  }
  const diffMinutes = Math.floor(diffSeconds / 60)
  if (diffMinutes < 60) {
    return `${diffMinutes}m ago`
  }
  const diffHours = Math.floor(diffMinutes / 60)
  if (diffHours < 24) {
    return `${diffHours}h ago`
  }
  const diffDays = Math.floor(diffHours / 24)
  if (diffDays < 7) {
    return `${diffDays}d ago`
  }
  return new Date(timestampMs).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  })
}

function formatFullTimestamp(isoTimestamp: string): string {
  const timestampMs = Date.parse(isoTimestamp)
  if (Number.isNaN(timestampMs)) {
    return isoTimestamp
  }
  return new Date(timestampMs).toLocaleString()
}

/**
 * Right-side slide-over drawer displaying per-article Git history from `.loreloom/history.git`,
 * manual checkpoint creation, parent/current unified diff preview, and non-destructive restore.
 */
export function HistoryDrawer({
  open,
  onOpenChange,
  activeFilePath,
  isDraftDirty,
  entries,
  selectedSha,
  against,
  diff,
  isLoadingList,
  isLoadingDiff,
  isCreatingCheckpoint,
  isRestoring,
  error,
  statusMessage,
  onSelectSha,
  onChangeAgainst,
  onSaveCheckpoint,
  onRestoreRevision,
  onClearError,
  onClearStatusMessage,
}: HistoryDrawerProps) {
  const [checkpointMessage, setCheckpointMessage] = useState("")
  const [confirmRestoreSha, setConfirmRestoreSha] = useState<string | null>(null)

  const selectedEntry = useMemo(() => entries.find(entry => entry.sha === selectedSha) ?? null, [entries, selectedSha])
  const diffLines = useMemo(() => (diff ? parseUnifiedDiffLines(diff.unifiedDiff) : []), [diff])

  const diffStats = useMemo(() => {
    let additions = 0
    let deletions = 0
    for (const line of diffLines) {
      if (line.kind === "add") {
        additions += 1
      } else if (line.kind === "remove") {
        deletions += 1
      }
    }
    return { additions, deletions }
  }, [diffLines])

  const handleCheckpointSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (!activeFilePath || isCreatingCheckpoint) {
      return
    }
    try {
      await onSaveCheckpoint(checkpointMessage.trim() || undefined)
      setCheckpointMessage("")
    } catch {
      // Error banner is handled by the history controller.
    }
  }

  const handleConfirmRestore = async (): Promise<void> => {
    if (!confirmRestoreSha || isRestoring) {
      return
    }
    try {
      await onRestoreRevision(confirmRestoreSha)
      setConfirmRestoreSha(null)
    } catch {
      // Error banner is handled by the history controller.
    }
  }

  return (
    <BaseDialog.Root
      open={open}
      onOpenChange={nextOpen => {
        if (!nextOpen) {
          setConfirmRestoreSha(null)
        }
        onOpenChange(nextOpen)
      }}
    >
      <BaseDialog.Portal>
        <BaseDialog.Backdrop className="fixed inset-0 z-50 bg-black/45 backdrop-blur-[1.5px] transition-opacity duration-150 data-[starting-style]:opacity-0 data-[ending-style]:opacity-0" />
        <BaseDialog.Viewport className="fixed inset-0 z-50 flex justify-end">
          <BaseDialog.Popup
            aria-label="Article history timeline"
            className={cn(
              "flex h-full w-full max-w-[780px] flex-col border-l border-border-strong bg-surface text-foreground shadow-2xl outline-none",
              "transition-transform duration-200 ease-out",
              "data-[starting-style]:translate-x-full data-[ending-style]:translate-x-full"
            )}
          >
            {/* Header */}
            <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border bg-panel px-4 py-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <History className="size-4 shrink-0 text-accent-warm" />
                  <BaseDialog.Title className="text-sm font-semibold tracking-tight text-foreground">
                    Article History
                  </BaseDialog.Title>
                  <Badge variant="muted" className="font-mono text-[10px]">
                    .loreloom/history.git
                  </Badge>
                </div>
                <BaseDialog.Description className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                  {activeFilePath ?? "Select a Markdown article to inspect its isolated version timeline."}
                </BaseDialog.Description>
              </div>

              <BaseDialog.Close
                render={
                  <Button variant="ghost" size="icon" aria-label="Close history drawer">
                    <X className="size-4" />
                  </Button>
                }
              />
            </div>

            {!activeFilePath ? (
              <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center text-xs text-muted-foreground">
                <History className="size-6 opacity-40" />
                <p>No active article selected.</p>
                <p className="max-w-sm text-[11px]">
                  Open any Markdown file from the Explorer to save checkpoints, inspect diffs, and restore prior
                  versions.
                </p>
              </div>
            ) : (
              <>
                {/* Manual Checkpoint Bar */}
                <form
                  onSubmit={event => {
                    void handleCheckpointSubmit(event)
                  }}
                  className="flex shrink-0 flex-col gap-2 border-b border-border bg-panel/50 px-4 py-3"
                >
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      value={checkpointMessage}
                      onChange={event => setCheckpointMessage(event.target.value)}
                      placeholder="Checkpoint note (optional, e.g. Tightened intro hook)..."
                      disabled={isCreatingCheckpoint}
                      className="h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-2.5 text-xs text-foreground placeholder:text-muted-foreground focus:border-accent-warm focus:outline-none"
                    />
                    <Button
                      type="submit"
                      variant="default"
                      size="sm"
                      disabled={isCreatingCheckpoint}
                      className="shrink-0 gap-1.5"
                    >
                      {isCreatingCheckpoint ? (
                        <Loader2 className="size-3.5 animate-spin" />
                      ) : (
                        <Plus className="size-3.5" />
                      )}
                      <span>Save checkpoint</span>
                    </Button>
                  </div>

                  {isDraftDirty ? (
                    <p className="text-[11px] text-accent-warm">
                      Unsaved draft edits will be saved to disk before creating the checkpoint.
                    </p>
                  ) : null}

                  {error ? (
                    <div className="flex items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive">
                      <span className="flex items-center gap-1.5">
                        <AlertTriangle className="size-3.5 shrink-0" />
                        <span>{error}</span>
                      </span>
                      <button
                        type="button"
                        onClick={onClearError}
                        className="rounded p-0.5 hover:bg-destructive/15"
                        aria-label="Dismiss history error"
                      >
                        <X className="size-3" />
                      </button>
                    </div>
                  ) : null}

                  {statusMessage ? (
                    <div className="flex items-center justify-between gap-2 rounded-md border border-status-ok/35 bg-status-ok/10 px-2.5 py-1.5 text-xs text-status-ok">
                      <span className="flex items-center gap-1.5">
                        <Check className="size-3.5 shrink-0" />
                        <span>{statusMessage}</span>
                      </span>
                      <button
                        type="button"
                        onClick={onClearStatusMessage}
                        className="rounded p-0.5 hover:bg-status-ok/15"
                        aria-label="Dismiss status message"
                      >
                        <X className="size-3" />
                      </button>
                    </div>
                  ) : null}
                </form>

                {/* Split Timeline List + Diff Preview */}
                <div className="grid min-h-0 flex-1 grid-cols-1 divide-y divide-border md:grid-cols-[240px_1fr] md:divide-x md:divide-y-0">
                  {/* Left: Chronological Versions */}
                  <div className="flex min-h-0 flex-col bg-panel/35">
                    <div className="flex h-8 shrink-0 items-center justify-between border-b border-border px-3">
                      <span className="text-[10px] font-semibold tracking-[0.08em] text-muted-foreground uppercase">
                        Versions ({entries.length})
                      </span>
                      {isLoadingList ? <Loader2 className="size-3 animate-spin text-muted-foreground" /> : null}
                    </div>

                    <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
                      {entries.length === 0 && !isLoadingList ? (
                        <div className="flex flex-col items-center justify-center gap-1.5 px-3 py-10 text-center text-xs text-muted-foreground">
                          <GitCommitHorizontal className="size-5 opacity-45" />
                          <p className="font-medium text-foreground/80">No snapshots yet</p>
                          <p className="text-[11px] leading-relaxed">
                            Click <span className="font-medium text-foreground">Save checkpoint</span> above to record
                            your first version.
                          </p>
                        </div>
                      ) : (
                        <ul className="space-y-1">
                          {entries.map((entry, index) => {
                            const isSelected = entry.sha === selectedSha
                            return (
                              <li key={entry.sha}>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setConfirmRestoreSha(null)
                                    onSelectSha(entry.sha)
                                  }}
                                  className={cn(
                                    "flex w-full flex-col gap-1 rounded-md border px-2.5 py-2 text-left transition-colors",
                                    isSelected
                                      ? "border-accent-warm/50 bg-accent-warm-soft text-foreground"
                                      : "border-transparent bg-transparent text-foreground/90 hover:border-border hover:bg-surface-hover/70"
                                  )}
                                >
                                  <div className="flex items-center justify-between gap-2">
                                    <span className="font-mono text-[10px] font-semibold text-accent-warm">
                                      {entry.shortSha}
                                    </span>
                                    <span
                                      title={formatFullTimestamp(entry.timestamp)}
                                      className="flex items-center gap-1 font-mono text-[10px] text-muted-foreground"
                                    >
                                      {index === 0 ? (
                                        <span className="rounded bg-muted px-1 py-0.2 text-[9px] text-foreground/80">
                                          Latest
                                        </span>
                                      ) : null}
                                      <Clock className="size-2.5" />
                                      <span>{formatRelativeTime(entry.timestamp)}</span>
                                    </span>
                                  </div>
                                  <p className="line-clamp-2 text-xs leading-snug text-foreground">
                                    {entry.message || "Checkpoint"}
                                  </p>
                                </button>
                              </li>
                            )
                          })}
                        </ul>
                      )}
                    </div>
                  </div>

                  {/* Right: Diff Preview & Restore Controls */}
                  <div className="flex min-h-0 flex-col bg-background">
                    <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-panel/40 px-3 py-2">
                      <div
                        role="group"
                        aria-label="Diff comparison mode"
                        className="inline-flex rounded-md border border-border bg-background p-0.5"
                      >
                        <button
                          type="button"
                          onClick={() => onChangeAgainst("parent")}
                          className={cn(
                            "rounded px-2 py-1 text-[11px] font-medium transition-colors",
                            against === "parent"
                              ? "bg-surface-hover text-foreground shadow-xs"
                              : "text-muted-foreground hover:text-foreground"
                          )}
                        >
                          Diff vs Parent
                        </button>
                        <button
                          type="button"
                          onClick={() => onChangeAgainst("current")}
                          className={cn(
                            "rounded px-2 py-1 text-[11px] font-medium transition-colors",
                            against === "current"
                              ? "bg-surface-hover text-foreground shadow-xs"
                              : "text-muted-foreground hover:text-foreground"
                          )}
                        >
                          Diff vs Current
                        </button>
                      </div>

                      {selectedEntry ? (
                        <div className="flex items-center gap-2">
                          {diff && (diffStats.additions > 0 || diffStats.deletions > 0) ? (
                            <span className="flex items-center gap-1.5 font-mono text-[10px]">
                              <span className="text-emerald-600 dark:text-emerald-400">+{diffStats.additions}</span>
                              <span className="text-rose-600 dark:text-rose-400">-{diffStats.deletions}</span>
                            </span>
                          ) : null}

                          <Button
                            variant="outline"
                            size="sm"
                            disabled={isRestoring}
                            onClick={() => setConfirmRestoreSha(selectedEntry.sha)}
                            className="h-7 gap-1.5 text-[11px]"
                          >
                            <RotateCcw className="size-3" />
                            <span>Restore this version</span>
                          </Button>
                        </div>
                      ) : null}
                    </div>

                    {/* Non-destructive Restore Confirmation Bar */}
                    {confirmRestoreSha && selectedEntry && confirmRestoreSha === selectedEntry.sha ? (
                      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-accent-warm/40 bg-accent-warm-soft px-3 py-2 text-xs">
                        <div className="min-w-0">
                          <p className="font-medium text-foreground">
                            Restore <code className="font-mono">{activeFilePath}</code> to{" "}
                            <code className="font-mono text-accent-warm">{selectedEntry.shortSha}</code>?
                          </p>
                          <p className="text-[11px] text-muted-foreground">
                            Appends a new restore commit so no history is lost.
                            {isDraftDirty ? " Unsaved editor edits will be replaced." : ""}
                          </p>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={isRestoring}
                            onClick={() => setConfirmRestoreSha(null)}
                            className="h-7 text-[11px]"
                          >
                            Cancel
                          </Button>
                          <Button
                            variant="default"
                            size="sm"
                            disabled={isRestoring}
                            onClick={() => {
                              void handleConfirmRestore()
                            }}
                            className="h-7 gap-1.5 text-[11px]"
                          >
                            {isRestoring ? (
                              <Loader2 className="size-3 animate-spin" />
                            ) : (
                              <RotateCcw className="size-3" />
                            )}
                            <span>Confirm restore</span>
                          </Button>
                        </div>
                      </div>
                    ) : null}

                    {/* Diff Body */}
                    <div className="min-h-0 flex-1 overflow-auto">
                      {!selectedEntry ? (
                        <div className="flex h-full items-center justify-center p-6 text-xs text-muted-foreground">
                          Select a version on the left to inspect its diff.
                        </div>
                      ) : isLoadingDiff ? (
                        <div className="flex h-full items-center justify-center gap-2 p-6 text-xs text-muted-foreground">
                          <Loader2 className="size-4 animate-spin" />
                          <span>Computing diff...</span>
                        </div>
                      ) : diffLines.length === 0 ? (
                        <div className="flex h-full flex-col items-center justify-center gap-1.5 p-6 text-center text-xs text-muted-foreground">
                          <Check className="size-5 text-status-ok" />
                          <p className="font-medium text-foreground/85">No differences</p>
                          <p className="text-[11px]">
                            {against === "current"
                              ? `Current draft matches revision ${selectedEntry.shortSha}.`
                              : "This revision matches its parent snapshot."}
                          </p>
                        </div>
                      ) : (
                        <div className="font-mono text-[11.5px] leading-5">
                          {diffLines.map((line, index) => (
                            <div
                              key={`${index}-${line.kind}`}
                              className={cn(
                                "flex whitespace-pre-wrap break-words px-3 py-0.5",
                                line.kind === "hunk" &&
                                  "border-y border-border bg-panel/70 py-1 text-[11px] text-muted-foreground",
                                line.kind === "add" && "bg-emerald-500/12 text-emerald-800 dark:text-emerald-300",
                                line.kind === "remove" && "bg-rose-500/12 text-rose-800 dark:text-rose-300",
                                line.kind === "context" && "text-muted-foreground"
                              )}
                            >
                              {line.kind !== "hunk" ? (
                                <span className="mr-2.5 w-3 shrink-0 select-none opacity-70">{line.prefix}</span>
                              ) : null}
                              <span className="min-w-0 flex-1">{line.content || " "}</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              </>
            )}
          </BaseDialog.Popup>
        </BaseDialog.Viewport>
      </BaseDialog.Portal>
    </BaseDialog.Root>
  )
}
