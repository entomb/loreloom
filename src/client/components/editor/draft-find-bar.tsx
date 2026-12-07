import type { RefObject } from "react"
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, Replace, ReplaceAll, Search, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

export interface DraftFindBarProps {
  findInputRef: RefObject<HTMLInputElement | null>
  findQuery: string
  replaceQuery: string
  replaceOpen: boolean
  caseSensitive: boolean
  matchCount: number
  activeMatchIndex: number
  onFindQueryChange: (nextQuery: string) => void
  onReplaceQueryChange: (nextReplace: string) => void
  onToggleReplace: () => void
  onToggleCaseSensitive: () => void
  onStepMatch: (delta: 1 | -1) => void
  onReplaceCurrent: () => void
  onReplaceAll: () => void
  onClose: () => void
}

/** Inline in-file Find & Replace bar shared by Rich and Source modes. */
export function DraftFindBar({
  findInputRef,
  findQuery,
  replaceQuery,
  replaceOpen,
  caseSensitive,
  matchCount,
  activeMatchIndex,
  onFindQueryChange,
  onReplaceQueryChange,
  onToggleReplace,
  onToggleCaseSensitive,
  onStepMatch,
  onReplaceCurrent,
  onReplaceAll,
  onClose,
}: DraftFindBarProps) {
  return (
    <div
      role="search"
      aria-label="Find and replace in file"
      className="flex shrink-0 flex-col gap-1.5 border-b border-border bg-surface/95 px-3 py-1.5"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={replaceOpen ? "Hide replace" : "Show replace"}
          aria-expanded={replaceOpen}
          onClick={onToggleReplace}
          className="size-6"
        >
          {replaceOpen ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
        </Button>

        <div className="flex min-w-44 flex-1 items-center gap-1 rounded border border-border bg-background px-2 py-0.5 focus-within:border-accent-warm/70">
          <Search className="size-3 shrink-0 text-muted-foreground" />
          <input
            ref={findInputRef}
            type="text"
            value={findQuery}
            onChange={event => onFindQueryChange(event.target.value)}
            onKeyDown={event => {
              if (event.key === "Escape") {
                event.preventDefault()
                onClose()
                return
              }
              if (event.key === "Enter") {
                event.preventDefault()
                onStepMatch(event.shiftKey ? -1 : 1)
              }
            }}
            placeholder="Find in file…"
            aria-label="Find in file"
            className="h-5 min-w-0 flex-1 bg-transparent text-sm text-foreground placeholder:text-foreground-subtle/50 outline-none"
          />
          <button
            type="button"
            aria-label="Match case"
            aria-pressed={caseSensitive}
            onClick={onToggleCaseSensitive}
            className={cn(
              "rounded px-1 py-0.5 font-mono text-xs font-semibold transition-colors",
              caseSensitive
                ? "border border-accent-warm/40 bg-accent-warm-soft text-accent-warm"
                : "border border-transparent text-muted-foreground hover:bg-surface-hover hover:text-foreground"
            )}
          >
            Aa
          </button>
        </div>

        <span className="min-w-16 text-right font-mono text-xs text-muted-foreground tabular-nums">
          {findQuery.length === 0 ? "" : matchCount === 0 ? "No results" : `${activeMatchIndex + 1} / ${matchCount}`}
        </span>

        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Previous match"
          disabled={matchCount === 0}
          onClick={() => onStepMatch(-1)}
          className="size-6"
        >
          <ArrowUp className="size-3.5" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Next match"
          disabled={matchCount === 0}
          onClick={() => onStepMatch(1)}
          className="size-6"
        >
          <ArrowDown className="size-3.5" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Close find bar"
          onClick={onClose}
          className="size-6"
        >
          <X className="size-3.5" />
        </Button>
      </div>

      {replaceOpen ? (
        <div className="flex flex-wrap items-center gap-1.5 pl-7">
          <input
            type="text"
            value={replaceQuery}
            onChange={event => onReplaceQueryChange(event.target.value)}
            onKeyDown={event => {
              if (event.key === "Escape") {
                event.preventDefault()
                onClose()
                return
              }
              if (event.key === "Enter") {
                event.preventDefault()
                onReplaceCurrent()
              }
            }}
            placeholder="Replace with…"
            aria-label="Replace text"
            className="h-6 min-w-44 flex-1 rounded border border-border bg-background px-2 text-sm text-foreground placeholder:text-foreground-subtle/50 outline-none focus:border-accent-warm/70"
          />
          <Button type="button" variant="outline" size="xs" disabled={matchCount === 0} onClick={onReplaceCurrent}>
            <Replace className="size-3" />
            <span>Replace</span>
          </Button>
          <Button type="button" variant="outline" size="xs" disabled={matchCount === 0} onClick={onReplaceAll}>
            <ReplaceAll className="size-3" />
            <span>Replace all</span>
          </Button>
        </div>
      ) : null}
    </div>
  )
}
