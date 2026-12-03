import { useMemo, useState } from "react"
import { AlertCircle, AlertTriangle, BookMarked, Check, FileText, Folder, Loader2, Plus, Search, X } from "lucide-react"
import type { ArticleSidecarResponse, ContextPathResolution } from "@shared/api-contracts"
import type { WorkspaceTreeNode } from "@shared/domain-types"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { Separator } from "@/components/ui/separator"
import { Tooltip } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"

export interface ContextPanelProps {
  activeFilePath: string | null
  tree: WorkspaceTreeNode[]
  article: ArticleSidecarResponse | null
  isLoading: boolean
  isSaving: boolean
  error: string | null
  onClearError: () => void
  onUpdateContextPaths: (contextPaths: string[]) => Promise<void>
}

interface SelectableContextEntry {
  path: string
  name: string
  kind: "folder" | "file"
  depth: number
  markdownCount: number
}

function countMarkdownFilesInNode(node: WorkspaceTreeNode, excludePath: string | null): number {
  if (node.kind === "file") {
    return node.path === excludePath ? 0 : 1
  }
  let count = 0
  for (const child of node.children ?? []) {
    count += countMarkdownFilesInNode(child, excludePath)
  }
  return count
}

function flattenSelectableEntries(
  nodes: WorkspaceTreeNode[],
  activeFilePath: string | null,
  depth = 0
): SelectableContextEntry[] {
  const entries: SelectableContextEntry[] = []

  for (const node of nodes) {
    if (node.kind === "file") {
      if (node.path === activeFilePath) {
        continue
      }
      entries.push({
        path: node.path,
        name: node.name,
        kind: "file",
        depth,
        markdownCount: 1,
      })
      continue
    }

    entries.push({
      path: node.path,
      name: node.name,
      kind: "folder",
      depth,
      markdownCount: countMarkdownFilesInNode(node, activeFilePath),
    })

    if (node.children && node.children.length > 0) {
      entries.push(...flattenSelectableEntries(node.children, activeFilePath, depth + 1))
    }
  }

  return entries
}

function setsEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) {
    return false
  }
  const setB = new Set(b)
  return a.every(item => setB.has(item))
}

/**
 * Sidebar panel displaying folders and Markdown files attached as persistent context
 * for the active article, paired with a workspace picker dialog.
 */
