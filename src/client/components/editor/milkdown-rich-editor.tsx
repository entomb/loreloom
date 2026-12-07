import { CrepeBuilder } from "@milkdown/crepe/builder"
import { codeMirror } from "@milkdown/crepe/feature/code-mirror"
import { cursor } from "@milkdown/crepe/feature/cursor"
import { linkTooltip } from "@milkdown/crepe/feature/link-tooltip"
import { listItem } from "@milkdown/crepe/feature/list-item"
import { placeholder as crepePlaceholder } from "@milkdown/crepe/feature/placeholder"
import { table } from "@milkdown/crepe/feature/table"
import type { Ctx } from "@milkdown/kit/ctx"
import { EditorStatus, editorViewCtx, editorViewOptionsCtx, remarkStringifyOptionsCtx } from "@milkdown/kit/core"
import { listenerConfigCtx } from "@milkdown/kit/plugin/listener"
import { trailingConfig } from "@milkdown/kit/plugin/trailing"
import { TextSelection } from "@milkdown/kit/prose/state"
import type { EditorView } from "@milkdown/kit/prose/view"
import { useCallback, useEffect, useImperativeHandle, useRef } from "react"
import type { Ref } from "react"
import { SOURCE_CODE_LANGUAGES } from "@/lib/codemirror/source-languages"
import { CODE_BLOCK_THEME_EXTENSIONS } from "@/lib/codemirror/source-theme"
import type { DocMatchRange, FindHighlightInput } from "@/lib/find-highlight-extension"
import { dispatchFindHighlight, findHighlightPlugin, findMatchesInProseMirrorDoc } from "@/lib/find-highlight-extension"
import type { RichToolbarState } from "@/lib/milkdown/editor-commands"
import {
  EMPTY_RICH_TOOLBAR_STATE,
  extractMilkdownSelectionExcerpt,
  readActiveLinkHref,
  readMilkdownToolbarState,
} from "@/lib/milkdown/editor-commands"
import { resolveWorkspaceLocalImageUrl } from "@/lib/markdown/sanitize"
import { safeImageConfig, safeImagePlugins } from "@/lib/milkdown/safe-image"
import { sectionMarkerPlugins } from "@/lib/milkdown/section-marker"
import type { SectionHighlightInput } from "@/lib/section-highlight-extension"
import {
  collectSectionHeadings,
  matchSectionHeading,
  resolveSectionNodeIdForProseMirrorPos,
  sectionHighlightPlugin,
  syncSectionHighlight,
} from "@/lib/section-highlight-extension"

/** Canonical Markdown serialization defaults matching Loreloom's server/AI output on edited blocks. */
export const CANONICAL_REMARK_STRINGIFY_OPTIONS = {
  bullet: "-",
  emphasis: "*",
  strong: "*",
  fence: "`",
  rule: "-",
  listItemIndent: "one",
} as const

export interface RichSelectionBubbleState {
  top: number
  left: number
  /** Linked Blueprint section containing the current selection, or `null` for title/preamble/unlinked text. */
  nodeId: string | null
}

export interface MilkdownRichEditorHandle {
  setBodyMarkdown: (bodyMarkdown: string) => void
  runAction: <T>(fn: (ctx: Ctx) => T) => T | undefined
  getEditorView: () => EditorView | null
  focus: () => void
  focusHeading: (target: { sectionIndex: number | null; title: string }) => void
  focusSearchText: (searchText: string, titleHint: string) => void
  scrollHeadingIntoViewPassive: (target: { sectionIndex: number | null; title: string }) => void
  revealFindMatch: (match: DocMatchRange) => void
  replaceRange: (from: number, to: number, text: string) => void
  replaceRanges: (matches: readonly DocMatchRange[], text: string) => void
  extractSelectionExcerpt: (fullMarkdown: string) => string
  getSelectedPlainText: () => string
  getActiveLinkHref: () => string
}

