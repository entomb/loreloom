import { baseKeymap } from "@milkdown/kit/prose/commands"
import { history, redo, undo } from "@milkdown/kit/prose/history"
import { keymap } from "@milkdown/kit/prose/keymap"
import type { Node as ProseMirrorNode } from "@milkdown/kit/prose/model"
import { Schema } from "@milkdown/kit/prose/model"
import { EditorState, Plugin, TextSelection } from "@milkdown/kit/prose/state"
import { Decoration, DecorationSet, EditorView } from "@milkdown/kit/prose/view"
import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react"
import type { Ref } from "react"
import { Hash, Sparkles, Terminal } from "lucide-react"
import type { ChatTarget, DiscoveredSkill, NodeStatus, SectionGutterItem } from "@shared/domain-types"
import { formatSectionHeadingLabel } from "@shared/domain-types"
import { filterChatCommands } from "@/lib/chat-commands"
import type { ChatCommandDefinition } from "@/lib/chat-commands"
import { docHasSubmittableContent, extractComposerSubmission } from "@/lib/chat-composer-submission"
import type { ChatComposerSubmission } from "@/lib/chat-composer-submission"
import { cn } from "@/lib/utils"

export type { ChatComposerSubmission } from "@/lib/chat-composer-submission"

const TRIGGER_SUFFIX_RE = /(^|\s)([/$#])([^\s]*)$/

const SECTION_STATUS_META: Record<NodeStatus, { dotClass: string; label: string }> = {
  synced: { dotClass: "bg-status-ok", label: "Synced" },
  draft: { dotClass: "bg-foreground/60", label: "Draft" },
  empty: { dotClass: "bg-muted-foreground/45", label: "Empty" },
  stale: { dotClass: "bg-status-warn", label: "Stale" },
  unlinked: { dotClass: "bg-destructive", label: "Unlinked" },
}

/** Minimal ProseMirror schema for the plain-text chat composer with inline `/`, `$`, `#` mention chips. */
export const chatComposerSchema = new Schema({
  nodes: {
    doc: { content: "paragraph+" },
    paragraph: {
      content: "inline*",
      toDOM: () => ["p", 0],
      parseDOM: [{ tag: "p" }],
    },
    text: { group: "inline" },
    hardBreak: {
      inline: true,
      group: "inline",
      selectable: false,
      toDOM: () => ["br"],
      parseDOM: [{ tag: "br" }],
    },
    mention: {
      inline: true,
      group: "inline",
      atom: true,
      selectable: true,
      attrs: {
        id: { default: "" },
        label: { default: "" },
        mentionSuggestionChar: { default: "@" },
      },
      parseDOM: [
        {
          tag: 'span[data-type="mention"]',
          getAttrs: dom => {
            if (!(dom instanceof HTMLElement)) {
              return false
            }
            return {
              id: dom.getAttribute("data-id") ?? "",
              label: dom.getAttribute("data-label") ?? "",
              mentionSuggestionChar: dom.getAttribute("data-mention-suggestion-char") ?? "@",
            }
          },
        },
      ],
      toDOM: node => {
        const char = String(node.attrs.mentionSuggestionChar ?? "@")
        const id = String(node.attrs.id ?? "")
        const label = String(node.attrs.label ?? id)
        return [
          "span",
          {
            "data-type": "mention",
            "data-id": id,
            "data-label": label,
            "data-mention-suggestion-char": char,
          },
          `${char}${label}`,
        ]
      },
    },
  },
})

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

export interface SuggestionTriggerMatch {
  kind: SuggestionKind
  char: "/" | "$" | "#"
  query: string
  from: number
  to: number
}

type ActiveSuggestionState =
  | { kind: "command"; trigger: SuggestionTriggerMatch; items: ChatCommandDefinition[] }
  | { kind: "skill"; trigger: SuggestionTriggerMatch; items: DiscoveredSkill[] }
  | { kind: "section"; trigger: SuggestionTriggerMatch; items: SectionGutterItem[] }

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
 * Detects an active `/`, `$`, or `#` suggestion token immediately preceding a collapsed cursor.
 * `/` only triggers at the start of a paragraph or immediately after a `hardBreak`; `#` requires an initialized workspace.
 */
export function detectSuggestionTrigger(
  state: EditorState,
  options: { workspaceInitialized: boolean }
): SuggestionTriggerMatch | null {
  if (!state.selection.empty) {
    return null
  }
  const { $from } = state.selection
  if ($from.parent.type.name !== "paragraph") {
    return null
  }

  // Scan the contiguous text run directly before the cursor within the current paragraph.
  const paragraphStart = $from.start()
  let segmentText = ""
  let segmentStartOffset = 0
  let atLineStart = true
  let offset = 0

  $from.parent.forEach(child => {
    const childEnd = offset + child.nodeSize
    if (offset >= $from.parentOffset) {
      offset = childEnd
      return
    }
    if (child.isText) {
      const sliceEnd = Math.min(child.nodeSize, $from.parentOffset - offset)
      segmentText += (child.text ?? "").slice(0, sliceEnd)
    } else {
      segmentText = ""
      segmentStartOffset = childEnd
      atLineStart = child.type.name === "hardBreak"
    }
    offset = childEnd
  })

  const match = TRIGGER_SUFFIX_RE.exec(segmentText)
  if (!match) {
    return null
  }
  const leadingWs = match[1] ?? ""
  const char = match[2] as "/" | "$" | "#"
  const query = match[3] ?? ""
  const triggerOffset = match.index + leadingWs.length

  if (char === "/") {
    if (!atLineStart || triggerOffset !== 0) {
      return null
    }
    return { kind: "command", char, query, from: paragraphStart + segmentStartOffset + triggerOffset, to: $from.pos }
  }

  // `$` and `#` require start-of-line or preceding whitespace so mid-word symbols (e.g. `foo#bar`) never trigger.
  if (leadingWs.length === 0 && (!atLineStart || triggerOffset !== 0)) {
    return null
  }

  if (char === "#") {
    if (!options.workspaceInitialized) {
      return null
    }
    return { kind: "section", char, query, from: paragraphStart + segmentStartOffset + triggerOffset, to: $from.pos }
  }

  return { kind: "skill", char, query, from: paragraphStart + segmentStartOffset + triggerOffset, to: $from.pos }
}

function createEmptyComposerDoc(): ProseMirrorNode {
  return chatComposerSchema.nodes.doc!.create(null, [chatComposerSchema.nodes.paragraph!.create()])
}

function createComposerDocFromText(text: string): ProseMirrorNode {
  const paragraphs = text
    .split("\n")
    .map(line =>
      line
        ? chatComposerSchema.nodes.paragraph!.create(null, [chatComposerSchema.text(line)])
        : chatComposerSchema.nodes.paragraph!.create()
    )
  return chatComposerSchema.nodes.doc!.create(null, paragraphs)
}

function focusComposerEnd(view: EditorView | null): void {
  if (!view || view.isDestroyed) {
    return
  }
  view.dispatch(view.state.tr.setSelection(TextSelection.atEnd(view.state.doc)))
  view.focus()
}

/**
 * Plain-text ProseMirror chat composer with inline `/`, `$`, and `#` autocomplete popups,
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

  const hostRef = useRef<HTMLDivElement | null>(null)
  const viewRef = useRef<EditorView | null>(null)
  const activeSuggestionRef = useRef<ActiveSuggestionState | null>(null)
  const dismissedTriggerRef = useRef<{ kind: SuggestionKind; from: number } | null>(null)
  const selectedIndexRef = useRef(0)
  const lastPrefillNonceRef = useRef(0)
  const listRefs = useRef<Array<HTMLButtonElement | null>>([])

  const runtimeRef = useRef({
    activeFilePath,
    disabled,
    isSubmitBlocked,
    placeholder,
    skills: enabledSkills,
    sections,
    workspaceInitialized,
    target,
    onCanSubmitChange,
    onSubmit,
  })
  const submitCurrentEditorRef = useRef<() => Promise<void>>(async () => {})

  useEffect(() => {
    runtimeRef.current = {
      activeFilePath,
      disabled,
      isSubmitBlocked,
      placeholder,
      skills: enabledSkills,
      sections,
      workspaceInitialized,
      target,
      onCanSubmitChange,
      onSubmit,
    }
  })

  const updateSuggestionState = useCallback((next: ActiveSuggestionState | null): void => {
    activeSuggestionRef.current = next
    setActiveSuggestion(next)
    selectedIndexRef.current = 0
    setSelectedIndex(0)
  }, [])

  const syncSuggestionFromState = useCallback(
    (state: EditorState): void => {
      const runtime = runtimeRef.current
      if (runtime.disabled) {
        dismissedTriggerRef.current = null
        if (activeSuggestionRef.current !== null) {
          updateSuggestionState(null)
        }
        return
      }

      const trigger = detectSuggestionTrigger(state, { workspaceInitialized: runtime.workspaceInitialized })
      if (!trigger) {
        dismissedTriggerRef.current = null
        if (activeSuggestionRef.current !== null) {
          updateSuggestionState(null)
        }
        return
      }

      const dismissed = dismissedTriggerRef.current
      if (dismissed && dismissed.kind === trigger.kind && dismissed.from === trigger.from) {
        return
      }
      dismissedTriggerRef.current = null

      if (trigger.kind === "command") {
        updateSuggestionState({
          kind: "command",
          trigger,
          items: filterChatCommands(trigger.query, { workspaceInitialized: runtime.workspaceInitialized }),
        })
        return
      }
      if (trigger.kind === "skill") {
        updateSuggestionState({
          kind: "skill",
          trigger,
          items: filterSkillsForQuery(runtime.skills, trigger.query),
        })
        return
      }
      updateSuggestionState({
        kind: "section",
        trigger,
        items: filterSectionsForQuery(runtime.sections, trigger.query),
      })
    },
    [updateSuggestionState]
  )

  const selectSuggestionItem = useCallback((suggestion: ActiveSuggestionState, index: number): boolean => {
    const view = viewRef.current
    const item = suggestion.items[index]
    if (!view || view.isDestroyed || !item) {
      return false
    }

    const attrs =
      suggestion.kind === "command"
        ? { id: (item as ChatCommandDefinition).id, label: (item as ChatCommandDefinition).id }
        : suggestion.kind === "skill"
          ? { id: (item as DiscoveredSkill).id, label: (item as DiscoveredSkill).name }
          : {
              id: (item as SectionGutterItem).nodeId,
              label: (item as SectionGutterItem).title || "Untitled section",
            }

    const { trigger } = suggestion
    const $to = view.state.doc.resolve(Math.min(trigger.to, view.state.doc.content.size))
    const endPos = $to.nodeAfter?.text?.startsWith(" ") ? trigger.to + 1 : trigger.to
    const mentionNode = chatComposerSchema.nodes.mention!.create({
      id: attrs.id,
      label: attrs.label,
      mentionSuggestionChar: trigger.char,
    })
    const spaceNode = chatComposerSchema.text(" ")
    const tr = view.state.tr.replaceWith(trigger.from, endPos, [mentionNode, spaceNode])
    const caretPos = Math.min(tr.doc.content.size, trigger.from + mentionNode.nodeSize + spaceNode.nodeSize)
    tr.setSelection(TextSelection.create(tr.doc, caretPos))

    dismissedTriggerRef.current = null
    view.dispatch(tr.scrollIntoView())
    view.focus()
    return true
  }, [])

  const resetComposerDoc = useCallback(
    (nextDoc: ProseMirrorNode): void => {
      const view = viewRef.current
      if (!view || view.isDestroyed) {
        return
      }
      dismissedTriggerRef.current = null
      view.updateState(EditorState.create({ doc: nextDoc, plugins: view.state.plugins }))
      runtimeRef.current.onCanSubmitChange(docHasSubmittableContent(nextDoc))
      updateSuggestionState(null)
    },
    [updateSuggestionState]
  )

  const submitCurrentEditor = useCallback(async () => {
    const view = viewRef.current
    const runtime = runtimeRef.current
    if (!view || view.isDestroyed || runtime.disabled || runtime.isSubmitBlocked) {
      return
    }
    const payload = extractComposerSubmission(view.state.doc, runtime.target, {
      workspaceInitialized: runtime.workspaceInitialized,
    })
    if (!payload) {
      return
    }

    const snapshotDoc = view.state.doc
    const submittedFilePath = runtime.activeFilePath
    resetComposerDoc(createEmptyComposerDoc())

    try {
      await runtimeRef.current.onSubmit(payload)
    } catch {
      // Restore draft only if the composer is still empty and the user has not switched files.
      const liveView = viewRef.current
      if (
        liveView &&
        !liveView.isDestroyed &&
        runtimeRef.current.activeFilePath === submittedFilePath &&
        !docHasSubmittableContent(liveView.state.doc)
      ) {
        resetComposerDoc(snapshotDoc)
      }
    }
  }, [resetComposerDoc])

  useEffect(() => {
    submitCurrentEditorRef.current = submitCurrentEditor
  }, [submitCurrentEditor])

  useEffect(() => {
    const host = hostRef.current
    if (!host) {
      return
    }

    const placeholderPlugin = new Plugin({
      props: {
        decorations: state => {
          const text = runtimeRef.current.placeholder
          if (!text || state.doc.childCount !== 1 || !state.doc.firstChild || state.doc.firstChild.content.size > 0) {
            return DecorationSet.empty
          }
          return DecorationSet.create(state.doc, [
            Decoration.node(0, state.doc.firstChild.nodeSize, {
              class: "is-editor-empty",
              "data-placeholder": text,
            }),
          ])
        },
      },
    })

    const initialState = EditorState.create({
      doc: createEmptyComposerDoc(),
      plugins: [
        history(),
        keymap({
          "Mod-z": undo,
          "Mod-y": redo,
          "Shift-Mod-z": redo,
        }),
        keymap(baseKeymap),
        placeholderPlugin,
      ],
    })

    const view = new EditorView(host, {
      state: initialState,
      editable: () => !runtimeRef.current.disabled,
      attributes: {
        role: "textbox",
        "aria-multiline": "true",
        "aria-label": "Article chat prompt",
      },
      dispatchTransaction: transaction => {
        const nextState = view.state.apply(transaction)
        view.updateState(nextState)
        if (transaction.docChanged) {
          runtimeRef.current.onCanSubmitChange(docHasSubmittableContent(nextState.doc))
        }
        if (transaction.docChanged || transaction.selectionSet) {
          syncSuggestionFromState(nextState)
        }
      },
      handleKeyDown: (currentView, event): boolean => {
        if (event.isComposing || currentView.composing || event.keyCode === 229) {
          return false
        }

        const suggestion = activeSuggestionRef.current
        if (suggestion) {
          if (event.key === "Escape") {
            event.preventDefault()
            dismissedTriggerRef.current = { kind: suggestion.kind, from: suggestion.trigger.from }
            updateSuggestionState(null)
            return true
          }
          if (event.key === "ArrowUp") {
            if (suggestion.items.length === 0) {
              return true
            }
            event.preventDefault()
            const nextIndex = (selectedIndexRef.current - 1 + suggestion.items.length) % suggestion.items.length
            selectedIndexRef.current = nextIndex
            setSelectedIndex(nextIndex)
            return true
          }
          if (event.key === "ArrowDown") {
            if (suggestion.items.length === 0) {
              return true
            }
            event.preventDefault()
            const nextIndex = (selectedIndexRef.current + 1) % suggestion.items.length
            selectedIndexRef.current = nextIndex
            setSelectedIndex(nextIndex)
            return true
          }
          if (event.key === "Enter" || event.key === "Tab") {
            event.preventDefault()
            if (suggestion.items.length > 0) {
              return selectSuggestionItem(suggestion, selectedIndexRef.current)
            }
            // Dismiss an empty suggestion popup cleanly without submitting incomplete `/...` text.
            dismissedTriggerRef.current = { kind: suggestion.kind, from: suggestion.trigger.from }
            updateSuggestionState(null)
            return true
          }
        }

        if (event.key !== "Enter") {
          return false
        }

        // Shift+Enter or Ctrl+Enter inserts a hard line break without submitting.
        if ((event.shiftKey || event.ctrlKey) && !event.metaKey && !event.altKey) {
          event.preventDefault()
          const hardBreak = chatComposerSchema.nodes.hardBreak!.create()
          currentView.dispatch(currentView.state.tr.replaceSelectionWith(hardBreak).scrollIntoView())
          return true
        }

        // Plain Enter (without modifiers) submits the message.
        if (!event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
          event.preventDefault()
          void submitCurrentEditorRef.current()
          return true
        }

        return false
      },
    })

    viewRef.current = view

    return () => {
      if (viewRef.current === view) {
        viewRef.current = null
      }
      view.destroy()
    }
  }, [selectSuggestionItem, syncSuggestionFromState, updateSuggestionState])

  useImperativeHandle(
    ref,
    () => ({
      submit: () => submitCurrentEditor(),
      focus: () => focusComposerEnd(viewRef.current),
      clear: () => resetComposerDoc(createEmptyComposerDoc()),
    }),
    [resetComposerDoc, submitCurrentEditor]
  )

  useEffect(() => {
    const view = viewRef.current
    if (!view || view.isDestroyed) {
      return
    }
    view.setProps({ editable: () => !disabled })
    if (disabled && activeSuggestionRef.current !== null) {
      updateSuggestionState(null)
    }
  }, [disabled, updateSuggestionState])

  // Refresh placeholder decoration or live suggestion items when props update while the composer is mounted.
  useEffect(() => {
    const view = viewRef.current
    if (!view || view.isDestroyed) {
      return
    }
    view.dispatch(view.state.tr.setMeta("addToHistory", false))
    if (activeSuggestionRef.current !== null) {
      syncSuggestionFromState(view.state)
    }
  }, [enabledSkills, placeholder, sections, syncSuggestionFromState, workspaceInitialized])

  useEffect(() => {
    const view = viewRef.current
    if (!view || view.isDestroyed || !prefill || prefill.nonce === lastPrefillNonceRef.current) {
      return
    }
    lastPrefillNonceRef.current = prefill.nonce
    resetComposerDoc(createComposerDocFromText(prefill.text))
    const frame = window.requestAnimationFrame(() => {
      focusComposerEnd(viewRef.current)
    })
    return () => {
      window.cancelAnimationFrame(frame)
    }
  }, [prefill, resetComposerDoc])

  useEffect(() => {
    if (focusNonce === 0) {
      return
    }
    const frame = window.requestAnimationFrame(() => {
      focusComposerEnd(viewRef.current)
    })
    return () => {
      window.cancelAnimationFrame(frame)
    }
  }, [focusNonce])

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
            {activeSuggestion.trigger.query ? (
              <span className="truncate font-mono lowercase text-foreground-subtle">
                {activeSuggestion.trigger.char}
                {activeSuggestion.trigger.query}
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
        ref={hostRef}
        className={cn("loreloom-chat-composer", disabled && "cursor-not-allowed opacity-70")}
        onClick={() => {
          if (!disabled) {
            viewRef.current?.focus()
          }
        }}
      />
    </div>
  )
}