export function ContextPanel({
  activeFilePath,
  tree,
  article,
  isLoading,
  isSaving,
  error,
  onClearError,
  onUpdateContextPaths,
}: ContextPanelProps) {
  const [pickerOpen, setPickerOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState("")
  const [draftSelection, setDraftSelection] = useState<string[]>([])
  const [pickerError, setPickerError] = useState<string | null>(null)

  const attachedPaths = useMemo(() => article?.sidecar.contextPaths ?? [], [article])
  const resolvedCount = article?.resolvedContextFiles.length ?? 0

  const resolutionByPath = useMemo(() => {
    const map = new Map<string, ContextPathResolution>()
    for (const item of article?.contextResolutions ?? []) {
      map.set(item.path, item)
    }
    return map
  }, [article])

  const selectableEntries = useMemo(() => flattenSelectableEntries(tree, activeFilePath), [activeFilePath, tree])

  const filteredEntries = useMemo(() => {
    const query = searchQuery.trim().toLowerCase()
    if (!query) {
      return selectableEntries
    }
    return selectableEntries.filter(
      entry => entry.path.toLowerCase().includes(query) || entry.name.toLowerCase().includes(query)
    )
  }, [searchQuery, selectableEntries])

  const handleOpenPicker = (): void => {
    setDraftSelection(attachedPaths)
    setSearchQuery("")
    setPickerError(null)
    setPickerOpen(true)
  }

  const handleToggleDraftPath = (entryPath: string): void => {
    setDraftSelection(current =>
      current.includes(entryPath) ? current.filter(item => item !== entryPath) : [...current, entryPath]
    )
  }

  const handleRemoveAttached = (entryPath: string): void => {
    const remaining = attachedPaths.filter(item => item !== entryPath)
    void onUpdateContextPaths(remaining).catch(() => {})
  }

  const handleApplySelection = async (): Promise<void> => {
    if (setsEqual(draftSelection, attachedPaths)) {
      setPickerOpen(false)
      return
    }
    setPickerError(null)
    try {
      await onUpdateContextPaths(draftSelection)
      setPickerOpen(false)
    } catch (saveError) {
      setPickerError(saveError instanceof Error ? saveError.message : "Failed to save attached context")
    }
  }

  const draftSet = useMemo(() => new Set(draftSelection), [draftSelection])
  const hasSelectionChanges = !setsEqual(draftSelection, attachedPaths)

  return (
    <section aria-label="Attached context" className="shrink-0 px-3 pb-3 pt-2">
      <Separator className="mb-2.5 bg-border/60" />

      <div className="mb-1.5 flex items-center justify-between gap-1">
        <span className="flex min-w-0 items-center gap-1.5 text-[11px] font-semibold tracking-[0.08em] text-muted-foreground/85 uppercase">
          <BookMarked className="size-3 shrink-0 text-accent-warm" />
          <span className="truncate">Attached Context</span>
        </span>

        <div className="flex shrink-0 items-center gap-1">
          <Tooltip
            content={
              activeFilePath
                ? `${resolvedCount} resolved Markdown ${resolvedCount === 1 ? "file" : "files"}`
                : "No active article"
            }
            side="top"
          >
            <Badge variant={resolvedCount > 0 ? "warm" : "outline"} className="font-mono text-[10px]">
              {resolvedCount} {resolvedCount === 1 ? "file" : "files"}
            </Badge>
          </Tooltip>

          {activeFilePath ? (
            <Tooltip content="Attach folders or Markdown files" side="top">
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Attach context"
                disabled={isSaving}
                onClick={handleOpenPicker}
              >
                {isSaving ? <Loader2 className="size-3 animate-spin" /> : <Plus className="size-3.5" />}
              </Button>
            </Tooltip>
          ) : null}
        </div>
      </div>

      {error ? (
        <div
          role="alert"
          className="mb-2 flex items-start justify-between gap-1.5 rounded border border-destructive/30 bg-destructive/10 px-2 py-1.5 text-[11px] text-destructive"
        >
          <span className="flex items-start gap-1">
            <AlertCircle className="mt-0.5 size-3 shrink-0" />
            <span className="leading-snug">{error}</span>
          </span>
          <button
            type="button"
            aria-label="Dismiss context error"
            onClick={onClearError}
            className="shrink-0 rounded p-0.5 hover:bg-destructive/15"
          >
            <X className="size-3" />
          </button>
        </div>
      ) : null}

      {!activeFilePath ? (
        <p className="text-[11px] leading-relaxed text-muted-foreground">
          Select an article to attach workspace folders or{" "}
          <code className="rounded bg-muted px-1 py-0.5 font-mono text-[10px] text-foreground">.md</code> files as
          persistent context.
        </p>
      ) : isLoading && !article ? (
        <div className="flex items-center gap-1.5 py-1.5 text-[11px] text-muted-foreground">
          <Loader2 className="size-3 animate-spin" />
          <span>Loading context...</span>
        </div>
      ) : attachedPaths.length === 0 ? (
        <div className="space-y-2">
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            Attach brand voice, product specs, or research folders for this article.
          </p>
          <Button
            variant="secondary"
            size="xs"
            className="w-full justify-center"
            disabled={isSaving}
            onClick={handleOpenPicker}
          >
            <Plus className="size-3" />
            <span>Attach context...</span>
          </Button>
        </div>
      ) : (
        <div className="max-h-40 space-y-1 overflow-y-auto pr-0.5">
          {attachedPaths.map(entryPath => {
            const resolution = resolutionByPath.get(entryPath)
            const kind = resolution?.kind ?? (entryPath.toLowerCase().endsWith(".md") ? "file" : "folder")
            const count = resolution?.fileCount ?? 0

            return (
              <div
                key={entryPath}
                title={
                  kind === "missing"
                    ? `${entryPath} (not found on disk)`
                    : kind === "folder"
                      ? `${entryPath}/ — ${count} Markdown ${count === 1 ? "file" : "files"}`
                      : entryPath
                }
                className="group flex items-center justify-between gap-1.5 rounded-md border border-border/55 bg-background/45 px-2 py-1 text-[11px] transition-colors hover:border-border-strong hover:bg-surface-hover/60"
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  {kind === "missing" ? (
                    <AlertTriangle className="size-3 shrink-0 text-status-warn" />
                  ) : kind === "folder" ? (
                    <Folder className="size-3 shrink-0 text-accent-warm" />
                  ) : (
                    <FileText className="size-3 shrink-0 text-muted-foreground" />
                  )}
                  <span
                    className={cn(
                      "truncate font-mono text-[11px]",
                      kind === "missing" ? "text-muted-foreground line-through" : "text-foreground"
                    )}
                  >
                    {kind === "folder" ? `${entryPath}/` : entryPath}
                  </span>
                </span>

                <span className="flex shrink-0 items-center gap-1">
                  {kind === "missing" ? (
                    <span className="font-mono text-[10px] text-status-warn">missing</span>
                  ) : kind === "folder" ? (
                    <span className="rounded bg-muted px-1 py-0.2 font-mono text-[10px] text-muted-foreground">
                      {count}
                    </span>
                  ) : null}

                  <button
                    type="button"
                    aria-label={`Remove ${entryPath}`}
                    disabled={isSaving}
                    onClick={() => handleRemoveAttached(entryPath)}
                    className="rounded p-0.5 text-muted-foreground opacity-70 transition-colors hover:bg-surface-hover hover:text-foreground group-hover:opacity-100 disabled:pointer-events-none"
                  >
                    <X className="size-3" />
                  </button>
                </span>
              </div>
            )
          })}
        </div>
      )}

      {/* Attach Context Picker Dialog */}
      <Dialog open={pickerOpen} onOpenChange={setPickerOpen}>
        <DialogContent className="max-w-md p-0">
          <div className="border-b border-border px-4 py-3">
            <DialogTitle className="flex items-center gap-2">
              <BookMarked className="size-4 text-accent-warm" />
              <span>Attach Context</span>
            </DialogTitle>
            <DialogDescription className="mt-1">
              Choose folders or Markdown files to include as persistent reference context for{" "}
              <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground">
                {activeFilePath}
              </code>
              .
            </DialogDescription>
          </div>

          <div className="border-b border-border px-3 py-2">
            <div className="flex items-center gap-2 rounded-md border border-border bg-background px-2.5 py-1.5 focus-within:border-ring">
              <Search className="size-3.5 shrink-0 text-muted-foreground" />
              <input
                type="text"
                value={searchQuery}
                onChange={event => setSearchQuery(event.target.value)}
                placeholder="Filter folders and .md files..."
                aria-label="Filter context entries"
                className="w-full bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
              />
              {searchQuery ? (
                <button
                  type="button"
                  aria-label="Clear filter"
                  onClick={() => setSearchQuery("")}
                  className="rounded p-0.5 text-muted-foreground hover:text-foreground"
                >
                  <X className="size-3" />
                </button>
              ) : null}
            </div>
          </div>

          {pickerError ? (
            <div
              role="alert"
              className="border-b border-destructive/30 bg-destructive/10 px-4 py-2 text-xs text-destructive"
            >
              {pickerError}
            </div>
          ) : null}

          <div className="max-h-72 overflow-y-auto p-2">
            {filteredEntries.length === 0 ? (
              <div className="px-3 py-8 text-center text-xs text-muted-foreground">
                {selectableEntries.length === 0
                  ? "No other folders or Markdown files exist in this workspace yet."
                  : "No matching folders or Markdown files."}
              </div>
            ) : (
              <div className="space-y-0.5">
                {filteredEntries.map(entry => {
                  const selected = draftSet.has(entry.path)
                  return (
                    <button
                      key={entry.path}
                      type="button"
                      role="checkbox"
                      aria-checked={selected}
                      onClick={() => handleToggleDraftPath(entry.path)}
                      style={{ paddingLeft: `${8 + (searchQuery.trim() ? 0 : entry.depth * 14)}px` }}
                      className={cn(
                        "flex w-full items-center justify-between gap-2 rounded-md py-1.5 pr-2.5 text-left text-xs transition-colors",
                        selected ? "bg-accent-warm-soft text-foreground" : "text-foreground/90 hover:bg-surface-hover"
                      )}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <span
                          className={cn(
                            "flex size-4 shrink-0 items-center justify-center rounded border transition-colors",
                            selected
                              ? "border-accent-warm bg-accent-warm text-background"
                              : "border-border-strong bg-background"
                          )}
                        >
                          {selected ? <Check className="size-3 stroke-[2.5]" /> : null}
                        </span>

                        {entry.kind === "folder" ? (
                          <Folder className="size-3.5 shrink-0 text-accent-warm" />
                        ) : (
                          <FileText className="size-3.5 shrink-0 text-muted-foreground" />
                        )}

                        <span className="truncate font-mono text-[11px]">
                          {searchQuery.trim()
                            ? entry.kind === "folder"
                              ? `${entry.path}/`
                              : entry.path
                            : entry.kind === "folder"
                              ? `${entry.name}/`
                              : entry.name}
                        </span>
                      </span>

                      {entry.kind === "folder" ? (
                        <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                          {entry.markdownCount} {entry.markdownCount === 1 ? "md" : "mds"}
                        </span>
                      ) : null}
                    </button>
                  )
                })}
              </div>
            )}
          </div>

          <div className="flex items-center justify-between border-t border-border bg-panel/50 px-4 py-2.5">
            <span className="font-mono text-[11px] text-muted-foreground">
              {draftSelection.length} {draftSelection.length === 1 ? "path" : "paths"} selected
            </span>
            <div className="flex items-center gap-2">
              <Button variant="ghost" size="sm" onClick={() => setPickerOpen(false)}>
                Cancel
              </Button>
              <Button
                variant="default"
                size="sm"
                disabled={isSaving || !hasSelectionChanges}
                onClick={() => void handleApplySelection()}
              >
                {isSaving ? <Loader2 className="size-3.5 animate-spin" /> : null}
                <span>Save Context</span>
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </section>
  )
}
