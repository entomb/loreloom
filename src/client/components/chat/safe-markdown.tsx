import { createContext, useContext } from "react"
import type { ComponentPropsWithoutRef } from "react"
import Markdown from "react-markdown"
import type { Components, ExtraProps, Options } from "react-markdown"
import remarkGfm from "remark-gfm"
import { parseSectionMarkerLine } from "@shared/domain-types"
import { isHelpWikiLink } from "@shared/help-links"
import {
  isRemoteImageUrl,
  resolveWorkspaceLocalImageUrl,
  sanitizeExternalMarkdownLinkUrl,
  sanitizeMarkdownImageUrl,
} from "@/lib/markdown/sanitize"

export interface SafeMarkdownProps {
  children: string
  /**
   * Opt-in handler for wiki-internal links (relative `.md` paths between bundled help articles).
   * Only trusted bundled content should pass it; chat output keeps the strict external-only policy
   * so model-authored relative links can never navigate the studio shell.
   */
  onWikiLink?: (href: string) => void
  /**
   * Opt-in active workspace file path for resolving safe relative workspace images via `/api/workspace/asset`.
   * Remote `http(s)` images ALWAYS render as non-fetching placeholders regardless of this option.
   * Keep unset on untrusted AI chat output so model replies never probe workspace assets.
   */
  localImageFromFilePath?: string | null
  /**
   * Opt-in flag (Draft Preview only) that turns untitled `<!-- section: Title -->` comments into
   * zero-height inert anchor `<div>` nodes via MDAST without enabling raw HTML.
   */
  preserveSectionMarkers?: boolean
}

type SafeAnchorProps = ComponentPropsWithoutRef<"a"> & ExtraProps
type SafeImageProps = ComponentPropsWithoutRef<"img"> & ExtraProps

interface SafeMarkdownPolicy {
  onWikiLink: ((href: string) => void) | null
  localImageFromFilePath: string | null
}

const DEFAULT_POLICY: SafeMarkdownPolicy = {
  onWikiLink: null,
  localImageFromFilePath: null,
}

const HTML_COMMENT_ONLY_RE = /^<!--[\s\S]*-->$/

interface MdastNode {
  type?: string
  value?: unknown
  children?: MdastNode[]
  data?: {
    hName?: string
    hProperties?: Record<string, string>
  }
}

/**
 * Strips HTML comments from MDAST so read-only surfaces never leak raw comment text.
 * When `preserveSectionMarkers` is true (Draft Preview only), converts `<!-- section: Title -->`
 * into an inert, zero-height `<div data-section-marker="...">` anchor without enabling raw HTML.
 */
function transformHtmlCommentsInTree(node: MdastNode, preserveSectionMarkers: boolean): void {
  if (!Array.isArray(node.children)) {
    return
  }
  const filtered: MdastNode[] = []
  for (const child of node.children) {
    if (child.type === "html" && typeof child.value === "string") {
      const trimmed = child.value.trim()
      if (HTML_COMMENT_ONLY_RE.test(trimmed)) {
        if (preserveSectionMarkers) {
          const markerTitle = parseSectionMarkerLine(trimmed)
          if (markerTitle !== null) {
            filtered.push({
              type: "loreloomSectionAnchor",
              data: {
                hName: "div",
                hProperties: {
                  className: "loreloom-preview-section-anchor",
                  "data-section-marker": markerTitle,
                  "aria-hidden": "true",
                },
              },
            })
          }
        }
        continue
      }
    }
    transformHtmlCommentsInTree(child, preserveSectionMarkers)
    filtered.push(child)
  }
  node.children = filtered
}

function remarkStripHtmlComments() {
  return (tree: MdastNode): void => {
    transformHtmlCommentsInTree(tree, false)
  }
}

function remarkPreviewSectionMarkers() {
  return (tree: MdastNode): void => {
    transformHtmlCommentsInTree(tree, true)
  }
}

// Hoist plugin lists and component map at module scope to avoid per-render allocations.
const REMARK_PLUGINS: NonNullable<Options["remarkPlugins"]> = [remarkGfm, remarkStripHtmlComments]
const PREVIEW_REMARK_PLUGINS: NonNullable<Options["remarkPlugins"]> = [remarkGfm, remarkPreviewSectionMarkers]

/** Carries opt-in wiki-link and local-image policy into hoisted components without recreating the map. */
const SafeMarkdownPolicyContext = createContext<SafeMarkdownPolicy>(DEFAULT_POLICY)

