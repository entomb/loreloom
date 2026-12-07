import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import type { FormEvent, MouseEvent } from "react"
import {
  AlertTriangle,
  Bold,
  ChevronDown,
  ChevronRight,
  Code,
  Code2,
  Eye,
  GitBranch,
  Italic,
  ListTree,
  PenLine,
  RefreshCw,
  Save,
  Search,
  Sparkles,
  WrapText,
  X,
} from "lucide-react"
import type { Ctx } from "@milkdown/kit/ctx"
import type { AutosaveDelayMs, SectionGutterItem } from "@shared/domain-types"
import { SafeMarkdown } from "@/components/chat/safe-markdown"
import { DraftFindBar } from "@/components/editor/draft-find-bar"
import { DraftRichInlineStrips, DraftRichToolbar } from "@/components/editor/draft-rich-toolbar"
import { DraftSectionOutline } from "@/components/editor/draft-section-outline"
import type { MilkdownRichEditorHandle, RichSelectionBubbleState } from "@/components/editor/milkdown-rich-editor"
import { MilkdownRichEditor } from "@/components/editor/milkdown-rich-editor"
import type {
  SourceCodeMirrorHandle,
  SourceHighlightRanges,
  SourceSelectionInfo,
} from "@/components/editor/source-codemirror-editor"
import { Button } from "@/components/ui/button"
import { Tooltip } from "@/components/ui/tooltip"
import type { ArticleDocumentSession, DocumentKey, EditorMode } from "@/lib/article-document-session"
import { isSameDocumentKey } from "@/lib/article-document-session"
import type { DocMatchRange, FindHighlightInput } from "@/lib/find-highlight-extension"
import { findTextMatchesInString } from "@/lib/find-highlight-extension"
import type { UnsupportedMarkdownConstruct } from "@/lib/markdown/codec"
import { formatUnsupportedConstructList } from "@/lib/markdown/codec"
import { joinFrontMatter, splitFrontMatter } from "@/lib/markdown/front-matter"
import { sanitizeMarkdownImageUrl, sanitizeMarkdownLinkUrl } from "@/lib/markdown/sanitize"
import type { RichToolbarState } from "@/lib/milkdown/editor-commands"
import { EMPTY_RICH_TOOLBAR_STATE, milkdownCommands } from "@/lib/milkdown/editor-commands"
import type { SectionHighlightInput } from "@/lib/section-highlight-extension"
import {
  findPreviewSectionHeadingElement,
  resolveSectionNodeIdForSourceLine,
  syncPreviewSectionHighlights,
} from "@/lib/section-highlight-extension"
import { cn } from "@/lib/utils"

// Code-split CodeMirror Markdown grammar out of initial Rich-mode load.
const LazySourceCodeMirrorEditor = lazy(() => import("@/components/editor/source-codemirror-editor"))

const EMPTY_SOURCE_SELECTION: SourceSelectionInfo = { text: "", startLine: null }

interface PendingRichSwitchState {
  filePath: string
  reasons: UnsupportedMarkdownConstruct[]
}

const DEFAULT_AUTOSAVE_DEBOUNCE_MS: AutosaveDelayMs = 1200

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
  /** Soft-wraps long lines in Source mode; CodeMirror 6 keeps line numbers natively aligned to wrapped rows. */
  sourceWordWrap?: boolean
  /** Blueprint section focused in the Blueprint pane; gets a faint highlight and optional passive scroll into view. */
  highlightedNodeId?: string | null
  /** When false, updates the highlight without passively scrolling Draft (prevents Draft → Blueprint → Draft loops). */
  followHighlightedSection?: boolean
  /** Blueprint section targeted in AI chat; gets a deeper highlight that wins over `highlightedNodeId`. */
  chatTargetNodeId?: string | null
  /** Reports which linked Blueprint section the writer's cursor/click is currently inside across Rich/Source/Preview. */
  onActiveSectionChange?: (nodeId: string | null) => void
  onJumpToBlueprintNode?: (nodeId: string) => void
  onTargetSelection?: (selectionText: string) => void
  /** Persists a Word Wrap toggle; when omitted the button falls back to local component state. */
  onToggleSourceWordWrap?: () => void
}

/** Inclusive 1-based Source line span of a linked gutter item, or null when it has no lines in the Draft. */
function resolveSectionLineRange(item: SectionGutterItem | undefined): [number, number] | null {
  return item && item.startLine !== null && item.endLine !== null ? [item.startLine, item.endLine] : null
}

