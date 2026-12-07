import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react"
import type { Ref } from "react"
import type { Editor, JSONContent } from "@tiptap/core"
import { mergeAttributes } from "@tiptap/core"
import { Mention } from "@tiptap/extension-mention"
import { Placeholder } from "@tiptap/extension-placeholder"
import type { Node as ProseMirrorNode } from "@tiptap/pm/model"
import { PluginKey } from "@tiptap/pm/state"
import { EditorContent, useEditor } from "@tiptap/react"
import { StarterKit } from "@tiptap/starter-kit"
import type { SuggestionKeyDownProps, SuggestionProps } from "@tiptap/suggestion"
import { Hash, Sparkles, Terminal } from "lucide-react"
import type { ChatTarget, DiscoveredSkill, NodeStatus, SectionGutterItem } from "@shared/domain-types"
import { formatSectionHeadingLabel } from "@shared/domain-types"
import { filterChatCommands } from "@/lib/chat-commands"
import type { ChatCommandDefinition } from "@/lib/chat-commands"
import { docHasSubmittableContent, extractComposerSubmission } from "@/lib/chat-composer-submission"
import type { ChatComposerSubmission } from "@/lib/chat-composer-submission"
import { cn } from "@/lib/utils"

export type { ChatComposerSubmission } from "@/lib/chat-composer-submission"

const COMMAND_PLUGIN_KEY = new PluginKey("chatCommand")
const SKILL_PLUGIN_KEY = new PluginKey("chatSkill")
const SECTION_PLUGIN_KEY = new PluginKey("chatSection")

interface ComposerRuntimeContext {
  placeholder: string
  skills: readonly DiscoveredSkill[]
  sections: readonly SectionGutterItem[]
  workspaceInitialized: boolean
}

const COMPOSER_CONTEXT = new WeakMap<Editor, ComposerRuntimeContext>()

const SECTION_STATUS_META: Record<NodeStatus, { dotClass: string; label: string }> = {
  synced: { dotClass: "bg-status-ok", label: "Synced" },
  draft: { dotClass: "bg-foreground/60", label: "Draft" },
  empty: { dotClass: "bg-muted-foreground/45", label: "Empty" },
  stale: { dotClass: "bg-status-warn", label: "Stale" },
  unlinked: { dotClass: "bg-destructive", label: "Unlinked" },
}

export interface ComposerPrefillRequest {
  text: string
  nonce: number
}

export interface ChatComposerHandle {
  submit: () => Promise<void>
  focus: () => void
  clear: () => void
}

export interface ChatComposerProps {
  ref?: Ref<ChatComposerHandle>
  activeFilePath?: string | null
  disabled: boolean
  isSubmitBlocked: boolean
  placeholder: string
  skills: readonly DiscoveredSkill[]
  sections: readonly SectionGutterItem[]
  workspaceInitialized?: boolean
  target: ChatTarget
  focusNonce?: number
  prefill?: ComposerPrefillRequest | null
  onCanSubmitChange: (canSubmit: boolean) => void
  onSubmit: (submission: ChatComposerSubmission) => Promise<void>
}

export type SuggestionKind = "command" | "skill" | "section"

interface MentionAttrsPayload {
  id: string
  label: string
}

type ActiveSuggestionState =
  | {
      kind: "command"
      pluginKey: PluginKey
      query: string
      items: ChatCommandDefinition[]
      command: (attrs: MentionAttrsPayload) => void
    }
  | {
      kind: "skill"
      pluginKey: PluginKey
      query: string
      items: DiscoveredSkill[]
      command: (attrs: MentionAttrsPayload) => void
    }
  | {
      kind: "section"
      pluginKey: PluginKey
      query: string
      items: SectionGutterItem[]
      command: (attrs: MentionAttrsPayload) => void
    }

