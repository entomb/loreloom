import type { MilkdownPlugin } from "@milkdown/kit/ctx"
import { imageSchema } from "@milkdown/kit/preset/commonmark"
import type { Node as ProseMirrorNode } from "@milkdown/kit/prose/model"
import type { NodeView } from "@milkdown/kit/prose/view"
import { $ctx, $view } from "@milkdown/kit/utils"
import { isRemoteImageUrl, sanitizeMarkdownImageUrl } from "@/lib/markdown/sanitize"

export interface SafeImageContextValue {
  /** Active article relative path used to resolve relative image URLs against `/api/workspace/asset`. */
  getFromFilePath: () => string | null
  resolveLocalImageSrc: (rawSrc: string, fromFilePath: string | null) => string
}

/** Resolves a safe relative workspace image path into Loreloom's local asset proxy URL. */
export function resolveWorkspaceLocalImageUrl(rawSrc: string, fromFilePath: string | null): string {
  const params = new URLSearchParams({ src: rawSrc })
  if (fromFilePath) {
    params.set("from", fromFilePath)
  }
  return `/api/workspace/asset?${params.toString()}`
}

export const safeImageConfig = $ctx<SafeImageContextValue, "loreloomSafeImage">(
  {
    getFromFilePath: () => null,
    resolveLocalImageSrc: resolveWorkspaceLocalImageUrl,
  },
  "loreloomSafeImage"
)

function buildSafeImageElement(node: ProseMirrorNode, config: SafeImageContextValue): HTMLElement {
  const rawSrc = typeof node.attrs.src === "string" ? node.attrs.src : ""
  const alt = typeof node.attrs.alt === "string" ? node.attrs.alt : ""
  const title = typeof node.attrs.title === "string" ? node.attrs.title : ""
  const safeSrc = sanitizeMarkdownImageUrl(rawSrc)

  if (!safeSrc) {
    const span = document.createElement("span")
    span.className = "loreloom-image-placeholder loreloom-image-blocked"
    span.dataset.imageNode = "true"
    span.dataset.imageBlocked = "true"
    span.dataset.alt = alt
    span.contentEditable = "false"
    span.textContent = alt ? `[Blocked image: ${alt}]` : "[Blocked image]"
    return span
  }

  // Never emit `<img src="http(s)://...">` in Rich mode so zero unsolicited external network requests leak.
  if (isRemoteImageUrl(safeSrc)) {
    const span = document.createElement("span")
    span.className = "loreloom-image-placeholder loreloom-image-remote"
    span.dataset.imageNode = "true"
    span.dataset.remoteSrc = safeSrc
    span.dataset.alt = alt
    if (title) {
      span.dataset.title = title
    }
    span.title = title || safeSrc
    span.contentEditable = "false"
    span.textContent = alt ? `${alt} (${safeSrc})` : safeSrc
    return span
  }

  const img = document.createElement("img")
  img.src = config.resolveLocalImageSrc(safeSrc, config.getFromFilePath())
  img.dataset.loreloomSrc = safeSrc
  img.alt = alt
  if (title) {
    img.title = title
  }
  img.loading = "lazy"
  img.referrerPolicy = "no-referrer"
  img.className = "loreloom-image"
  return img
}

/**
 * Overrides `imageSchema` DOM rules so pasted or serialized DOM never leaks unsafe schemes or raw `http(s)` fetches,
 * while preserving `![alt](src)` and `![alt](src "title")` verbatim in Markdown.
 */
export const safeImageSchemaOverride = imageSchema.extendSchema(prev => ctx => {
  const base = prev(ctx)
  return {
    ...base,
    parseDOM: [
      {
        tag: "img[src]",
        getAttrs: dom => {
          if (!(dom instanceof HTMLElement)) {
            return false
          }
          const rawSrc = dom.getAttribute("data-loreloom-src") ?? dom.getAttribute("src") ?? ""
          const safeSrc = sanitizeMarkdownImageUrl(rawSrc)
          if (!safeSrc) {
            return false
          }
          return {
            src: safeSrc,
            alt: dom.getAttribute("alt") ?? "",
            title: dom.getAttribute("title") ?? "",
          }
        },
      },
      {
        tag: "span[data-image-node][data-remote-src]",
        getAttrs: dom => {
          if (!(dom instanceof HTMLElement)) {
            return false
          }
          const rawSrc = dom.getAttribute("data-remote-src") ?? ""
          const safeSrc = sanitizeMarkdownImageUrl(rawSrc)
          if (!safeSrc) {
            return false
          }
          return {
            src: safeSrc,
            alt: dom.getAttribute("data-alt") ?? "",
            title: dom.getAttribute("data-title") ?? "",
          }
        },
      },
    ],
    toDOM: node => {
      const config = ctx.get(safeImageConfig.key)
      return buildSafeImageElement(node, config)
    },
  }
})

/** Lightweight vanilla-DOM ProseMirror NodeView for safe workspace images (zero Vue overhead). */
export const safeImageView = $view(imageSchema.node, ctx => (initialNode): NodeView => {
  const config = ctx.get(safeImageConfig.key)
  const currentNode = initialNode
  const renderedFromFilePath = config.getFromFilePath()
  const dom = buildSafeImageElement(initialNode, config)

  return {
    get dom() {
      return dom
    },
    update(updatedNode) {
      if (updatedNode.type !== currentNode.type) {
        return false
      }
      if (
        updatedNode.attrs.src === currentNode.attrs.src &&
        updatedNode.attrs.alt === currentNode.attrs.alt &&
        updatedNode.attrs.title === currentNode.attrs.title &&
        config.getFromFilePath() === renderedFromFilePath
      ) {
        return true
      }
      // Return false so ProseMirror replaces the DOM element cleanly (e.g. local img <-> remote span or file switch).
      return false
    },
    selectNode() {
      dom.classList.add("ProseMirror-selectednode")
    },
    deselectNode() {
      dom.classList.remove("ProseMirror-selectednode")
    },
    destroy() {
      dom.remove()
    },
  }
})

export const safeImagePlugins: MilkdownPlugin[] = [safeImageConfig, safeImageSchemaOverride, safeImageView].flat()
