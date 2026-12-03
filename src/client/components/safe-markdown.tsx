import type { ComponentPropsWithoutRef } from "react"
import Markdown from "react-markdown"
import type { Components, ExtraProps, Options } from "react-markdown"
import remarkGfm from "remark-gfm"
import { sanitizeExternalMarkdownLinkUrl } from "@/lib/markdown-schema"

export interface SafeMarkdownProps {
  children: string
}

type SafeAnchorProps = ComponentPropsWithoutRef<"a"> & ExtraProps

// Hoist plugin list and component map at module scope to avoid per-render allocations.
const REMARK_PLUGINS: NonNullable<Options["remarkPlugins"]> = [remarkGfm]

function SafeMarkdownLink({ href, title, className, children }: SafeAnchorProps) {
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

function transformSafeMarkdownUrl(url: string): string {
  return sanitizeExternalMarkdownLinkUrl(url) ?? ""
}

/**
 * Shared read-only Markdown renderer with GFM support and strict link protocol filtering.
 * Opens valid `http:`, `https:`, and `mailto:` links in a new tab with `noopener noreferrer`,
 * and strips unsafe or relative URLs to plain text so clicks never navigate the studio shell away.
 */
export function SafeMarkdown({ children }: SafeMarkdownProps) {
  return (
    <Markdown
      remarkPlugins={REMARK_PLUGINS}
      components={SAFE_MARKDOWN_COMPONENTS}
      urlTransform={transformSafeMarkdownUrl}
    >
      {children}
    </Markdown>
  )
}
