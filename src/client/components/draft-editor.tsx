import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { FormEvent } from "react"
import type { Editor, JSONContent } from "@tiptap/core"
import { EditorContent, useEditor, useEditorState } from "@tiptap/react"
import { BubbleMenu } from "@tiptap/react/menus"
import {
  AlertTriangle,
  Bold,
  Check,
  Code,
  Code2,
  FileCode2,
  GitBranch,
  Heading1,
  Heading2,
  Heading3,
  Heading4,
  Italic,
  Link2,
  List,
  ListOrdered,
  ListTree,
  Loader2,
  Minus,
  PenLine,
  Quote,
  Redo2,
  RefreshCw,
  Save,
  Sparkles,
  Undo2,
  Unlink,
  X,
} from "lucide-react"
import type { WorkspaceFileResponse } from "@shared/api-contracts"
import type { AutosaveDelayMs, NodeStatus, SectionGutterItem } from "@shared/domain-types"
import { Button } from "@/components/ui/button"
import { Tooltip } from "@/components/ui/tooltip"
import type { WriteFileApiOptions } from "@/lib/api"
import { FileConflictApiError } from "@/lib/api"
import type { UnsupportedMarkdownConstruct } from "@/lib/markdown-schema"
import {
  checkMarkdownRichCompatibility,
  createMarkdownEditorExtensions,
  formatUnsupportedConstructList,
  sanitizeMarkdownLinkUrl,
} from "@/lib/markdown-schema"
import { cn } from "@/lib/utils"

type EditorMode = "rich" | "source"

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
  file: WorkspaceFileResponse
  sectionGutter?: SectionGutterItem[]
  jumpTarget?: DraftJumpTarget | null
  /** Controls the initial/auto-synced state of the Section Outline gutter (collapsed by default in Split view). */
  defaultGutterOpen?: boolean
  /** Incremented after an explicit history restore so the editor adopts restored disk content cleanly. */
  forceSyncNonce?: number
  /** Enables debounced autosave while dirty and conflict-free. */
  autosaveEnabled?: boolean
  /** Debounce interval in milliseconds before autosaving. */
  autosaveDelayMs?: AutosaveDelayMs
  /** Displays synchronized line numbers alongside raw Markdown in Source mode. */
  showSourceLineNumbers?: boolean
  onJumpToBlueprintNode?: (nodeId: string) => void
  onTargetSelection?: (selectionText: string) => void
  onSaveFile: (filePath: string, content: string, options?: WriteFileApiOptions) => Promise<WorkspaceFileResponse>
  onAcceptDiskFile: (file: WorkspaceFileResponse) => void
  onDraftContentChange?: (content: string) => void
}