/** Filters discovered skills to only enabled entries matching the `$` autocomplete query. */
export function filterSkillsForQuery(skills: readonly DiscoveredSkill[], query: string): DiscoveredSkill[] {
  const enabledSkills = skills.filter(skill => skill.enabled)
  const normalized = query.trim().toLowerCase()
  if (!normalized) {
    return enabledSkills
  }
  return enabledSkills.filter(
    skill =>
      skill.name.toLowerCase().includes(normalized) ||
      skill.id.toLowerCase().includes(normalized) ||
      skill.description.toLowerCase().includes(normalized) ||
      skill.sourceLabel.toLowerCase().includes(normalized)
  )
}

/** Returns the plain-English empty-state message for an active suggestion popup. */
export function getSuggestionEmptyMessage(kind: SuggestionKind, options?: { hasEnabledSkills?: boolean }): string {
  if (kind === "skill") {
    return options?.hasEnabledSkills
      ? "No matching enabled skills."
      : "No enabled skills. Turn on skills in Settings → Skills."
  }
  return `No matching ${getSuggestionHeaderLabel(kind).toLowerCase()}.`
}

function filterSectionsForQuery(sections: readonly SectionGutterItem[], query: string): SectionGutterItem[] {
  const normalized = query.trim().toLowerCase()
  if (!normalized) {
    return [...sections]
  }
  const compactQuery = normalized.replace(/\s+/g, "")
  return sections.filter(section => {
    const titleLower = section.title.toLowerCase()
    const compactTitle = titleLower.replace(/\s+/g, "")
    const levelTag = formatSectionHeadingLabel(section.headingLevel).toLowerCase()
    return titleLower.includes(normalized) || compactTitle.includes(compactQuery) || levelTag.includes(normalized)
  })
}

function isAnySuggestionPluginActive(
  editorState: ProseMirrorNode extends never ? never : Parameters<typeof COMMAND_PLUGIN_KEY.getState>[0]
): boolean {
  const commandState = COMMAND_PLUGIN_KEY.getState(editorState) as { active?: boolean } | undefined
  const skillState = SKILL_PLUGIN_KEY.getState(editorState) as { active?: boolean } | undefined
  const sectionState = SECTION_PLUGIN_KEY.getState(editorState) as { active?: boolean } | undefined
  return Boolean(commandState?.active || skillState?.active || sectionState?.active)
}

function getSuggestionHeaderLabel(kind: SuggestionKind): string {
  switch (kind) {
    case "command": {
      return "Commands"
    }
    case "skill": {
      return "Skills"
    }
    case "section": {
      return "Sections"
    }
  }
}

/**
 * Plain-text TipTap chat composer with inline `/`, `$`, and `#` autocomplete popups,
 * Enter-to-submit, Shift/Ctrl+Enter newlines, and structured command/skill/section extraction.
 */
