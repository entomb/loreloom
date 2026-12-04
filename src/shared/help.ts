import MiniSearch from "minisearch"
import { HELP_SECTIONS } from "./docs.gen.js"

/** One help article: its outline entry joined with its Markdown body. */
export interface HelpArticle {
  /** `section/article` id, which is also the file path under `src/client/help/`. */
  id: string
  title: string
  summary: string
  /** Extra search terms, such as synonyms and UI labels that do not appear in the article. */
  keywords?: string
  sectionTitle: string
  /** Article body as GitHub-flavored Markdown. */
  markdown: string
}

/** One ordered help section. */
export interface HelpSection {
  id: string
  title: string
  articles: HelpArticle[]
}

/**
 * The whole help wiki in reading order, built from `src/shared/docs.gen.ts` (compiled from
 * `src/client/help/` by `scripts/help-vite-plugin.ts`).
 */
export const helpWiki: { sections: readonly HelpSection[] } = { sections: HELP_SECTIONS }

/** Every help article in reading order. */
export const helpArticles: readonly HelpArticle[] = helpWiki.sections.flatMap(section => section.articles)

const articlesById = new Map(helpArticles.map(article => [article.id, article]))

/** Looks up one help article by its `section/article` id. */
export function findHelpArticle(articleId: string): HelpArticle | undefined {
  return articlesById.get(articleId)
}

interface HelpSearchDocument {
  id: string
  title: string
  summary: string
  keywords: string
  body: string
}

/** Per-field relevance boost: a title or keyword match outranks a passing mention in the body. */
const FIELD_BOOST = { title: 8, keywords: 6, summary: 4, body: 1 }

/**
 * Question words that carry no meaning in a small help index. BM25 already down-weights frequent
 * terms, but dropping these keeps "how do I open a folder" focused on "open" and "folder".
 */
const STOPWORDS = new Set(
  "a an and are as at be but by can do does for from how i in is it its me my of on or that the this to use using what when where which who why with you your".split(
    " "
  )
)

let searchIndex: MiniSearch<HelpSearchDocument> | null = null

function getSearchIndex(): MiniSearch<HelpSearchDocument> {
  if (!searchIndex) {
    searchIndex = new MiniSearch<HelpSearchDocument>({
      idField: "id",
      fields: ["title", "keywords", "summary", "body"],
      processTerm: term => {
        // Providing a custom `processTerm` replaces MiniSearch's default lowercasing, so normalize here.
        const normalized = term.toLowerCase()
        return STOPWORDS.has(normalized) ? null : normalized
      },
      searchOptions: {
        boost: FIELD_BOOST,
        // Prefix matching turns "blue" into "blueprint"; keep fuzziness to longer terms only.
        prefix: term => term.length >= 3,
        fuzzy: term => (term.length >= 5 ? 1 : false),
        combineWith: "OR",
      },
    })
    searchIndex.addAll(
      helpArticles.map(article => ({
        id: article.id,
        title: article.title,
        summary: article.summary,
        keywords: article.keywords ?? "",
        body: article.markdown,
      }))
    )
  }
  return searchIndex
}

/**
 * Ranks bundled help articles against `query`, best first, keeping at most `limit`.
 * An empty query lists the wiki in reading order.
 */
export function searchHelp(query: string, limit = Infinity): HelpArticle[] {
  const trimmed = query.trim()
  if (!trimmed) {
    return helpArticles.slice(0, limit)
  }
  const results: HelpArticle[] = []
  for (const hit of getSearchIndex().search(trimmed).slice(0, limit)) {
    const article = articlesById.get(String(hit.id))
    if (article) {
      results.push(article)
    }
  }
  return results
}
