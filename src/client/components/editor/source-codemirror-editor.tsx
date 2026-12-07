import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands"
import { markdown, markdownLanguage } from "@codemirror/lang-markdown"
import { bracketMatching, indentOnInput } from "@codemirror/language"
import { Compartment, EditorState, RangeSetBuilder, StateEffect, StateField } from "@codemirror/state"
import type { Range } from "@codemirror/state"
import {
  Decoration,
  EditorView,
  GutterMarker,
  drawSelection,
  gutterLineClass,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  placeholder as cmPlaceholder,
} from "@codemirror/view"
import type { DecorationSet } from "@codemirror/view"
import { useCallback, useEffect, useImperativeHandle, useRef } from "react"
import type { Ref } from "react"
import { SOURCE_CODE_LANGUAGES } from "@/lib/codemirror/source-languages"
import { SOURCE_THEME_EXTENSIONS } from "@/lib/codemirror/source-theme"
import type { StringMatchRange } from "@/lib/find-highlight-extension"
import { FIND_MATCH_ACTIVE_CLASS, FIND_MATCH_CLASS } from "@/lib/find-highlight-extension"

export interface SourceHighlightRanges {
  focusRange: [number, number] | null
  targetRange: [number, number] | null
}

export interface SourceFindHighlightState {
  matches: readonly StringMatchRange[]
  activeIndex: number
}

export interface SourceCodeMirrorHandle {
  focus: () => void
  getSelectedText: () => string
  focusLine: (startLine: number, options?: { column?: number; matchLength?: number }) => void
  scrollLineIntoViewPassive: (startLine: number) => void
  revealRange: (start: number, end: number) => void
  replaceRange: (from: number, to: number, text: string) => void
  replaceRanges: (matches: readonly StringMatchRange[], text: string) => void
}

export interface SourceSelectionInfo {
  text: string
  /** 1-based line number where the non-empty selection starts, or `null` when empty. */
  startLine: number | null
}

export interface SourceCodeMirrorEditorProps {
  ref?: Ref<SourceCodeMirrorHandle>
  /** Stable per-file identity; changing it resets `EditorState` so Undo never leaks across files. */
  documentKey: string
  value: string
  filePath: string
  showLineNumbers: boolean
  wordWrap: boolean
  sectionHighlights: SourceHighlightRanges
  findHighlight: SourceFindHighlightState
  placeholder?: string
  onChange: (nextValue: string) => void
  onSelectionChange?: (selection: SourceSelectionInfo) => void
  /** Reports the 1-based line under the active cursor while Source mode has focus. */
  onCursorLineChange?: (lineNumber: number) => void
  /** Invoked once the CodeMirror view has mounted so deferred lazy jumps can run immediately. */
  onReady?: () => void
}

function createSourceMarkdownLanguage() {
  return markdown({
    base: markdownLanguage,
    codeLanguages: [...SOURCE_CODE_LANGUAGES],
  })
}

function detectLineSeparator(value: string): "\r\n" | "\n" {
  return value.includes("\r\n") ? "\r\n" : "\n"
}

class SectionGutterMarker extends GutterMarker {
  readonly elementClass: string

  constructor(elementClass: string) {
    super()
    this.elementClass = elementClass
  }

  override eq(other: GutterMarker): boolean {
    return other instanceof SectionGutterMarker && other.elementClass === this.elementClass
  }
}

const FOCUS_GUTTER_MARKER = new SectionGutterMarker("loreloom-cm-gutter-focus")
const TARGET_GUTTER_MARKER = new SectionGutterMarker("loreloom-cm-gutter-target")
const FOCUS_LINE_DECO = Decoration.line({ class: "loreloom-cm-line-focus" })
const TARGET_LINE_DECO = Decoration.line({ class: "loreloom-cm-line-target" })

const setSectionHighlightEffect = StateEffect.define<SourceHighlightRanges>()
const setFindHighlightEffect = StateEffect.define<SourceFindHighlightState>()

function isLineInRange(line: number, range: [number, number] | null): boolean {
  return range !== null && line >= range[0] && line <= range[1]
}

const sectionRangeField = StateField.define<SourceHighlightRanges>({
  create: () => ({ focusRange: null, targetRange: null }),
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setSectionHighlightEffect)) {
        return effect.value
      }
    }
    return value
  },
})

const sectionLineDecorations = EditorView.decorations.compute([sectionRangeField], state => {
  const { focusRange, targetRange } = state.field(sectionRangeField)
  if (!focusRange && !targetRange) {
    return Decoration.none
  }
  const builder = new RangeSetBuilder<Decoration>()
  const totalLines = state.doc.lines
  for (let lineNo = 1; lineNo <= totalLines; lineNo += 1) {
    const inTarget = isLineInRange(lineNo, targetRange)
    const inFocus = !inTarget && isLineInRange(lineNo, focusRange)
    if (!inTarget && !inFocus) {
      continue
    }
    const line = state.doc.line(lineNo)
    builder.add(line.from, line.from, inTarget ? TARGET_LINE_DECO : FOCUS_LINE_DECO)
  }
  return builder.finish()
})