export interface MilkdownRichEditorProps {
  ref?: Ref<MilkdownRichEditorHandle>
  initialBodyMarkdown: string
  filePath: string
  sectionHighlight: SectionHighlightInput
  findHighlight: FindHighlightInput
  showSelectionBubble?: boolean
  onBodyMarkdownChange: (nextBodyMarkdown: string) => void
  onToolbarStateChange: (nextState: RichToolbarState) => void
  onSelectionBubbleChange?: (bubble: RichSelectionBubbleState | null) => void
  onActiveSectionChange?: (nodeId: string | null) => void
  onFindMatchesChange?: (matches: readonly DocMatchRange[]) => void
}

function isSameToolbarState(a: RichToolbarState, b: RichToolbarState): boolean {
  return (
    a.h1 === b.h1 &&
    a.h2 === b.h2 &&
    a.h3 === b.h3 &&
    a.h4 === b.h4 &&
    a.bold === b.bold &&
    a.italic === b.italic &&
    a.code === b.code &&
    a.link === b.link &&
    a.bulletList === b.bulletList &&
    a.orderedList === b.orderedList &&
    a.taskList === b.taskList &&
    a.blockquote === b.blockquote &&
    a.codeBlock === b.codeBlock &&
    a.table === b.table &&
    a.canUndo === b.canUndo &&
    a.canRedo === b.canRedo
  )
}

function computeSelectionBubbleCoords(
  view: EditorView,
  host: HTMLElement,
  sectionGutter: SectionHighlightInput["sectionGutter"]
): RichSelectionBubbleState | null {
  const { selection, doc } = view.state
  if (!view.editable || selection.empty || selection.from >= selection.to) {
    return null
  }
  if (doc.textBetween(selection.from, selection.to, " ").trim().length === 0) {
    return null
  }
  const nodeId = resolveSectionNodeIdForProseMirrorPos(doc, selection.from, sectionGutter)
  try {
    const startCoords = view.coordsAtPos(selection.from)
    const endCoords = view.coordsAtPos(selection.to)
    const hostRect = host.getBoundingClientRect()
    const centerX = (startCoords.left + endCoords.right) / 2 - hostRect.left
    const topY = Math.min(startCoords.top, endCoords.top) - hostRect.top - 42
    // Keep the centered toolbar inside the editor bounds so buttons never squish or wrap near the edges.
    const halfToolbarMargin = hostRect.width > 0 ? Math.min(136, Math.max(12, hostRect.width / 2)) : 12
    const clampedLeft =
      hostRect.width > 0
        ? Math.max(halfToolbarMargin, Math.min(hostRect.width - halfToolbarMargin, centerX))
        : Math.max(12, centerX)
    return {
      top: Math.max(4, topY),
      left: clampedLeft,
      nodeId,
    }
  } catch {
    return null
  }
}

/**
 * Milkdown (`CrepeBuilder`) Rich Markdown editor bound to Loreloom's `ArticleDocumentSession`.
 *
 * Uses an isolated mount node per React effect lifecycle so async `create()` / `destroy()` calls never race
 * under React 19 `<StrictMode>`. Enables `preserveSource: true` for lossless block-level round-tripping,
 * disables Crepe's trailing-paragraph plugin to avoid spurious dirty states, and excludes Crepe's built-in
 * `image-block` (which auto-fetches remote URLs) in favor of Loreloom's `safeImagePlugins`.
 */
