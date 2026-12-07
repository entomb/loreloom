import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import type { FormEvent, ReactElement } from "react"
import type { Editor, JSONContent } from "@tiptap/core"
import { EditorContent, useEditor, useEditorState } from "@tiptap/react"
import { BubbleMenu } from "@tiptap/react/menus"
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Bold,
  Check,
  ChevronDown,
  ChevronRight,
  Code,
  Code2,
  FileCode2,
  GitBranch,
  Heading1,
  Heading2,
  Heading3,
  Heading4,
  Image as ImageIcon,
  Italic,
  Link2,
  List,
  ListOrdered,
  ListTodo,
  ListTree,
  Minus,
  PenLine,
  Quote,
  Redo2,
  RefreshCw,
  Replace,
  ReplaceAll,
  Save,
  Search,
  Sparkles,
  Table2,
  Type,
  Undo2,
  Unlink,
  WrapText,
  X,
} from "lucide-react"
import type { AutosaveDelayMs, NodeStatus, SectionGutterItem } from "@shared/domain-types"
import { formatSectionHeadingLabel } from "@shared/domain-types"
import { Button } from "@/components/ui/button"
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@/components/ui/menu"
import { Tooltip } from "@/components/ui/tooltip"
import type { ArticleDocumentSession, DocumentKey, EditorMode } from "@/lib/article-document-session"
import { isSameDocumentKey } from "@/lib/article-document-session"
import {
  FindHighlightExtension,
  dispatchFindHighlight,
  findMatchesInProseMirrorDoc,
  findTextMatchesInString,
} from "@/lib/find-highlight-extension"
import type { UnsupportedMarkdownConstruct } from "@/lib/markdown/codec"
import { createMarkdownEditorExtensions, formatUnsupportedConstructList } from "@/lib/markdown/codec"
import { joinFrontMatter, splitFrontMatter } from "@/lib/markdown/front-matter"
import { sanitizeMarkdownImageUrl, sanitizeMarkdownLinkUrl } from "@/lib/markdown/sanitize"
import type { SectionHighlightInput } from "@/lib/section-highlight-extension"
import {
  SectionHighlightExtension,
  collectSectionHeadings,
  matchSectionHeading,
  syncSectionHighlight,
} from "@/lib/section-highlight-extension"
import { cn } from "@/lib/utils"

interface PendingRichSwitchState {
  filePath: string
  reasons: UnsupportedMarkdownConstruct[]
}

function resolveWorkspaceLocalImageUrl(rawSrc: string, fromFilePath: string | null): string {
  const params = new URLSearchParams({ src: rawSrc })
  if (fromFilePath) {
    params.set("from", fromFilePath)
  }
  return `/api/workspace/asset?${params.toString()}`
}

function setEditorImageFromFilePath(editor: Editor, fromFilePath: string): void {
  const imageStorage = (editor.storage as { image?: { fromFilePath: string | null } }).image
  if (imageStorage) {
    imageStorage.fromFilePath = fromFilePath
  }
}

const NO_LINES: string[] = []

/** Measured wrapped height (px) of one Source logical line, keyed by its text. */
type WrappedLineHeightCache = Map<string, number>

interface SourceWrapMeasureTarget {
  textarea: HTMLTextAreaElement
  gutter: HTMLElement
  mirror: HTMLElement
  probe: HTMLElement
  sentinel: HTMLElement
}

function createSourceMirrorLine(text: string): HTMLDivElement {
  const line = document.createElement("div")
  // The textarea never shows the carriage return of a CRLF line break, so the mirror must not receive it either.
  // A CR is a line-break character: an engine that honours it would give every line of a Windows-authored file an extra row.
  const visibleText = text.endsWith("\r") ? text.slice(0, -1) : text
  // Blank lines keep a non-breaking space so they still measure a full row.
  line.textContent = visibleText.length > 0 ? visibleText : "\u00a0"
  return line
}

/**
 * Keeps the Source line-number gutter aligned under soft wrap, where one logical line can span several visual rows.
 * Each line's wrapped height is measured once in a hidden mirror sized to the textarea's scrollport and remembered by
 * its text, so a keystroke only lays out the lines it touched. Forgetting happens whenever the scrollport width or the
 * font metrics change, since either can move every wrap point. It writes row heights to the DOM directly, so measuring
 * never cascades into another React render.
 */
class SourceWrapMeasurer {
  private cache: WrappedLineHeightCache = new Map()
  private cacheWidth = Number.NaN
  private lines: readonly string[] = NO_LINES
  private heights: number[] = []
  private appliedHeights: number[] = []

  /** Wrapped height of each logical line from the last `measure()` call; empty before the first call. */
  getLineHeights(): readonly number[] {
    return this.heights
  }

  /** Drops every measurement and clears inline wrapped heights when the gutter stays mounted unwrapped. */
  reset(gutter?: HTMLElement | null): void {
    if (gutter) {
      for (const child of gutter.children) {
        const row = child as HTMLElement
        if (row.style.height) {
          row.style.height = ""
        }
      }
    }
    this.cache.clear()
    this.cacheWidth = Number.NaN
    this.lines = NO_LINES
    this.heights = []
    this.appliedHeights = []
  }

  /** Re-measures the lines from the last `measure()` call. Only pass `true` when the font metrics moved. */
  remeasure(target: SourceWrapMeasureTarget, fontMetricsChanged: boolean): void {
    if (this.lines.length > 0) {
      this.measure(target, this.lines, fontMetricsChanged)
    }
  }

  measure(target: SourceWrapMeasureTarget, lines: readonly string[], forgetCachedHeights: boolean): void {
    // The scrollport is the padding box minus any classic scrollbar.
    // `clientWidth` alone rounds to whole pixels, which is enough to flip a wrap point and skew a line's row count.
    const scrollportWidth =
      target.textarea.getBoundingClientRect().width - (target.textarea.offsetWidth - target.textarea.clientWidth)
    if (forgetCachedHeights || scrollportWidth !== this.cacheWidth) {
      this.cache.clear()
      this.cacheWidth = scrollportWidth
    }
    target.mirror.style.width = `${scrollportWidth}px`

    // Only lines without a known height enter the mirror, so a keystroke lays out one line rather than the document.
    const unmeasured = new Set<string>()
    for (const line of lines) {
      if (!this.cache.has(line)) {
        unmeasured.add(line)
      }
    }
    if (unmeasured.size > 0) {
      const mirrorLines = [...unmeasured]
      target.probe.replaceChildren(...mirrorLines.map(line => createSourceMirrorLine(line)))
      // Keep heights fractional: rows are ~22.75px tall.
      // Rounding each line would drift the gutter by a full row within roughly 20 wrapped lines.
      const probeLines = target.probe.children
      mirrorLines.forEach((line, probeIdx) => {
        this.cache.set(line, (probeLines[probeIdx] as HTMLElement).getBoundingClientRect().height)
      })
      target.probe.replaceChildren()
    }

    const heights = lines.map(line => this.cache.get(line) ?? 0)
    this.lines = lines
    this.heights = heights

    // Typing keeps adding intermediate line texts, so cap the cache at a small multiple of the document.
    if (this.cache.size > lines.length * 2 + 64) {
      this.cache = new Map(lines.map((line, index) => [line, heights[index] ?? 0]))
    }

    // Rows are index-keyed, so a changed line count shifts every row after the edit and all of them must be rewritten.
    const previous = this.appliedHeights
    const rewriteAll = previous.length !== lines.length
    const rows = target.gutter.children
    for (const [idx, height] of heights.entries()) {
      if (!rewriteAll && previous[idx] === height) {
        continue
      }
      const row = rows[idx] as HTMLElement | null
      if (row) {
        row.style.height = height > 0 ? `${height}px` : ""
      }
    }
    this.appliedHeights = heights

    // Re-measured rows can change the gutter's scroll extent, so re-pin it to the textarea.
    target.gutter.scrollTop = target.textarea.scrollTop
  }
}

const DEFAULT_AUTOSAVE_DEBOUNCE_MS: AutosaveDelayMs = 1200
const EMPTY_SOURCE_LINE_ROWS: readonly ReactElement[] = []

const GUTTER_STATUS_DOT: Record<NodeStatus, { dotClass: string; label: string }> = {
  synced: { dotClass: "bg-status-ok", label: "Synced" },
  draft: { dotClass: "bg-foreground/60", label: "Draft" },
  empty: { dotClass: "bg-muted-foreground/45", label: "Empty" },
  stale: { dotClass: "bg-status-warn", label: "Stale prompt" },
  unlinked: { dotClass: "bg-destructive", label: "Unlinked from Draft" },
}

export interface DraftJumpTarget {
  nodeId: string
  title: string
  sectionIndex: number | null
  startLine: number | null
  /** Optional target file path so cross-file search jumps execute only after the target file mounts. */
  filePath?: string
  /** Optional 1-based column for search match highlighting in Source mode. */
  column?: number
  /** Optional matched substring length for search match highlighting. */
  matchLength?: number
  /** Optional literal matched text for Rich mode text-node scrolling. */
  searchText?: string
  nonce: number
}

export interface DraftEditorProps {
  session: ArticleDocumentSession
  sectionGutter?: SectionGutterItem[]
  jumpTarget?: DraftJumpTarget | null
  /** Enables the collapsible Section Outline gutter and its toolbar toggle (disabled in Split view). */
  allowOutline?: boolean
  /** Controls the initial/auto-synced state of the Section Outline gutter (collapsed by default in Split view). */
  defaultGutterOpen?: boolean
  /** Shows Blueprint sync status dots and Blueprint labels in the outline gutter (false in plain Markdown mode). */
  showBlueprintStatuses?: boolean
  /** Enables debounced autosave while dirty and conflict-free. */
  autosaveEnabled?: boolean
  /** Debounce interval in milliseconds before autosaving. */
  autosaveDelayMs?: AutosaveDelayMs
  /** Displays synchronized line numbers alongside raw Markdown in Source mode. */
  showSourceLineNumbers?: boolean
  /** Soft-wraps long lines in Source mode; the gutter stretches each number across its wrapped rows. */
  sourceWordWrap?: boolean
  /** Blueprint section focused in the Blueprint pane; gets a faint highlight and a passive scroll into view. */
  highlightedNodeId?: string | null
  /** Blueprint section targeted in AI chat; gets a deeper highlight that wins over `highlightedNodeId`. */
  chatTargetNodeId?: string | null
  onJumpToBlueprintNode?: (nodeId: string) => void
  onTargetSelection?: (selectionText: string) => void
  /** Persists a Word Wrap toggle; when omitted the button falls back to local component state. */
  onToggleSourceWordWrap?: () => void
}

