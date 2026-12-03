import { useEffect, useRef, useState } from "react"
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  FileText,
  FolderOpen,
  Loader2,
  PanelLeftClose,
  Search,
  X,
} from "lucide-react"
import type { WorkspaceSearchMatch, WorkspaceSearchResponse } from "@shared/api-contracts"
import type { WorkspaceInfo } from "@shared/domain-types"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Tooltip } from "@/components/ui/tooltip"
import { loreloomApi } from "@/lib/api"
import { cn } from "@/lib/utils"

const SEARCH_DEBOUNCE_MS = 180
const MAX_SNIPPET_CHARS = 96

export interface SearchMatchSelection {
  filePath: string
  line: number
  column: number
  matchLength: number
  lineText: string
  matchText: string
}

export interface SearchPaneProps {
  workspace: WorkspaceInfo | null
  workspaceVersion: number
  focusNonce: number
  onCollapse: () => void
  onOpenWorkspacePicker: () => void
  onSelectMatch: (selection: SearchMatchSelection) => Promise<void>
}

interface HighlightedSnippet {
  prefixEllipsis: boolean
  suffixEllipsis: boolean
  before: string
  match: string
  after: string
}

interface SearchSnapshot {
  workspacePath: string
  workspaceVersion: number
  query: string
  caseSensitive: boolean
  response: WorkspaceSearchResponse | null
  error: string | null
  isLoading: boolean
}

function buildHighlightedSnippet(match: WorkspaceSearchMatch): HighlightedSnippet {
  const { lineText, column, matchLength } = match
  const start = Math.max(0, column - 1)
  const end = Math.min(lineText.length, start + Math.max(1, matchLength))

  let windowStart = 0
  let windowEnd = lineText.length
  if (lineText.length > MAX_SNIPPET_CHARS) {
    const contextBudget = Math.max(16, Math.floor((MAX_SNIPPET_CHARS - (end - start)) / 2))
    windowStart = Math.max(0, start - contextBudget)
    windowEnd = Math.min(lineText.length, windowStart + MAX_SNIPPET_CHARS)
    if (windowEnd - windowStart < MAX_SNIPPET_CHARS) {
      windowStart = Math.max(0, windowEnd - MAX_SNIPPET_CHARS)
    }
  }

  return {
    prefixEllipsis: windowStart > 0,
    suffixEllipsis: windowEnd < lineText.length,
    before: lineText.slice(windowStart, start),
    match: lineText.slice(start, end),
    after: lineText.slice(end, windowEnd),
  }
}

function getParentFolder(filePath: string): string | null {
  const slashIndex = filePath.lastIndexOf("/")
  return slashIndex === -1 ? null : filePath.slice(0, slashIndex)
}

