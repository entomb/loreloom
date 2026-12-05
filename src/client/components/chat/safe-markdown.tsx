import { createContext, useContext } from "react"
import type { ComponentPropsWithoutRef } from "react"
import Markdown from "react-markdown"
import type { Components, ExtraProps, Options } from "react-markdown"
import remarkGfm from "remark-gfm"
import { isHelpWikiLink } from "@shared/help-links"
import { sanitizeExternalMarkdownLinkUrl } from "@/lib/markdown/sanitize"

export interface SafeMarkdownProps {
  children: string
  /**
   * Opt-in handler for wiki-internal links (relative `.md` paths between bundled help articles).
   * Only trusted bundled content should pass it; chat output keeps the strict external-only policy
   * so model-authored relative links can never navigate the studio shell.
   */
  onWikiLink?: (href: string) => void
}

type SafeAnchorProps = ComponentPropsWithoutRef<"a"> & ExtraProps

// Hoist plugin list and component map at module scope to avoid per-render allocations.
const REMARK_PLUGINS: NonNullable<Options["remarkPlugins"]> = [remarkGfm]

/** Carries the wiki-link handler into the hoisted anchor component without recreating the map. */
const WikiLinkContext = createContext<((href: string) => void) | null>(null)

function SafeMarkdownLink({ href, title, className, children }: SafeAnchorProps) {
  const onWikiLink = useContext(WikiLinkContext)

  if (typeof href === "string" && onWikiLink && isHelpWikiLink(href)) {
    return (
      <a
        href={href}
        title={title}
        className={className}
        onClick={event => {
          // Wiki links open another help article in place; never let the shell navigate to the path.
          event.preventDefault()
          onWikiLink(href)
        }}
      >
        {children}
      </a>
    )
  }

  const safeHref = typeof href === "string" ? sanitizeExternalMarkdownLinkUrl(href) : null
  if (!safeHref) {
    return <span>{children}</span>
  }
  return (
    <a href={safeHref} title={title} className={className} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  )
}

const SAFE_MARKDOWN_COMPONENTS: Components = {
  a: SafeMarkdownLink,
}

const externalUrlTransform: NonNullable<Options["urlTransform"]> = url => sanitizeExternalMarkdownLinkUrl(url) ?? ""

const helpUrlTransform: NonNullable<Options["urlTransform"]> = (url, key) =>
  key === "href" && isHelpWikiLink(url) ? url : (sanitizeExternalMarkdownLinkUrl(url) ?? "")

/**
 * Shared read-only Markdown renderer with GFM support and strict link protocol filtering.
 * Opens valid `http:`, `https:`, and `mailto:` links in a new tab with `noopener noreferrer`,
 * and strips unsafe or relative URLs to plain text so clicks never navigate the studio shell away.
 * Pass `onWikiLink` only for bundled help articles to route their relative `.md` links in-app.
 */
export function SafeMarkdown({ children, onWikiLink }: SafeMarkdownProps) {
  if (!onWikiLink) {
    return (
      <Markdown
        remarkPlugins={REMARK_PLUGINS}
        components={SAFE_MARKDOWN_COMPONENTS}
        urlTransform={externalUrlTransform}
      >
        {children}
      </Markdown>
    )
  }
  return (
    <WikiLinkContext.Provider value={onWikiLink}>
      <Markdown remarkPlugins={REMARK_PLUGINS} components={SAFE_MARKDOWN_COMPONENTS} urlTransform={helpUrlTransform}>
        {children}
      </Markdown>
    </WikiLinkContext.Provider>
  )
}