const sectionGutterClasses = gutterLineClass.compute([sectionRangeField], state => {
  const { focusRange, targetRange } = state.field(sectionRangeField)
  const builder = new RangeSetBuilder<GutterMarker>()
  if (!focusRange && !targetRange) {
    return builder.finish()
  }
  const totalLines = state.doc.lines
  for (let lineNo = 1; lineNo <= totalLines; lineNo += 1) {
    const inTarget = isLineInRange(lineNo, targetRange)
    const inFocus = !inTarget && isLineInRange(lineNo, focusRange)
    if (!inTarget && !inFocus) {
      continue
    }
    const line = state.doc.line(lineNo)
    builder.add(line.from, line.from, inTarget ? TARGET_GUTTER_MARKER : FOCUS_GUTTER_MARKER)
  }
  return builder.finish()
})

function buildFindHighlightDecorations(docLen: number, highlight: SourceFindHighlightState): DecorationSet {
  const { matches, activeIndex } = highlight
  if (matches.length === 0) {
    return Decoration.none
  }
  const clampedActive = ((activeIndex % matches.length) + matches.length) % matches.length
  const ranges: Range<Decoration>[] = []
  matches.forEach((match, idx) => {
    const from = Math.max(0, Math.min(docLen, match.start))
    const to = Math.max(from, Math.min(docLen, match.end))
    if (to > from) {
      ranges.push(
        Decoration.mark({
          class: idx === clampedActive ? `${FIND_MATCH_CLASS} ${FIND_MATCH_ACTIVE_CLASS}` : FIND_MATCH_CLASS,
        }).range(from, to)
      )
    }
  })
  return Decoration.set(ranges, true)
}

const findHighlightField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(decorations, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setFindHighlightEffect)) {
        return buildFindHighlightDecorations(tr.state.doc.length, effect.value)
      }
    }
    if (tr.docChanged) {
      return decorations.map(tr.changes)
    }
    return decorations
  },
  provide: field => EditorView.decorations.from(field),
})

/**
 * CodeMirror 6 Source mode editor for Loreloom, sharing the curated lazy language registry and
 * CSS-variable syntax theme with Milkdown Rich code blocks. Preserves CRLF/LF line endings via
 * `EditorState.lineSeparator` + `sliceDoc()`, isolates undo history per `documentKey`, and applies
 * Find & Replace edits as single undoable CodeMirror transactions.
 */