export function MilkdownRichEditor({
  ref,
  initialBodyMarkdown,
  filePath,
  sectionHighlight,
  findHighlight,
  showSelectionBubble = false,
  onBodyMarkdownChange,
  onToolbarStateChange,
  onSelectionBubbleChange,
  onActiveSectionChange,
  onFindMatchesChange,
}: MilkdownRichEditorProps) {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const crepeRef = useRef<CrepeBuilder | null>(null)
  const isReadyRef = useRef(false)
  const isSyncingExternalRef = useRef(false)
  const pendingBodyRef = useRef<string | null>(null)

  const initialBodyRef = useRef(initialBodyMarkdown)
  const filePathRef = useRef(filePath)
  const sectionHighlightRef = useRef(sectionHighlight)
  const findHighlightRef = useRef(findHighlight)
  const showSelectionBubbleRef = useRef(showSelectionBubble)
  const lastToolbarStateRef = useRef<RichToolbarState>(EMPTY_RICH_TOOLBAR_STATE)
  const lastActiveSectionRef = useRef<string | null | undefined>(undefined)

  const onBodyMarkdownChangeRef = useRef(onBodyMarkdownChange)
  const onToolbarStateChangeRef = useRef(onToolbarStateChange)
  const onSelectionBubbleChangeRef = useRef(onSelectionBubbleChange)
  const onActiveSectionChangeRef = useRef(onActiveSectionChange)
  const onFindMatchesChangeRef = useRef(onFindMatchesChange)

  useEffect(() => {
    filePathRef.current = filePath
    sectionHighlightRef.current = sectionHighlight
    findHighlightRef.current = findHighlight
    showSelectionBubbleRef.current = showSelectionBubble
    onBodyMarkdownChangeRef.current = onBodyMarkdownChange
    onToolbarStateChangeRef.current = onToolbarStateChange
    onSelectionBubbleChangeRef.current = onSelectionBubbleChange
    onActiveSectionChangeRef.current = onActiveSectionChange
    onFindMatchesChangeRef.current = onFindMatchesChange
  }, [
    filePath,
    findHighlight,
    onActiveSectionChange,
    onBodyMarkdownChange,
    onFindMatchesChange,
    onSelectionBubbleChange,
    onToolbarStateChange,
    sectionHighlight,
    showSelectionBubble,
  ])

  const getLiveView = useCallback((): EditorView | null => {
    const crepe = crepeRef.current
    if (!crepe || !isReadyRef.current || crepe.editor.status !== EditorStatus.Created) {
      return null
    }
    try {
      const view = crepe.editor.action(ctx => ctx.get(editorViewCtx))
      return view && !view.isDestroyed ? view : null
    } catch {
      return null
    }
  }, [])

  // Mount CrepeBuilder into an isolated child element so React 19 StrictMode replay never collides in the DOM.
  useEffect(() => {
    const host = hostRef.current
    if (!host) {
      return
    }

    let disposed = false
    const mountEl = document.createElement("div")
    mountEl.className = "loreloom-milkdown-root"
    host.appendChild(mountEl)

    const startMarkdown = pendingBodyRef.current ?? initialBodyRef.current
    pendingBodyRef.current = null

    const crepe = new CrepeBuilder({
      root: mountEl,
      defaultValue: startMarkdown,
      preserveSource: true,
    })

    crepe
      .addFeature(codeMirror, {
        languages: [...SOURCE_CODE_LANGUAGES],
        theme: CODE_BLOCK_THEME_EXTENSIONS,
      })
      .addFeature(table)
      .addFeature(listItem)
      .addFeature(linkTooltip)
      .addFeature(crepePlaceholder, {
        text: "Start writing...",
        mode: "doc",
      })
      .addFeature(cursor)

    crepe.editor
      .config(ctx => {
        // Pin canonical Markdown serialization options so edited blocks match Loreloom's server/AI output.
        ctx.update(remarkStringifyOptionsCtx, prev => ({
          ...prev,
          ...CANONICAL_REMARK_STRINGIFY_OPTIONS,
        }))
        // Synchronous listener delivery avoids a 200ms stale window before Cmd+S / immediate flushes.
        ctx.set(listenerConfigCtx, { debounce: 0 })
        // Keep trailing-node disabled so opening heading/list/code/table-ended files never mutates them dirty.
        ctx.set(trailingConfig.key, {
          shouldAppend: () => false,
          getNode: state => state.schema.nodes.paragraph?.create() ?? state.doc,
        })
        ctx.update(editorViewOptionsCtx, prev => ({
          ...prev,
          attributes: {
            ...(typeof prev.attributes === "object" && prev.attributes !== null ? prev.attributes : {}),
            class: "loreloom-prosemirror focus:outline-none",
            spellcheck: "true",
          },
        }))
        ctx.set(safeImageConfig.key, {
          getFromFilePath: () => filePathRef.current || null,
          resolveLocalImageSrc: resolveWorkspaceLocalImageUrl,
        })
      })
      .use(safeImagePlugins)
      .use(sectionMarkerPlugins)
      .use(sectionHighlightPlugin)
      .use(findHighlightPlugin)

    const syncUiFromCtx = (ctx: Ctx): void => {
      if (disposed) {
        return
      }
      const view = ctx.get(editorViewCtx)
      if (!view || view.isDestroyed || !view.state) {
        return
      }
      const nextToolbar = readMilkdownToolbarState(ctx, view.state)
      if (!isSameToolbarState(lastToolbarStateRef.current, nextToolbar)) {
        lastToolbarStateRef.current = nextToolbar
        onToolbarStateChangeRef.current(nextToolbar)
      }
      if (showSelectionBubbleRef.current && hostRef.current) {
        onSelectionBubbleChangeRef.current?.(
          computeSelectionBubbleCoords(view, hostRef.current, sectionHighlightRef.current.sectionGutter)
        )
      } else {
        onSelectionBubbleChangeRef.current?.(null)
      }
      // Report cursor section only while Rich editor actually holds focus so Blueprint clicks never bounce back.
      if (view.hasFocus() && onActiveSectionChangeRef.current) {
        const activeNodeId = resolveSectionNodeIdForProseMirrorPos(
          view.state.doc,
          view.state.selection.from,
          sectionHighlightRef.current.sectionGutter
        )
        if (activeNodeId !== lastActiveSectionRef.current) {
          lastActiveSectionRef.current = activeNodeId
          onActiveSectionChangeRef.current(activeNodeId)
        }
      }
    }

    crepe.on(listener => {
      listener.markdownUpdated((ctx, nextMarkdown) => {
        if (disposed || isSyncingExternalRef.current) {
          return
        }
        onBodyMarkdownChangeRef.current(nextMarkdown)
        const view = ctx.get(editorViewCtx)
        const find = findHighlightRef.current
        if (find.query.length > 0 && view && !view.isDestroyed) {
          onFindMatchesChangeRef.current?.(findMatchesInProseMirrorDoc(view.state.doc, find.query, find.caseSensitive))
        }
      })
      // Use `stateUpdated` (post-`view.update`) rather than `selectionUpdated` (which fires mid-`state.apply`).
      listener.stateUpdated(ctx => {
        syncUiFromCtx(ctx)
      })
      listener.focus(ctx => {
        syncUiFromCtx(ctx)
      })
      listener.blur(() => {
        lastActiveSectionRef.current = undefined
        if (!disposed) {
          onSelectionBubbleChangeRef.current?.(null)
        }
      })
    })

    crepeRef.current = crepe

    const createPromise = crepe
      .create()
      .then(() => {
        if (disposed) {
          return
        }
        isReadyRef.current = true
        if (pendingBodyRef.current !== null) {
          const queued = pendingBodyRef.current
          pendingBodyRef.current = null
          isSyncingExternalRef.current = true
          try {
            crepe.setMarkdown(queued, { addToHistory: false })
          } finally {
            isSyncingExternalRef.current = false
          }
        }
        crepe.editor.action(ctx => {
          const view = ctx.get(editorViewCtx)
          syncSectionHighlight(view, sectionHighlightRef.current)
          const find = findHighlightRef.current
          dispatchFindHighlight(view, find)
          if (find.query.length > 0) {
            onFindMatchesChangeRef.current?.(
              findMatchesInProseMirrorDoc(view.state.doc, find.query, find.caseSensitive)
            )
          }
          syncUiFromCtx(ctx)
        })
      })
      .catch(error => {
        if (!disposed) {
          console.error("[MilkdownRichEditor] Failed to create Milkdown editor:", error)
        }
      })

    return () => {
      disposed = true
      isReadyRef.current = false
      if (crepeRef.current === crepe) {
        crepeRef.current = null
      }
      onSelectionBubbleChangeRef.current?.(null)
      mountEl.remove()
      // Wait for create() to settle before destroying so overlapping StrictMode replays never throw.
      void createPromise.finally(() => {
        void crepe.destroy().catch(() => {})
      })
    }
  }, [])

  // Keep Blueprint focus & chat-target ProseMirror node decorations synchronized.
  useEffect(() => {
    const view = getLiveView()
    if (view) {
      syncSectionHighlight(view, sectionHighlight)
    }
  }, [getLiveView, sectionHighlight])

  // Keep Find & Replace ProseMirror inline decorations synchronized and report match positions.
  useEffect(() => {
    const view = getLiveView()
    if (!view) {
      return
    }
    dispatchFindHighlight(view, findHighlight)
    if (findHighlight.query.length > 0) {
      onFindMatchesChangeRef.current?.(
        findMatchesInProseMirrorDoc(view.state.doc, findHighlight.query, findHighlight.caseSensitive)
      )
    } else {
      onFindMatchesChangeRef.current?.([])
    }
  }, [findHighlight, getLiveView])

  useImperativeHandle(
    ref,
    () => ({
      setBodyMarkdown: bodyMarkdown => {
        const crepe = crepeRef.current
        if (!crepe || !isReadyRef.current || crepe.editor.status !== EditorStatus.Created) {
          pendingBodyRef.current = bodyMarkdown
          return
        }
        isSyncingExternalRef.current = true
        try {
          crepe.setMarkdown(bodyMarkdown, { addToHistory: false })
        } finally {
          isSyncingExternalRef.current = false
        }
        const view = getLiveView()
        if (view) {
          syncSectionHighlight(view, sectionHighlightRef.current)
          const find = findHighlightRef.current
          if (find.query.length > 0) {
            dispatchFindHighlight(view, find)
            onFindMatchesChangeRef.current?.(
              findMatchesInProseMirrorDoc(view.state.doc, find.query, find.caseSensitive)
            )
          }
        }
      },
      runAction: fn => {
        const crepe = crepeRef.current
        if (!crepe || !isReadyRef.current || crepe.editor.status !== EditorStatus.Created) {
          return undefined
        }
        return crepe.editor.action(fn)
      },
      getEditorView: () => getLiveView(),
      focus: () => {
        getLiveView()?.focus()
      },
      focusHeading: target => {
        const view = getLiveView()
        if (!view) {
          return
        }
        const matched = matchSectionHeading(collectSectionHeadings(view.state.doc), target)
        if (!matched) {
          return
        }
        const safePos = Math.min(view.state.doc.content.size, matched.pos + 1)
        const resolvedPos = view.state.doc.resolve(safePos)
        const selection = TextSelection.near(resolvedPos)
        view.focus()
        view.dispatch(view.state.tr.setSelection(selection))
        const domNode = view.nodeDOM(matched.pos)
        if (domNode instanceof HTMLElement) {
          domNode.scrollIntoView({ behavior: "smooth", block: "center" })
        }
      },
      focusSearchText: (searchText, titleHint) => {
        const view = getLiveView()
        if (!view || !searchText) {
          return
        }
        const needleLower = searchText.toLowerCase()
        const lineHint = titleHint
          .replace(/^#+\s*/, "")
          .trim()
          .toLowerCase()
        const candidates: Array<{ from: number; to: number; exact: boolean }> = []

        view.state.doc.descendants((node, pos) => {
          if (!node.isTextblock) {
            return true
          }
          const blockText = node.textContent
          const matchIdx = blockText.toLowerCase().indexOf(needleLower)
          if (matchIdx === -1) {
            return false
          }

          let charCursor = 0
          let rangeFrom = pos + 1
          let rangeTo = pos + 1
          node.descendants((child, childRelPos) => {
            if (!child.isText || !child.text) {
              return true
            }
            const childEnd = charCursor + child.text.length
            if (matchIdx >= charCursor && matchIdx < childEnd) {
              rangeFrom = pos + 1 + childRelPos + (matchIdx - charCursor)
              rangeTo = Math.min(pos + 1 + childRelPos + child.text.length, rangeFrom + searchText.length)
              return false
            }
            charCursor = childEnd
            return true
          })

          const isExactLine =
            lineHint.length > 0 && blockText.toLowerCase().includes(lineHint.slice(0, Math.min(32, lineHint.length)))
          candidates.push({ from: rangeFrom, to: rangeTo, exact: isExactLine })
          return false
        })

        const chosen = candidates.find(item => item.exact) ?? candidates[0] ?? null
        if (chosen) {
          view.focus()
          view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, chosen.from, chosen.to)))
          try {
            const resolvedDom = view.domAtPos(chosen.from).node
            const scrollEl = resolvedDom instanceof HTMLElement ? resolvedDom : (resolvedDom.parentElement ?? null)
            scrollEl?.scrollIntoView({ behavior: "smooth", block: "center" })
          } catch {
            // Ignore stale DOM position if document mutated concurrently.
          }
        }
      },
      scrollHeadingIntoViewPassive: target => {
        const view = getLiveView()
        if (!view) {
          return
        }
        const heading = matchSectionHeading(collectSectionHeadings(view.state.doc), target)
        const domNode = heading ? view.nodeDOM(heading.pos) : undefined
        if (domNode instanceof HTMLElement) {
          domNode.scrollIntoView({ behavior: "smooth", block: "nearest" })
        }
      },
      revealFindMatch: match => {
        const view = getLiveView()
        if (!view) {
          return
        }
        try {
          const domPos = view.domAtPos(match.from)
          const el = domPos.node instanceof HTMLElement ? domPos.node : domPos.node.parentElement
          el?.scrollIntoView({ behavior: "smooth", block: "center" })
        } catch {
          // Ignore stale position if doc mutated concurrently.
        }
      },
      replaceRange: (from, to, text) => {
        const view = getLiveView()
        if (!view) {
          return
        }
        view.dispatch(view.state.tr.insertText(text, from, to))
      },
      replaceRanges: (matches, text) => {
        const view = getLiveView()
        if (!view || matches.length === 0) {
          return
        }
        // Apply back-to-front in a single transaction so one Undo reverts Replace All.
        const tr = view.state.tr
        for (let idx = matches.length - 1; idx >= 0; idx -= 1) {
          const match = matches[idx]
          if (match) {
            tr.insertText(text, match.from, match.to)
          }
        }
        view.dispatch(tr)
      },
      extractSelectionExcerpt: fullMarkdown => {
        const crepe = crepeRef.current
        if (!crepe || !isReadyRef.current || crepe.editor.status !== EditorStatus.Created) {
          return ""
        }
        return crepe.editor.action(ctx => extractMilkdownSelectionExcerpt(ctx, fullMarkdown))
      },
      getSelectedPlainText: () => {
        const view = getLiveView()
        if (!view) {
          return ""
        }
        const { from, to } = view.state.selection
        return to > from ? view.state.doc.textBetween(from, to, "\n") : ""
      },
      getActiveLinkHref: () => {
        const crepe = crepeRef.current
        if (!crepe || !isReadyRef.current || crepe.editor.status !== EditorStatus.Created) {
          return ""
        }
        return crepe.editor.action(readActiveLinkHref)
      },
    }),
    [getLiveView]
  )

  return <div ref={hostRef} className="relative" />
}