/** Inclusive 1-based Source line span of a linked gutter item, or null when it has no lines in the Draft. */
function resolveSectionLineRange(item: SectionGutterItem | undefined): [number, number] | null {
  return item && item.startLine !== null && item.endLine !== null ? [item.startLine, item.endLine] : null
}

function isLineInRange(line: number, range: [number, number] | null): boolean {
  return range !== null && line >= range[0] && line <= range[1]
}

/** Resolves vertical offset and row height for a 1-based Source line, preferring measured wrapped heights when available. */
function resolveSourceLineMetrics({
  lineCount,
  clampedLine,
  scrollHeight,
  measuredHeights,
}: {
  lineCount: number
  clampedLine: number
  scrollHeight: number
  measuredHeights: readonly number[]
}): { lineTop: number; lineHeight: number } {
  if (measuredHeights.length === lineCount && measuredHeights.some(height => height > 0)) {
    let lineTop = 0
    for (let idx = 0; idx < clampedLine - 1; idx += 1) {
      lineTop += measuredHeights[idx] ?? 0
    }
    return { lineTop, lineHeight: measuredHeights[clampedLine - 1] ?? 0 }
  }
  const lineRatio = lineCount > 1 ? (clampedLine - 1) / lineCount : 0
  return {
    lineTop: lineRatio * scrollHeight,
    lineHeight: scrollHeight / lineCount,
  }
}

/** Gutter row styling for a Source line number; the chat target wins when both highlights cover the line. */
function getSourceLineNumberClassName(
  line: number,
  focusRange: [number, number] | null,
  targetRange: [number, number] | null
): string | null {
  if (isLineInRange(line, targetRange)) {
    return "bg-accent-warm-soft text-accent-warm font-semibold"
  }
  return isLineInRange(line, focusRange) ? "bg-surface-hover/80 text-foreground" : null
}

function formatSerializedMarkdown(markdown: string): string {
  // TipTap's table serializer prepends a leading newline; strip it when a table begins the document body.
  const normalized = markdown.replace(/^\n+(?=\|)/, "")
  if (normalized.length === 0) {
    return ""
  }
  return normalized.endsWith("\n") ? normalized : `${normalized}\n`
}

function extractRichSelectionExcerpt(editor: Editor, fullMarkdown: string): string {
  const { from, to, empty } = editor.state.selection
  if (empty || from >= to) {
    return ""
  }

  const plainText = editor.state.doc.textBetween(from, to, "\n\n").trim()
  if (!plainText) {
    return ""
  }

  // Prefer verbatim Markdown serialization so inline marks (**bold**, `code`, links) match the `.md` file on disk.
  try {
    const slice = editor.state.doc.slice(from, to)
    const sliceJson = slice.content.toJSON() as JSONContent[] | null
    if (sliceJson && sliceJson.length > 0 && editor.markdown) {
      const hasOnlyInline = sliceJson.every(node => node.type === "text" || node.type === "hardBreak")
      const docJson: JSONContent = hasOnlyInline
        ? { type: "doc", content: [{ type: "paragraph", content: sliceJson }] }
        : { type: "doc", content: sliceJson }
      const serialized = editor.markdown.serialize(docJson).trim()
      if (serialized && fullMarkdown.includes(serialized)) {
        return serialized
      }
    }
  } catch {
    // Fall back to plain ProseMirror text extraction below.
  }

  return plainText
}

/**
 * TipTap v3 OSS Markdown editor bound to `ArticleDocumentSession`, with Rich/Source toggle,
 * lossless Markdown compatibility guard, debounced autosave + Cmd/Ctrl+S, and non-destructive conflict UI.
 */
