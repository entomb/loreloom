/**
 * Helpers for relative `.md` links between bundled help articles (`<section>/<article>`).
 * Kept free of Node/browser APIs and separate from `help.ts` so `SafeMarkdown` stays lightweight.
 */

const HELP_ID_SEGMENT_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const HELP_WIKI_LINK_RE = /^(?:\.\.?\/|[a-z0-9]+(?:-[a-z0-9]+)*\/)*[a-z0-9]+(?:-[a-z0-9]+)*\.md(?:#[^\s?#\\:]*)?$/i

/** Returns true for a kebab-case help section or article id segment. */
export function isHelpIdSegment(segment: string): boolean {
  return HELP_ID_SEGMENT_RE.test(segment)
}

/** Returns true for a syntactically valid `section/article` help article id. */
export function isHelpArticleId(articleId: string): boolean {
  const segments = articleId.split("/")
  return segments.length === 2 && segments.every(isHelpIdSegment)
}

/** Returns true when `href` is a clean relative `.md` link (no schemes, whitespace, or control chars). */
export function isHelpWikiLink(href: string): boolean {
  return HELP_WIKI_LINK_RE.test(href)
}

/** Resolves a relative `.md` link from `fromArticleId` to its `section/article` id, or null if invalid. */
export function resolveHelpLink(fromArticleId: string, href: string): string | null {
  if (!isHelpWikiLink(href)) {
    return null
  }
  const stack = fromArticleId.split("/").slice(0, -1)
  const linkPath = href.split("#")[0] ?? ""
  for (const segment of linkPath.split("/")) {
    if (!segment || segment === ".") {
      continue
    }
    if (segment === "..") {
      if (stack.length === 0) {
        return null
      }
      stack.pop()
      continue
    }
    stack.push(segment)
  }
  if (stack.length !== 2) {
    return null
  }
  const targetId = `${(stack[0] ?? "").toLowerCase()}/${(stack[1] ?? "").slice(0, -3).toLowerCase()}`
  return isHelpArticleId(targetId) ? targetId : null
}