function formatSerializedMarkdown(markdown: string): string {
  if (markdown.length === 0) {
    return ""
  }
  return markdown.endsWith("\n") ? markdown : `${markdown}\n`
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
 * TipTap v3 OSS Markdown editor with Rich/Source toggle, compact formatting toolbar,
 * debounced autosave + Cmd/Ctrl+S, and non-destructive external edit conflict resolution.
 */
export function DraftEditor({
  file,
  sectionGutter = [],
  jumpTarget = null,
  defaultGutterOpen = true,
  forceSyncNonce = 0,
  autosaveEnabled = true,
  autosaveDelayMs = DEFAULT_AUTOSAVE_DEBOUNCE_MS,
  showSourceLineNumbers = true,
  onJumpToBlueprintNode,
  onTargetSelection,
  onSaveFile,
  onAcceptDiskFile,
  onDraftContentChange,
}: DraftEditorProps) {
  const fileCompatibility = useMemo(() => checkMarkdownRichCompatibility(file.content), [file.content])
  const [trackedFilePath, setTrackedFilePath] = useState(file.path)
  const [trackedFileHash, setTrackedFileHash] = useState(file.hash)
  const [trackedForceSyncNonce, setTrackedForceSyncNonce] = useState(forceSyncNonce)
  const [mode, setMode] = useState<EditorMode>(() => (fileCompatibility.lossless ? "rich" : "source"))
  const [sourceGuardReasons, setSourceGuardReasons] = useState<UnsupportedMarkdownConstruct[]>(() =>
    fileCompatibility.lossless ? [] : fileCompatibility.reasons
  )
  const [pendingRichSwitch, setPendingRichSwitch] = useState<PendingRichSwitchState | null>(null)
  const [draftContent, setDraftContent] = useState(file.content)
  const [baseContent, setBaseContent] = useState(file.content)
  const [baseHash, setBaseHash] = useState(file.hash)
  const [isSaving, setIsSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [conflictFile, setConflictFile] = useState<WorkspaceFileResponse | null>(null)
  const [linkBarOpen, setLinkBarOpen] = useState(false)
  const [linkUrlInput, setLinkUrlInput] = useState("")
  const [linkError, setLinkError] = useState<string | null>(null)
  const [gutterOpen, setGutterOpen] = useState(defaultGutterOpen)
  const [activeGutterNodeId, setActiveGutterNodeId] = useState<string | null>(null)
  const [sourceSelection, setSourceSelection] = useState("")

  // Update explicit mode state only on file switches or external disk reloads (never on our own saves).
  if (trackedFilePath !== file.path) {
    setTrackedFilePath(file.path)
    setTrackedFileHash(file.hash)
    setTrackedForceSyncNonce(forceSyncNonce)
    setMode(fileCompatibility.lossless ? "rich" : "source")
    setSourceGuardReasons(fileCompatibility.lossless ? [] : fileCompatibility.reasons)
    setPendingRichSwitch(null)
    setLinkError(null)
  } else if (forceSyncNonce !== trackedForceSyncNonce || file.hash !== trackedFileHash) {
    const isForcedSync = forceSyncNonce !== trackedForceSyncNonce
    const isOwnSave = !isForcedSync && (file.hash === baseHash || isSaving)
    const isConflict = !isForcedSync && !isOwnSave && draftContent !== baseContent && file.content !== draftContent

    setTrackedFileHash(file.hash)
    setTrackedForceSyncNonce(forceSyncNonce)

    if (isOwnSave) {
      // Own saves never flip mode; only clear the quiet Source hint once unsupported constructs are removed.
      if (mode === "source" && fileCompatibility.lossless && sourceGuardReasons.length > 0) {
        setSourceGuardReasons([])
      }
    } else if (!isConflict) {
      setPendingRichSwitch(null)
      if (!fileCompatibility.lossless) {
        setMode("source")
        setSourceGuardReasons(fileCompatibility.reasons)
      } else if (sourceGuardReasons.length > 0) {
        setSourceGuardReasons([])
      }
    }
  }

  const pendingRichSwitchReasons = pendingRichSwitch?.filePath === file.path ? pendingRichSwitch.reasons : null

  const prevDefaultGutterOpenRef = useRef(defaultGutterOpen)
  useEffect(() => {
    if (prevDefaultGutterOpenRef.current !== defaultGutterOpen) {
      prevDefaultGutterOpenRef.current = defaultGutterOpen
      setGutterOpen(defaultGutterOpen)
    }
  }, [defaultGutterOpen])

  const filePathRef = useRef(file.path)
  const modeRef = useRef<EditorMode>(mode)
  const draftContentRef = useRef(draftContent)
  const baseContentRef = useRef(baseContent)
  const baseHashRef = useRef(baseHash)
  const isSavingRef = useRef(isSaving)
  const conflictFileRef = useRef(conflictFile)
  const isSyncingFromExternalRef = useRef(false)
  const autosaveTimerRef = useRef<number | null>(null)
  const linkInputRef = useRef<HTMLInputElement | null>(null)
  const sourceTextareaRef = useRef<HTMLTextAreaElement | null>(null)
  const sourceLineNumbersRef = useRef<HTMLDivElement | null>(null)
  const onDraftContentChangeRef = useRef(onDraftContentChange)
  const onSaveFileRef = useRef(onSaveFile)
  const lastForceSyncNonceRef = useRef(forceSyncNonce)

  const isDirty = draftContent !== baseContent

  useEffect(() => {
    modeRef.current = mode
    draftContentRef.current = draftContent
    baseContentRef.current = baseContent
    baseHashRef.current = baseHash
    isSavingRef.current = isSaving
    conflictFileRef.current = conflictFile
    onDraftContentChangeRef.current = onDraftContentChange
    onSaveFileRef.current = onSaveFile
  }, [baseContent, baseHash, conflictFile, draftContent, isSaving, mode, onDraftContentChange, onSaveFile])

  const extensions = useMemo(() => createMarkdownEditorExtensions({ placeholder: "Start writing..." }), [])

  const editor = useEditor({
    extensions,
    content: fileCompatibility.lossless ? file.content : "",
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
      const serialized = formatSerializedMarkdown(currentEditor.getMarkdown())
      draftContentRef.current = serialized
      setDraftContent(serialized)
      setSaveError(null)
      onDraftContentChangeRef.current?.(serialized)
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
        blockquote: current.isActive("blockquote"),
        codeBlock: current.isActive("codeBlock"),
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
      isSyncingFromExternalRef.current = true
      try {
        editor.commands.setContent(markdown, { contentType: "markdown", emitUpdate: false })
      } finally {
        isSyncingFromExternalRef.current = false
      }
    },
    [editor]
  )

  // Synchronize buffer when switching files or receiving external disk reloads via SSE.
  useEffect(() => {
    const switchedFile = file.path !== filePathRef.current
    if (switchedFile) {
      clearAutosaveTimer()
      // Best-effort flush of dirty edits for the outgoing file using its optimistic hash.
      if (
        draftContentRef.current !== baseContentRef.current &&
        conflictFileRef.current === null &&
        !isSavingRef.current
      ) {
        void onSaveFileRef
          .current(filePathRef.current, draftContentRef.current, {
            expectedHash: baseHashRef.current,
            saveSource: "autosave",
          })
          .catch(() => {})
      }
      filePathRef.current = file.path
      draftContentRef.current = file.content
      baseContentRef.current = file.content
      baseHashRef.current = file.hash
      conflictFileRef.current = null

      setDraftContent(file.content)
      setBaseContent(file.content)
      setBaseHash(file.hash)
      setConflictFile(null)
      setSaveError(null)
      setLinkBarOpen(false)
      // Only sync into TipTap when the incoming file is lossless; lossy files open in Source mode untouched.
      if (fileCompatibility.lossless) {
        syncEditorMarkdown(file.content)
      }
      onDraftContentChangeRef.current?.(file.content)
      return
    }

    const forcedSync = forceSyncNonce !== lastForceSyncNonceRef.current
    if (forcedSync) {
      lastForceSyncNonceRef.current = forceSyncNonce
    }

    if (!forcedSync && file.hash === baseHashRef.current) {
      return
    }

    const currentlyDirty =
      !forcedSync && draftContentRef.current !== baseContentRef.current && file.content !== draftContentRef.current
    if (currentlyDirty) {
      // Never clobber unsaved edits; pause autosave and let the writer resolve explicitly.
      clearAutosaveTimer()
      conflictFileRef.current = file
      setConflictFile(file)
      return
    }

    if (forcedSync) {
      clearAutosaveTimer()
    }

    draftContentRef.current = file.content
    baseContentRef.current = file.content
    baseHashRef.current = file.hash
    conflictFileRef.current = null

    setDraftContent(file.content)
    setBaseContent(file.content)
    setBaseHash(file.hash)
    setConflictFile(null)
    setSaveError(null)
    if (fileCompatibility.lossless && mode === "rich") {
      syncEditorMarkdown(file.content)
    }
    onDraftContentChangeRef.current?.(file.content)
  }, [clearAutosaveTimer, file, fileCompatibility.lossless, forceSyncNonce, mode, syncEditorMarkdown])

  const performSave = useCallback(
    async (options: { force?: boolean; saveSource?: "manual" | "autosave" } = {}): Promise<void> => {
      clearAutosaveTimer()
      if (isSavingRef.current) {
        return
      }

      const pathToSave = filePathRef.current
      const contentToSave = draftContentRef.current
      const currentlyDirty = contentToSave !== baseContentRef.current

      if (!currentlyDirty && !options.force) {
        return
      }
      if (conflictFileRef.current && !options.force) {
        return
      }

      isSavingRef.current = true
      setIsSaving(true)
      setSaveError(null)

      try {
        const expectedHash = options.force ? undefined : baseHashRef.current
        const saveSource = options.saveSource ?? "manual"
        const saved = await onSaveFile(pathToSave, contentToSave, {
          ...(expectedHash !== undefined ? { expectedHash } : {}),
          saveSource,
        })

        if (filePathRef.current !== pathToSave) {
          return
        }

        baseContentRef.current = saved.content
        baseHashRef.current = saved.hash
        conflictFileRef.current = null
        setBaseContent(saved.content)
        setBaseHash(saved.hash)
        setConflictFile(null)
      } catch (error) {
        if (filePathRef.current !== pathToSave) {
          return
        }

        if (error instanceof FileConflictApiError) {
          conflictFileRef.current = error.latestFile
          setConflictFile(error.latestFile)
        } else {
          setSaveError(error instanceof Error ? error.message : "Failed to save Markdown file")
        }
      } finally {
        isSavingRef.current = false
        setIsSaving(false)
      }
    },
    [clearAutosaveTimer, onSaveFile]
  )

  // Debounced autosave while enabled, dirty, and conflict-free; resets timer whenever draftContent changes.
  useEffect(() => {
    clearAutosaveTimer()
    if (!autosaveEnabled || draftContent === baseContent || conflictFile !== null || isSaving) {
      return
    }

    autosaveTimerRef.current = window.setTimeout(() => {
      autosaveTimerRef.current = null
      void performSave({ saveSource: "autosave" })
    }, autosaveDelayMs)

    return clearAutosaveTimer
  }, [
    autosaveDelayMs,
    autosaveEnabled,
    baseContent,
    clearAutosaveTimer,
    conflictFile,
    draftContent,
    isSaving,
    performSave,
  ])

  // Best-effort flush of unsaved conflict-free edits if the editor unmounts (e.g. switching to Blueprint tab).
  useEffect(
    () => () => {
      clearAutosaveTimer()
      if (
        draftContentRef.current !== baseContentRef.current &&
        conflictFileRef.current === null &&
        !isSavingRef.current
      ) {
        void onSaveFileRef
          .current(filePathRef.current, draftContentRef.current, {
            expectedHash: baseHashRef.current,
            saveSource: "autosave",
          })
          .catch(() => {})
      }
    },
    [clearAutosaveTimer]
  )

  // Manual Cmd/Ctrl+S save shortcut and Cmd/Ctrl+Shift+L highlight-to-comment shortcut.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey) {
        return
      }
      const key = event.key.toLowerCase()
      if (key === "s" && !event.shiftKey) {
        event.preventDefault()
        void performSave()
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
  }, [editor, mode, onTargetSelection, performSave])

  useEffect(() => {
    if (linkBarOpen) {
      linkInputRef.current?.focus()
      linkInputRef.current?.select()
    }
  }, [linkBarOpen])

  const enterRichMode = (): void => {
    setSourceGuardReasons([])
    setPendingRichSwitch(null)
    syncEditorMarkdown(draftContentRef.current)
    setLinkBarOpen(false)
    setLinkError(null)
    setSourceSelection("")
    modeRef.current = "rich"
    setMode("rich")
  }

  const handleModeSwitch = (nextMode: EditorMode): void => {
    if (nextMode === mode) {
      if (nextMode === "source") {
        setPendingRichSwitch(null)
      }
      return
    }
    if (nextMode === "rich") {
      const compatibility = checkMarkdownRichCompatibility(draftContentRef.current)
      if (!compatibility.lossless) {
        setPendingRichSwitch({ filePath: file.path, reasons: compatibility.reasons })
        return
      }
      enterRichMode()
      return
    }
    setPendingRichSwitch(null)
    setLinkBarOpen(false)
    setLinkError(null)
    setSourceSelection("")
    modeRef.current = "source"
    setMode("source")
  }

  const handleConfirmRichSwitch = (): void => {
    enterRichMode()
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
    setDraftContent(nextContent)
    setSaveError(null)
    setPendingRichSwitch(null)
    onDraftContentChangeRef.current?.(nextContent)
  }

  const handleReloadFromDisk = (): void => {
    if (!conflictFile) {
      return
    }
    clearAutosaveTimer()
    const latest = conflictFile
    draftContentRef.current = latest.content
    baseContentRef.current = latest.content
    baseHashRef.current = latest.hash
    conflictFileRef.current = null

    setDraftContent(latest.content)
    setBaseContent(latest.content)
    setBaseHash(latest.hash)
    setConflictFile(null)
    setSaveError(null)
    setPendingRichSwitch(null)

    const compatibility = checkMarkdownRichCompatibility(latest.content)
    if (!compatibility.lossless) {
      modeRef.current = "source"
      setMode("source")
      setSourceGuardReasons(compatibility.reasons)
    } else {
      setSourceGuardReasons([])
      if (modeRef.current === "rich") {
        syncEditorMarkdown(latest.content)
      }
    }
    onAcceptDiskFile(latest)
    onDraftContentChangeRef.current?.(latest.content)
  }

  const handleOverwriteDisk = (): void => {
    void performSave({ force: true })
  }

  const handleOpenLinkBar = (): void => {
    const existingHref = (editor.getAttributes("link").href as string | undefined) ?? ""
    setLinkUrlInput(existingHref)
    setLinkError(null)
    setLinkBarOpen(open => !open)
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
        const lines = draftContentRef.current.split("\n")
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
        const lineRatio = lines.length > 1 ? (clampedLine - 1) / lines.length : 0
        textarea.scrollTop = Math.max(0, lineRatio * textarea.scrollHeight - textarea.clientHeight * 0.25)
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
      const headings: Array<{ pos: number; text: string; level: number }> = []
      editor.state.doc.descendants((node, pos) => {
        if (node.type.name === "heading") {
          const level = typeof node.attrs.level === "number" ? node.attrs.level : 2
          headings.push({ pos, text: node.textContent.trim(), level })
        }
      })

      const h1Count = headings.filter(heading => heading.level === 1).length
      const sectionHeadings = h1Count === 1 && headings[0]?.level === 1 ? headings.slice(1) : headings

      let matched =
        target.sectionIndex !== null && target.sectionIndex >= 0 && target.sectionIndex < sectionHeadings.length
          ? sectionHeadings[target.sectionIndex]
          : undefined

      if (!matched || matched.text.toLowerCase() !== target.title.trim().toLowerCase()) {
        const byTitle = sectionHeadings.find(
          heading => heading.text.toLowerCase() === target.title.trim().toLowerCase()
        )
        if (byTitle) {
          matched = byTitle
        }
      }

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
    [editor, mode]
  )

  const lastHandledJumpNonceRef = useRef<number>(0)

  useEffect(() => {
    if (!jumpTarget) {
      return
    }
    if (jumpTarget.filePath && jumpTarget.filePath !== file.path) {
      return
    }
    if (lastHandledJumpNonceRef.current === jumpTarget.nonce) {
      return
    }
    lastHandledJumpNonceRef.current = jumpTarget.nonce
    // Defer slightly so editor content finishes mounting after a tab or file switch.
    const frame = window.requestAnimationFrame(() => {
      focusHeadingInEditor(jumpTarget)
    })
    return () => {
      window.cancelAnimationFrame(frame)
    }
  }, [file.path, focusHeadingInEditor, jumpTarget])

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {/* Compact Formatting & Mode Toolbar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/80 bg-panel/40 px-3 py-1.5">
        <div className="flex flex-wrap items-center gap-1">
          {/* Rich / Source Segmented Toggle */}
          <div
            role="group"
            aria-label="Editor mode"
            className="mr-1 flex items-center gap-0.5 rounded-md border border-border bg-panel p-0.5"
          >
            <button
              type="button"
              onClick={() => handleModeSwitch("rich")}
              aria-pressed={mode === "rich"}
              className={cn(
                "inline-flex items-center gap-1 rounded-sm px-2 py-0.5 text-[11px] font-medium transition-colors",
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
                "inline-flex items-center gap-1 rounded-sm px-2 py-0.5 text-[11px] font-medium transition-colors",
                mode === "source"
                  ? "bg-surface text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              <Code2 className="size-3" />
              <span>Source</span>
            </button>
          </div>

          {mode === "rich" ? (
            <>
              <div className="mx-0.5 h-4 w-px bg-border" />

              <Tooltip content="Heading 1" side="bottom">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Heading 1"
                  aria-pressed={toolbarState.h1}
                  onClick={() => editor.chain().focus().toggleHeading({ level: 1 }).run()}
                  className={cn(toolbarState.h1 && "bg-surface-hover text-foreground")}
                >
                  <Heading1 className="size-3.5" />
                </Button>
              </Tooltip>

              <Tooltip content="Heading 2" side="bottom">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Heading 2"
                  aria-pressed={toolbarState.h2}
                  onClick={() => editor.chain().focus().toggleHeading({ level: 2 }).run()}
                  className={cn(toolbarState.h2 && "bg-surface-hover text-foreground")}
                >
                  <Heading2 className="size-3.5" />
                </Button>
              </Tooltip>

              <Tooltip content="Heading 3" side="bottom">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Heading 3"
                  aria-pressed={toolbarState.h3}
                  onClick={() => editor.chain().focus().toggleHeading({ level: 3 }).run()}
                  className={cn(toolbarState.h3 && "bg-surface-hover text-foreground")}
                >
                  <Heading3 className="size-3.5" />
                </Button>
              </Tooltip>

              <Tooltip content="Heading 4" side="bottom">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Heading 4"
                  aria-pressed={toolbarState.h4}
                  onClick={() => editor.chain().focus().toggleHeading({ level: 4 }).run()}
                  className={cn(toolbarState.h4 && "bg-surface-hover text-foreground")}
                >
                  <Heading4 className="size-3.5" />
                </Button>
              </Tooltip>

              <div className="mx-0.5 h-4 w-px bg-border" />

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

              <div className="mx-0.5 h-4 w-px bg-border" />

              <Tooltip content="Bullet List" side="bottom">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Bullet list"
                  aria-pressed={toolbarState.bulletList}
                  onClick={() => editor.chain().focus().toggleBulletList().run()}
                  className={cn(toolbarState.bulletList && "bg-surface-hover text-foreground")}
                >
                  <List className="size-3.5" />
                </Button>
              </Tooltip>

              <Tooltip content="Numbered List" side="bottom">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Ordered list"
                  aria-pressed={toolbarState.orderedList}
                  onClick={() => editor.chain().focus().toggleOrderedList().run()}
                  className={cn(toolbarState.orderedList && "bg-surface-hover text-foreground")}
                >
                  <ListOrdered className="size-3.5" />
                </Button>
              </Tooltip>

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

              <div className="mx-0.5 h-4 w-px bg-border" />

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
            </>
          ) : (
            <span className="ml-1 font-mono text-[10px] text-foreground-subtle/60">Markdown source</span>
          )}
        </div>

        {/* Save Status, Outline Toggle & Manual Save Control */}
        <div className="flex shrink-0 items-center gap-2">
          <Tooltip content={gutterOpen ? "Hide Section Outline" : "Show Section Outline"} side="bottom">
            <Button
              variant="ghost"
              size="xs"
              aria-label="Toggle section outline"
              aria-pressed={gutterOpen}
              onClick={() => setGutterOpen(open => !open)}
              className={cn(gutterOpen && "bg-surface-hover text-foreground")}
            >
              <ListTree className="size-3" />
              <span className="hidden sm:inline">Outline</span>
              {sectionGutter.length > 0 ? (
                <span className="font-mono text-[10px] text-muted-foreground">{sectionGutter.length}</span>
              ) : null}
            </Button>
          </Tooltip>

          <div className="h-3.5 w-px bg-border" />

          {conflictFile ? (
            <span className="inline-flex items-center gap-1 font-mono text-[10px] font-medium text-status-warn">
              <AlertTriangle className="size-3" />
              <span>Conflict</span>
            </span>
          ) : isSaving ? (
            <span className="inline-flex items-center gap-1 font-mono text-[10px] text-muted-foreground">
              <Loader2 className="size-3 animate-spin" />
              <span>Saving...</span>
            </span>
          ) : isDirty ? (
            <>
              <span className="inline-flex items-center gap-1.5 font-mono text-[10px] text-status-warn">
                <span className="size-1.5 rounded-full bg-status-warn" />
                <span>Unsaved</span>
              </span>
              <Tooltip content="Save to disk (⌘S)" side="bottom">
                <Button variant="secondary" size="xs" onClick={() => void performSave()}>
                  <Save className="size-3" />
                  <span>Save</span>
                </Button>
              </Tooltip>
            </>
          ) : (
            <span className="inline-flex items-center gap-1 font-mono text-[10px] text-status-ok">
              <Check className="size-3" />
              <span>Saved</span>
            </span>
          )}
        </div>
      </div>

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
                "h-6 min-w-0 flex-1 rounded border bg-background px-2 font-mono text-xs text-foreground placeholder:text-foreground-subtle/50 outline-none focus:border-ring",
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
            <p role="alert" className="pl-5 text-[11px] text-destructive">
              {linkError}
            </p>
          ) : null}
        </form>
      ) : null}

      {/* Explicit Confirmation Bar Before Switching Lossy Markdown Into Rich View */}
      {mode === "source" && pendingRichSwitchReasons !== null ? (
        <div
          role="alert"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-status-warn/40 bg-accent-warm-soft px-4 py-2 text-xs text-foreground"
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
          className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-panel/30 px-4 py-1.5 text-[11px] text-foreground-subtle/75"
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
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-status-warn/40 bg-accent-warm-soft px-4 py-2 text-xs text-foreground"
        >
          <div className="flex min-w-0 items-center gap-2">
            <AlertTriangle className="size-4 shrink-0 text-status-warn" />
            <span className="leading-snug">
              <strong className="font-medium">File changed on disk:</strong>{" "}
              <code className="rounded bg-background/70 px-1 py-0.5 font-mono text-[11px]">{file.path}</code>. Autosave
              is paused.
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
          className="flex shrink-0 items-center justify-between gap-2 border-b border-destructive/30 bg-destructive/10 px-4 py-1.5 text-xs text-destructive"
        >
          <span className="truncate">{saveError}</span>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button variant="outline" size="xs" onClick={() => void performSave()}>
              Retry
            </Button>
            <button
              type="button"
              aria-label="Dismiss save error"
              onClick={() => setSaveError(null)}
              className="rounded p-0.5 hover:bg-destructive/15"
            >
              <X className="size-3" />
            </button>
          </div>
        </div>
      ) : null}

      {/* Editor Surface + Collapsible Blueprint Section Gutter */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {gutterOpen ? (
          <aside
            aria-label="Draft section outline"
            className="hidden w-52 shrink-0 flex-col border-r border-border bg-panel/45 sm:flex"
          >
            <div className="flex h-8 shrink-0 items-center justify-between border-b border-border/70 px-2.5">
              <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                Sections
              </span>
              <span className="font-mono text-[10px] text-muted-foreground">{sectionGutter.length}</span>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1.5">
              {sectionGutter.length === 0 ? (
                <p className="px-2 py-4 text-[11px] leading-relaxed text-foreground-subtle/65">No headings yet.</p>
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
                            isLinked
                              ? `${item.title} (${statusDot.label} · line ${item.startLine})`
                              : `${item.title} (${statusDot.label} · open in Blueprint)`
                          }
                          className={cn(
                            "flex min-w-0 flex-1 items-center gap-1.5 rounded-sm py-1 pr-1.5 text-left text-[11px] transition-colors",
                            isActive
                              ? "bg-accent-warm-soft/80 font-medium text-foreground"
                              : "text-foreground/80 hover:bg-surface-hover/75 hover:text-foreground",
                            !isLinked && "italic text-muted-foreground"
                          )}
                        >
                          <span
                            aria-label={statusDot.label}
                            className={cn("size-1.5 shrink-0 rounded-full", statusDot.dotClass)}
                          />
                          <span className="shrink-0 font-mono text-[9px] text-muted-foreground">
                            H{item.headingLevel}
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

        <div className="min-h-0 flex-1 overflow-y-auto">
          {mode === "source" ? (
            <div className="mx-auto flex h-full w-full max-w-4xl flex-col gap-2 px-6 py-5">
              {sourceSelection.length > 0 && onTargetSelection ? (
                <div className="flex shrink-0 items-center justify-between gap-2 rounded-md border border-accent-warm/40 bg-accent-warm-soft/80 px-3 py-1.5 text-xs">
                  <span className="min-w-0 truncate font-mono text-[11px] text-foreground">
                    Selected: &ldquo;
                    {sourceSelection.replace(/\s+/g, " ").length > 56
                      ? `${sourceSelection.replace(/\s+/g, " ").slice(0, 55)}…`
                      : sourceSelection.replace(/\s+/g, " ")}
                    &rdquo;
                  </span>
                  <Button
                    variant="accent"
                    size="xs"
                    onMouseDown={event => event.preventDefault()}
                    onClick={handleAskAiAboutSourceSelection}
                    className="shrink-0"
                  >
                    <Sparkles className="size-3" />
                    <span>Ask AI</span>
                    <kbd className="ml-0.5 rounded border border-accent-warm/30 bg-background/60 px-1 font-mono text-[9px]">
                      ⇧⌘L
                    </kbd>
                  </Button>
                </div>
              ) : null}
              <div className="flex min-h-[60vh] flex-1 overflow-hidden rounded-md border border-border bg-surface/65 transition-colors focus-within:border-border-strong">
                {showSourceLineNumbers ? (
                  <div
                    ref={sourceLineNumbersRef}
                    aria-hidden="true"
                    className="w-11 shrink-0 select-none overflow-hidden border-r border-border/70 bg-panel/60 py-4 pr-2.5 text-right font-mono text-[13px] leading-relaxed text-muted-foreground/70"
                  >
                    {Array.from({ length: Math.max(1, draftContent.split("\n").length) }, (_, idx) => (
                      <div key={idx + 1}>{idx + 1}</div>
                    ))}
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
                  spellCheck={false}
                  autoCapitalize="off"
                  autoCorrect="off"
                  aria-label={`Markdown source for ${file.path}`}
                  placeholder="Start writing..."
                  className="min-h-[60vh] w-full flex-1 resize-none bg-transparent p-4 font-mono text-[13px] leading-relaxed text-foreground placeholder:text-foreground-subtle/50 outline-none"
                />
              </div>
            </div>
          ) : (
            <div className="loreloom-editor mx-auto w-full px-8 py-9">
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
                      className="inline-flex items-center gap-1.5 rounded-sm bg-accent-warm-soft px-2 py-1 text-[11px] font-medium text-accent-warm transition-colors hover:bg-accent-warm/25"
                    >
                      <Sparkles className="size-3" />
                      <span>Ask AI</span>
                      <kbd className="rounded border border-accent-warm/30 bg-background/70 px-1 font-mono text-[9px] text-accent-warm">
                        ⇧⌘L
                      </kbd>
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
  )
}