export function DraftEditor({
  session,
  sectionGutter = [],
  jumpTarget = null,
  allowOutline = true,
  defaultGutterOpen = true,
  showBlueprintStatuses = true,
  autosaveEnabled = true,
  autosaveDelayMs = DEFAULT_AUTOSAVE_DEBOUNCE_MS,
  showSourceLineNumbers = true,
  sourceWordWrap: sourceWordWrapProp = true,
  highlightedNodeId = null,
  chatTargetNodeId = null,
  onJumpToBlueprintNode,
  onTargetSelection,
  onToggleSourceWordWrap,
}: DraftEditorProps) {
  const doc = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot)
  const filePath = doc.key?.filePath ?? ""
  const mode = doc.editorMode
  const sourceGuardReasons = doc.lossyReasons
  const draftContent = doc.draftContent
  const isDirty = doc.isDirty
  const isSaving = doc.isSaving
  const saveError = doc.saveError
  const conflictFile = doc.conflictFile

  const [pendingRichSwitch, setPendingRichSwitch] = useState<PendingRichSwitchState | null>(null)
  const [linkBarOpen, setLinkBarOpen] = useState(false)
  const [linkUrlInput, setLinkUrlInput] = useState("")
  const [linkError, setLinkError] = useState<string | null>(null)
  const [imageBarOpen, setImageBarOpen] = useState(false)
  const [imageUrlInput, setImageUrlInput] = useState("")
  const [imageAltInput, setImageAltInput] = useState("")
  const [imageError, setImageError] = useState<string | null>(null)
  const [frontMatterExpanded, setFrontMatterExpanded] = useState(false)
  const [gutterOpen, setGutterOpen] = useState(defaultGutterOpen)
  const [activeGutterNodeId, setActiveGutterNodeId] = useState<string | null>(null)
  const [sourceSelection, setSourceSelection] = useState("")
  const [findOpen, setFindOpen] = useState(false)
  const [replaceOpen, setReplaceOpen] = useState(false)
  const [findQuery, setFindQuery] = useState("")
  const [replaceQuery, setReplaceQuery] = useState("")
  const [findCaseSensitive, setFindCaseSensitive] = useState(false)
  const [findActiveIndex, setFindActiveIndex] = useState(0)

  // Uncontrolled Word Wrap fallback (no `onToggleSourceWordWrap`): follows the prop until toggled locally.
  const [localSourceWordWrap, setLocalSourceWordWrap] = useState({
    prop: sourceWordWrapProp,
    value: sourceWordWrapProp,
  })
  const sourceWordWrap = onToggleSourceWordWrap
    ? sourceWordWrapProp
    : localSourceWordWrap.prop === sourceWordWrapProp
      ? localSourceWordWrap.value
      : sourceWordWrapProp

  const pendingRichSwitchReasons = pendingRichSwitch?.filePath === filePath ? pendingRichSwitch.reasons : null
  const richFrontMatter = useMemo(
    () => (mode === "rich" ? splitFrontMatter(draftContent).frontMatter : null),
    [draftContent, mode]
  )

  const prevDefaultGutterOpenRef = useRef(defaultGutterOpen)
  useEffect(() => {
    if (prevDefaultGutterOpenRef.current !== defaultGutterOpen) {
      prevDefaultGutterOpenRef.current = defaultGutterOpen
      setGutterOpen(defaultGutterOpen)
    }
  }, [defaultGutterOpen])

  const preservedFrontMatterRef = useRef<string | null>(splitFrontMatter(draftContent).frontMatter)
  const modeRef = useRef<EditorMode>(mode)
  const draftContentRef = useRef(draftContent)
  const sessionRef = useRef(session)
  const lastDocKeyRef = useRef<DocumentKey | null>(doc.key)
  const lastSyncedVersionRef = useRef(doc.externalSyncVersion)
  const isSyncingFromExternalRef = useRef(false)
  const autosaveTimerRef = useRef<number | null>(null)
  const linkInputRef = useRef<HTMLInputElement | null>(null)
  const imageInputRef = useRef<HTMLInputElement | null>(null)
  const findInputRef = useRef<HTMLInputElement | null>(null)
  const sourceTextareaRef = useRef<HTMLTextAreaElement | null>(null)
  const sourceLineNumbersRef = useRef<HTMLDivElement | null>(null)
  const sourceWrapMirrorRef = useRef<HTMLDivElement | null>(null)
  const sourceWrapProbeRef = useRef<HTMLDivElement | null>(null)
  const sourceWrapSentinelRef = useRef<HTMLDivElement | null>(null)
  const sourceWrapMeasurer = useMemo(() => new SourceWrapMeasurer(), [])

  useEffect(() => {
    modeRef.current = mode
    draftContentRef.current = draftContent
    sessionRef.current = session
  }, [draftContent, mode, session])

  // Section and find highlights stay out of the shared codec: they are view-only and must never reach serialization.
  const extensions = useMemo(
    () => [
      ...createMarkdownEditorExtensions({
        placeholder: "Start writing...",
        resolveLocalImageSrc: resolveWorkspaceLocalImageUrl,
        initialFromFilePath: filePath,
      }),
      SectionHighlightExtension,
      FindHighlightExtension,
    ],
    [filePath]
  )

  const editor = useEditor({
    extensions,
    content: mode === "rich" ? splitFrontMatter(draftContent).body : "",
    contentType: "markdown",
    editorProps: {
      attributes: {
        class: "tiptap focus:outline-none",
        spellcheck: "true",
      },
    },
    onUpdate: ({ editor: currentEditor }) => {
      if (isSyncingFromExternalRef.current || modeRef.current !== "rich") {
        return
      }
      const serializedBody = formatSerializedMarkdown(currentEditor.getMarkdown())
      const serialized = joinFrontMatter(preservedFrontMatterRef.current, serializedBody)
      draftContentRef.current = serialized
      sessionRef.current.applyLocalEdit(serialized)
    },
  })

  const toolbarState = useEditorState({
    editor,
    selector: snapshot => {
      const current = snapshot.editor
      return {
        h1: current.isActive("heading", { level: 1 }),
        h2: current.isActive("heading", { level: 2 }),
        h3: current.isActive("heading", { level: 3 }),
        h4: current.isActive("heading", { level: 4 }),
        bold: current.isActive("bold"),
        italic: current.isActive("italic"),
        code: current.isActive("code"),
        link: current.isActive("link"),
        bulletList: current.isActive("bulletList"),
        orderedList: current.isActive("orderedList"),
        taskList: current.isActive("taskList"),
        blockquote: current.isActive("blockquote"),
        codeBlock: current.isActive("codeBlock"),
        table: current.isActive("table"),
        canUndo: current.can().undo(),
        canRedo: current.can().redo(),
      }
    },
  })

  const clearAutosaveTimer = useCallback(() => {
    if (autosaveTimerRef.current !== null) {
      window.clearTimeout(autosaveTimerRef.current)
      autosaveTimerRef.current = null
    }
  }, [])

  const syncEditorMarkdown = useCallback(
    (markdown: string) => {
      const { frontMatter, body } = splitFrontMatter(markdown)
      preservedFrontMatterRef.current = frontMatter
      setEditorImageFromFilePath(editor, filePath)
      isSyncingFromExternalRef.current = true
      try {
        editor.commands.setContent(body, { contentType: "markdown", emitUpdate: false })
      } finally {
        isSyncingFromExternalRef.current = false
      }
    },
    [editor, filePath]
  )

  // Synchronize TipTap document only when session applies a file open, external reload, discard, or authoritative replace.
  useEffect(() => {
    if (doc.externalSyncVersion === lastSyncedVersionRef.current) {
      return
    }
    lastSyncedVersionRef.current = doc.externalSyncVersion
    clearAutosaveTimer()

    if (!isSameDocumentKey(lastDocKeyRef.current, doc.key)) {
      lastDocKeyRef.current = doc.key
      setPendingRichSwitch(null)
      setLinkBarOpen(false)
      setLinkError(null)
      setImageBarOpen(false)
      setImageError(null)
      setFrontMatterExpanded(false)
      setSourceSelection("")
    }

    if (doc.editorMode === "rich") {
      setEditorImageFromFilePath(editor, filePath)
      syncEditorMarkdown(doc.draftContent)
    } else {
      preservedFrontMatterRef.current = splitFrontMatter(doc.draftContent).frontMatter
    }
  }, [
    clearAutosaveTimer,
    doc.draftContent,
    doc.editorMode,
    doc.externalSyncVersion,
    doc.key,
    editor,
    filePath,
    syncEditorMarkdown,
  ])

  useEffect(() => {
    setEditorImageFromFilePath(editor, filePath)
  }, [editor, filePath])

  const sectionHighlightInput = useMemo<SectionHighlightInput>(
    () => ({ focusedNodeId: highlightedNodeId, chatTargetNodeId, sectionGutter }),
    [chatTargetNodeId, highlightedNodeId, sectionGutter]
  )

  // Rich-mode highlights live in ProseMirror plugin state, so they follow every edit without touching the document.
  useEffect(() => {
    syncSectionHighlight(editor, sectionHighlightInput)
  }, [editor, sectionHighlightInput])

  // Compute in-file Find matches for the active mode; Rich mode matches also drive ProseMirror decorations.
  const sourceFindMatches = useMemo(
    () => (findOpen && mode === "source" ? findTextMatchesInString(draftContent, findQuery, findCaseSensitive) : []),
    [draftContent, findCaseSensitive, findOpen, findQuery, mode]
  )

  const richDoc = mode === "rich" && !editor.isDestroyed ? editor.state.doc : null
  const richFindMatches = useMemo(() => {
    if (!findOpen || !richDoc) {
      return []
    }
    return findMatchesInProseMirrorDoc(richDoc, findQuery, findCaseSensitive)
  }, [findCaseSensitive, findOpen, findQuery, richDoc])

  const findMatchCount = mode === "rich" ? richFindMatches.length : sourceFindMatches.length
  const clampedFindIndex =
    findMatchCount > 0 ? ((findActiveIndex % findMatchCount) + findMatchCount) % findMatchCount : 0

  useEffect(() => {
    if (editor.isDestroyed) {
      return
    }
    if (findOpen && mode === "rich" && findQuery.length > 0) {
      dispatchFindHighlight(editor, {
        query: findQuery,
        caseSensitive: findCaseSensitive,
        activeIndex: clampedFindIndex,
      })
    } else {
      dispatchFindHighlight(editor, { query: "", caseSensitive: false, activeIndex: 0 })
    }
  }, [clampedFindIndex, editor, findCaseSensitive, findOpen, findQuery, mode])

  const revealFindMatchAtIndex = useCallback(
    (index: number): void => {
      if (mode === "rich") {
        if (editor.isDestroyed || richFindMatches.length === 0) {
          return
        }
        const safeIdx = ((index % richFindMatches.length) + richFindMatches.length) % richFindMatches.length
        const target = richFindMatches[safeIdx]
        if (!target) {
          return
        }
        dispatchFindHighlight(editor, {
          query: findQuery,
          caseSensitive: findCaseSensitive,
          activeIndex: safeIdx,
        })
        try {
          const domPos = editor.view.domAtPos(target.from)
          const el = domPos.node instanceof HTMLElement ? domPos.node : domPos.node.parentElement
          el?.scrollIntoView({ behavior: "smooth", block: "center" })
        } catch {
          // Ignore stale position if the doc mutated concurrently.
        }
        return
      }

      const textarea = sourceTextareaRef.current
      if (!textarea || sourceFindMatches.length === 0) {
        return
      }
      const safeIdx = ((index % sourceFindMatches.length) + sourceFindMatches.length) % sourceFindMatches.length
      // Compute match index against `textarea.value` (LF-normalized) so selection aligns on CRLF files too.
      const normalizedMatches = findTextMatchesInString(textarea.value, findQuery, findCaseSensitive)
      const target = normalizedMatches[safeIdx]
      if (!target) {
        return
      }
      const linesBefore = textarea.value.slice(0, target.start).split("\n").length - 1
      const computedLineHeight = Number.parseFloat(window.getComputedStyle(textarea).lineHeight)
      const lineHeight = Number.isFinite(computedLineHeight) && computedLineHeight > 0 ? computedLineHeight : 22
      const nextScrollTop = Math.max(0, linesBefore * lineHeight - textarea.clientHeight * 0.35)
      textarea.scrollTop = nextScrollTop
      if (sourceLineNumbersRef.current) {
        sourceLineNumbersRef.current.scrollTop = nextScrollTop
      }
      textarea.setSelectionRange(target.start, target.end)
    },
    [editor, findCaseSensitive, findQuery, mode, richFindMatches, sourceFindMatches]
  )

  const openFindBar = useCallback(
    (withReplace: boolean): void => {
      // Pre-fill Find with a short single-line editor selection when available.
      let selected = ""
      if (mode === "source") {
        const textarea = sourceTextareaRef.current
        if (textarea) {
          selected = textarea.value.slice(textarea.selectionStart, textarea.selectionEnd)
        }
      } else if (!editor.isDestroyed) {
        const { from, to } = editor.state.selection
        if (to > from) {
          selected = editor.state.doc.textBetween(from, to, "\n")
        }
      }
      if (selected.length > 0 && selected.length <= 120 && !selected.includes("\n")) {
        setFindQuery(selected)
        setFindActiveIndex(0)
      }
      setFindOpen(true)
      if (withReplace) {
        setReplaceOpen(true)
      }
      window.requestAnimationFrame(() => {
        findInputRef.current?.focus()
        findInputRef.current?.select()
      })
    },
    [editor, mode]
  )

  const closeFindBar = useCallback((): void => {
    setFindOpen(false)
    if (mode === "source") {
      sourceTextareaRef.current?.focus()
    } else if (!editor.isDestroyed) {
      editor.commands.focus()
    }
  }, [editor, mode])

  const stepFindMatch = useCallback(
    (delta: 1 | -1): void => {
      if (findMatchCount === 0) {
        return
      }
      const nextIndex = (clampedFindIndex + delta + findMatchCount) % findMatchCount
      setFindActiveIndex(nextIndex)
      revealFindMatchAtIndex(nextIndex)
    },
    [clampedFindIndex, findMatchCount, revealFindMatchAtIndex]
  )

  const handleReplaceCurrent = useCallback((): void => {
    if (!findQuery || findMatchCount === 0) {
      return
    }
    if (mode === "rich") {
      const target = richFindMatches[clampedFindIndex]
      if (!target || editor.isDestroyed) {
        return
      }
      editor.chain().insertContentAt({ from: target.from, to: target.to }, replaceQuery).run()
      return
    }

    const target = sourceFindMatches[clampedFindIndex]
    if (!target) {
      return
    }
    const nextContent = draftContent.slice(0, target.start) + replaceQuery + draftContent.slice(target.end)
    draftContentRef.current = nextContent
    setPendingRichSwitch(null)
    session.applyLocalEdit(nextContent)
  }, [
    clampedFindIndex,
    draftContent,
    editor,
    findMatchCount,
    findQuery,
    mode,
    replaceQuery,
    richFindMatches,
    session,
    sourceFindMatches,
  ])

  const handleReplaceAll = useCallback((): void => {
    if (!findQuery || findMatchCount === 0) {
      return
    }
    if (mode === "rich") {
      if (editor.isDestroyed || richFindMatches.length === 0) {
        return
      }
      // Apply replacements from back to front in one transaction so a single Undo reverts Replace All.
      const tr = editor.state.tr
      for (let i = richFindMatches.length - 1; i >= 0; i -= 1) {
        const match = richFindMatches[i]
        if (match) {
          tr.insertText(replaceQuery, match.from, match.to)
        }
      }
      editor.view.dispatch(tr)
      setFindActiveIndex(0)
      return
    }

    if (sourceFindMatches.length === 0) {
      return
    }
    let nextContent = ""
    let cursor = 0
    for (const match of sourceFindMatches) {
      nextContent += draftContent.slice(cursor, match.start) + replaceQuery
      cursor = match.end
    }
    nextContent += draftContent.slice(cursor)
    draftContentRef.current = nextContent
    setPendingRichSwitch(null)
    session.applyLocalEdit(nextContent)
    setFindActiveIndex(0)
  }, [draftContent, editor, findMatchCount, findQuery, mode, replaceQuery, richFindMatches, session, sourceFindMatches])

  const performSave = useCallback(
    async (options: { force?: boolean; saveSource?: "manual" | "autosave" } = {}): Promise<void> => {
      clearAutosaveTimer()
      await session.flush({
        saveSource: options.saveSource ?? "manual",
        ...(options.force !== undefined ? { force: options.force } : {}),
      })
    },
    [clearAutosaveTimer, session]
  )

  // Debounced autosave while enabled, dirty, and conflict-free; resets timer whenever draftContent changes.
  useEffect(() => {
    clearAutosaveTimer()
    if (
      !autosaveEnabled ||
      !isDirty ||
      draftContent === doc.baseContent ||
      conflictFile !== null ||
      isSaving ||
      !doc.key
    ) {
      return
    }

    autosaveTimerRef.current = window.setTimeout(() => {
      autosaveTimerRef.current = null
      void session.flush({ saveSource: "autosave" })
    }, autosaveDelayMs)

    return clearAutosaveTimer
  }, [
    autosaveDelayMs,
    autosaveEnabled,
    clearAutosaveTimer,
    conflictFile,
    doc.baseContent,
    doc.key,
    draftContent,
    isDirty,
    isSaving,
    session,
  ])

  // Manual Cmd/Ctrl+S save, Cmd/Ctrl+F find, Alt+Cmd/Ctrl+F or Ctrl+H replace, and Cmd/Ctrl+Shift+L selection shortcuts.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || !(event.metaKey || event.ctrlKey)) {
        return
      }
      const key = event.key.toLowerCase()
      if (event.altKey && key !== "f") {
        return
      }
      if (key === "s" && !event.shiftKey && !event.altKey) {
        event.preventDefault()
        void performSave({ saveSource: "manual" })
        return
      }

      if (key === "f" && !event.shiftKey) {
        // Ignore when a modal dialog (Command Palette, Settings, Picker) is open above the editor.
        if (document.querySelector('[role="dialog"]') !== null) {
          return
        }
        event.preventDefault()
        openFindBar(event.altKey)
        return
      }

      if (key === "h" && !event.shiftKey && !event.altKey && !event.metaKey) {
        if (document.querySelector('[role="dialog"]') !== null) {
          return
        }
        event.preventDefault()
        openFindBar(true)
        return
      }

      if (key === "l" && event.shiftKey && onTargetSelection) {
        if (mode === "source") {
          const textarea = sourceTextareaRef.current
          if (!textarea) {
            return
          }
          const selected = textarea.value.slice(textarea.selectionStart, textarea.selectionEnd).trim()
          if (selected.length > 0) {
            event.preventDefault()
            onTargetSelection(selected)
          }
          return
        }

        const excerpt = extractRichSelectionExcerpt(editor, draftContentRef.current)
        if (excerpt.length > 0) {
          event.preventDefault()
          onTargetSelection(excerpt)
        }
      }
    }

    window.addEventListener("keydown", handleKeyDown)
    return () => {
      window.removeEventListener("keydown", handleKeyDown)
    }
  }, [editor, mode, onTargetSelection, openFindBar, performSave])

  useEffect(() => {
    if (linkBarOpen) {
      linkInputRef.current?.focus()
      linkInputRef.current?.select()
    }
  }, [linkBarOpen])

  useEffect(() => {
    if (imageBarOpen) {
      imageInputRef.current?.focus()
      imageInputRef.current?.select()
    }
  }, [imageBarOpen])

  const enterRichMode = (forceRich: boolean): boolean => {
    const result = session.setEditorMode("rich", { forceRich })
    if (!result.switched) {
      setPendingRichSwitch({ filePath, reasons: result.reasons })
      return false
    }
    setPendingRichSwitch(null)
    setLinkBarOpen(false)
    setLinkError(null)
    setImageBarOpen(false)
    setImageError(null)
    setSourceSelection("")
    modeRef.current = "rich"
    syncEditorMarkdown(session.getSnapshot().draftContent)
    return true
  }

  const handleModeSwitch = (nextMode: EditorMode): void => {
    if (nextMode === mode) {
      if (nextMode === "source") {
        setPendingRichSwitch(null)
      }
      return
    }
    if (nextMode === "rich") {
      enterRichMode(false)
      return
    }
    setPendingRichSwitch(null)
    setLinkBarOpen(false)
    setLinkError(null)
    setImageBarOpen(false)
    setImageError(null)
    setSourceSelection("")
    modeRef.current = "source"
    session.setEditorMode("source")
  }

  const handleConfirmRichSwitch = (): void => {
    enterRichMode(true)
  }

  const handleToggleSourceWordWrap = (): void => {
    if (onToggleSourceWordWrap) {
      onToggleSourceWordWrap()
      return
    }
    setLocalSourceWordWrap({ prop: sourceWordWrapProp, value: !sourceWordWrap })
  }

  const handleCancelRichSwitch = (): void => {
    setPendingRichSwitch(null)
  }

  const syncSourceSelection = (): void => {
    const textarea = sourceTextareaRef.current
    if (!textarea) {
      setSourceSelection("")
      return
    }
    const selected = textarea.value.slice(textarea.selectionStart, textarea.selectionEnd).trim()
    setSourceSelection(selected)
  }

  const handleAskAiAboutRichSelection = (): void => {
    if (!onTargetSelection) {
      return
    }
    const excerpt = extractRichSelectionExcerpt(editor, draftContentRef.current)
    if (excerpt.length > 0) {
      onTargetSelection(excerpt)
    }
  }

  const handleAskAiAboutSourceSelection = (): void => {
    if (!onTargetSelection || !sourceSelection) {
      return
    }
    onTargetSelection(sourceSelection)
  }

  const handleSourceChange = (nextContent: string): void => {
    draftContentRef.current = nextContent
    setPendingRichSwitch(null)
    session.applyLocalEdit(nextContent)
  }

  const handleReloadFromDisk = (): void => {
    clearAutosaveTimer()
    setPendingRichSwitch(null)
    void session.resolveConflict("reload-disk")
  }

  const handleOverwriteDisk = (): void => {
    clearAutosaveTimer()
    void session.resolveConflict("overwrite-disk")
  }

  const handleOpenLinkBar = (): void => {
    const existingHref = (editor.getAttributes("link").href as string | undefined) ?? ""
    setLinkUrlInput(existingHref)
    setLinkError(null)
    setImageBarOpen(false)
    setImageError(null)
    setLinkBarOpen(open => !open)
  }

  const handleOpenImageBar = (): void => {
    setImageUrlInput("")
    setImageAltInput("")
    setImageError(null)
    setLinkBarOpen(false)
    setLinkError(null)
    setImageBarOpen(open => !open)
  }

  const handleApplyImage = (event: FormEvent): void => {
    event.preventDefault()
    const trimmed = imageUrlInput.trim()
    if (!trimmed) {
      setImageError("Enter a relative workspace path or http/https image URL.")
      return
    }
    const safeUrl = sanitizeMarkdownImageUrl(trimmed)
    if (!safeUrl) {
      setImageError("Only relative workspace paths and http/https image URLs are allowed.")
      return
    }
    editor.chain().focus().setImage({ src: safeUrl, alt: imageAltInput.trim() }).run()
    setImageError(null)
    setImageBarOpen(false)
  }

  const handleApplyLink = (event: FormEvent): void => {
    event.preventDefault()
    const trimmed = linkUrlInput.trim()
    if (!trimmed) {
      editor.chain().focus().extendMarkRange("link").unsetLink().run()
      setLinkError(null)
      setLinkBarOpen(false)
      return
    }
    const sanitizedUrl = sanitizeMarkdownLinkUrl(trimmed)
    if (!sanitizedUrl) {
      setLinkError("Only http, https, mailto, relative paths (/), and # anchors are allowed.")
      return
    }
    editor.chain().focus().extendMarkRange("link").setLink({ href: sanitizedUrl }).run()
    setLinkError(null)
    setLinkBarOpen(false)
  }

  const handleRemoveLink = (): void => {
    editor.chain().focus().extendMarkRange("link").unsetLink().run()
    setLinkError(null)
    setLinkBarOpen(false)
  }

  const focusHeadingInEditor = useCallback(
    (target: Omit<DraftJumpTarget, "nonce">): void => {
      if (target.nodeId) {
        setActiveGutterNodeId(target.nodeId)
      }

      if (mode === "source") {
        const textarea = sourceTextareaRef.current
        if (!textarea || target.startLine === null) {
          return
        }
        // HTML `<textarea>` normalizes CRLF to LF in `.value`, so selection indices must be computed on `.value`.
        const lines = textarea.value.split("\n")
        const clampedLine = Math.max(1, Math.min(lines.length, target.startLine))
        let offset = 0
        for (let idx = 0; idx < clampedLine - 1; idx += 1) {
          offset += (lines[idx]?.length ?? 0) + 1
        }
        const lineLength = lines[clampedLine - 1]?.length ?? 0
        const { column, matchLength } = target
        const selStart =
          typeof column === "number" && column >= 1 && typeof matchLength === "number" && matchLength > 0
            ? offset + Math.min(lineLength, column - 1)
            : offset
        const selEnd =
          typeof column === "number" && column >= 1 && typeof matchLength === "number" && matchLength > 0
            ? Math.min(offset + lineLength, selStart + matchLength)
            : offset + lineLength
        textarea.focus()
        textarea.setSelectionRange(selStart, selEnd)
        // Wrapped rows make line ratios a poor proxy for scroll offset, so prefer measured heights when they cover the document.
        const { lineTop } = resolveSourceLineMetrics({
          lineCount: lines.length,
          clampedLine,
          scrollHeight: textarea.scrollHeight,
          measuredHeights: sourceWrapMeasurer.getLineHeights(),
        })
        const nextScrollTop = Math.max(0, lineTop - textarea.clientHeight * 0.25)
        textarea.scrollTop = nextScrollTop
        if (sourceLineNumbersRef.current) {
          sourceLineNumbersRef.current.scrollTop = nextScrollTop
        }
        return
      }

      // Rich mode search-match jump: locate matching text node and scroll smoothly into view.
      const searchText = target.searchText
      if (searchText) {
        const needleLower = searchText.toLowerCase()
        const lineHint = target.title
          .replace(/^#+\s*/, "")
          .trim()
          .toLowerCase()
        const candidates: Array<{ from: number; to: number; exact: boolean }> = []

        editor.state.doc.descendants((node, pos) => {
          if (!node.isTextblock) {
            return true
          }
          const blockText = node.textContent
          const matchIdx = blockText.toLowerCase().indexOf(needleLower)
          if (matchIdx === -1) {
            return false
          }

          // Map character offset inside the textblock to exact ProseMirror position.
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
          editor.chain().focus().setTextSelection({ from: chosen.from, to: chosen.to }).run()
          const resolvedDom = editor.view.domAtPos(chosen.from).node
          const scrollEl = resolvedDom instanceof HTMLElement ? resolvedDom : (resolvedDom.parentElement ?? null)
          scrollEl?.scrollIntoView({ behavior: "smooth", block: "center" })
        }
        return
      }

      // Rich mode: locate the matching heading node in ProseMirror by section index or normalized title.
      const matched = matchSectionHeading(collectSectionHeadings(editor.state.doc), target)
      if (!matched) {
        return
      }

      editor
        .chain()
        .focus()
        .setTextSelection(matched.pos + 1)
        .run()
      const domNode = editor.view.nodeDOM(matched.pos)
      if (domNode instanceof HTMLElement) {
        domNode.scrollIntoView({ behavior: "smooth", block: "center" })
      }
    },
    [editor, mode, sourceWrapMeasurer]
  )

  // Scrolls the Draft to a Blueprint section without moving the selection or focus, so Blueprint inputs keep typing.
  const scrollSectionIntoViewPassive = (nodeId: string): void => {
    const gutterItem = sectionGutter.find(item => item.nodeId === nodeId)
    if (!gutterItem || gutterItem.startLine === null) {
      return
    }
    setActiveGutterNodeId(nodeId)

    if (mode === "source") {
      const textarea = sourceTextareaRef.current
      if (!textarea) {
        return
      }
      const lineCount = draftContentRef.current.split("\n").length
      const clampedLine = Math.max(1, Math.min(lineCount, gutterItem.startLine))
      const { lineTop, lineHeight } = resolveSourceLineMetrics({
        lineCount,
        clampedLine,
        scrollHeight: textarea.scrollHeight,
        measuredHeights: sourceWrapMeasurer.getLineHeights(),
      })
      const isFullyVisible =
        lineTop >= textarea.scrollTop && lineTop + lineHeight <= textarea.scrollTop + textarea.clientHeight
      if (!isFullyVisible) {
        const nextScrollTop = Math.max(0, lineTop - textarea.clientHeight * 0.25)
        textarea.scrollTop = nextScrollTop
        if (sourceLineNumbersRef.current) {
          sourceLineNumbersRef.current.scrollTop = nextScrollTop
        }
      }
      return
    }

    if (editor.isDestroyed) {
      return
    }
    const heading = matchSectionHeading(collectSectionHeadings(editor.state.doc), gutterItem)
    const domNode = heading ? editor.view.nodeDOM(heading.pos) : undefined
    if (domNode instanceof HTMLElement) {
      domNode.scrollIntoView({ behavior: "smooth", block: "nearest" })
    }
  }
  const scrollSectionIntoViewPassiveRef = useRef(scrollSectionIntoViewPassive)
  useEffect(() => {
    scrollSectionIntoViewPassiveRef.current = scrollSectionIntoViewPassive
  })

  // Follow the focused Blueprint section when the node or editor mode changes (each mode starts at the top).
  // An outline refresh, for example after saving Blueprint notes, is not a trigger and never yanks the Draft back.
  const sectionFollowRequest = useMemo(
    () => (highlightedNodeId === null ? null : { nodeId: highlightedNodeId, mode }),
    [highlightedNodeId, mode]
  )
  useEffect(() => {
    if (!sectionFollowRequest) {
      return
    }
    // Defer slightly so the editor content finishes mounting after a tab, file, or mode switch.
    const frame = window.requestAnimationFrame(() => {
      scrollSectionIntoViewPassiveRef.current(sectionFollowRequest.nodeId)
    })
    return () => {
      window.cancelAnimationFrame(frame)
    }
  }, [sectionFollowRequest])

  const lastHandledJumpNonceRef = useRef<number>(0)

  // Soft wrap decouples visual rows from logical lines, so the gutter needs measured per-line heights from a hidden mirror.
  const hasWrappedSourceGutter = mode === "source" && showSourceLineNumbers && sourceWordWrap

  // Memoize source line count and gutter rows so typing on the same line never reallocates the gutter.
  const sourceLineCount = useMemo(() => {
    if (mode !== "source" || !showSourceLineNumbers) {
      return 1
    }
    let count = 1
    for (let idx = 0; idx < draftContent.length; idx += 1) {
      if (draftContent.charCodeAt(idx) === 10) {
        count += 1
      }
    }
    return count
  }, [draftContent, mode, showSourceLineNumbers])

  // One row per line so Blueprint/chat highlights can tint exact line ranges and wrapped heights can stretch each row.
  const sourceLineNumberRows = useMemo(() => {
    if (mode !== "source" || !showSourceLineNumbers) {
      return EMPTY_SOURCE_LINE_ROWS
    }
    const focusRange = resolveSectionLineRange(sectionGutter.find(item => item.nodeId === highlightedNodeId))
    const targetRange = resolveSectionLineRange(sectionGutter.find(item => item.nodeId === chatTargetNodeId))
    // Rows are positional (line N is always row N), so index keys let React reuse rows when lines shift.
    return Array.from({ length: sourceLineCount }, (_, index) => {
      const line = index + 1
      return (
        <div key={index} className={cn("pr-2.5", getSourceLineNumberClassName(line, focusRange, targetRange))}>
          {line}
        </div>
      )
    })
  }, [chatTargetNodeId, highlightedNodeId, mode, sectionGutter, showSourceLineNumbers, sourceLineCount])

  const sourceLines = useMemo(
    () => (hasWrappedSourceGutter ? draftContent.split("\n") : NO_LINES),
    [draftContent, hasWrappedSourceGutter]
  )

  const getSourceWrapTarget = useCallback((): SourceWrapMeasureTarget | null => {
    const textarea = sourceTextareaRef.current
    const gutter = sourceLineNumbersRef.current
    const mirror = sourceWrapMirrorRef.current
    const probe = sourceWrapProbeRef.current
    const sentinel = sourceWrapSentinelRef.current
    return textarea && gutter && mirror && probe && sentinel ? { textarea, gutter, mirror, probe, sentinel } : null
  }, [])

  // Re-measure on every content change before paint so the gutter never shows stale rows.
  useLayoutEffect(() => {
    const target = hasWrappedSourceGutter ? getSourceWrapTarget() : null
    if (target) {
      sourceWrapMeasurer.measure(target, sourceLines, false)
    } else {
      // Clear any inline wrapped heights on the shared gutter rows when soft wrap turns off.
      sourceWrapMeasurer.reset(sourceLineNumbersRef.current)
    }
  }, [getSourceWrapTarget, hasWrappedSourceGutter, sourceLines, sourceWrapMeasurer])

  // Width and font changes (window/panel resizes, scrollbar appearing, font swaps) re-wrap lines without a content change.
  // The sentinel is a fixed text sample in the editor font, so its box moves whenever that font's metrics do.
  useEffect(() => {
    const target = getSourceWrapTarget()
    if (!hasWrappedSourceGutter || !target || typeof ResizeObserver === "undefined") {
      return
    }
    // ResizeObserver notifications arrive after layout but before paint, so direct DOM writes land in the same frame.
    const readSentinelSize = (): string => {
      const { width, height } = target.sentinel.getBoundingClientRect()
      return `${width}x${height}`
    }
    // It reports each observed element once when observation starts, and that first report carries the size just measured.
    let sentinelSize = readSentinelSize()
    const observer = new ResizeObserver(entries => {
      // Only a font metric move (seen on the sentinel) invalidates every cached height outright.
      // A textarea resize is judged by `measure()` instead: it compares the scrollport width, so a height-only change
      // (the selection strip, the window height) re-measures nothing.
      const fontMetricsChanged = entries.some(entry => {
        if (entry.target !== target.sentinel) {
          return false
        }
        const nextSize = readSentinelSize()
        const changed = nextSize !== sentinelSize
        sentinelSize = nextSize
        return changed
      })
      sourceWrapMeasurer.remeasure(target, fontMetricsChanged)
    })
    observer.observe(target.textarea)
    observer.observe(target.sentinel)
    return () => {
      observer.disconnect()
    }
  }, [getSourceWrapTarget, hasWrappedSourceGutter, sourceWrapMeasurer])

  useEffect(() => {
    if (!jumpTarget) {
      return
    }
    if (jumpTarget.filePath && jumpTarget.filePath !== filePath) {
      return
    }
    if (lastHandledJumpNonceRef.current === jumpTarget.nonce) {
      return
    }
    // Defer slightly so editor content finishes mounting after a tab or file switch.
    // The jump is marked handled once its frame fires, so a cancelled frame (StrictMode replay) is rescheduled.
    const frame = window.requestAnimationFrame(() => {
      lastHandledJumpNonceRef.current = jumpTarget.nonce
      focusHeadingInEditor(jumpTarget)
    })
    return () => {
      window.cancelAnimationFrame(frame)
    }
  }, [filePath, focusHeadingInEditor, jumpTarget])

  const activeHeadingLabel = toolbarState.h1
    ? "H1"
    : toolbarState.h2
      ? "H2"
      : toolbarState.h3
        ? "H3"
        : toolbarState.h4
          ? "H4"
          : "Text"

  const activeListKind: "bullet" | "ordered" | "task" | null = toolbarState.bulletList
    ? "bullet"
    : toolbarState.orderedList
      ? "ordered"
      : toolbarState.taskList
        ? "task"
        : null

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {/* Draft View Layer Bar: Outline (Draft mode), Rich/Source, Wrap (Source), and Find */}
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border/80 bg-panel/40 px-3">
        <div className="flex min-w-0 items-center gap-1.5">
          {allowOutline ? (
            <Tooltip content={gutterOpen ? "Hide Section Outline" : "Show Section Outline"} side="bottom">
              <Button
                variant="ghost"
                size="xs"
                aria-label="Toggle section outline"
                aria-pressed={gutterOpen}
                onClick={() => setGutterOpen(open => !open)}
                className={cn("h-6 gap-1 px-1.5", gutterOpen && "bg-surface-hover text-foreground")}
              >
                <ListTree className="size-3.5" />
                {sectionGutter.length > 0 ? (
                  <span className="font-mono text-xs text-muted-foreground">{sectionGutter.length}</span>
                ) : null}
              </Button>
            </Tooltip>
          ) : null}

          {/* Rich / Source Segmented Toggle */}
          <div
            role="group"
            aria-label="Editor mode"
            className="flex items-center gap-0.5 rounded-md border border-border bg-panel p-0.5"
          >
            <button
              type="button"
              onClick={() => handleModeSwitch("rich")}
              aria-pressed={mode === "rich"}
              className={cn(
                "inline-flex items-center gap-1 rounded-sm px-2 py-0.5 text-xs font-medium transition-colors",
                mode === "rich" ? "bg-surface text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
              )}
            >
              <PenLine className="size-3" />
              <span>Rich</span>
            </button>
            <button
              type="button"
              onClick={() => handleModeSwitch("source")}
              aria-pressed={mode === "source"}
              className={cn(
                "inline-flex items-center gap-1 rounded-sm px-2 py-0.5 text-xs font-medium transition-colors",
                mode === "source"
                  ? "bg-surface text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              <Code2 className="size-3" />
              <span>Source</span>
            </button>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {mode === "source" && sourceSelection.length > 0 && onTargetSelection ? (
            <Tooltip content="Send selected text to chat (⇧⌘L)" side="bottom">
              <Button
                variant="accent"
                size="xs"
                onMouseDown={event => event.preventDefault()}
                onClick={handleAskAiAboutSourceSelection}
                className="h-6 px-2"
              >
                <Sparkles className="size-3" />
                <span>Ask AI</span>
              </Button>
            </Tooltip>
          ) : null}

          {mode === "source" ? (
            <Tooltip content={sourceWordWrap ? "Disable Word Wrap" : "Enable Word Wrap"} side="bottom">
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Toggle word wrap"
                aria-pressed={sourceWordWrap}
                onClick={handleToggleSourceWordWrap}
                className={cn(sourceWordWrap && "bg-surface-hover text-foreground")}
              >
                <WrapText className="size-3.5" />
              </Button>
            </Tooltip>
          ) : null}

          <Tooltip content="Find & Replace (⌘F)" side="bottom">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Find and replace"
              aria-pressed={findOpen}
              onClick={() => (findOpen ? closeFindBar() : openFindBar(false))}
              className={cn(findOpen && "bg-surface-hover text-foreground")}
            >
              <Search className="size-3.5" />
            </Button>
          </Tooltip>
        </div>
      </div>

      {/* Inline Find & Replace Strip (works in both Rich and Source views) */}
      {findOpen ? (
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
              onClick={() => setReplaceOpen(open => !open)}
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
                onChange={event => {
                  setFindQuery(event.target.value)
                  setFindActiveIndex(0)
                }}
                onKeyDown={event => {
                  if (event.key === "Escape") {
                    event.preventDefault()
                    closeFindBar()
                    return
                  }
                  if (event.key === "Enter") {
                    event.preventDefault()
                    stepFindMatch(event.shiftKey ? -1 : 1)
                  }
                }}
                placeholder="Find in file…"
                aria-label="Find in file"
                className="h-5 min-w-0 flex-1 bg-transparent text-sm text-foreground placeholder:text-foreground-subtle/50 outline-none"
              />
              <button
                type="button"
                aria-label="Match case"
                aria-pressed={findCaseSensitive}
                onClick={() => {
                  setFindCaseSensitive(current => !current)
                  setFindActiveIndex(0)
                }}
                className={cn(
                  "rounded px-1 py-0.5 font-mono text-xs font-semibold transition-colors",
                  findCaseSensitive
                    ? "border border-accent-warm/40 bg-accent-warm-soft text-accent-warm"
                    : "border border-transparent text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                )}
              >
                Aa
              </button>
            </div>

            <span className="min-w-16 text-right font-mono text-xs text-muted-foreground tabular-nums">
              {findQuery.length === 0
                ? ""
                : findMatchCount === 0
                  ? "No results"
                  : `${clampedFindIndex + 1} / ${findMatchCount}`}
            </span>

            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Previous match"
              disabled={findMatchCount === 0}
              onClick={() => stepFindMatch(-1)}
              className="size-6"
            >
              <ArrowUp className="size-3.5" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Next match"
              disabled={findMatchCount === 0}
              onClick={() => stepFindMatch(1)}
              className="size-6"
            >
              <ArrowDown className="size-3.5" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Close find bar"
              onClick={closeFindBar}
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
                onChange={event => setReplaceQuery(event.target.value)}
                onKeyDown={event => {
                  if (event.key === "Escape") {
                    event.preventDefault()
                    closeFindBar()
                    return
                  }
                  if (event.key === "Enter") {
                    event.preventDefault()
                    handleReplaceCurrent()
                  }
                }}
                placeholder="Replace with…"
                aria-label="Replace text"
                className="h-6 min-w-44 flex-1 rounded border border-border bg-background px-2 text-sm text-foreground placeholder:text-foreground-subtle/50 outline-none focus:border-accent-warm/70"
              />
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={findMatchCount === 0}
                onClick={handleReplaceCurrent}
              >
                <Replace className="size-3" />
                <span>Replace</span>
              </Button>
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={findMatchCount === 0}
                onClick={handleReplaceAll}
              >
                <ReplaceAll className="size-3" />
                <span>Replace all</span>
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Inline Link Input Strip */}
      {mode === "rich" && linkBarOpen ? (
        <form
          onSubmit={handleApplyLink}
          className="flex shrink-0 flex-col gap-1 border-b border-border bg-surface/90 px-3 py-1.5"
        >
          <div className="flex items-center gap-2">
            <Link2 className="size-3.5 shrink-0 text-muted-foreground" />
            <input
              ref={linkInputRef}
              type="text"
              value={linkUrlInput}
              onChange={event => {
                setLinkUrlInput(event.target.value)
                if (linkError) {
                  setLinkError(null)
                }
              }}
              onKeyDown={event => {
                if (event.key === "Escape") {
                  setLinkError(null)
                  setLinkBarOpen(false)
                  editor.commands.focus()
                }
              }}
              placeholder="https://example.com"
              aria-label="Link URL"
              aria-invalid={Boolean(linkError)}
              className={cn(
                "h-6 min-w-0 flex-1 rounded border bg-background px-2 font-mono text-sm text-foreground placeholder:text-foreground-subtle/50 outline-none focus:border-ring",
                linkError ? "border-destructive" : "border-border"
              )}
            />
            <Button type="submit" variant="default" size="xs">
              Apply
            </Button>
            {toolbarState.link ? (
              <Button type="button" variant="ghost" size="xs" onClick={handleRemoveLink}>
                <Unlink className="size-3" />
                <span>Unlink</span>
              </Button>
            ) : null}
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Close link editor"
              onClick={() => {
                setLinkError(null)
                setLinkBarOpen(false)
              }}
            >
              <X className="size-3" />
            </Button>
          </div>
          {linkError ? (
            <p role="alert" className="pl-5 text-xs text-destructive">
              {linkError}
            </p>
          ) : null}
        </form>
      ) : null}

      {/* Inline Image Input Strip */}
      {mode === "rich" && imageBarOpen ? (
        <form
          onSubmit={handleApplyImage}
          className="flex shrink-0 flex-col gap-1 border-b border-border bg-surface/90 px-3 py-1.5"
        >
          <div className="flex flex-wrap items-center gap-2">
            <ImageIcon className="size-3.5 shrink-0 text-muted-foreground" />
            <input
              ref={imageInputRef}
              type="text"
              value={imageUrlInput}
              onChange={event => {
                setImageUrlInput(event.target.value)
                if (imageError) {
                  setImageError(null)
                }
              }}
              onKeyDown={event => {
                if (event.key === "Escape") {
                  setImageError(null)
                  setImageBarOpen(false)
                  editor.commands.focus()
                }
              }}
              placeholder="./images/diagram.png"
              aria-label="Image URL"
              aria-invalid={Boolean(imageError)}
              className={cn(
                "h-6 min-w-44 flex-1 rounded border bg-background px-2 font-mono text-sm text-foreground placeholder:text-foreground-subtle/50 outline-none focus:border-ring",
                imageError ? "border-destructive" : "border-border"
              )}
            />
            <input
              type="text"
              value={imageAltInput}
              onChange={event => setImageAltInput(event.target.value)}
              onKeyDown={event => {
                if (event.key === "Escape") {
                  setImageError(null)
                  setImageBarOpen(false)
                  editor.commands.focus()
                }
              }}
              placeholder="Alt text (optional)"
              aria-label="Image alt text"
              className="h-6 w-40 rounded border border-border bg-background px-2 text-sm text-foreground placeholder:text-foreground-subtle/50 outline-none focus:border-ring"
            />
            <Button type="submit" variant="default" size="xs">
              Insert
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Close image editor"
              onClick={() => {
                setImageError(null)
                setImageBarOpen(false)
              }}
            >
              <X className="size-3" />
            </Button>
          </div>
          {imageError ? (
            <p role="alert" className="pl-5 text-xs text-destructive">
              {imageError}
            </p>
          ) : null}
        </form>
      ) : null}

      {/* Contextual Table Controls Bar (visible only while editing inside a table) */}
      {mode === "rich" && toolbarState.table && !linkBarOpen && !imageBarOpen ? (
        <div
          role="toolbar"
          aria-label="Table controls"
          className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border/60 bg-panel/30 px-3 py-1 text-xs"
        >
          <span className="mr-1 font-mono text-xs text-foreground-subtle/70">Table</span>
          <Button type="button" variant="ghost" size="xs" onClick={() => editor.chain().focus().addRowAfter().run()}>
            Add row
          </Button>
          <Button type="button" variant="ghost" size="xs" onClick={() => editor.chain().focus().addColumnAfter().run()}>
            Add column
          </Button>
          <Button type="button" variant="ghost" size="xs" onClick={() => editor.chain().focus().deleteRow().run()}>
            Remove row
          </Button>
          <Button type="button" variant="ghost" size="xs" onClick={() => editor.chain().focus().deleteColumn().run()}>
            Remove column
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => editor.chain().focus().deleteTable().run()}
            className="text-destructive hover:text-destructive"
          >
            Delete table
          </Button>
        </div>
      ) : null}

      {/* Explicit Confirmation Bar Before Switching Lossy Markdown Into Rich View */}
      {mode === "source" && pendingRichSwitchReasons !== null ? (
        <div
          role="alert"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-status-warn/40 bg-accent-warm-soft px-4 py-2 text-sm text-foreground"
        >
          <div className="flex min-w-0 items-center gap-2">
            <AlertTriangle className="size-4 shrink-0 text-status-warn" />
            <span className="leading-snug">
              Rich view can&apos;t preserve {formatUnsupportedConstructList(pendingRichSwitchReasons)} yet. Switching
              may alter or drop those elements when you edit.
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button variant="secondary" size="xs" onClick={handleCancelRichSwitch}>
              Stay in Source
            </Button>
            <Button variant="outline" size="xs" onClick={handleConfirmRichSwitch}>
              Switch to Rich anyway
            </Button>
          </div>
        </div>
      ) : null}

      {/* Quiet Source-Mode Compatibility Hint */}
      {mode === "source" && sourceGuardReasons.length > 0 && pendingRichSwitchReasons === null ? (
        <div
          role="status"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-panel/30 px-4 py-1.5 text-xs text-foreground-subtle/75"
        >
          <span className="leading-snug">
            Opened in Source mode — this file uses Markdown ({formatUnsupportedConstructList(sourceGuardReasons)}) that
            Rich view can&apos;t preserve yet.
          </span>
        </div>
      ) : null}

      {/* Non-Destructive External Edit Conflict Banner */}
      {conflictFile ? (
        <div
          role="alert"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-status-warn/40 bg-accent-warm-soft px-4 py-2 text-sm text-foreground"
        >
          <div className="flex min-w-0 items-center gap-2">
            <AlertTriangle className="size-4 shrink-0 text-status-warn" />
            <span className="leading-snug">
              <strong className="font-medium">File changed on disk:</strong>{" "}
              <code className="rounded bg-background/70 px-1 py-0.5 font-mono text-xs">{filePath}</code>. Autosave is
              paused.
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button variant="secondary" size="xs" onClick={handleReloadFromDisk}>
              <RefreshCw className="size-3" />
              <span>Reload from disk</span>
            </Button>
            <Button variant="accent" size="xs" disabled={isSaving} onClick={handleOverwriteDisk}>
              <Save className="size-3" />
              <span>Overwrite disk</span>
            </Button>
          </div>
        </div>
      ) : null}

      {/* Save Error Banner */}
      {saveError ? (
        <div
          role="alert"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-destructive/30 bg-destructive/10 px-4 py-1.5 text-sm text-destructive"
        >
          <span className="truncate">{saveError}</span>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button variant="outline" size="xs" onClick={() => void performSave()}>
              Retry
            </Button>
            <button
              type="button"
              aria-label="Dismiss save error"
              onClick={() => session.clearSaveError()}
              className="rounded p-0.5 hover:bg-destructive/15"
            >
              <X className="size-3" />
            </button>
          </div>
        </div>
      ) : null}

      {/* Editor Surface + Collapsible Blueprint Section Gutter */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {allowOutline && gutterOpen ? (
          <aside
            aria-label="Draft section outline"
            className="hidden w-52 shrink-0 flex-col border-r border-border bg-panel/45 sm:flex"
          >
            <div className="flex h-8 shrink-0 items-center justify-between border-b border-border/70 px-2.5">
              <span className="font-mono text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                {showBlueprintStatuses ? "Sections" : "Outline"}
              </span>
              <span className="font-mono text-xs text-muted-foreground">{sectionGutter.length}</span>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1.5">
              {sectionGutter.length === 0 ? (
                <p className="px-2 py-4 text-xs leading-relaxed text-foreground-subtle/65">No headings yet.</p>
              ) : (
                <ul className="space-y-0.5">
                  {sectionGutter.map(item => {
                    const statusDot = GUTTER_STATUS_DOT[item.status]
                    const isLinked = item.startLine !== null
                    const isActive = activeGutterNodeId === item.nodeId

                    return (
                      <li key={item.nodeId} className="group flex items-center gap-0.5">
                        <button
                          type="button"
                          onClick={() => {
                            if (isLinked) {
                              focusHeadingInEditor({
                                nodeId: item.nodeId,
                                title: item.title,
                                sectionIndex: item.sectionIndex,
                                startLine: item.startLine,
                              })
                            } else {
                              onJumpToBlueprintNode?.(item.nodeId)
                            }
                          }}
                          style={{ paddingLeft: `${Math.min(item.depth, 3) * 10 + 6}px` }}
                          title={
                            showBlueprintStatuses
                              ? isLinked
                                ? `${item.title} (${statusDot.label} · line ${item.startLine})`
                                : `${item.title} (${statusDot.label} · open in Blueprint)`
                              : `${item.title} (line ${item.startLine})`
                          }
                          className={cn(
                            "flex min-w-0 flex-1 items-center gap-1.5 rounded-sm py-1 pr-1.5 text-left text-xs transition-colors",
                            isActive
                              ? "bg-accent-warm-soft/80 font-medium text-foreground"
                              : "text-foreground/80 hover:bg-surface-hover/75 hover:text-foreground",
                            !isLinked && "italic text-muted-foreground"
                          )}
                        >
                          {showBlueprintStatuses ? (
                            <span
                              aria-label={statusDot.label}
                              className={cn("size-1.5 shrink-0 rounded-full", statusDot.dotClass)}
                            />
                          ) : null}
                          <span className="shrink-0 font-mono text-xs text-muted-foreground">
                            {formatSectionHeadingLabel(item.headingLevel)}
                          </span>
                          <span className="truncate">{item.title || "Untitled"}</span>
                        </button>

                        {onJumpToBlueprintNode ? (
                          <Tooltip content="Open card in Blueprint" side="right">
                            <button
                              type="button"
                              aria-label={`Open ${item.title} in Blueprint`}
                              onClick={() => onJumpToBlueprintNode(item.nodeId)}
                              className="shrink-0 rounded p-1 text-muted-foreground opacity-0 transition-opacity hover:bg-surface hover:text-accent-warm group-hover:opacity-100 focus-visible:opacity-100"
                            >
                              <GitBranch className="size-3" />
                            </button>
                          </Tooltip>
                        ) : null}
                      </li>
                    )
                  })}
                </ul>
              )}
            </div>
          </aside>
        ) : null}

        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {/* Editing Layer Bar: Compact Single-Row WYSIWYG Controls (Rich Mode Only, inside editor column) */}
          {mode === "rich" ? (
            <div
              role="toolbar"
              aria-label="Rich text formatting"
              className="flex h-8 shrink-0 items-center gap-0.5 overflow-x-auto border-b border-border/60 bg-background px-3"
            >
              <Menu>
                <Tooltip content="Text style & headings" side="bottom">
                  <MenuTrigger
                    aria-label="Heading level"
                    className={cn(
                      "inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 font-mono text-xs font-medium transition-colors outline-none hover:bg-surface-hover hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring",
                      activeHeadingLabel !== "Text" ? "bg-surface-hover text-foreground" : "text-muted-foreground"
                    )}
                  >
                    <span>{activeHeadingLabel}</span>
                    <ChevronDown className="size-3 opacity-70" />
                  </MenuTrigger>
                </Tooltip>

                <MenuContent align="start" className="w-40">
                  <MenuItem onClick={() => editor.chain().focus().setParagraph().run()}>
                    <span className="flex items-center gap-2">
                      <Type className="size-3.5 text-muted-foreground" />
                      <span>Normal text</span>
                    </span>
                    {activeHeadingLabel === "Text" ? <Check className="size-3 text-accent-warm" /> : null}
                  </MenuItem>
                  <MenuItem onClick={() => editor.chain().focus().toggleHeading({ level: 1 }).run()}>
                    <span className="flex items-center gap-2">
                      <Heading1 className="size-3.5 text-muted-foreground" />
                      <span>Heading 1</span>
                    </span>
                    {toolbarState.h1 ? <Check className="size-3 text-accent-warm" /> : null}
                  </MenuItem>
                  <MenuItem onClick={() => editor.chain().focus().toggleHeading({ level: 2 }).run()}>
                    <span className="flex items-center gap-2">
                      <Heading2 className="size-3.5 text-muted-foreground" />
                      <span>Heading 2</span>
                    </span>
                    {toolbarState.h2 ? <Check className="size-3 text-accent-warm" /> : null}
                  </MenuItem>
                  <MenuItem onClick={() => editor.chain().focus().toggleHeading({ level: 3 }).run()}>
                    <span className="flex items-center gap-2">
                      <Heading3 className="size-3.5 text-muted-foreground" />
                      <span>Heading 3</span>
                    </span>
                    {toolbarState.h3 ? <Check className="size-3 text-accent-warm" /> : null}
                  </MenuItem>
                  <MenuItem onClick={() => editor.chain().focus().toggleHeading({ level: 4 }).run()}>
                    <span className="flex items-center gap-2">
                      <Heading4 className="size-3.5 text-muted-foreground" />
                      <span>Heading 4</span>
                    </span>
                    {toolbarState.h4 ? <Check className="size-3 text-accent-warm" /> : null}
                  </MenuItem>
                </MenuContent>
              </Menu>

              <div className="mx-1 h-3.5 w-px shrink-0 bg-border/70" />

              <Tooltip content="Bold (⌘B)" side="bottom">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Bold"
                  aria-pressed={toolbarState.bold}
                  onClick={() => editor.chain().focus().toggleBold().run()}
                  className={cn(toolbarState.bold && "bg-surface-hover text-foreground")}
                >
                  <Bold className="size-3.5" />
                </Button>
              </Tooltip>

              <Tooltip content="Italic (⌘I)" side="bottom">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Italic"
                  aria-pressed={toolbarState.italic}
                  onClick={() => editor.chain().focus().toggleItalic().run()}
                  className={cn(toolbarState.italic && "bg-surface-hover text-foreground")}
                >
                  <Italic className="size-3.5" />
                </Button>
              </Tooltip>

              <Tooltip content="Inline Code (⌘E)" side="bottom">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Inline code"
                  aria-pressed={toolbarState.code}
                  onClick={() => editor.chain().focus().toggleCode().run()}
                  className={cn(toolbarState.code && "bg-surface-hover text-foreground")}
                >
                  <Code className="size-3.5" />
                </Button>
              </Tooltip>

              <Tooltip content="Insert / Edit Link" side="bottom">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Insert or edit link"
                  aria-pressed={toolbarState.link || linkBarOpen}
                  onClick={handleOpenLinkBar}
                  className={cn((toolbarState.link || linkBarOpen) && "bg-surface-hover text-foreground")}
                >
                  <Link2 className="size-3.5" />
                </Button>
              </Tooltip>

              <Tooltip content="Insert Image" side="bottom">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Insert image"
                  aria-pressed={imageBarOpen}
                  onClick={handleOpenImageBar}
                  className={cn(imageBarOpen && "bg-surface-hover text-foreground")}
                >
                  <ImageIcon className="size-3.5" />
                </Button>
              </Tooltip>

              <div className="mx-1 h-3.5 w-px shrink-0 bg-border/70" />

              <Menu>
                <Tooltip content="Lists" side="bottom">
                  <MenuTrigger
                    aria-label="List style"
                    className={cn(
                      "inline-flex h-6 shrink-0 items-center gap-0.5 rounded-md px-1.5 transition-colors outline-none hover:bg-surface-hover hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring",
                      activeListKind !== null ? "bg-surface-hover text-foreground" : "text-muted-foreground"
                    )}
                  >
                    {activeListKind === "ordered" ? (
                      <ListOrdered className="size-3.5" />
                    ) : activeListKind === "task" ? (
                      <ListTodo className="size-3.5" />
                    ) : (
                      <List className="size-3.5" />
                    )}
                    <ChevronDown className="size-3 opacity-70" />
                  </MenuTrigger>
                </Tooltip>

                <MenuContent align="start" className="w-40">
                  <MenuItem onClick={() => editor.chain().focus().toggleBulletList().run()}>
                    <span className="flex items-center gap-2">
                      <List className="size-3.5 text-muted-foreground" />
                      <span>Bullet list</span>
                    </span>
                    {toolbarState.bulletList ? <Check className="size-3 text-accent-warm" /> : null}
                  </MenuItem>
                  <MenuItem onClick={() => editor.chain().focus().toggleOrderedList().run()}>
                    <span className="flex items-center gap-2">
                      <ListOrdered className="size-3.5 text-muted-foreground" />
                      <span>Numbered list</span>
                    </span>
                    {toolbarState.orderedList ? <Check className="size-3 text-accent-warm" /> : null}
                  </MenuItem>
                  <MenuItem onClick={() => editor.chain().focus().toggleTaskList().run()}>
                    <span className="flex items-center gap-2">
                      <ListTodo className="size-3.5 text-muted-foreground" />
                      <span>Task list</span>
                    </span>
                    {toolbarState.taskList ? <Check className="size-3 text-accent-warm" /> : null}
                  </MenuItem>
                </MenuContent>
              </Menu>

              <Tooltip content="Blockquote" side="bottom">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Blockquote"
                  aria-pressed={toolbarState.blockquote}
                  onClick={() => editor.chain().focus().toggleBlockquote().run()}
                  className={cn(toolbarState.blockquote && "bg-surface-hover text-foreground")}
                >
                  <Quote className="size-3.5" />
                </Button>
              </Tooltip>

              <Tooltip content="Code Block" side="bottom">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Code block"
                  aria-pressed={toolbarState.codeBlock}
                  onClick={() => editor.chain().focus().toggleCodeBlock().run()}
                  className={cn(toolbarState.codeBlock && "bg-surface-hover text-foreground")}
                >
                  <FileCode2 className="size-3.5" />
                </Button>
              </Tooltip>

              <Tooltip content="Insert Table" side="bottom">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Insert table"
                  aria-pressed={toolbarState.table}
                  onClick={() => editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()}
                  className={cn(toolbarState.table && "bg-surface-hover text-foreground")}
                >
                  <Table2 className="size-3.5" />
                </Button>
              </Tooltip>

              <Tooltip content="Horizontal Rule" side="bottom">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Horizontal rule"
                  onClick={() => editor.chain().focus().setHorizontalRule().run()}
                >
                  <Minus className="size-3.5" />
                </Button>
              </Tooltip>

              <div className="mx-1 h-3.5 w-px shrink-0 bg-border/70" />

              <Tooltip content="Undo (⌘Z)" side="bottom">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Undo"
                  disabled={!toolbarState.canUndo}
                  onClick={() => editor.chain().focus().undo().run()}
                >
                  <Undo2 className="size-3.5" />
                </Button>
              </Tooltip>

              <Tooltip content="Redo (⇧⌘Z)" side="bottom">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Redo"
                  disabled={!toolbarState.canRedo}
                  onClick={() => editor.chain().focus().redo().run()}
                >
                  <Redo2 className="size-3.5" />
                </Button>
              </Tooltip>
            </div>
          ) : null}

          <div className={cn("min-h-0 flex-1", mode === "source" ? "overflow-hidden" : "overflow-y-auto")}>
            {mode === "source" ? (
              <div className="relative flex h-full min-h-0 w-full flex-col">
                <div className="flex min-h-0 flex-1 overflow-hidden bg-surface/40">
                  {/* Line-number gutter: while wrapping, each logical line gets its own block so measured heights can stretch it. */}
                  {showSourceLineNumbers ? (
                    <div
                      ref={sourceLineNumbersRef}
                      aria-hidden="true"
                      className="w-11 shrink-0 select-none overflow-hidden border-r border-border/70 bg-panel/60 py-3 text-right loreloom-content-mono leading-relaxed text-muted-foreground/70"
                    >
                      {sourceLineNumberRows}
                    </div>
                  ) : null}
                  <textarea
                    ref={sourceTextareaRef}
                    value={draftContent}
                    onChange={event => handleSourceChange(event.target.value)}
                    onScroll={event => {
                      if (sourceLineNumbersRef.current) {
                        sourceLineNumbersRef.current.scrollTop = event.currentTarget.scrollTop
                      }
                    }}
                    onSelect={syncSourceSelection}
                    onMouseUp={syncSourceSelection}
                    onKeyUp={syncSourceSelection}
                    wrap={sourceWordWrap ? "soft" : "off"}
                    spellCheck={false}
                    autoCapitalize="off"
                    autoCorrect="off"
                    aria-label={`Markdown source for ${filePath}`}
                    placeholder="Start writing..."
                    className={cn(
                      "h-full w-full flex-1 resize-none bg-transparent px-4 py-3 loreloom-content-mono leading-relaxed text-foreground placeholder:text-foreground-subtle/50 outline-none",
                      sourceWordWrap
                        ? "whitespace-pre-wrap break-words overflow-x-hidden"
                        : "whitespace-pre overflow-x-auto"
                    )}
                  />
                </div>

                {/* Hidden measurement mirror: sized to the textarea's scrollport, it lays out lines whose wrapped height
                  is not known yet. The sentinel tracks the editor font's metrics for the ResizeObserver above. */}
                {hasWrappedSourceGutter ? (
                  <div
                    ref={sourceWrapMirrorRef}
                    aria-hidden="true"
                    className="pointer-events-none invisible absolute top-0 left-0 -z-10 box-border overflow-hidden whitespace-pre-wrap break-words px-4 py-3 loreloom-content-mono leading-relaxed select-none"
                  >
                    <div ref={sourceWrapSentinelRef} className="w-max">
                      MM MM MM MM MM MM MM MM
                    </div>
                    <div ref={sourceWrapProbeRef} />
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="loreloom-editor mx-auto w-full px-6 py-6 sm:px-9 sm:py-8">
                {richFrontMatter !== null ? (
                  <div
                    role="region"
                    aria-label="Preserved YAML front matter"
                    className="mb-5 rounded-md border border-border/60 bg-panel/35 text-xs text-foreground-subtle/75"
                  >
                    <div className="flex items-center justify-between gap-2 px-2.5 py-1.5">
                      <button
                        type="button"
                        aria-expanded={frontMatterExpanded}
                        onClick={() => setFrontMatterExpanded(expanded => !expanded)}
                        className="inline-flex items-center gap-1.5 text-left text-foreground-subtle/75 transition-colors hover:text-foreground-muted"
                      >
                        {frontMatterExpanded ? (
                          <ChevronDown className="size-3 shrink-0" />
                        ) : (
                          <ChevronRight className="size-3 shrink-0" />
                        )}
                        <span>Front matter preserved</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleModeSwitch("source")}
                        className="text-xs text-foreground-subtle/75 underline decoration-border-strong underline-offset-2 transition-colors hover:text-foreground-muted"
                      >
                        Edit in Source
                      </button>
                    </div>
                    {frontMatterExpanded ? (
                      <pre className="overflow-x-auto border-t border-border/50 px-3 py-2 loreloom-content-mono leading-relaxed text-foreground-subtle/80">
                        {richFrontMatter.trimEnd()}
                      </pre>
                    ) : null}
                  </div>
                ) : null}
                {onTargetSelection ? (
                  <BubbleMenu
                    editor={editor}
                    options={{ placement: "top", offset: 8 }}
                    shouldShow={({ editor: currentEditor, state, from, to }) => {
                      if (!currentEditor.isEditable || state.selection.empty || from >= to) {
                        return false
                      }
                      return state.doc.textBetween(from, to, " ").trim().length > 0
                    }}
                  >
                    <div
                      role="toolbar"
                      aria-label="Selection actions"
                      className="flex items-center gap-1 rounded-md border border-border-strong bg-panel/95 px-1.5 py-1 shadow-lg backdrop-blur-xs"
                    >
                      <button
                        type="button"
                        onMouseDown={event => event.preventDefault()}
                        onClick={handleAskAiAboutRichSelection}
                        className="inline-flex items-center gap-1.5 rounded-sm bg-accent-warm-soft px-2 py-1 text-xs font-medium text-accent-warm transition-colors hover:bg-accent-warm/25"
                      >
                        <Sparkles className="size-3" />
                        <span>Ask AI</span>
                      </button>
                      <div className="mx-0.5 h-4 w-px bg-border" />
                      <button
                        type="button"
                        aria-label="Bold selection"
                        onMouseDown={event => event.preventDefault()}
                        onClick={() => editor.chain().focus().toggleBold().run()}
                        className={cn(
                          "rounded p-1 text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground",
                          toolbarState.bold && "bg-surface-hover text-foreground"
                        )}
                      >
                        <Bold className="size-3" />
                      </button>
                      <button
                        type="button"
                        aria-label="Italic selection"
                        onMouseDown={event => event.preventDefault()}
                        onClick={() => editor.chain().focus().toggleItalic().run()}
                        className={cn(
                          "rounded p-1 text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground",
                          toolbarState.italic && "bg-surface-hover text-foreground"
                        )}
                      >
                        <Italic className="size-3" />
                      </button>
                      <button
                        type="button"
                        aria-label="Inline code selection"
                        onMouseDown={event => event.preventDefault()}
                        onClick={() => editor.chain().focus().toggleCode().run()}
                        className={cn(
                          "rounded p-1 text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground",
                          toolbarState.code && "bg-surface-hover text-foreground"
                        )}
                      >
                        <Code className="size-3" />
                      </button>
                    </div>
                  </BubbleMenu>
                ) : null}
                <EditorContent editor={editor} />
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
