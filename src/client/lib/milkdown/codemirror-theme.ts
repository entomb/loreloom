import { HighlightStyle, syntaxHighlighting } from "@codemirror/language"
import type { Extension } from "@codemirror/state"
import { EditorView } from "@codemirror/view"
import { tags as t } from "@lezer/highlight"
import type { ThemeId } from "@shared/domain-types"
import type { ShikiThemeId, ShikiTokenAccents } from "@/lib/themes/shiki-palettes"
import { SHIKI_WORKBENCH_PALETTES } from "@/lib/themes/shiki-palettes"
import { getThemeDefinition, isThemeId } from "@/lib/themes/themes"

const EDITORIAL_TOKEN_ACCENTS: Record<"loreloom-light" | "obsidian" | "warm-paper", Required<ShikiTokenAccents>> = {
  "loreloom-light": {
    string: "#2f8f63",
    keyword: "#cf4e2b",
    function: "#2563eb",
    type: "#7c3aed",
    comment: "#727d94",
    invalid: "#c43e33",
  },
  obsidian: {
    string: "#48bb78",
    keyword: "#d99b43",
    function: "#63b3ed",
    type: "#b794f4",
    comment: "#72727e",
    invalid: "#f56565",
  },
  "warm-paper": {
    string: "#2f855a",
    keyword: "#a86c1c",
    function: "#2b6cb0",
    type: "#6b46c1",
    comment: "#7c7b75",
    invalid: "#c53030",
  },
}

function getTokenAccents(themeId: ThemeId): Required<ShikiTokenAccents> {
  if (themeId === "loreloom-light" || themeId === "obsidian" || themeId === "warm-paper") {
    return EDITORIAL_TOKEN_ACCENTS[themeId]
  }
  const palette = SHIKI_WORKBENCH_PALETTES[themeId as ShikiThemeId]
  const definition = getThemeDefinition(themeId)
  const fallbackAccent = definition.tokens["--accent-warm"]
  const accents = palette?.tokenAccents
  return {
    string: accents?.string ?? definition.tokens["--status-ok"],
    keyword: accents?.keyword ?? fallbackAccent,
    function: accents?.function ?? fallbackAccent,
    type: accents?.type ?? definition.tokens["--status-warn"],
    comment: accents?.comment ?? definition.tokens["--foreground-subtle"],
    invalid: accents?.invalid ?? definition.tokens["--destructive"],
  }
}

/** Reads the active Loreloom `ThemeId` from `document.documentElement.dataset.theme`, falling back safely. */
export function readActiveDocumentThemeId(): ThemeId {
  if (typeof document === "undefined") {
    return "nord"
  }
  const raw = document.documentElement.dataset.theme
  return isThemeId(raw) ? raw : "nord"
}

export interface LoreloomCodeMirrorThemeOptions {
  /** `"source"` uses the full-pane Source editor surface; `"code-block"` fits inside Milkdown Rich code blocks. */
  surface: "source" | "code-block"
}

/**
 * Builds a CodeMirror 6 theme + syntax HighlightStyle synchronized with all 24 Loreloom themes
 * (3 editorial + 21 upstream Shiki palettes). Shared across both Milkdown Rich code blocks and
 * CodeMirror 6 Source mode so theme switching updates every surface in lockstep.
 */
export function createLoreloomCodeMirrorTheme(themeId: ThemeId, options: LoreloomCodeMirrorThemeOptions): Extension {
  const definition = getThemeDefinition(themeId)
  const isDark = definition.mode === "dark"
  const accents = getTokenAccents(themeId)
  const isSource = options.surface === "source"

  const baseTheme = EditorView.theme(
    {
      "&": {
        color: "var(--foreground)",
        backgroundColor: isSource ? "transparent" : "var(--code-bg)",
        fontFamily: "var(--editor-mono-font-family, var(--font-mono))",
        fontSize: isSource ? "var(--editor-mono-font-size, 0.875rem)" : "0.85em",
      },
      ".cm-scroller": {
        fontFamily: "inherit",
        lineHeight: isSource ? "1.625" : "1.55",
      },
      ".cm-content": {
        caretColor: "var(--accent-warm)",
        padding: isSource ? "0.75rem 1rem" : "0.35rem 0",
      },
      ".cm-cursor, .cm-dropCursor": {
        borderLeftColor: "var(--accent-warm)",
      },
      "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":
        {
          backgroundColor: "var(--selection-bg)",
        },
      ".cm-gutters": {
        backgroundColor: isSource ? "color-mix(in srgb, var(--panel) 60%, transparent)" : "transparent",
        color: "color-mix(in srgb, var(--muted-foreground) 72%, transparent)",
        borderRight: isSource ? "1px solid color-mix(in srgb, var(--border) 70%, transparent)" : "none",
      },
      ".cm-lineNumbers .cm-gutterElement": {
        padding: isSource ? "0 0.625rem 0 0.75rem" : "0 0.5rem 0 0.25rem",
        minWidth: isSource ? "2.75rem" : "1.75rem",
      },
      ".cm-activeLine": {
        backgroundColor: isSource ? "color-mix(in srgb, var(--surface-hover) 32%, transparent)" : "transparent",
      },
      ".cm-activeLineGutter": {
        backgroundColor: "transparent",
        color: "var(--foreground)",
      },
      ".cm-matchingBracket, .cm-nonmatchingBracket": {
        backgroundColor: "var(--accent-warm-soft)",
        outline: "1px solid color-mix(in srgb, var(--accent-warm) 45%, transparent)",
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
    },
    { dark: isDark }
  )

  const highlightStyle = HighlightStyle.define([
    { tag: [t.heading, t.heading1, t.heading2, t.heading3, t.heading4], color: accents.function, fontWeight: "600" },
    { tag: t.strong, fontWeight: "700", color: "var(--foreground)" },
    { tag: t.emphasis, fontStyle: "italic", color: "var(--foreground)" },
    { tag: t.strikethrough, textDecoration: "line-through", color: "var(--muted-foreground)" },
    { tag: [t.link, t.url], color: "var(--accent-warm)", textDecoration: "underline" },
    { tag: [t.keyword, t.controlKeyword, t.operatorKeyword, t.modifier], color: accents.keyword },
    { tag: [t.string, t.special(t.string), t.regexp], color: accents.string },
    { tag: [t.function(t.variableName), t.function(t.propertyName), t.labelName], color: accents.function },
    { tag: [t.typeName, t.className, t.namespace, t.tagName, t.attributeName], color: accents.type },
    { tag: [t.number, t.bool, t.atom, t.constant(t.variableName)], color: accents.keyword },
    { tag: [t.comment, t.lineComment, t.blockComment, t.meta, t.processingInstruction], color: accents.comment },
    { tag: [t.quote], color: "var(--muted-foreground)", fontStyle: "italic" },
    { tag: [t.monospace], color: accents.string },
    { tag: [t.invalid], color: accents.invalid, textDecoration: "underline wavy" },
  ])

  return [baseTheme, syntaxHighlighting(highlightStyle)]
}