export function SourceCodeMirrorEditor({
  ref,
  documentKey,
  value,
  filePath,
  showLineNumbers,
  wordWrap,
  sectionHighlights,
  findHighlight,
  placeholder = "Start writing...",
  onChange,
  onSelectionChange,
  onCursorLineChange,
  onReady,
}: SourceCodeMirrorEditorProps) {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const viewRef = useRef<EditorView | null>(null)
  const isApplyingExternalRef = useRef(false)
  const onChangeRef = useRef(onChange)
  const onSelectionChangeRef = useRef(onSelectionChange)
  const onCursorLineChangeRef = useRef(onCursorLineChange)
  const onReadyRef = useRef(onReady)
  const lastReportedCursorLineRef = useRef<number | null>(null)
  const latestPropsRef = useRef({
    documentKey,
    value,
    filePath,
    showLineNumbers,
    wordWrap,
    sectionHighlights,
    findHighlight,
    placeholder,
  })
  const mountedDocumentKeyRef = useRef(documentKey)

  const lineSeparatorCompartmentRef = useRef(new Compartment())
  const lineNumbersCompartmentRef = useRef(new Compartment())
  const wrapCompartmentRef = useRef(new Compartment())
  const ariaLabelCompartmentRef = useRef(new Compartment())

  useEffect(() => {
    onChangeRef.current = onChange
    onSelectionChangeRef.current = onSelectionChange
    onCursorLineChangeRef.current = onCursorLineChange
    onReadyRef.current = onReady
    latestPropsRef.current = {
      documentKey,
      value,
      filePath,
      showLineNumbers,
      wordWrap,
      sectionHighlights,
      findHighlight,
      placeholder,
    }
  }, [
    documentKey,
    filePath,
    findHighlight,
    onChange,
    onCursorLineChange,
    onReady,
    onSelectionChange,
    placeholder,
    sectionHighlights,
    showLineNumbers,
    value,
    wordWrap,
  ])

  const createState = useCallback(
    (params: {
      docValue: string
      filePath: string
      showLineNumbers: boolean
      wordWrap: boolean
      placeholder: string
    }): EditorState =>
      EditorState.create({
        doc: params.docValue,
        extensions: [
          lineSeparatorCompartmentRef.current.of(EditorState.lineSeparator.of(detectLineSeparator(params.docValue))),
          history(),
          drawSelection(),
          indentOnInput(),
          bracketMatching(),
          highlightActiveLine(),
          highlightActiveLineGutter(),
          keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
          createSourceMarkdownLanguage(),
          cmPlaceholder(params.placeholder),
          sectionRangeField,
          sectionLineDecorations,
          sectionGutterClasses,
          findHighlightField,
          ...SOURCE_THEME_EXTENSIONS,
          lineNumbersCompartmentRef.current.of(params.showLineNumbers ? lineNumbers() : []),
          wrapCompartmentRef.current.of(params.wordWrap ? EditorView.lineWrapping : []),
          ariaLabelCompartmentRef.current.of(
            EditorView.contentAttributes.of({
              "aria-label": `Markdown source for ${params.filePath}`,
              spellcheck: "false",
            })
          ),
          EditorView.updateListener.of(update => {
            if (update.docChanged && !isApplyingExternalRef.current) {
              // Use `sliceDoc()` so `EditorState.lineSeparator` (`\r\n` vs `\n`) is preserved verbatim.
              onChangeRef.current(update.state.sliceDoc())
            }
            if (update.selectionSet || update.docChanged) {
              const { from, to } = update.state.selection.main
              const text = to > from ? update.state.sliceDoc(from, to).trim() : ""
              const startLine = text.length > 0 ? update.state.doc.lineAt(from).number : null
              onSelectionChangeRef.current?.({ text, startLine })
            }
            if (!update.view.hasFocus) {
              lastReportedCursorLineRef.current = null
            } else if (
              (update.selectionSet || update.focusChanged || update.docChanged) &&
              onCursorLineChangeRef.current
            ) {
              const cursorLine = update.state.doc.lineAt(update.state.selection.main.head).number
              if (cursorLine !== lastReportedCursorLineRef.current) {
                lastReportedCursorLineRef.current = cursorLine
                onCursorLineChangeRef.current(cursorLine)
              }
            }
          }),
        ],
      }),
    []
  )

  // Mount CodeMirror 6 once per Source session (cleanly destroyed on unmount / StrictMode replay).
  useEffect(() => {
    const host = hostRef.current
    if (!host) {
      return
    }
    const initial = latestPropsRef.current
    mountedDocumentKeyRef.current = initial.documentKey

    const state = createState({
      docValue: initial.value,
      filePath: initial.filePath,
      showLineNumbers: initial.showLineNumbers,
      wordWrap: initial.wordWrap,
      placeholder: initial.placeholder,
    })

    const view = new EditorView({ state, parent: host })
    viewRef.current = view
    view.dispatch({
      effects: [
        setSectionHighlightEffect.of(initial.sectionHighlights),
        setFindHighlightEffect.of(initial.findHighlight),
      ],
    })
    onReadyRef.current?.()

    return () => {
      if (viewRef.current === view) {
        viewRef.current = null
      }
      view.destroy()
    }
  }, [createState])

  // Recreate `EditorState` on file switch so Undo history and lineSeparator stay isolated per document.
  useEffect(() => {
    const view = viewRef.current
    if (!view || mountedDocumentKeyRef.current === documentKey) {
      return
    }
    mountedDocumentKeyRef.current = documentKey
    const next = latestPropsRef.current
    isApplyingExternalRef.current = true
    try {
      view.setState(
        createState({
          docValue: value,
          filePath: next.filePath,
          showLineNumbers: next.showLineNumbers,
          wordWrap: next.wordWrap,
          placeholder: next.placeholder,
        })
      )
      view.dispatch({
        effects: [setSectionHighlightEffect.of(next.sectionHighlights), setFindHighlightEffect.of(next.findHighlight)],
      })
    } finally {
      isApplyingExternalRef.current = false
    }
  }, [createState, documentKey, value])

  // Synchronize external value updates on the active file (SSE reload, discard) while preserving CRLF/LF.
  useEffect(() => {
    const view = viewRef.current
    if (!view) {
      return
    }
    if (view.state.sliceDoc() === value) {
      return
    }
    const nextSeparator = detectLineSeparator(value)
    isApplyingExternalRef.current = true
    try {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: value },
        ...(nextSeparator !== view.state.lineBreak
          ? { effects: lineSeparatorCompartmentRef.current.reconfigure(EditorState.lineSeparator.of(nextSeparator)) }
          : {}),
      })
    } finally {
      isApplyingExternalRef.current = false
    }
  }, [value])

  // Reconfigure line numbers, word wrap, and aria-label cleanly via CodeMirror Compartments.
  useEffect(() => {
    const view = viewRef.current
    if (!view) {
      return
    }
    view.dispatch({
      effects: lineNumbersCompartmentRef.current.reconfigure(showLineNumbers ? lineNumbers() : []),
    })
  }, [showLineNumbers])

  useEffect(() => {
    const view = viewRef.current
    if (!view) {
      return
    }
    view.dispatch({
      effects: wrapCompartmentRef.current.reconfigure(wordWrap ? EditorView.lineWrapping : []),
    })
  }, [wordWrap])

  useEffect(() => {
    const view = viewRef.current
    if (!view) {
      return
    }
    view.dispatch({
      effects: ariaLabelCompartmentRef.current.reconfigure(
        EditorView.contentAttributes.of({
          "aria-label": `Markdown source for ${filePath}`,
          spellcheck: "false",
        })
      ),
    })
  }, [filePath])

  useEffect(() => {
    const view = viewRef.current
    if (!view) {
      return
    }
    view.dispatch({
      effects: setSectionHighlightEffect.of(sectionHighlights),
    })
  }, [sectionHighlights])

  useEffect(() => {
    const view = viewRef.current
    if (!view) {
      return
    }
    view.dispatch({
      effects: setFindHighlightEffect.of(findHighlight),
    })
  }, [findHighlight])

  useImperativeHandle(
    ref,
    () => ({
      focus: () => {
        viewRef.current?.focus()
      },
      getSelectedText: () => {
        const view = viewRef.current
        if (!view) {
          return ""
        }
        const { from, to } = view.state.selection.main
        return to > from ? view.state.sliceDoc(from, to) : ""
      },
      focusLine: (startLine, options) => {
        const view = viewRef.current
        if (!view) {
          return
        }
        const clampedLine = Math.max(1, Math.min(view.state.doc.lines, startLine))
        const line = view.state.doc.line(clampedLine)
        const column = options?.column
        const matchLength = options?.matchLength
        const anchor =
          typeof column === "number" && column >= 1 && typeof matchLength === "number" && matchLength > 0
            ? Math.min(line.to, line.from + column - 1)
            : line.from
        const head =
          typeof column === "number" && column >= 1 && typeof matchLength === "number" && matchLength > 0
            ? Math.min(line.to, anchor + matchLength)
            : line.to
        view.dispatch({
          selection: { anchor, head },
          effects: EditorView.scrollIntoView(anchor, { y: "center" }),
        })
        view.focus()
      },
      scrollLineIntoViewPassive: startLine => {
        const view = viewRef.current
        if (!view) {
          return
        }
        const clampedLine = Math.max(1, Math.min(view.state.doc.lines, startLine))
        const line = view.state.doc.line(clampedLine)
        // Dispatch scrollIntoView without changing selection or calling view.focus() so Blueprint inputs keep typing.
        view.dispatch({
          effects: EditorView.scrollIntoView(line.from, { y: "nearest" }),
        })
      },
      revealRange: (start, end) => {
        const view = viewRef.current
        if (!view) {
          return
        }
        const docLen = view.state.doc.length
        const anchor = Math.max(0, Math.min(docLen, start))
        const head = Math.max(anchor, Math.min(docLen, end))
        view.dispatch({
          selection: { anchor, head },
          effects: EditorView.scrollIntoView(anchor, { y: "center" }),
        })
      },
      replaceRange: (from, to, text) => {
        const view = viewRef.current
        if (!view) {
          return
        }
        const docLen = view.state.doc.length
        const safeFrom = Math.max(0, Math.min(docLen, from))
        const safeTo = Math.max(safeFrom, Math.min(docLen, to))
        view.dispatch({
          changes: { from: safeFrom, to: safeTo, insert: text },
          selection: { anchor: safeFrom + text.length },
          effects: EditorView.scrollIntoView(safeFrom, { y: "center" }),
        })
      },
      replaceRanges: (matches, text) => {
        const view = viewRef.current
        if (!view || matches.length === 0) {
          return
        }
        const docLen = view.state.doc.length
        // Dispatch all replacements in a single transaction so one Undo reverts Replace All cleanly.
        view.dispatch({
          changes: matches.map(match => {
            const safeFrom = Math.max(0, Math.min(docLen, match.start))
            const safeTo = Math.max(safeFrom, Math.min(docLen, match.end))
            return { from: safeFrom, to: safeTo, insert: text }
          }),
        })
      },
    }),
    []
  )

  return (
    <div
      ref={hostRef}
      data-loreloom-source-editor="codemirror"
      data-word-wrap={wordWrap ? "true" : "false"}
      className="loreloom-cm-source h-full min-h-0 w-full overflow-hidden bg-surface/40"
    />
  )
}

export default SourceCodeMirrorEditor
