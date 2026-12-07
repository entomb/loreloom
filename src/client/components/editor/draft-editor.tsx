import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import type { FormEvent } from "react"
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
import type { AutosaveDelayMs, NodeStatus, SectionGutterItem, ThemeId } from "@shared/domain-types"
import { formatSectionHeadingLabel } from "@shared/domain-types"
import type { MilkdownRichEditorHandle, RichSelectionBubbleState } from "@/components/editor/milkdown-rich-editor"
import { MilkdownRichEditor } from "@/components/editor/milkdown-rich-editor"
import type { SourceCodeMirrorHandle, SourceHighlightRanges } from "@/components/editor/source-codemirror-editor"
import { SourceCodeMirrorEditor } from "@/components/editor/source-codemirror-editor"
import { Button } from "@/components/ui/button"
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@/components/ui/menu"
import { Tooltip } from "@/components/ui/tooltip"
import type { ArticleDocumentSession, DocumentKey, EditorMode } from "@/lib/article-document-session"
import { isSameDocumentKey } from "@/lib/article-document-session"
import type { DocMatchRange, FindHighlightInput } from "@/lib/find-highlight-extension"
import { findTextMatchesInString } from "@/lib/find-highlight-extension"
import type { UnsupportedMarkdownConstruct } from "@/lib/markdown/codec"
import { formatUnsupportedConstructList } from "@/lib/markdown/codec"
import { joinFrontMatter, splitFrontMatter } from "@/lib/markdown/front-matter"
import { sanitizeMarkdownImageUrl, sanitizeMarkdownLinkUrl } from "@/lib/markdown/sanitize"
import { readActiveDocumentThemeId } from "@/lib/milkdown/codemirror-theme"
import type { RichToolbarState } from "@/lib/milkdown/editor-commands"
import { EMPTY_RICH_TOOLBAR_STATE, milkdownCommands } from "@/lib/milkdown/editor-commands"
import type { SectionHighlightInput } from "@/lib/section-highlight-extension"
import { cn } from "@/lib/utils"

interface PendingRichSwitchState {
  filePath: string
  reasons: UnsupportedMarkdownConstruct[]
}

const DEFAULT_AUTOSAVE_DEBOUNCE_MS: AutosaveDelayMs = 1200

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
  /** Soft-wraps long lines in Source mode; CodeMirror 6 keeps line numbers natively aligned to wrapped rows. */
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

function formatSerializedMarkdown(markdown: string): string {
  if (markdown.length === 0) {
    return ""
  }
  return markdown.endsWith("\n") ? markdown : `${markdown}\n`
}

/** Tracks the active Loreloom `ThemeId` on `document.documentElement` so Milkdown & CodeMirror re-theme live. */
function useDocumentThemeId(): ThemeId {
  const [themeId, setThemeId] = useState<ThemeId>(() => readActiveDocumentThemeId())

  useEffect(() => {
    const sync = () => {
      const next = readActiveDocumentThemeId()
      setThemeId(prev => (prev === next ? prev : next))
    }
    sync()
    if (typeof MutationObserver === "undefined") {
      return
    }
    const observer = new MutationObserver(sync)
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-mode", "class"],
    })
    return () => {
      observer.disconnect()
    }
  }, [])

  return themeId
}