function formatSerializedMarkdown(markdown: string): string {
  if (markdown.length === 0) {
    return ""
  }
  return markdown.endsWith("\n") ? markdown : `${markdown}\n`
}

function normalizeBodyForRich(body: string): string {
  return body.includes("\r\n") ? body.replace(/\r\n/g, "\n") : body
}

function restoreBodyLineEndings(body: string, useCrlf: boolean): string {
  return useCrlf ? body.replace(/\r?\n/g, "\r\n") : body
}

/**
 * Milkdown (`CrepeBuilder`) + CodeMirror 6 + `<SafeMarkdown>` Markdown editor bound to
 * `ArticleDocumentSession`, with Rich / Source / Preview modes, lossless `preserveSource` editing,
 * debounced autosave, in-file Find & Replace, Blueprint section highlights, and conflict recovery.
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
  followHighlightedSection = true,
  chatTargetNodeId = null,
  onActiveSectionChange,
  onJumpToBlueprintNode,
  onTargetSelection,
  onToggleSourceWordWrap,
}: DraftEditorProps) {
  const doc = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot)
  const filePath = doc.key?.filePath ?? ""
  const sourceDocumentKey = doc.key ? `${doc.key.workspacePath}::${doc.key.filePath}` : filePath
  const mode = doc.editorMode
  const sourceGuardReasons = doc.lossyReasons
  const draftContent = doc.draftContent
  const isDirty = doc.isDirty
  const isSaving = doc.isSaving
  const saveError = doc.saveError
  const conflictFile = doc.conflictFile

  const [pendingRichSwitch, setPendingRichSwitch] = useState<PendingRichSwitchState | null>(null)
  const [toolbarState, setToolbarState] = useState<RichToolbarState>(EMPTY_RICH_TOOLBAR_STATE)
  const [selectionBubble, setSelectionBubble] = useState<RichSelectionBubbleState | null>(null)
  const [richFindMatches, setRichFindMatches] = useState<readonly DocMatchRange[]>([])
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
  const [sourceSelection, setSourceSelection] = useState<SourceSelectionInfo>(EMPTY_SOURCE_SELECTION)
  const [sourceReadyNonce, setSourceReadyNonce] = useState(0)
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
  const splitDraft = useMemo(() => splitFrontMatter(draftContent), [draftContent])
  const preservedFrontMatter = mode === "rich" || mode === "preview" ? splitDraft.frontMatter : null

  const prevDefaultGutterOpenRef = useRef(defaultGutterOpen)
  useEffect(() => {
    if (prevDefaultGutterOpenRef.current !== defaultGutterOpen) {
      prevDefaultGutterOpenRef.current = defaultGutterOpen
      setGutterOpen(defaultGutterOpen)
    }
  }, [defaultGutterOpen])

  const preservedFrontMatterRef = useRef<string | null>(splitDraft.frontMatter)
  const bodyUsesCrlfRef = useRef(splitDraft.body.includes("\r\n"))
  const modeRef = useRef<EditorMode>(mode)
  const draftContentRef = useRef(draftContent)
  const sessionRef = useRef(session)
  const lastDocKeyRef = useRef<DocumentKey | null>(doc.key)
  const lastSyncedVersionRef = useRef(doc.externalSyncVersion)
  const autosaveTimerRef = useRef<number | null>(null)
  const linkInputRef = useRef<HTMLInputElement | null>(null)
  const imageInputRef = useRef<HTMLInputElement | null>(null)
  const findInputRef = useRef<HTMLInputElement | null>(null)
  const richEditorRef = useRef<MilkdownRichEditorHandle | null>(null)
  const sourceEditorRef = useRef<SourceCodeMirrorHandle | null>(null)
  const previewContainerRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    modeRef.current = mode
    draftContentRef.current = draftContent
    sessionRef.current = session
  }, [draftContent, mode, session])

  const clearAutosaveTimer = useCallback(() => {
    if (autosaveTimerRef.current !== null) {
      window.clearTimeout(autosaveTimerRef.current)
      autosaveTimerRef.current = null
    }
  }, [])

  const syncRichEditorMarkdown = useCallback((markdown: string) => {
    const { frontMatter, body } = splitFrontMatter(markdown)
    preservedFrontMatterRef.current = frontMatter
    bodyUsesCrlfRef.current = body.includes("\r\n")
    richEditorRef.current?.setBodyMarkdown(normalizeBodyForRich(body))
  }, [])

  // Synchronize Milkdown Rich editor only when session applies a file open, external reload, discard, or authoritative replace.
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
      setSourceSelection(EMPTY_SOURCE_SELECTION)
      setSelectionBubble(null)
    }

    if (doc.editorMode === "rich") {
      syncRichEditorMarkdown(doc.draftContent)
    } else {
      const split = splitFrontMatter(doc.draftContent)
      preservedFrontMatterRef.current = split.frontMatter
      bodyUsesCrlfRef.current = split.body.includes("\r\n")
    }
  }, [clearAutosaveTimer, doc.draftContent, doc.editorMode, doc.externalSyncVersion, doc.key, syncRichEditorMarkdown])

  const handleRichBodyMarkdownChange = useCallback((nextBodyMarkdown: string) => {
    if (modeRef.current !== "rich") {
      return
    }
    const formatted = formatSerializedMarkdown(nextBodyMarkdown)
    const restored = restoreBodyLineEndings(formatted, bodyUsesCrlfRef.current)
    const serialized = joinFrontMatter(preservedFrontMatterRef.current, restored)
    draftContentRef.current = serialized
    sessionRef.current.applyLocalEdit(serialized)
  }, [])

  const runRichCommand = useCallback((fn: (ctx: Ctx) => void): void => {
    richEditorRef.current?.runAction(fn)
  }, [])

  const sectionHighlightInput = useMemo<SectionHighlightInput>(
    () => ({ focusedNodeId: highlightedNodeId, chatTargetNodeId, sectionGutter }),
    [chatTargetNodeId, highlightedNodeId, sectionGutter]
  )

  const sourceSectionHighlights = useMemo<SourceHighlightRanges>(() => {
    if (mode !== "source") {
      return { focusRange: null, targetRange: null }
    }
    return {
      focusRange: resolveSectionLineRange(sectionGutter.find(item => item.nodeId === highlightedNodeId)),
      targetRange: resolveSectionLineRange(sectionGutter.find(item => item.nodeId === chatTargetNodeId)),
    }
  }, [chatTargetNodeId, highlightedNodeId, mode, sectionGutter])

  // Normalize CRLF to LF before computing match offsets so ranges match CodeMirror 6 `state.doc` 1:1.
  const sourceFindMatches = useMemo(
    () =>
      findOpen && mode === "source"
        ? findTextMatchesInString(normalizeBodyForRich(draftContent), findQuery, findCaseSensitive)
        : [],
    [draftContent, findCaseSensitive, findOpen, findQuery, mode]
  )

  const findMatchCount = mode === "rich" ? richFindMatches.length : mode === "source" ? sourceFindMatches.length : 0
  const clampedFindIndex =
    findMatchCount > 0 ? ((findActiveIndex % findMatchCount) + findMatchCount) % findMatchCount : 0

  const richFindHighlightInput = useMemo<FindHighlightInput>(
    () =>
      findOpen && mode === "rich" && findQuery.length > 0
        ? { query: findQuery, caseSensitive: findCaseSensitive, activeIndex: clampedFindIndex }
        : { query: "", caseSensitive: false, activeIndex: 0 },
    [clampedFindIndex, findCaseSensitive, findOpen, findQuery, mode]
  )

  const sourceFindHighlight = useMemo(
    () => ({
      matches: sourceFindMatches,
      activeIndex: clampedFindIndex,
    }),
    [clampedFindIndex, sourceFindMatches]
  )

  const revealFindMatchAtIndex = useCallback(
    (index: number): void => {
      if (mode === "rich") {
        if (richFindMatches.length === 0) {
          return
        }
        const safeIdx = ((index % richFindMatches.length) + richFindMatches.length) % richFindMatches.length
        const target = richFindMatches[safeIdx]
        if (target) {
          richEditorRef.current?.revealFindMatch(target)
        }
        return
      }
      if (mode === "source") {
        if (sourceFindMatches.length === 0) {
          return
        }
        const safeIdx = ((index % sourceFindMatches.length) + sourceFindMatches.length) % sourceFindMatches.length
        const target = sourceFindMatches[safeIdx]
        if (target) {
          sourceEditorRef.current?.revealRange(target.start, target.end)
        }
      }
    },
    [mode, richFindMatches, sourceFindMatches]
  )

  const openFindBar = useCallback(
    (withReplace: boolean): void => {
      if (mode === "preview") {
        return
      }
      const selected =
        mode === "source"
          ? (sourceEditorRef.current?.getSelectedText() ?? "")
          : (richEditorRef.current?.getSelectedPlainText() ?? "")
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
    [mode]
  )

  const closeFindBar = useCallback((): void => {
    setFindOpen(false)
    if (mode === "source") {
      sourceEditorRef.current?.focus()
    } else if (mode === "rich") {
      richEditorRef.current?.focus()
    }
  }, [mode])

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
    if (!findQuery || findMatchCount === 0 || mode === "preview") {
      return
    }
    if (mode === "rich") {
      const target = richFindMatches[clampedFindIndex]
      if (target) {
        richEditorRef.current?.replaceRange(target.from, target.to, replaceQuery)
      }
      return
    }
    const target = sourceFindMatches[clampedFindIndex]
    if (!target) {
      return
    }
    setPendingRichSwitch(null)
    sourceEditorRef.current?.replaceRange(target.start, target.end, replaceQuery)
  }, [clampedFindIndex, findMatchCount, findQuery, mode, replaceQuery, richFindMatches, sourceFindMatches])

  const handleReplaceAll = useCallback((): void => {
    if (!findQuery || findMatchCount === 0 || mode === "preview") {
      return
    }
    if (mode === "rich") {
      if (richFindMatches.length === 0) {
        return
      }
      richEditorRef.current?.replaceRanges(richFindMatches, replaceQuery)
      setFindActiveIndex(0)
      return
    }
    if (sourceFindMatches.length === 0) {
      return
    }
    setPendingRichSwitch(null)
    sourceEditorRef.current?.replaceRanges(sourceFindMatches, replaceQuery)
    setFindActiveIndex(0)
  }, [findMatchCount, findQuery, mode, replaceQuery, richFindMatches, sourceFindMatches])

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
      if (mode !== "preview" && key === "f" && !event.shiftKey) {
        if (document.querySelector('[role="dialog"]') !== null) {
          return
        }
        event.preventDefault()
        openFindBar(event.altKey)
        return
      }
      if (mode !== "preview" && key === "h" && !event.shiftKey && !event.altKey && !event.metaKey) {
        if (document.querySelector('[role="dialog"]') !== null) {
          return
        }
        event.preventDefault()
        openFindBar(true)
        return
      }
      if (key === "l" && event.shiftKey && onTargetSelection) {
        if (mode === "source") {
          const selected = (sourceEditorRef.current?.getSelectedText() ?? "").trim()
          if (selected.length > 0) {
            event.preventDefault()
            onTargetSelection(selected)
          }
          return
        }
        if (mode === "preview") {
          const selected = (window.getSelection()?.toString() ?? "").trim()
          if (selected.length > 0) {
            event.preventDefault()
            onTargetSelection(selected)
          }
          return
        }
        const excerpt = richEditorRef.current?.extractSelectionExcerpt(draftContentRef.current) ?? ""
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
  }, [mode, onTargetSelection, openFindBar, performSave])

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
    const split = splitFrontMatter(session.getSnapshot().draftContent)
    preservedFrontMatterRef.current = split.frontMatter
    bodyUsesCrlfRef.current = split.body.includes("\r\n")
    setPendingRichSwitch(null)
    setLinkBarOpen(false)
    setLinkError(null)
    setImageBarOpen(false)
    setImageError(null)
    setSourceSelection(EMPTY_SOURCE_SELECTION)
    setSelectionBubble(null)
    modeRef.current = "rich"
    return true
  }

  const handleModeSwitch = (nextMode: EditorMode): void => {
    if (nextMode === mode) {
      if (nextMode !== "rich") {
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
    setSourceSelection(EMPTY_SOURCE_SELECTION)
    setSelectionBubble(null)
    if (nextMode === "preview") {
      setFindOpen(false)
    }
    modeRef.current = nextMode
    session.setEditorMode(nextMode)
  }

  const handleToggleSourceWordWrap = (): void => {
    if (onToggleSourceWordWrap) {
      onToggleSourceWordWrap()
      return
    }
    setLocalSourceWordWrap({ prop: sourceWordWrapProp, value: !sourceWordWrap })
  }

  const handleAskAiAboutRichSelection = (): void => {
    if (!onTargetSelection) {
      return
    }
    const excerpt = richEditorRef.current?.extractSelectionExcerpt(draftContentRef.current) ?? ""
    if (excerpt.length > 0) {
      onTargetSelection(excerpt)
    }
  }

  const handleAskAiAboutSourceSelection = (): void => {
    if (!onTargetSelection || !sourceSelection.text) {
      return
    }
    onTargetSelection(sourceSelection.text)
  }

  const sourceSelectionNodeId = useMemo(
    () =>
      mode === "source" && sourceSelection.text.length > 0 && sourceSelection.startLine !== null
        ? resolveSectionNodeIdForSourceLine(sourceSelection.startLine, sectionGutter)
        : null,
    [mode, sectionGutter, sourceSelection.startLine, sourceSelection.text.length]
  )

  const handleSourceEditorReady = useCallback(() => {
    setSourceReadyNonce(nonce => nonce + 1)
  }, [])

  const handleSourceCursorLineChange = useCallback(
    (lineNumber: number): void => {
      if (!onActiveSectionChange) {
        return
      }
      onActiveSectionChange(resolveSectionNodeIdForSourceLine(lineNumber, sectionGutter))
    },
    [onActiveSectionChange, sectionGutter]
  )

  const handlePreviewClick = useCallback(
    (event: MouseEvent<HTMLElement>): void => {
      if (!onActiveSectionChange || !previewContainerRef.current) {
        return
      }
      const targetEl = event.target instanceof HTMLElement ? event.target : null
      const sectionEl = targetEl?.closest<HTMLElement>("[data-loreloom-section-node-id]") ?? null
      const nodeId =
        sectionEl && previewContainerRef.current.contains(sectionEl)
          ? (sectionEl.dataset.loreloomSectionNodeId ?? null)
          : null
      onActiveSectionChange(nodeId)
    },
    [onActiveSectionChange]
  )

  // Synchronize Preview mode section highlights and click-to-sync node attributes whenever content or targets change.
  useEffect(() => {
    if (mode !== "preview") {
      return
    }
    syncPreviewSectionHighlights(
      previewContainerRef.current,
      draftContent.length === 0
        ? { focusedNodeId: null, chatTargetNodeId: null, sectionGutter: [] }
        : sectionHighlightInput
    )
  }, [draftContent, mode, sectionHighlightInput])

  const handleSourceChange = useCallback(
    (nextContent: string): void => {
      draftContentRef.current = nextContent
      setPendingRichSwitch(null)
      session.applyLocalEdit(nextContent)
    },
    [session]
  )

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
    const existingHref = richEditorRef.current?.getActiveLinkHref() ?? ""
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
    richEditorRef.current?.runAction(ctx =>
      milkdownCommands.insertImage(ctx, { src: safeUrl, alt: imageAltInput.trim() })
    )
    setImageError(null)
    setImageBarOpen(false)
  }

  const handleApplyLink = (event: FormEvent): void => {
    event.preventDefault()
    const trimmed = linkUrlInput.trim()
    if (!trimmed) {
      richEditorRef.current?.runAction(milkdownCommands.removeLink)
      setLinkError(null)
      setLinkBarOpen(false)
      return
    }
    const sanitizedUrl = sanitizeMarkdownLinkUrl(trimmed)
    if (!sanitizedUrl) {
      setLinkError("Only http, https, mailto, relative paths (/), and # anchors are allowed.")
      return
    }
    richEditorRef.current?.runAction(ctx => milkdownCommands.applyLink(ctx, sanitizedUrl))
    setLinkError(null)
    setLinkBarOpen(false)
  }

  const handleRemoveLink = (): void => {
    richEditorRef.current?.runAction(milkdownCommands.removeLink)
    setLinkError(null)
    setLinkBarOpen(false)
  }

  const focusHeadingInEditor = useCallback(
    (target: Omit<DraftJumpTarget, "nonce">): void => {
      if (target.nodeId) {
        setActiveGutterNodeId(target.nodeId)
      }
      if (mode === "source") {
        if (target.startLine === null) {
          return
        }
        sourceEditorRef.current?.focusLine(target.startLine, {
          ...(target.column !== undefined ? { column: target.column } : {}),
          ...(target.matchLength !== undefined ? { matchLength: target.matchLength } : {}),
        })
        return
      }
      if (mode === "preview") {
        findPreviewSectionHeadingElement(previewContainerRef.current, target)?.scrollIntoView({
          behavior: "smooth",
          block: "center",
        })
        return
      }
      if (target.searchText) {
        richEditorRef.current?.focusSearchText(target.searchText, target.title)
        return
      }
      richEditorRef.current?.focusHeading(target)
    },
    [mode]
  )

  // Scrolls the Draft to a Blueprint section without moving selection or focus, so Blueprint inputs keep typing.
  const scrollSectionIntoViewPassive = (nodeId: string): void => {
    const gutterItem = sectionGutter.find(item => item.nodeId === nodeId)
    if (!gutterItem || gutterItem.startLine === null) {
      return
    }
    setActiveGutterNodeId(nodeId)
    if (mode === "source") {
      sourceEditorRef.current?.scrollLineIntoViewPassive(gutterItem.startLine)
      return
    }
    if (mode === "preview") {
      findPreviewSectionHeadingElement(previewContainerRef.current, gutterItem)?.scrollIntoView({
        behavior: "smooth",
        block: "nearest",
      })
      return
    }
    richEditorRef.current?.scrollHeadingIntoViewPassive(gutterItem)
  }
  const scrollSectionIntoViewPassiveRef = useRef(scrollSectionIntoViewPassive)
  useEffect(() => {
    scrollSectionIntoViewPassiveRef.current = scrollSectionIntoViewPassive
  })

  // Follow the focused Blueprint section only when focus originated from Blueprint (prevents cursor bounce loops).
  const sectionFollowRequest = useMemo(
    () =>
      highlightedNodeId === null || !followHighlightedSection
        ? null
        : { nodeId: highlightedNodeId, mode, sourceReadyNonce },
    [followHighlightedSection, highlightedNodeId, mode, sourceReadyNonce]
  )
  useEffect(() => {
    if (!sectionFollowRequest) {
      return
    }
    const frame = window.requestAnimationFrame(() => {
      scrollSectionIntoViewPassiveRef.current(sectionFollowRequest.nodeId)
    })
    return () => {
      window.cancelAnimationFrame(frame)
    }
  }, [sectionFollowRequest])

  const lastHandledJumpNonceRef = useRef<number>(0)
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
    if (mode === "source" && !sourceEditorRef.current) {
      return
    }
    // Defer slightly so editor content finishes mounting after a tab or file switch.
    const frame = window.requestAnimationFrame(() => {
      lastHandledJumpNonceRef.current = jumpTarget.nonce
      focusHeadingInEditor(jumpTarget)
    })
    return () => {
      window.cancelAnimationFrame(frame)
    }
  }, [filePath, focusHeadingInEditor, jumpTarget, mode, sourceReadyNonce])

  const initialRichBody = mode === "rich" ? normalizeBodyForRich(splitDraft.body) : ""

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {/* Draft View Layer Bar: Outline, Rich / Source / Preview, Wrap (Source), and Find */}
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
            <button
              type="button"
              onClick={() => handleModeSwitch("preview")}
              aria-pressed={mode === "preview"}
              className={cn(
                "inline-flex items-center gap-1 rounded-sm px-2 py-0.5 text-xs font-medium transition-colors",
                mode === "preview"
                  ? "bg-surface text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              <Eye className="size-3" />
              <span>Preview</span>
            </button>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {mode === "source" && sourceSelection.text.length > 0 && onTargetSelection ? (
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

          {mode === "source" && sourceSelectionNodeId && onJumpToBlueprintNode ? (
            <Tooltip content="Open section in Blueprint" side="bottom">
              <Button
                variant="ghost"
                size="xs"
                onMouseDown={event => event.preventDefault()}
                onClick={() => onJumpToBlueprintNode(sourceSelectionNodeId)}
                className="h-6 gap-1 px-2 text-muted-foreground hover:text-foreground"
              >
                <GitBranch className="size-3" />
                <span>Blueprint</span>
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

          {mode !== "preview" ? (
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
          ) : null}
        </div>
      </div>

      {findOpen && mode !== "preview" ? (
        <DraftFindBar
          findInputRef={findInputRef}
          findQuery={findQuery}
          replaceQuery={replaceQuery}
          replaceOpen={replaceOpen}
          caseSensitive={findCaseSensitive}
          matchCount={findMatchCount}
          activeMatchIndex={clampedFindIndex}
          onFindQueryChange={nextQuery => {
            setFindQuery(nextQuery)
            setFindActiveIndex(0)
          }}
          onReplaceQueryChange={setReplaceQuery}
          onToggleReplace={() => setReplaceOpen(open => !open)}
          onToggleCaseSensitive={() => {
            setFindCaseSensitive(current => !current)
            setFindActiveIndex(0)
          }}
          onStepMatch={stepFindMatch}
          onReplaceCurrent={handleReplaceCurrent}
          onReplaceAll={handleReplaceAll}
          onClose={closeFindBar}
        />
      ) : null}

      {mode === "rich" ? (
        <DraftRichInlineStrips
          toolbarState={toolbarState}
          linkBarOpen={linkBarOpen}
          linkUrlInput={linkUrlInput}
          linkError={linkError}
          linkInputRef={linkInputRef}
          imageBarOpen={imageBarOpen}
          imageUrlInput={imageUrlInput}
          imageAltInput={imageAltInput}
          imageError={imageError}
          imageInputRef={imageInputRef}
          onLinkUrlChange={value => {
            setLinkUrlInput(value)
            if (linkError) {
              setLinkError(null)
            }
          }}
          onApplyLink={handleApplyLink}
          onRemoveLink={handleRemoveLink}
          onCloseLinkBar={focusEditor => {
            setLinkError(null)
            setLinkBarOpen(false)
            if (focusEditor) {
              richEditorRef.current?.focus()
            }
          }}
          onImageUrlChange={value => {
            setImageUrlInput(value)
            if (imageError) {
              setImageError(null)
            }
          }}
          onImageAltChange={setImageAltInput}
          onApplyImage={handleApplyImage}
          onCloseImageBar={focusEditor => {
            setImageError(null)
            setImageBarOpen(false)
            if (focusEditor) {
              richEditorRef.current?.focus()
            }
          }}
          onRunCommand={runRichCommand}
        />
      ) : null}

      {mode !== "rich" && pendingRichSwitchReasons !== null ? (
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
            <Button variant="secondary" size="xs" onClick={() => setPendingRichSwitch(null)}>
              {mode === "preview" ? "Stay in Preview" : "Stay in Source"}
            </Button>
            <Button variant="outline" size="xs" onClick={() => enterRichMode(true)}>
              Switch to Rich anyway
            </Button>
          </div>
        </div>
      ) : null}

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

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {allowOutline && gutterOpen ? (
          <DraftSectionOutline
            sectionGutter={sectionGutter}
            activeNodeId={activeGutterNodeId}
            showBlueprintStatuses={showBlueprintStatuses}
            onFocusSection={item =>
              focusHeadingInEditor({
                nodeId: item.nodeId,
                title: item.title,
                sectionIndex: item.sectionIndex,
                startLine: item.startLine,
              })
            }
            {...(onJumpToBlueprintNode ? { onJumpToBlueprintNode } : {})}
          />
        ) : null}

        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {mode === "rich" ? (
            <DraftRichToolbar
              toolbarState={toolbarState}
              linkBarOpen={linkBarOpen}
              imageBarOpen={imageBarOpen}
              onOpenLinkBar={handleOpenLinkBar}
              onOpenImageBar={handleOpenImageBar}
              onRunCommand={runRichCommand}
            />
          ) : null}

          <div className={cn("min-h-0 flex-1", mode === "source" ? "overflow-hidden" : "overflow-y-auto")}>
            {mode === "source" ? (
              <Suspense fallback={<div aria-busy="true" className="h-full min-h-0 w-full bg-surface/40" />}>
                <LazySourceCodeMirrorEditor
                  ref={sourceEditorRef}
                  documentKey={sourceDocumentKey}
                  value={draftContent}
                  filePath={filePath}
                  showLineNumbers={showSourceLineNumbers}
                  wordWrap={sourceWordWrap}
                  sectionHighlights={sourceSectionHighlights}
                  findHighlight={sourceFindHighlight}
                  onChange={handleSourceChange}
                  onSelectionChange={setSourceSelection}
                  onCursorLineChange={handleSourceCursorLineChange}
                  onReady={handleSourceEditorReady}
                />
              </Suspense>
            ) : (
              <div className="loreloom-editor relative mx-auto w-full px-6 py-6 sm:px-9 sm:py-8">
                {preservedFrontMatter !== null ? (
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
                        {preservedFrontMatter.trimEnd()}
                      </pre>
                    ) : null}
                  </div>
                ) : null}

                {mode === "preview" ? (
                  <article
                    ref={previewContainerRef}
                    aria-label={`Markdown preview for ${filePath}`}
                    data-loreloom-preview="true"
                    onClick={handlePreviewClick}
                    className="loreloom-preview-md"
                  >
                    <SafeMarkdown localImageFromFilePath={filePath} preserveSectionMarkers>
                      {splitDraft.body}
                    </SafeMarkdown>
                  </article>
                ) : (
                  <div className="relative">
                    {selectionBubble && (onTargetSelection || (onJumpToBlueprintNode && selectionBubble.nodeId)) ? (
                      <div
                        role="toolbar"
                        aria-label="Selection actions"
                        style={{ top: `${selectionBubble.top}px`, left: `${selectionBubble.left}px` }}
                        className="absolute z-30 flex w-max -translate-x-1/2 items-center gap-1 whitespace-nowrap rounded-md border border-border-strong bg-panel/95 px-1.5 py-1 shadow-lg backdrop-blur-xs"
                      >
                        {onTargetSelection ? (
                          <button
                            type="button"
                            onMouseDown={event => event.preventDefault()}
                            onClick={handleAskAiAboutRichSelection}
                            className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-sm bg-accent-warm-soft px-2 py-1 text-xs font-medium text-accent-warm transition-colors hover:bg-accent-warm/25"
                          >
                            <Sparkles className="size-3 shrink-0" />
                            <span>Ask AI</span>
                          </button>
                        ) : null}
                        {onJumpToBlueprintNode && selectionBubble.nodeId ? (
                          <button
                            type="button"
                            onMouseDown={event => event.preventDefault()}
                            onClick={() => {
                              if (selectionBubble.nodeId) {
                                onJumpToBlueprintNode(selectionBubble.nodeId)
                              }
                            }}
                            className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-sm px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground"
                          >
                            <GitBranch className="size-3 shrink-0" />
                            <span>Blueprint</span>
                          </button>
                        ) : null}
                        <div className="mx-0.5 h-4 w-px shrink-0 bg-border" />
                        <button
                          type="button"
                          aria-label="Bold selection"
                          onMouseDown={event => event.preventDefault()}
                          onClick={() => runRichCommand(milkdownCommands.toggleBold)}
                          className={cn(
                            "shrink-0 rounded p-1 text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground",
                            toolbarState.bold && "bg-surface-hover text-foreground"
                          )}
                        >
                          <Bold className="size-3" />
                        </button>
                        <button
                          type="button"
                          aria-label="Italic selection"
                          onMouseDown={event => event.preventDefault()}
                          onClick={() => runRichCommand(milkdownCommands.toggleItalic)}
                          className={cn(
                            "shrink-0 rounded p-1 text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground",
                            toolbarState.italic && "bg-surface-hover text-foreground"
                          )}
                        >
                          <Italic className="size-3" />
                        </button>
                        <button
                          type="button"
                          aria-label="Inline code selection"
                          onMouseDown={event => event.preventDefault()}
                          onClick={() => runRichCommand(milkdownCommands.toggleCode)}
                          className={cn(
                            "shrink-0 rounded p-1 text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground",
                            toolbarState.code && "bg-surface-hover text-foreground"
                          )}
                        >
                          <Code className="size-3" />
                        </button>
                      </div>
                    ) : null}

                    <MilkdownRichEditor
                      ref={richEditorRef}
                      initialBodyMarkdown={initialRichBody}
                      filePath={filePath}
                      sectionHighlight={sectionHighlightInput}
                      findHighlight={richFindHighlightInput}
                      showSelectionBubble={Boolean(onTargetSelection || onJumpToBlueprintNode)}
                      onBodyMarkdownChange={handleRichBodyMarkdownChange}
                      onToolbarStateChange={setToolbarState}
                      onSelectionBubbleChange={setSelectionBubble}
                      onActiveSectionChange={onActiveSectionChange}
                      onFindMatchesChange={setRichFindMatches}
                    />
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
