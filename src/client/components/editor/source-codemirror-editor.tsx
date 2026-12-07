import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands"
import { markdown as markdownLang } from "@codemirror/lang-markdown"
import { bracketMatching, indentOnInput } from "@codemirror/language"
import { languages as codeMirrorLanguages } from "@codemirror/language-data"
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
import { useEffect, useImperativeHandle, useRef } from "react"
import type { Ref } from "react"
import type { ThemeId } from "@shared/domain-types"
import type { StringMatchRange } from "@/lib/find-highlight-extension"
import { FIND_MATCH_ACTIVE_CLASS, FIND_MATCH_CLASS } from "@/lib/find-highlight-extension"
import { createLoreloomCodeMirrorTheme } from "@/lib/milkdown/codemirror-theme"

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
}

export interface SourceCodeMirrorEditorProps {
  ref?: Ref<SourceCodeMirrorHandle>
  value: string
  filePath: string
  themeId: ThemeId
  showLineNumbers: boolean
  wordWrap: boolean
  sectionHighlights: SourceHighlightRanges
  findHighlight: SourceFindHighlightState
  placeholder?: string
  onChange: (nextValue: string) => void
  onSelectionChange?: (selectedText: string) => void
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

const findHighlightField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(decorations, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setFindHighlightEffect)) {
        const { matches, activeIndex } = effect.value
        if (matches.length === 0) {
          return Decoration.none
        }
        const docLen = tr.state.doc.length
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
    }
    if (tr.docChanged) {
      return decorations.map(tr.changes)
    }
    return decorations
  },
  provide: field => EditorView.decorations.from(field),
})

/**
 * CodeMirror 6 Source mode editor for Loreloom, reusing the CodeMirror packages pulled in by Milkdown Crepe.
 * Provides Markdown syntax highlighting (with lazy-loaded fenced code block languages), native soft-wrapped
 * line numbers, live 24-theme switching, Blueprint section highlights, and inline Find/Replace match decorations.
 */
export function SourceCodeMirrorEditor({
  ref,
  value,
  filePath,
  themeId,
  showLineNumbers,
  wordWrap,
  sectionHighlights,
  findHighlight,
  placeholder = "Start writing...",
  onChange,
  onSelectionChange,
}: SourceCodeMirrorEditorProps) {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const viewRef = useRef<EditorView | null>(null)
  const isApplyingExternalRef = useRef(false)
  const onChangeRef = useRef(onChange)
  const onSelectionChangeRef = useRef(onSelectionChange)
  const initialValueRef = useRef(value)
  const initialThemeIdRef = useRef(themeId)
  const initialLineNumbersRef = useRef(showLineNumbers)
  const initialWordWrapRef = useRef(wordWrap)
  const initialFilePathRef = useRef(filePath)
  const initialPlaceholderRef = useRef(placeholder)

  const themeCompartmentRef = useRef(new Compartment())
  const lineNumbersCompartmentRef = useRef(new Compartment())
  const wrapCompartmentRef = useRef(new Compartment())
  const ariaLabelCompartmentRef = useRef(new Compartment())

  useEffect(() => {
    onChangeRef.current = onChange
    onSelectionChangeRef.current = onSelectionChange
  }, [onChange, onSelectionChange])

  // Mount CodeMirror 6 once per Source session (cleanly destroyed on unmount / StrictMode replay).
  useEffect(() => {
    const host = hostRef.current
    if (!host) {
      return
    }

    const themeCompartment = themeCompartmentRef.current
    const lineNumbersCompartment = lineNumbersCompartmentRef.current
    const wrapCompartment = wrapCompartmentRef.current
    const ariaLabelCompartment = ariaLabelCompartmentRef.current

    const state = EditorState.create({
      doc: initialValueRef.current,
      extensions: [
        history(),
        drawSelection(),
        indentOnInput(),
        bracketMatching(),
        highlightActiveLine(),
        highlightActiveLineGutter(),
        keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
        markdownLang({ codeLanguages: codeMirrorLanguages }),
        cmPlaceholder(initialPlaceholderRef.current),
        sectionRangeField,
        sectionLineDecorations,
        sectionGutterClasses,
        findHighlightField,
        themeCompartment.of(createLoreloomCodeMirrorTheme(initialThemeIdRef.current, { surface: "source" })),
        lineNumbersCompartment.of(initialLineNumbersRef.current ? lineNumbers() : []),
        wrapCompartment.of(initialWordWrapRef.current ? EditorView.lineWrapping : []),
        ariaLabelCompartment.of(
          EditorView.contentAttributes.of({
            "aria-label": `Markdown source for ${initialFilePathRef.current}`,
            spellcheck: "false",
          })
        ),
        EditorView.updateListener.of(update => {
          if (update.docChanged && !isApplyingExternalRef.current) {
            onChangeRef.current(update.state.doc.toString())
          }
          if (update.selectionSet || update.docChanged) {
            const { from, to } = update.state.selection.main
            const selected = to > from ? update.state.sliceDoc(from, to).trim() : ""
            onSelectionChangeRef.current?.(selected)
          }
        }),
      ],
    })

    const view = new EditorView({ state, parent: host })
    viewRef.current = view

    return () => {
      if (viewRef.current === view) {
        viewRef.current = null
      }
      view.destroy()
    }
  }, [])

  // Synchronize external value updates (file open, SSE reload, Replace All) without resetting cursor when identical.
  useEffect(() => {
    const view = viewRef.current
    if (!view) {
      return
    }
    const current = view.state.doc.toString()
    if (current === value) {
      return
    }
    isApplyingExternalRef.current = true
    try {
      view.dispatch({
        changes: { from: 0, to: current.length, insert: value },
      })
    } finally {
      isApplyingExternalRef.current = false
    }
  }, [value])

  // Reconfigure theme, line numbers, word wrap, and aria-label cleanly via CodeMirror Compartments.
  useEffect(() => {
    const view = viewRef.current
    if (!view) {
      return
    }
    view.dispatch({
      effects: themeCompartmentRef.current.reconfigure(createLoreloomCodeMirrorTheme(themeId, { surface: "source" })),
    })
  }, [themeId])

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
