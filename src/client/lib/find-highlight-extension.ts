import type { Editor } from "@tiptap/core"
import { Extension } from "@tiptap/core"
import type { Node as ProseMirrorNode } from "@tiptap/pm/model"
import { Plugin, PluginKey } from "@tiptap/pm/state"
import { Decoration, DecorationSet } from "@tiptap/pm/view"

export const FIND_MATCH_CLASS = "loreloom-find-match"
export const FIND_MATCH_ACTIVE_CLASS = "loreloom-find-match-active"

/** Literal match range inside a plain string (Source mode). */
export interface StringMatchRange {
  start: number
  end: number
}

/** Literal match range inside a ProseMirror document (Rich mode). */
export interface DocMatchRange {
  from: number
  to: number
}

/** Inputs pushed from React into the FindHighlight ProseMirror plugin. */
export interface FindHighlightInput {
  query: string
  caseSensitive: boolean
  activeIndex: number
}

export interface FindHighlightState {
  input: FindHighlightInput
  matches: DocMatchRange[]
  decorations: DecorationSet
}

const EMPTY_INPUT: FindHighlightInput = { query: "", caseSensitive: false, activeIndex: 0 }

export const FIND_HIGHLIGHT_META_KEY = new PluginKey<FindHighlightState>("loreloomFindHighlight")

/** Finds all non-overlapping literal matches of `query` in `text`. */
export function findTextMatchesInString(text: string, query: string, caseSensitive: boolean): StringMatchRange[] {
  if (!query) {
    return []
  }
  const haystack = caseSensitive ? text : text.toLowerCase()
  const needle = caseSensitive ? query : query.toLowerCase()
  const matches: StringMatchRange[] = []
  let from = 0
  while (from <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, from)
    if (idx === -1) {
      break
    }
    matches.push({ start: idx, end: idx + needle.length })
    from = idx + needle.length
  }
  return matches
}

/**
 * Finds all non-overlapping literal matches across textblocks in a ProseMirror document,
 * preserving exact document positions even when a match crosses inline formatting marks.
 */
export function findMatchesInProseMirrorDoc(
  doc: ProseMirrorNode,
  query: string,
  caseSensitive: boolean
): DocMatchRange[] {
  if (!query) {
    return []
  }
  const needle = caseSensitive ? query : query.toLowerCase()
  const matches: DocMatchRange[] = []

  doc.descendants((node, pos) => {
    if (!node.isTextblock) {
      return true
    }

    // Build contiguous text + exact character-to-doc-pos map for this textblock.
    let blockText = ""
    const charPositions: number[] = []
    node.forEach((child, offset) => {
      if (child.isText && child.text) {
        const childStart = pos + 1 + offset
        for (let i = 0; i < child.text.length; i += 1) {
          blockText += child.text[i]
          charPositions.push(childStart + i)
        }
      } else if (child.isLeaf) {
        // Insert a non-matching sentinel for hard breaks / inline images so matches don't bridge across them.
        blockText += "\u0000"
        charPositions.push(pos + 1 + offset)
      }
    })

    if (blockText.length < needle.length) {
      return false
    }

    const haystack = caseSensitive ? blockText : blockText.toLowerCase()
    let searchFrom = 0
    while (searchFrom <= haystack.length - needle.length) {
      const idx = haystack.indexOf(needle, searchFrom)
      if (idx === -1) {
        break
      }
      const from = charPositions[idx]
      const lastCharPos = charPositions[idx + needle.length - 1]
      if (from !== undefined && lastCharPos !== undefined) {
        matches.push({ from, to: lastCharPos + 1 })
      }
      searchFrom = idx + needle.length
    }

    return false
  })

  return matches
}

function buildFindState(doc: ProseMirrorNode, input: FindHighlightInput): FindHighlightState {
  const matches = findMatchesInProseMirrorDoc(doc, input.query, input.caseSensitive)
  if (matches.length === 0) {
    return { input, matches, decorations: DecorationSet.empty }
  }

  const clampedIndex = ((input.activeIndex % matches.length) + matches.length) % matches.length
  const decorations = matches.map((match, idx) =>
    Decoration.inline(match.from, match.to, {
      class: idx === clampedIndex ? `${FIND_MATCH_CLASS} ${FIND_MATCH_ACTIVE_CLASS}` : FIND_MATCH_CLASS,
    })
  )
  return {
    input: { ...input, activeIndex: clampedIndex },
    matches,
    decorations: DecorationSet.create(doc, decorations),
  }
}

/** View-only TipTap extension that renders inline Find/Replace match decorations in Rich mode. */
export const FindHighlightExtension = Extension.create({
  name: "loreloomFindHighlight",

  addProseMirrorPlugins() {
    return [
      new Plugin<FindHighlightState>({
        key: FIND_HIGHLIGHT_META_KEY,
        state: {
          init: (_config, state) => buildFindState(state.doc, EMPTY_INPUT),
          apply: (tr, prev) => {
            const nextInput = tr.getMeta(FIND_HIGHLIGHT_META_KEY) as FindHighlightInput | undefined
            if (nextInput) {
              return buildFindState(tr.doc, nextInput)
            }
            if (tr.docChanged && prev.input.query.length > 0) {
              return buildFindState(tr.doc, prev.input)
            }
            return prev
          },
        },
        props: {
          decorations(state) {
            return FIND_HIGHLIGHT_META_KEY.getState(state)?.decorations ?? DecorationSet.empty
          },
        },
      }),
    ]
  },
})

/** Updates the active Find highlight query and index inside a live TipTap editor. */
export function dispatchFindHighlight(editor: Editor, input: FindHighlightInput): FindHighlightState | null {
  if (editor.isDestroyed) {
    return null
  }
  const current = FIND_HIGHLIGHT_META_KEY.getState(editor.state)
  if (
    current &&
    current.input.query === input.query &&
    current.input.caseSensitive === input.caseSensitive &&
    (input.query.length === 0 || current.input.activeIndex === input.activeIndex)
  ) {
    return current
  }
  const tr = editor.state.tr
    .setMeta(FIND_HIGHLIGHT_META_KEY, input)
    .setMeta("addToHistory", false)
    .setMeta("skipTrailingNode", true)
  editor.view.dispatch(tr)
  return FIND_HIGHLIGHT_META_KEY.getState(editor.state) ?? null
}

/** Reads the current FindHighlight plugin state from a live TipTap editor. */
export function getFindHighlightState(editor: Editor): FindHighlightState | null {
  if (editor.isDestroyed) {
    return null
  }
  return FIND_HIGHLIGHT_META_KEY.getState(editor.state) ?? null
}
