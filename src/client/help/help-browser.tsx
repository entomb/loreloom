import { useCallback, useMemo, useRef, useState } from "react"
import { ChevronLeft, ChevronRight, Search } from "lucide-react"
import type { HelpArticle } from "@shared/help"
import { findHelpArticle, helpArticles, helpWiki, searchHelp } from "@shared/help"
import { resolveHelpLink } from "@shared/help-links"
import { SafeMarkdown } from "@/components/chat/safe-markdown"
import { cn } from "@/lib/utils"

export interface HelpBrowserProps {
  /** Article to open on mount, as a `section/article` id. Unknown ids fall back to the first article. */
  articleId?: string
}

/** Resolves a `section/article` id, falling back to the first article so the reader is never empty. */
function resolveInitialArticle(articleId?: string): HelpArticle {
  const resolved = (articleId ? findHelpArticle(articleId) : undefined) ?? helpArticles[0]
  if (!resolved) {
    throw new Error("Bundled help wiki contains no articles.")
  }
  return resolved
}

function findNeighbours(article: HelpArticle): { previous: HelpArticle | null; next: HelpArticle | null } {
  const position = helpArticles.indexOf(article)
  if (position === -1) {
    return { previous: null, next: null }
  }
  return { previous: helpArticles[position - 1] ?? null, next: helpArticles[position + 1] ?? null }
}

/**
 * Help reader: a searchable outline beside the selected article. The wiki is compiled at build time,
 * so articles and search results update synchronously with no network requests.
 */
export function HelpBrowser({ articleId }: HelpBrowserProps) {
  const [active, setActive] = useState<HelpArticle>(() => resolveInitialArticle(articleId))
  const [query, setQuery] = useState("")
  const scrollRef = useRef<HTMLDivElement | null>(null)

  const selectArticle = useCallback((article: HelpArticle): void => {
    setActive(article)
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0
    }
  }, [])

  const trimmedQuery = query.trim()
  const isSearching = trimmedQuery.length > 0
  const results = useMemo(() => (trimmedQuery ? searchHelp(trimmedQuery) : []), [trimmedQuery])
  const { previous, next } = findNeighbours(active)

  const handleWikiLink = useCallback(
    (href: string): void => {
      const targetId = resolveHelpLink(active.id, href)
      const target = targetId ? findHelpArticle(targetId) : undefined
      if (target) {
        selectArticle(target)
      }
    },
    [active.id, selectArticle]
  )

  return (
    <div className="flex h-full min-h-0 gap-5 p-4">
      <aside className="flex w-60 shrink-0 flex-col">
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <input
            type="text"
            value={query}
            onChange={event => setQuery(event.target.value)}
            placeholder="Search help..."
            aria-label="Search help articles"
            className="h-8 w-full rounded-md border border-border bg-background pr-3 pl-8 text-sm text-foreground outline-none placeholder:text-foreground-subtle/50 focus:border-ring"
          />
        </div>

        <nav
          aria-label={isSearching ? "Help search results" : "Help sections"}
          className="mt-3 min-h-0 flex-1 overflow-y-auto"
        >
          {isSearching ? (
            <>
              <p className="px-2.5 pt-2 pb-1 font-mono text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                {results.length === 1 ? "1 match" : `${results.length} matches`}
              </p>
              {results.length === 0 ? (
                <p className="px-2.5 py-6 text-center text-sm text-foreground-subtle/70">
                  No articles match &ldquo;{trimmedQuery}&rdquo;.
                </p>
              ) : (
                results.map(result => (
                  <HelpOutlineItem
                    key={result.id}
                    article={result}
                    isActive={result.id === active.id}
                    showSummary
                    onSelect={selectArticle}
                  />
                ))
              )}
            </>
          ) : (
            helpWiki.sections.map(section => (
              <div key={section.id} className="mb-1">
                <h3 className="px-2.5 pt-2 pb-1 font-mono text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                  {section.title}
                </h3>
                {section.articles.map(article => (
                  <HelpOutlineItem
                    key={article.id}
                    article={article}
                    isActive={article.id === active.id}
                    onSelect={selectArticle}
                  />
                ))}
              </div>
            ))
          )}
        </nav>
      </aside>

      <section aria-label="Help article" className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="shrink-0 border-b border-border/70 pb-3">
          <p className="font-mono text-xs uppercase tracking-[0.08em] text-muted-foreground">{active.sectionTitle}</p>
          <h3 className="mt-1 text-base leading-tight font-semibold text-foreground">{active.title}</h3>
          <p className="mt-1 text-xs leading-relaxed text-foreground-subtle/75">{active.summary}</p>
        </header>

        <div
          ref={scrollRef}
          aria-label="Help article content"
          className="loreloom-help-md mt-4 min-h-0 flex-1 overflow-y-auto pr-2 pb-2"
        >
          <SafeMarkdown onWikiLink={handleWikiLink}>{active.markdown}</SafeMarkdown>
        </div>

        <footer className="flex shrink-0 items-center gap-3 border-t border-border/70 pt-2">
          {previous ? (
            <HelpNavButton article={previous} direction="previous" onClick={() => selectArticle(previous)} />
          ) : (
            <span />
          )}
          {next ? <HelpNavButton article={next} direction="next" onClick={() => selectArticle(next)} /> : null}
        </footer>
      </section>
    </div>
  )
}

function HelpOutlineItem({
  article,
  isActive,
  showSummary = false,
  onSelect,
}: {
  article: HelpArticle
  isActive: boolean
  showSummary?: boolean
  onSelect: (article: HelpArticle) => void
}) {
  return (
    <button
      type="button"
      onClick={() => onSelect(article)}
      aria-current={isActive ? "page" : undefined}
      className={cn(
        "relative block w-full rounded-md px-2.5 py-1.5 text-left text-sm transition-colors outline-none hover:bg-surface-hover/70 focus-visible:ring-1 focus-visible:ring-ring",
        isActive ? "bg-surface font-medium text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground"
      )}
    >
      {isActive ? (
        <span aria-hidden="true" className="absolute inset-y-1 left-0 w-[2px] rounded-r-full bg-accent-warm" />
      ) : null}
      <span className={cn("block truncate", showSummary && "text-[13px] font-medium text-foreground")}>
        {article.title}
      </span>
      {showSummary ? (
        <span className="mt-0.5 line-clamp-2 block text-xs leading-snug text-foreground-subtle/75">
          {article.summary}
        </span>
      ) : null}
    </button>
  )
}

function HelpNavButton({
  article,
  direction,
  onClick,
}: {
  article: HelpArticle
  direction: "previous" | "next"
  onClick: () => void
}) {
  const Icon = direction === "previous" ? ChevronLeft : ChevronRight
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={`${direction === "previous" ? "Previous" : "Next"} article: ${article.title}`}
      className={cn(
        "flex min-w-0 max-w-[48%] items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors outline-none hover:bg-surface-hover/70 hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring",
        direction === "next" && "ml-auto flex-row-reverse text-right"
      )}
    >
      <Icon className="size-3.5 shrink-0" />
      <span className="truncate">{article.title}</span>
    </button>
  )
}
