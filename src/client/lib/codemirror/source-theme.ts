import { HighlightStyle, syntaxHighlighting } from "@codemirror/language"
import type { Extension } from "@codemirror/state"
import { EditorView } from "@codemirror/view"
import { tags } from "@lezer/highlight"

/**
 * Single CSS-variable-driven Lezer highlight style shared across all 24 Loreloom themes,
 * driving BOTH Milkdown Rich code blocks and CodeMirror 6 Source mode with zero runtime theme sync.
 * Token colors automatically follow `--syntax-*` custom properties updated by `applyStudioTheme()`.
 */
export const LORELOOM_SYNTAX_HIGHLIGHT_STYLE = HighlightStyle.define([
  {
    tag: [tags.heading, tags.heading1, tags.heading2, tags.heading3, tags.heading4, tags.heading5, tags.heading6],
    color: "var(--foreground)",
    fontWeight: "600",
  },
  { tag: tags.strong, fontWeight: "600", color: "var(--foreground)" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.strikethrough, textDecoration: "line-through", color: "var(--muted-foreground)" },
  { tag: tags.link, color: "var(--accent-warm)", textDecoration: "underline", textUnderlineOffset: "2px" },
  { tag: tags.url, color: "var(--syntax-function)" },
  { tag: tags.quote, color: "var(--muted-foreground)", fontStyle: "italic" },
  { tag: tags.monospace, color: "var(--syntax-string)" },
  { tag: [tags.processingInstruction, tags.contentSeparator, tags.list], color: "var(--syntax-keyword)" },
  { tag: [tags.string, tags.special(tags.string), tags.character, tags.regexp], color: "var(--syntax-string)" },
  {
    tag: [
      tags.keyword,
      tags.controlKeyword,
      tags.definitionKeyword,
      tags.moduleKeyword,
      tags.operatorKeyword,
      tags.modifier,
      tags.bool,
      tags.atom,
      tags.self,
    ],
    color: "var(--syntax-keyword)",
  },
  {
    tag: [
      tags.function(tags.variableName),
      tags.function(tags.propertyName),
      tags.definition(tags.variableName),
      tags.labelName,
      tags.attributeName,
    ],
    color: "var(--syntax-function)",
  },
  {
    tag: [
      tags.typeName,
      tags.className,
      tags.namespace,
      tags.number,
      tags.constant(tags.variableName),
      tags.tagName,
      tags.propertyName,
    ],
    color: "var(--syntax-type)",
  },
  {
    tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment],
    color: "var(--syntax-comment)",
    fontStyle: "italic",
  },
  { tag: [tags.meta, tags.punctuation, tags.bracket], color: "var(--muted-foreground)" },
  { tag: tags.inserted, color: "var(--status-ok)" },
  { tag: tags.deleted, color: "var(--status-error)" },
  { tag: tags.changed, color: "var(--status-warn)" },
  { tag: tags.invalid, color: "var(--syntax-invalid)", textDecoration: "underline wavy var(--syntax-invalid)" },
])

const SHARED_HIGHLIGHT_EXTENSION = syntaxHighlighting(LORELOOM_SYNTAX_HIGHLIGHT_STYLE)