/**
 * Milkdown (`CrepeBuilder`) + CodeMirror 6 Markdown editor bound to `ArticleDocumentSession`,
 * with Rich/Source toggle, lossless Markdown preservation (`preserveSource: true`), debounced autosave,
 * in-file Find & Replace, Blueprint section highlights, and non-destructive conflict UI.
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

  const activeThemeId = useDocumentThemeId()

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
  const autosaveTimerRef = useRef<number | null>(null)
  const linkInputRef = useRef<HTMLInputElement | null>(null)
  const imageInputRef = useRef<HTMLInputElement | null>(null)
  const findInputRef = useRef<HTMLInputElement | null>(null)
  const richEditorRef = useRef<MilkdownRichEditorHandle | null>(null)
  const sourceEditorRef = useRef<SourceCodeMirrorHandle | null>(null)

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
    richEditorRef.current?.setBodyMarkdown(body)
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
      setSourceSelection("")
      setSelectionBubble(null)
    }

    if (doc.editorMode === "rich") {
      syncRichEditorMarkdown(doc.draftContent)
    } else {
      preservedFrontMatterRef.current = splitFrontMatter(doc.draftContent).frontMatter
    }
  }, [clearAutosaveTimer, doc.draftContent, doc.editorMode, doc.externalSyncVersion, doc.key, syncRichEditorMarkdown])

  const handleRichBodyMarkdownChange = useCallback((nextBodyMarkdown: string) => {
    if (modeRef.current !== "rich") {
      return
    }
    const serializedBody = formatSerializedMarkdown(nextBodyMarkdown)
    const serialized = joinFrontMatter(preservedFrontMatterRef.current, serializedBody)
    draftContentRef.current = serialized
    sessionRef.current.applyLocalEdit(serialized)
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

  const sourceFindMatches = useMemo(
    () => (findOpen && mode === "source" ? findTextMatchesInString(draftContent, findQuery, findCaseSensitive) : []),
    [draftContent, findCaseSensitive, findOpen, findQuery, mode]
  )

  const findMatchCount = mode === "rich" ? richFindMatches.length : sourceFindMatches.length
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

      if (sourceFindMatches.length === 0) {
        return
      }
      const safeIdx = ((index % sourceFindMatches.length) + sourceFindMatches.length) % sourceFindMatches.length
      const target = sourceFindMatches[safeIdx]
      if (target) {
        sourceEditorRef.current?.revealRange(target.start, target.end)
      }
    },
    [mode, richFindMatches, sourceFindMatches]
  )

  const openFindBar = useCallback(
    (withReplace: boolean): void => {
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
    } else {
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
    if (!findQuery || findMatchCount === 0) {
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
    const nextContent = draftContent.slice(0, target.start) + replaceQuery + draftContent.slice(target.end)
    draftContentRef.current = nextContent
    setPendingRichSwitch(null)
    session.applyLocalEdit(nextContent)
  }, [
    clampedFindIndex,
    draftContent,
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
  }, [draftContent, findMatchCount, findQuery, mode, replaceQuery, richFindMatches, session, sourceFindMatches])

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
          const selected = (sourceEditorRef.current?.getSelectedText() ?? "").trim()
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
    setPendingRichSwitch(null)
    setLinkBarOpen(false)
    setLinkError(null)
    setImageBarOpen(false)
    setImageError(null)
    setSourceSelection("")
    setSelectionBubble(null)
    modeRef.current = "rich"
    preservedFrontMatterRef.current = splitFrontMatter(session.getSnapshot().draftContent).frontMatter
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
    setSelectionBubble(null)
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
    if (!onTargetSelection || !sourceSelection) {
      return
    }
    onTargetSelection(sourceSelection)
  }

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

    richEditorRef.current?.scrollHeadingIntoViewPassive(gutterItem)
  }
  const scrollSectionIntoViewPassiveRef = useRef(scrollSectionIntoViewPassive)
  useEffect(() => {
    scrollSectionIntoViewPassiveRef.current = scrollSectionIntoViewPassive
  })

  // Follow the focused Blueprint section when the node or editor mode changes (each mode starts at the top).
  const sectionFollowRequest = useMemo(
    () => (highlightedNodeId === null ? null : { nodeId: highlightedNodeId, mode }),
    [highlightedNodeId, mode]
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
    // Defer slightly so editor content finishes mounting after a tab or file switch.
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

  const initialRichBody = mode === "rich" ? splitFrontMatter(draftContent).body : ""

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
                  richEditorRef.current?.focus()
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
                  richEditorRef.current?.focus()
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
                  richEditorRef.current?.focus()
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
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => richEditorRef.current?.runAction(milkdownCommands.addTableRowAfter)}
          >
            Add row
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => richEditorRef.current?.runAction(milkdownCommands.addTableColumnAfter)}
          >
            Add column
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => richEditorRef.current?.runAction(milkdownCommands.deleteTableRow)}
          >
            Remove row
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => richEditorRef.current?.runAction(milkdownCommands.deleteTableColumn)}
          >
            Remove column
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => richEditorRef.current?.runAction(milkdownCommands.deleteTable)}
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
                  <MenuItem onClick={() => richEditorRef.current?.runAction(milkdownCommands.setParagraph)}>
                    <span className="flex items-center gap-2">
                      <Type className="size-3.5 text-muted-foreground" />
                      <span>Normal text</span>
                    </span>
                    {activeHeadingLabel === "Text" ? <Check className="size-3 text-accent-warm" /> : null}
                  </MenuItem>
                  <MenuItem
                    onClick={() => richEditorRef.current?.runAction(ctx => milkdownCommands.toggleHeading(ctx, 1))}
                  >
                    <span className="flex items-center gap-2">
                      <Heading1 className="size-3.5 text-muted-foreground" />
                      <span>Heading 1</span>
                    </span>
                    {toolbarState.h1 ? <Check className="size-3 text-accent-warm" /> : null}
                  </MenuItem>
                  <MenuItem
                    onClick={() => richEditorRef.current?.runAction(ctx => milkdownCommands.toggleHeading(ctx, 2))}
                  >
                    <span className="flex items-center gap-2">
                      <Heading2 className="size-3.5 text-muted-foreground" />
                      <span>Heading 2</span>
                    </span>
                    {toolbarState.h2 ? <Check className="size-3 text-accent-warm" /> : null}
                  </MenuItem>
                  <MenuItem
                    onClick={() => richEditorRef.current?.runAction(ctx => milkdownCommands.toggleHeading(ctx, 3))}
                  >
                    <span className="flex items-center gap-2">
                      <Heading3 className="size-3.5 text-muted-foreground" />
                      <span>Heading 3</span>
                    </span>
                    {toolbarState.h3 ? <Check className="size-3 text-accent-warm" /> : null}
                  </MenuItem>
                  <MenuItem
                    onClick={() => richEditorRef.current?.runAction(ctx => milkdownCommands.toggleHeading(ctx, 4))}
                  >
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
                  onClick={() => richEditorRef.current?.runAction(milkdownCommands.toggleBold)}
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
                  onClick={() => richEditorRef.current?.runAction(milkdownCommands.toggleItalic)}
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
                  onClick={() => richEditorRef.current?.runAction(milkdownCommands.toggleCode)}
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
                  <MenuItem onClick={() => richEditorRef.current?.runAction(milkdownCommands.toggleBulletList)}>
                    <span className="flex items-center gap-2">
                      <List className="size-3.5 text-muted-foreground" />
                      <span>Bullet list</span>
                    </span>
                    {toolbarState.bulletList ? <Check className="size-3 text-accent-warm" /> : null}
                  </MenuItem>
                  <MenuItem onClick={() => richEditorRef.current?.runAction(milkdownCommands.toggleOrderedList)}>
                    <span className="flex items-center gap-2">
                      <ListOrdered className="size-3.5 text-muted-foreground" />
                      <span>Numbered list</span>
                    </span>
                    {toolbarState.orderedList ? <Check className="size-3 text-accent-warm" /> : null}
                  </MenuItem>
                  <MenuItem onClick={() => richEditorRef.current?.runAction(milkdownCommands.toggleTaskList)}>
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
                  onClick={() => richEditorRef.current?.runAction(milkdownCommands.toggleBlockquote)}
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
                  onClick={() => richEditorRef.current?.runAction(milkdownCommands.toggleCodeBlock)}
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
                  onClick={() => richEditorRef.current?.runAction(milkdownCommands.insertTable)}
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
                  onClick={() => richEditorRef.current?.runAction(milkdownCommands.setHorizontalRule)}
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
                  onClick={() => richEditorRef.current?.runAction(milkdownCommands.undo)}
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
                  onClick={() => richEditorRef.current?.runAction(milkdownCommands.redo)}
                >
                  <Redo2 className="size-3.5" />
                </Button>
              </Tooltip>
            </div>
          ) : null}

          <div className={cn("min-h-0 flex-1", mode === "source" ? "overflow-hidden" : "overflow-y-auto")}>
            {mode === "source" ? (
              <SourceCodeMirrorEditor
                ref={sourceEditorRef}
                value={draftContent}
                filePath={filePath}
                themeId={activeThemeId}
                showLineNumbers={showSourceLineNumbers}
                wordWrap={sourceWordWrap}
                sectionHighlights={sourceSectionHighlights}
                findHighlight={sourceFindHighlight}
                onChange={handleSourceChange}
                onSelectionChange={setSourceSelection}
              />
            ) : (
              <div className="loreloom-editor relative mx-auto w-full px-6 py-6 sm:px-9 sm:py-8">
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

                <div className="relative">
                  {onTargetSelection && selectionBubble ? (
                    <div
                      role="toolbar"
                      aria-label="Selection actions"
                      style={{ top: `${selectionBubble.top}px`, left: `${selectionBubble.left}px` }}
                      className="absolute z-30 flex -translate-x-1/2 items-center gap-1 rounded-md border border-border-strong bg-panel/95 px-1.5 py-1 shadow-lg backdrop-blur-xs"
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
                        onClick={() => richEditorRef.current?.runAction(milkdownCommands.toggleBold)}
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
                        onClick={() => richEditorRef.current?.runAction(milkdownCommands.toggleItalic)}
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
                        onClick={() => richEditorRef.current?.runAction(milkdownCommands.toggleCode)}
                        className={cn(
                          "rounded p-1 text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground",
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
                    themeId={activeThemeId}
                    sectionHighlight={sectionHighlightInput}
                    findHighlight={richFindHighlightInput}
                    showSelectionBubble={Boolean(onTargetSelection)}
                    onBodyMarkdownChange={handleRichBodyMarkdownChange}
                    onToolbarStateChange={setToolbarState}
                    onSelectionBubbleChange={setSelectionBubble}
                    onFindMatchesChange={setRichFindMatches}
                  />
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