/** Left sidebar full-text Markdown search panel with live debounced results and line jumping. */
export function SearchPane({
  workspace,
  workspaceVersion,
  focusNonce,
  onCollapse,
  onOpenWorkspacePicker,
  onSelectMatch,
}: SearchPaneProps) {
  const [query, setQuery] = useState("")
  const [caseSensitive, setCaseSensitive] = useState(false)
  const [snapshot, setSnapshot] = useState<SearchSnapshot | null>(null)
  const [collapsedFiles, setCollapsedFiles] = useState<Record<string, boolean>>({})

  const inputRef = useRef<HTMLInputElement | null>(null)
  const workspacePath = workspace?.path ?? null

  useEffect(() => {
    if (focusNonce <= 0) {
      return
    }
    const frame = window.requestAnimationFrame(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    })
    return () => window.cancelAnimationFrame(frame)
  }, [focusNonce])

  useEffect(() => {
    if (!workspacePath || query.trim().length === 0) {
      return
    }

    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      setSnapshot(prev => ({
        workspacePath,
        workspaceVersion,
        query,
        caseSensitive,
        response: prev?.workspacePath === workspacePath ? prev.response : null,
        error: null,
        isLoading: true,
      }))

      void loreloomApi
        .searchWorkspace(query, { caseSensitive }, controller.signal)
        .then(response => {
          if (!controller.signal.aborted) {
            setSnapshot({
              workspacePath,
              workspaceVersion,
              query,
              caseSensitive,
              response,
              error: null,
              isLoading: false,
            })
          }
        })
        .catch(searchError => {
          if (controller.signal.aborted) {
            return
          }
          setSnapshot({
            workspacePath,
            workspaceVersion,
            query,
            caseSensitive,
            response: null,
            error: searchError instanceof Error ? searchError.message : "Search failed",
            isLoading: false,
          })
        })
    }, SEARCH_DEBOUNCE_MS)

    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [caseSensitive, query, workspacePath, workspaceVersion])

  const hasActiveQuery = Boolean(workspacePath && query.trim().length > 0)
  const activeSnapshot = hasActiveQuery && snapshot?.workspacePath === workspacePath ? snapshot : null
  const result = activeSnapshot?.response ?? null
  const error = activeSnapshot?.error ?? null
  const isSearching = Boolean(
    hasActiveQuery &&
    (activeSnapshot?.isLoading ||
      !activeSnapshot ||
      activeSnapshot.query !== query ||
      activeSnapshot.caseSensitive !== caseSensitive ||
      activeSnapshot.workspaceVersion !== workspaceVersion)
  )

  const fileResults = result?.files ?? []
  const allCollapsed = fileResults.length > 0 && fileResults.every(file => collapsedFiles[file.path])

  const toggleFileGroup = (filePath: string): void => {
    setCollapsedFiles(prev => ({ ...prev, [filePath]: !prev[filePath] }))
  }

  const toggleAllGroups = (): void => {
    if (allCollapsed) {
      setCollapsedFiles({})
      return
    }
    const next: Record<string, boolean> = {}
    for (const file of fileResults) {
      next[file.path] = true
    }
    setCollapsedFiles(next)
  }

  return (
    <aside className="flex h-full flex-col bg-panel text-foreground select-none">
      {/* Search Header */}
      <div className="flex h-9 shrink-0 items-center justify-between gap-1 border-b border-border px-2.5">
        <span className="truncate pl-0.5 text-[11px] font-semibold tracking-[0.08em] text-muted-foreground uppercase">
          Search
        </span>

        <div className="flex items-center gap-0.5">
          {fileResults.length > 1 ? (
            <Tooltip content={allCollapsed ? "Expand All Results" : "Collapse All Results"} side="bottom">
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={allCollapsed ? "Expand all search groups" : "Collapse all search groups"}
                onClick={toggleAllGroups}
              >
                {allCollapsed ? <ChevronsUpDown className="size-3.5" /> : <ChevronsDownUp className="size-3.5" />}
              </Button>
            </Tooltip>
          ) : null}

          <Tooltip content="Hide Sidebar (⌘B)" side="right">
            <Button variant="ghost" size="icon-sm" aria-label="Hide Search sidebar" onClick={onCollapse}>
              <PanelLeftClose className="size-3.5" />
            </Button>
          </Tooltip>
        </div>
      </div>

      {!workspace ? (
        <div className="flex-1 overflow-y-auto p-3">
          <div className="rounded-md border border-dashed border-border-strong bg-background/50 p-3.5">
            <div className="mb-1.5 flex items-center gap-2 text-xs font-medium text-foreground">
              <Search className="size-3.5 text-accent-warm" />
              <span>No workspace open</span>
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              Open a local folder of Markdown files to search across every article and note.
            </p>
            <div className="mt-3">
              <Button variant="default" size="sm" className="w-full" onClick={onOpenWorkspacePicker}>
                <FolderOpen className="size-3.5" />
                <span>Open Workspace Folder</span>
              </Button>
            </div>
          </div>
        </div>
      ) : (
        <>
          {/* Search Input & Case Toggle */}
          <div className="shrink-0 border-b border-border p-2.5">
            <div className="flex items-center gap-1 rounded-md border border-border bg-background/80 px-2 py-1 focus-within:border-accent-warm/60 focus-within:ring-1 focus-within:ring-ring/40">
              {isSearching ? (
                <Loader2 className="size-3.5 shrink-0 animate-spin text-accent-warm" />
              ) : (
                <Search className="size-3.5 shrink-0 text-muted-foreground" />
              )}

              <input
                ref={inputRef}
                type="text"
                value={query}
                onChange={event => setQuery(event.target.value)}
                onKeyDown={event => {
                  if (event.key === "Escape" && query) {
                    event.stopPropagation()
                    setQuery("")
                  }
                }}
                placeholder="Search in workspace..."
                aria-label="Search across workspace Markdown files"
                className="min-w-0 flex-1 bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
              />

              {query ? (
                <button
                  type="button"
                  aria-label="Clear search query"
                  onClick={() => {
                    setQuery("")
                    inputRef.current?.focus()
                  }}
                  className="rounded p-0.5 text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                >
                  <X className="size-3" />
                </button>
              ) : null}

              <Tooltip content="Match Case" side="bottom">
                <button
                  type="button"
                  aria-label="Match case"
                  aria-pressed={caseSensitive}
                  onClick={() => setCaseSensitive(current => !current)}
                  className={cn(
                    "rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold transition-colors",
                    caseSensitive
                      ? "border border-accent-warm/40 bg-accent-warm-soft text-accent-warm"
                      : "border border-transparent text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                  )}
                >
                  Aa
                </button>
              </Tooltip>
            </div>

            {result && hasActiveQuery ? (
              <div className="mt-2 flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                <span className="truncate font-mono text-[10px]">
                  {result.totalMatches} {result.totalMatches === 1 ? "result" : "results"} in {result.files.length}{" "}
                  {result.files.length === 1 ? "file" : "files"}
                </span>
                {result.truncated ? (
                  <Badge variant="warm" className="px-1.5 py-0 font-mono text-[9px]">
                    Capped
                  </Badge>
                ) : null}
              </div>
            ) : null}
          </div>

          {error ? (
            <div
              role="alert"
              className="flex items-start gap-1.5 border-b border-destructive/30 bg-destructive/10 px-2.5 py-2 text-[11px] text-destructive"
            >
              <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
              <span className="leading-snug">{error}</span>
            </div>
          ) : null}

          {/* Results Tree */}
          <div className="min-h-0 flex-1 overflow-y-auto py-1.5">
            {!hasActiveQuery ? (
              <div className="px-3 py-6 text-center">
                <p className="text-xs text-muted-foreground">
                  Search plain Markdown across <span className="font-medium text-foreground">{workspace.name}</span>.
                </p>
                <p className="mt-1 font-mono text-[10px] text-muted-foreground/80">
                  Literal matching · skips .loreloom &amp; .git
                </p>
              </div>
            ) : result && fileResults.length === 0 && !isSearching ? (
              <div className="px-3 py-6 text-center text-xs text-muted-foreground">
                No matches for <span className="font-mono text-foreground">&ldquo;{query}&rdquo;</span>.
              </div>
            ) : (
              <div className="space-y-1 px-1.5">
                {fileResults.map(file => {
                  const isCollapsed = Boolean(collapsedFiles[file.path])
                  const parentDir = getParentFolder(file.path)
                  return (
                    <div key={file.path} className="rounded-md">
                      <button
                        type="button"
                        onClick={() => toggleFileGroup(file.path)}
                        aria-expanded={!isCollapsed}
                        className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-surface-hover"
                      >
                        {isCollapsed ? (
                          <ChevronRight className="size-3 shrink-0 text-muted-foreground" />
                        ) : (
                          <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
                        )}
                        <FileText className="size-3 shrink-0 text-accent-warm/85" />
                        <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">{file.name}</span>
                        {parentDir ? (
                          <span className="max-w-20 truncate font-mono text-[10px] text-muted-foreground">
                            {parentDir}
                          </span>
                        ) : null}
                        <span className="rounded bg-muted px-1 py-0.5 font-mono text-[9px] text-muted-foreground tabular-nums">
                          {file.matches.length}
                        </span>
                      </button>

                      {!isCollapsed ? (
                        <div className="mt-0.5 space-y-0.5 pl-3">
                          {file.matches.map(match => {
                            const snippet = buildHighlightedSnippet(match)
                            const key = `${file.path}:${match.line}:${match.column}`
                            return (
                              <button
                                key={key}
                                type="button"
                                onClick={() =>
                                  void onSelectMatch({
                                    filePath: file.path,
                                    line: match.line,
                                    column: match.column,
                                    matchLength: match.matchLength,
                                    lineText: match.lineText,
                                    matchText: snippet.match,
                                  })
                                }
                                title={`${file.path}:${match.line}:${match.column}`}
                                className="group flex w-full items-baseline gap-2 rounded px-1.5 py-1 text-left transition-colors hover:bg-surface-hover"
                              >
                                <span className="w-6 shrink-0 text-right font-mono text-[10px] text-muted-foreground/75 tabular-nums group-hover:text-muted-foreground">
                                  {match.line}
                                </span>
                                <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground group-hover:text-foreground">
                                  {snippet.prefixEllipsis ? "…" : ""}
                                  {snippet.before}
                                  <mark className="rounded-[2px] bg-accent-warm/25 px-0.5 font-medium text-foreground">
                                    {snippet.match}
                                  </mark>
                                  {snippet.after}
                                  {snippet.suffixEllipsis ? "…" : ""}
                                </span>
                              </button>
                            )
                          })}
                        </div>
                      ) : null}
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </>
      )}
    </aside>
  )
}