/** CSS-variable-driven CodeMirror 6 structural theme for full-pane Source mode. */
export const SOURCE_EDITOR_THEME = EditorView.theme({
  "&": {
    height: "100%",
    width: "100%",
    backgroundColor: "transparent",
    color: "var(--foreground)",
    fontFamily: "var(--editor-mono-font-family, var(--font-mono))",
    fontSize: "var(--editor-mono-font-size, 0.875rem)",
    lineHeight: "1.625",
  },
  "&.cm-focused": {
    outline: "none",
  },
  ".cm-scroller": {
    height: "100%",
    overflow: "auto",
    fontFamily: "inherit",
    lineHeight: "inherit",
  },
  ".cm-content": {
    padding: "12px 16px",
    caretColor: "var(--accent-warm)",
  },
  ".cm-line": {
    paddingLeft: "4px",
    paddingRight: "4px",
  },
  ".cm-cursor, .cm-dropCursor": {
    borderLeftColor: "var(--accent-warm)",
    borderLeftWidth: "2px",
  },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":
    {
      backgroundColor: "var(--selection-bg)",
    },
  ".cm-gutters": {
    backgroundColor: "color-mix(in srgb, var(--panel) 60%, transparent)",
    color: "color-mix(in srgb, var(--muted-foreground) 70%, transparent)",
    borderRight: "1px solid color-mix(in srgb, var(--border) 70%, transparent)",
    minWidth: "2.75rem",
    userSelect: "none",
  },
  ".cm-lineNumbers .cm-gutterElement": {
    padding: "0 10px 0 8px",
    minWidth: "2.5rem",
    textAlign: "right",
  },
  ".cm-activeLine": {
    backgroundColor: "color-mix(in srgb, var(--surface-hover) 32%, transparent)",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "color-mix(in srgb, var(--surface-hover) 55%, transparent)",
    color: "var(--foreground)",
  },
  ".cm-matchingBracket, .cm-nonmatchingBracket": {
    backgroundColor: "var(--accent-warm-soft)",
    outline: "1px solid color-mix(in srgb, var(--accent-warm) 45%, transparent)",
  },
  ".cm-placeholder": {
    color: "color-mix(in srgb, var(--foreground-subtle) 50%, transparent)",
  },
  ".cm-panels": {
    backgroundColor: "var(--panel)",
    color: "var(--foreground)",
    borderColor: "var(--border)",
  },
  ".cm-tooltip": {
    backgroundColor: "var(--surface-elevated)",
    color: "var(--foreground)",
    border: "1px solid var(--border)",
    boxShadow: "var(--shadow-elevated)",
  },
})

/** CSS-variable-driven CodeMirror 6 structural theme for embedded Milkdown Rich code blocks. */
export const CODE_BLOCK_EDITOR_THEME = EditorView.theme({
  "&": {
    backgroundColor: "var(--code-bg)",
    color: "var(--foreground)",
    fontFamily: "var(--editor-mono-font-family, var(--font-mono))",
    fontSize: "0.85em",
    lineHeight: "1.55",
  },
  "&.cm-focused": {
    outline: "none",
  },
  ".cm-scroller": {
    fontFamily: "inherit",
    lineHeight: "inherit",
  },
  ".cm-content": {
    padding: "0.35rem 0",
    caretColor: "var(--accent-warm)",
  },
  ".cm-cursor, .cm-dropCursor": {
    borderLeftColor: "var(--accent-warm)",
  },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":
    {
      backgroundColor: "var(--selection-bg)",
    },
  ".cm-gutters": {
    backgroundColor: "transparent",
    color: "color-mix(in srgb, var(--muted-foreground) 68%, transparent)",
    border: "none",
  },
  ".cm-lineNumbers .cm-gutterElement": {
    padding: "0 0.5rem 0 0.25rem",
    minWidth: "1.75rem",
  },
  ".cm-activeLine": {
    backgroundColor: "transparent",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "transparent",
    color: "var(--foreground)",
  },
  ".cm-matchingBracket, .cm-nonmatchingBracket": {
    backgroundColor: "var(--accent-warm-soft)",
    outline: "1px solid color-mix(in srgb, var(--accent-warm) 45%, transparent)",
  },
})

/** Combined theme + syntax highlighting extensions for CodeMirror 6 Source mode. */
export const SOURCE_THEME_EXTENSIONS: readonly Extension[] = [SOURCE_EDITOR_THEME, SHARED_HIGHLIGHT_EXTENSION]

/** Combined theme + syntax highlighting extensions for Milkdown Rich code blocks. */
export const CODE_BLOCK_THEME_EXTENSIONS: Extension = [CODE_BLOCK_EDITOR_THEME, SHARED_HIGHLIGHT_EXTENSION]