function SafeMarkdownLink({ href, title, className, children }: SafeAnchorProps) {
  const { onWikiLink } = useContext(SafeMarkdownPolicyContext)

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

function SafeMarkdownImage({ src, alt, title }: SafeImageProps) {
  const { localImageFromFilePath } = useContext(SafeMarkdownPolicyContext)
  const rawSrc = typeof src === "string" ? src : ""
  const safeAlt = typeof alt === "string" ? alt : ""
  const safeTitle = typeof title === "string" ? title : ""
  const safeSrc = sanitizeMarkdownImageUrl(rawSrc)

  if (!safeSrc) {
    return (
      <span
        className="loreloom-image-placeholder loreloom-image-blocked"
        data-image-node="true"
        data-image-blocked="true"
        data-alt={safeAlt}
      >
        {safeAlt ? `[Blocked image: ${safeAlt}]` : "[Blocked image]"}
      </span>
    )
  }

  // Never emit `<img src="http(s)://...">` in any read-only surface so external hosts are never auto-fetched.
  if (isRemoteImageUrl(safeSrc)) {
    return (
      <span
        className="loreloom-image-placeholder loreloom-image-remote"
        data-image-node="true"
        data-remote-src={safeSrc}
        data-alt={safeAlt}
        title={safeTitle || safeSrc}
      >
        {safeAlt ? `${safeAlt} (${safeSrc})` : safeSrc}
      </span>
    )
  }

  // Only resolve local workspace images when the host explicitly opts in with the active file path.
  if (localImageFromFilePath === null) {
    return (
      <span
        className="loreloom-image-placeholder"
        data-image-node="true"
        data-alt={safeAlt}
        title={safeTitle || safeSrc}
      >
        {safeAlt || safeSrc}
      </span>
    )
  }

  return (
    <img
      src={resolveWorkspaceLocalImageUrl(safeSrc, localImageFromFilePath)}
      data-loreloom-src={safeSrc}
      alt={safeAlt}
      title={safeTitle || undefined}
      loading="lazy"
      referrerPolicy="no-referrer"
      className="loreloom-image"
    />
  )
}

const SAFE_MARKDOWN_COMPONENTS: Components = {
  a: SafeMarkdownLink,
  img: SafeMarkdownImage,
}

const externalUrlTransform: NonNullable<Options["urlTransform"]> = (url, key) => {
  if (key === "src") {
    return sanitizeMarkdownImageUrl(url) ?? ""
  }
  return sanitizeExternalMarkdownLinkUrl(url) ?? ""
}

const helpUrlTransform: NonNullable<Options["urlTransform"]> = (url, key) => {
  if (key === "src") {
    return sanitizeMarkdownImageUrl(url) ?? ""
  }
  return key === "href" && isHelpWikiLink(url) ? url : (sanitizeExternalMarkdownLinkUrl(url) ?? "")
}

/**
 * Shared read-only Markdown renderer (unified / remark-parse / remark-gfm via `react-markdown`)
 * powering Chat messages, Help Wiki articles, Blueprint section previews, and Draft Preview mode.
 *
 * Security invariants across every surface:
 * - Links allow only `http:`, `https:`, and `mailto:` (opened with `noopener noreferrer`), stripping unsafe
 *   or relative links to plain text unless `onWikiLink` is explicitly passed by bundled Help articles.
 * - Images never auto-fetch remote `http(s)` hosts (rendered as non-fetching placeholders), block unsafe
 *   schemes (`javascript:`, `data:`, `file:`), and resolve relative workspace assets via `/api/workspace/asset`
 *   only when `localImageFromFilePath` is explicitly provided.
 */
export function SafeMarkdown({
  children,
  onWikiLink,
  localImageFromFilePath = null,
  preserveSectionMarkers = false,
}: SafeMarkdownProps) {
  const remarkPlugins = preserveSectionMarkers ? PREVIEW_REMARK_PLUGINS : REMARK_PLUGINS
  const hasCustomPolicy = Boolean(onWikiLink) || localImageFromFilePath !== null
  if (!hasCustomPolicy) {
    return (
      <Markdown remarkPlugins={remarkPlugins} components={SAFE_MARKDOWN_COMPONENTS} urlTransform={externalUrlTransform}>
        {children}
      </Markdown>
    )
  }
  return (
    <SafeMarkdownPolicyContext.Provider
      value={{
        onWikiLink: onWikiLink ?? null,
        localImageFromFilePath,
      }}
    >
      <Markdown
        remarkPlugins={remarkPlugins}
        components={SAFE_MARKDOWN_COMPONENTS}
        urlTransform={onWikiLink ? helpUrlTransform : externalUrlTransform}
      >
        {children}
      </Markdown>
    </SafeMarkdownPolicyContext.Provider>
  )
}