export function ChatComposer({
  ref,
  activeFilePath = null,
  disabled,
  isSubmitBlocked,
  placeholder,
  skills,
  sections,
  workspaceInitialized = true,
  target,
  focusNonce = 0,
  prefill = null,
  onCanSubmitChange,
  onSubmit,
}: ChatComposerProps) {
  const [activeSuggestion, setActiveSuggestion] = useState<ActiveSuggestionState | null>(null)
  const [selectedIndex, setSelectedIndex] = useState(0)
  const enabledSkills = useMemo(() => skills.filter(skill => skill.enabled), [skills])

  const activeFilePathRef = useRef(activeFilePath)
  const targetRef = useRef(target)
  const workspaceInitializedRef = useRef(workspaceInitialized)
  const disabledRef = useRef(disabled)
  const isSubmitBlockedRef = useRef(isSubmitBlocked)
  const onCanSubmitChangeRef = useRef(onCanSubmitChange)
  const onSubmitRef = useRef(onSubmit)
  const activeSuggestionRef = useRef<ActiveSuggestionState | null>(null)
  const selectedIndexRef = useRef(0)
  const lastPrefillNonceRef = useRef(0)
  const listRefs = useRef<Array<HTMLButtonElement | null>>([])
  const editorRef = useRef<Editor | null>(null)
  const submitCurrentEditorRef = useRef<() => Promise<void>>(async () => {})

  useEffect(() => {
    activeFilePathRef.current = activeFilePath
    targetRef.current = target
    workspaceInitializedRef.current = workspaceInitialized
    disabledRef.current = disabled
    isSubmitBlockedRef.current = isSubmitBlocked
    onCanSubmitChangeRef.current = onCanSubmitChange
    onSubmitRef.current = onSubmit
  }, [activeFilePath, disabled, isSubmitBlocked, onCanSubmitChange, onSubmit, target, workspaceInitialized])

  const updateSuggestionState = useCallback((next: ActiveSuggestionState | null): void => {
    activeSuggestionRef.current = next
    setActiveSuggestion(next)
    selectedIndexRef.current = 0
    setSelectedIndex(0)
  }, [])

  const selectSuggestionItem = useCallback((suggestion: ActiveSuggestionState, index: number): boolean => {
    const item = suggestion.items[index]
    if (!item) {
      return false
    }
    if (suggestion.kind === "command") {
      const cmd = item as ChatCommandDefinition
      suggestion.command({ id: cmd.id, label: cmd.id })
      return true
    }
    if (suggestion.kind === "skill") {
      const skill = item as DiscoveredSkill
      suggestion.command({ id: skill.id, label: skill.name })
      return true
    }
    const section = item as SectionGutterItem
    suggestion.command({ id: section.nodeId, label: section.title || "Untitled section" })
    return true
  }, [])

  const createSuggestionRenderer = useCallback(
    <TItem,>(
      kind: SuggestionKind,
      pluginKey: PluginKey,
      toState: (props: SuggestionProps<TItem, MentionAttrsPayload>) => ActiveSuggestionState
    ) =>
      () => ({
        onStart: (props: SuggestionProps<TItem, MentionAttrsPayload>): void => {
          updateSuggestionState(toState(props))
        },
        onUpdate: (props: SuggestionProps<TItem, MentionAttrsPayload>): void => {
          updateSuggestionState(toState(props))
        },
        onKeyDown: ({ view, event }: SuggestionKeyDownProps): boolean => {
          const current = activeSuggestionRef.current
          if (!current || current.kind !== kind) {
            return false
          }

          if (event.key === "Escape") {
            updateSuggestionState(null)
            return true
          }

          if (event.key === "ArrowUp") {
            if (current.items.length === 0) {
              return true
            }
            event.preventDefault()
            const nextIndex = (selectedIndexRef.current - 1 + current.items.length) % current.items.length
            selectedIndexRef.current = nextIndex
            setSelectedIndex(nextIndex)
            return true
          }

          if (event.key === "ArrowDown") {
            if (current.items.length === 0) {
              return true
            }
            event.preventDefault()
            const nextIndex = (selectedIndexRef.current + 1) % current.items.length
            selectedIndexRef.current = nextIndex
            setSelectedIndex(nextIndex)
            return true
          }

          if (event.key === "Enter" || event.key === "Tab") {
            event.preventDefault()
            if (current.items.length > 0) {
              return selectSuggestionItem(current, selectedIndexRef.current)
            }
            // Dismiss an empty suggestion popup cleanly without submitting incomplete `/...` text.
            view.dispatch(view.state.tr.setMeta(pluginKey, { exit: true }))
            updateSuggestionState(null)
            return true
          }

          return false
        },
        onExit: (): void => {
          if (activeSuggestionRef.current?.kind === kind) {
            updateSuggestionState(null)
          }
        },
      }),
    [selectSuggestionItem, updateSuggestionState]
  )

  const extensions = useMemo(
    () => [
      StarterKit.configure({
        blockquote: false,
        bold: false,
        bulletList: false,
        code: false,
        codeBlock: false,
        dropcursor: false,
        gapcursor: false,
        heading: false,
        horizontalRule: false,
        italic: false,
        link: false,
        listItem: false,
        listKeymap: false,
        orderedList: false,
        strike: false,
        trailingNode: false,
        underline: false,
      }),
      Placeholder.configure({
        placeholder: ({ editor: currentEditor }) => COMPOSER_CONTEXT.get(currentEditor)?.placeholder ?? "",
      }),
      Mention.configure({
        deleteTriggerWithBackspace: false,
        renderText: ({ node }) =>
          `${String(node.attrs.mentionSuggestionChar ?? "@")}${String(node.attrs.label ?? node.attrs.id ?? "")}`,
        renderHTML: ({ options, node }) => [
          "span",
          mergeAttributes(options.HTMLAttributes),
          `${String(node.attrs.mentionSuggestionChar ?? "@")}${String(node.attrs.label ?? node.attrs.id ?? "")}`,
        ],
        suggestions: [
          {
            pluginKey: COMMAND_PLUGIN_KEY,
            char: "/",
            startOfLine: true,
            allow: ({ state, range }) => {
              const $from = state.doc.resolve(range.from)
              return $from.parentOffset === 0 || $from.nodeBefore?.type.name === "hardBreak"
            },
            items: ({ editor: currentEditor, query }) =>
              filterChatCommands(query, {
                workspaceInitialized: COMPOSER_CONTEXT.get(currentEditor)?.workspaceInitialized ?? true,
              }),
            command: ({ editor: tiptapEditor, range, props }) => {
              const nodeAfter = tiptapEditor.view.state.selection.$to.nodeAfter
              const adjustedRange = nodeAfter?.text?.startsWith(" ") ? { from: range.from, to: range.to + 1 } : range
              tiptapEditor
                .chain()
                .focus()
                .insertContentAt(adjustedRange, [
                  {
                    type: "mention",
                    attrs: {
                      id: props.id,
                      label: props.label,
                      mentionSuggestionChar: "/",
                    },
                  },
                  { type: "text", text: " " },
                ])
                .run()
            },
            render: createSuggestionRenderer<ChatCommandDefinition>("command", COMMAND_PLUGIN_KEY, props => ({
              kind: "command",
              pluginKey: COMMAND_PLUGIN_KEY,
              query: props.query,
              items: props.items,
              command: props.command,
            })),
          },
          {
            pluginKey: SKILL_PLUGIN_KEY,
            char: "$",
            items: ({ editor: currentEditor, query }) =>
              filterSkillsForQuery(COMPOSER_CONTEXT.get(currentEditor)?.skills ?? [], query),
            command: ({ editor: tiptapEditor, range, props }) => {
              const nodeAfter = tiptapEditor.view.state.selection.$to.nodeAfter
              const adjustedRange = nodeAfter?.text?.startsWith(" ") ? { from: range.from, to: range.to + 1 } : range
              tiptapEditor
                .chain()
                .focus()
                .insertContentAt(adjustedRange, [
                  {
                    type: "mention",
                    attrs: {
                      id: props.id,
                      label: props.label,
                      mentionSuggestionChar: "$",
                    },
                  },
                  { type: "text", text: " " },
                ])
                .run()
            },
            render: createSuggestionRenderer<DiscoveredSkill>("skill", SKILL_PLUGIN_KEY, props => ({
              kind: "skill",
              pluginKey: SKILL_PLUGIN_KEY,
              query: props.query,
              items: props.items,
              command: props.command,
            })),
          },
          {
            pluginKey: SECTION_PLUGIN_KEY,
            char: "#",
            allow: ({ editor: currentEditor }) => COMPOSER_CONTEXT.get(currentEditor)?.workspaceInitialized ?? true,
            items: ({ editor: currentEditor, query }) =>
              filterSectionsForQuery(COMPOSER_CONTEXT.get(currentEditor)?.sections ?? [], query),
            command: ({ editor: tiptapEditor, range, props }) => {
              const nodeAfter = tiptapEditor.view.state.selection.$to.nodeAfter
              const adjustedRange = nodeAfter?.text?.startsWith(" ") ? { from: range.from, to: range.to + 1 } : range
              tiptapEditor
                .chain()
                .focus()
                .insertContentAt(adjustedRange, [
                  {
                    type: "mention",
                    attrs: {
                      id: props.id,
                      label: props.label,
                      mentionSuggestionChar: "#",
                    },
                  },
                  { type: "text", text: " " },
                ])
                .run()
            },
            render: createSuggestionRenderer<SectionGutterItem>("section", SECTION_PLUGIN_KEY, props => ({
              kind: "section",
              pluginKey: SECTION_PLUGIN_KEY,
              query: props.query,
              items: props.items,
              command: props.command,
            })),
          },
        ],
      }),
    ],
    [createSuggestionRenderer]
  )

  const editor: Editor | null = useEditor(
    {
      extensions,
      editable: !disabled,
      editorProps: {
        attributes: {
          role: "textbox",
          "aria-multiline": "true",
          "aria-label": "Article chat prompt",
        },
        handleKeyDown: (view, event): boolean => {
          if (event.key !== "Enter") {
            return false
          }

          // Defer Enter to suggestion popup or active IME composition first.
          if (event.isComposing || view.composing || event.keyCode === 229) {
            return false
          }
          if (isAnySuggestionPluginActive(view.state)) {
            return false
          }

          // Shift+Enter or Ctrl+Enter inserts a hard line break without submitting.
          if ((event.shiftKey || event.ctrlKey) && !event.metaKey && !event.altKey) {
            event.preventDefault()
            return editorRef.current?.commands.setHardBreak() ?? false
          }

          // Plain Enter (without modifiers) submits the message.
          if (!event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
            event.preventDefault()
            void submitCurrentEditorRef.current()
            return true
          }

          return false
        },
      },
      onUpdate: ({ editor: updatedEditor }) => {
        onCanSubmitChangeRef.current(docHasSubmittableContent(updatedEditor.state.doc))
      },
    },
    [extensions]
  )

  const submitCurrentEditor = useCallback(async () => {
    if (!editor || disabledRef.current || isSubmitBlockedRef.current) {
      return
    }
    const payload = extractComposerSubmission(editor.state.doc, targetRef.current, {
      workspaceInitialized: workspaceInitializedRef.current,
    })
    if (!payload) {
      return
    }

    const snapshotJson: JSONContent = editor.getJSON()
    const submittedFilePath = activeFilePathRef.current
    editor.commands.clearContent(false)
    onCanSubmitChangeRef.current(false)
    updateSuggestionState(null)

    try {
      await onSubmitRef.current(payload)
    } catch {
      // Restore draft only if the composer is still empty and the user has not switched files.
      if (
        !editor.isDestroyed &&
        activeFilePathRef.current === submittedFilePath &&
        !docHasSubmittableContent(editor.state.doc)
      ) {
        editor.commands.setContent(snapshotJson, { emitUpdate: false })
        onCanSubmitChangeRef.current(docHasSubmittableContent(editor.state.doc))
      }
    }
  }, [editor, updateSuggestionState])

  useEffect(() => {
    editorRef.current = editor
    submitCurrentEditorRef.current = submitCurrentEditor
  }, [editor, submitCurrentEditor])

  useImperativeHandle(
    ref,
    () => ({
      submit: () => submitCurrentEditor(),
      focus: () => {
        editor?.commands.focus("end")
      },
      clear: () => {
        if (!editor) {
          return
        }
        editor.commands.clearContent(false)
        onCanSubmitChangeRef.current(false)
        updateSuggestionState(null)
      },
    }),
    [editor, submitCurrentEditor, updateSuggestionState]
  )

  useEffect(() => {
    if (!editor) {
      return
    }
    editor.setEditable(!disabled, false)
  }, [disabled, editor])

  useEffect(() => {
    if (!editor) {
      return
    }
    const previousPlaceholder = COMPOSER_CONTEXT.get(editor)?.placeholder
    COMPOSER_CONTEXT.set(editor, { placeholder, skills: enabledSkills, sections, workspaceInitialized })
    // Dispatch a ProseMirror refresh transaction only when the placeholder string actually changed.
    if (previousPlaceholder !== placeholder) {
      editor.view.dispatch(editor.state.tr)
    }
  }, [editor, enabledSkills, placeholder, sections, workspaceInitialized])

  useEffect(() => {
    if (!editor || !prefill || prefill.nonce === lastPrefillNonceRef.current) {
      return
    }
    lastPrefillNonceRef.current = prefill.nonce
    const content: JSONContent = {
      type: "doc",
      content: prefill.text
        .split("\n")
        .map(line => (line ? { type: "paragraph", content: [{ type: "text", text: line }] } : { type: "paragraph" })),
    }
    editor.commands.setContent(content, { emitUpdate: false })
    onCanSubmitChangeRef.current(docHasSubmittableContent(editor.state.doc))
    const frame = window.requestAnimationFrame(() => {
      editor.commands.focus("end")
    })
    return () => {
      window.cancelAnimationFrame(frame)
    }
  }, [editor, prefill])

  useEffect(() => {
    if (!editor || focusNonce === 0) {
      return
    }
    const frame = window.requestAnimationFrame(() => {
      editor.commands.focus("end")
    })
    return () => {
      window.cancelAnimationFrame(frame)
    }
  }, [editor, focusNonce])

  useEffect(() => {
    if (!activeSuggestion) {
      return
    }
    const activeButton = listRefs.current[selectedIndex]
    activeButton?.scrollIntoView({ block: "nearest" })
  }, [activeSuggestion, selectedIndex])

  return (
    <div className="relative">
      {activeSuggestion ? (
        <div
          role="listbox"
          aria-label={`${getSuggestionHeaderLabel(activeSuggestion.kind)} suggestions`}
          className="elevation-active absolute right-0 bottom-full left-0 z-40 mb-2 overflow-hidden rounded-md border border-border-strong bg-surface text-sm"
        >
          <div className="flex items-center justify-between border-b border-border/70 bg-panel/75 px-2.5 py-1 text-xs font-medium tracking-wide text-muted-foreground uppercase">
            <span>{getSuggestionHeaderLabel(activeSuggestion.kind)}</span>
            {activeSuggestion.query ? (
              <span className="truncate font-mono lowercase text-foreground-subtle">
                {activeSuggestion.kind === "command" ? "/" : activeSuggestion.kind === "skill" ? "$" : "#"}
                {activeSuggestion.query}
              </span>
            ) : null}
          </div>

          <div className="max-h-56 overflow-y-auto p-1">
            {activeSuggestion.items.length === 0 ? (
              <div className="px-2 py-2 text-xs text-foreground-subtle/70">
                {getSuggestionEmptyMessage(activeSuggestion.kind, {
                  hasEnabledSkills: enabledSkills.length > 0,
                })}
              </div>
            ) : activeSuggestion.kind === "command" ? (
              activeSuggestion.items.map((item, index) => {
                const isActive = index === selectedIndex
                return (
                  <button
                    key={item.id}
                    ref={el => {
                      listRefs.current[index] = el
                    }}
                    type="button"
                    role="option"
                    aria-selected={isActive}
                    onMouseDown={event => event.preventDefault()}
                    onMouseEnter={() => {
                      selectedIndexRef.current = index
                      setSelectedIndex(index)
                    }}
                    onClick={() => selectSuggestionItem(activeSuggestion, index)}
                    className={cn(
                      "flex w-full items-start gap-2 rounded px-2 py-1.5 text-left transition-colors",
                      isActive ? "bg-accent-warm-soft text-foreground" : "text-foreground hover:bg-surface-hover"
                    )}
                  >
                    <Terminal className="mt-0.5 size-3.5 shrink-0 text-accent-warm" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="font-mono text-xs font-semibold text-accent-warm">{item.slash}</span>
                        <span className="truncate text-xs font-medium text-foreground">{item.label}</span>
                      </div>
                      <p className="truncate text-xs text-muted-foreground">{item.description}</p>
                    </div>
                  </button>
                )
              })
            ) : activeSuggestion.kind === "skill" ? (
              activeSuggestion.items.map((item, index) => {
                const isActive = index === selectedIndex
                return (
                  <button
                    key={item.id}
                    ref={el => {
                      listRefs.current[index] = el
                    }}
                    type="button"
                    role="option"
                    aria-selected={isActive}
                    onMouseDown={event => event.preventDefault()}
                    onMouseEnter={() => {
                      selectedIndexRef.current = index
                      setSelectedIndex(index)
                    }}
                    onClick={() => selectSuggestionItem(activeSuggestion, index)}
                    className={cn(
                      "flex w-full items-start gap-2 rounded px-2 py-1.5 text-left transition-colors",
                      isActive ? "bg-accent-warm-soft text-foreground" : "text-foreground hover:bg-surface-hover"
                    )}
                  >
                    <Sparkles className="mt-0.5 size-3.5 shrink-0 text-accent-warm" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="truncate font-mono text-xs font-medium text-foreground">${item.name}</span>
                        <span className="shrink-0 truncate text-xs text-foreground-subtle/75">{item.sourceLabel}</span>
                      </div>
                      {item.description ? (
                        <p className="truncate text-xs text-muted-foreground">{item.description}</p>
                      ) : null}
                    </div>
                  </button>
                )
              })
            ) : (
              activeSuggestion.items.map((item, index) => {
                const isActive = index === selectedIndex
                const statusMeta = SECTION_STATUS_META[item.status]
                return (
                  <button
                    key={item.nodeId}
                    ref={el => {
                      listRefs.current[index] = el
                    }}
                    type="button"
                    role="option"
                    aria-selected={isActive}
                    onMouseDown={event => event.preventDefault()}
                    onMouseEnter={() => {
                      selectedIndexRef.current = index
                      setSelectedIndex(index)
                    }}
                    onClick={() => selectSuggestionItem(activeSuggestion, index)}
                    className={cn(
                      "flex w-full items-center gap-2 rounded px-2 py-1.5 text-left transition-colors",
                      isActive ? "bg-accent-warm-soft text-foreground" : "text-foreground hover:bg-surface-hover"
                    )}
                  >
                    <Hash className="size-3 shrink-0 text-muted-foreground" />
                    <span className="shrink-0 rounded border border-border/70 bg-panel px-1 py-px font-mono text-xs text-muted-foreground">
                      {formatSectionHeadingLabel(item.headingLevel)}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                      {item.title || "Untitled section"}
                    </span>
                    <span
                      className="flex shrink-0 items-center gap-1 text-xs text-foreground-subtle/75"
                      title={statusMeta.label}
                    >
                      <span className={cn("size-1.5 rounded-full", statusMeta.dotClass)} />
                      <span>{statusMeta.label}</span>
                    </span>
                  </button>
                )
              })
            )}
          </div>

          <div className="flex items-center justify-between border-t border-border/60 bg-panel/60 px-2.5 py-1 text-xs text-foreground-subtle/65">
            <span>↑↓ navigate · ↵ select</span>
            <span>esc close</span>
          </div>
        </div>
      ) : null}

      <div
        className={cn("loreloom-chat-composer", disabled && "cursor-not-allowed opacity-70")}
        onClick={() => {
          if (!disabled) {
            editor?.commands.focus()
          }
        }}
      >
        <EditorContent editor={editor} />
      </div>
    </div>
  )
}
