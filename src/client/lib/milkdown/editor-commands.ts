import type { Ctx } from "@milkdown/kit/ctx"
import type { CmdKey } from "@milkdown/kit/core"
import { commandsCtx, editorViewCtx, serializerCtx } from "@milkdown/kit/core"
import { redoCommand, undoCommand } from "@milkdown/kit/plugin/history"
import {
  blockquoteSchema,
  bulletListSchema,
  codeBlockSchema,
  createCodeBlockCommand,
  emphasisSchema,
  headingSchema,
  inlineCodeSchema,
  insertHrCommand,
  insertImageCommand,
  linkSchema,
  listItemSchema,
  orderedListSchema,
  paragraphSchema,
  removeLinkCommand,
  setLinkCommand,
  strongSchema,
  toggleBlockquoteCommand,
  toggleBulletListCommand,
  toggleEmphasisCommand,
  toggleInlineCodeCommand,
  toggleOrderedListCommand,
  toggleStrongCommand,
  turnIntoTextCommand,
  updateLinkCommand,
  wrapInHeadingCommand,
} from "@milkdown/kit/preset/commonmark"
import {
  addColAfterCommand,
  addRowAfterCommand,
  insertTableCommand,
  tableSchema,
  toggleTaskListCommand,
} from "@milkdown/kit/preset/gfm"
import { redoDepth, undoDepth } from "@milkdown/kit/prose/history"
import type { MarkType, NodeType, ResolvedPos } from "@milkdown/kit/prose/model"
import type { EditorState } from "@milkdown/kit/prose/state"
import { deleteColumn, deleteRow, deleteTable } from "@milkdown/kit/prose/tables"
import type { EditorView } from "@milkdown/kit/prose/view"

export interface RichToolbarState {
  h1: boolean
  h2: boolean
  h3: boolean
  h4: boolean
  bold: boolean
  italic: boolean
  code: boolean
  link: boolean
  bulletList: boolean
  orderedList: boolean
  taskList: boolean
  blockquote: boolean
  codeBlock: boolean
  table: boolean
  canUndo: boolean
  canRedo: boolean
}

export const EMPTY_RICH_TOOLBAR_STATE: RichToolbarState = {
  h1: false,
  h2: false,
  h3: false,
  h4: false,
  bold: false,
  italic: false,
  code: false,
  link: false,
  bulletList: false,
  orderedList: false,
  taskList: false,
  blockquote: false,
  codeBlock: false,
  table: false,
  canUndo: false,
  canRedo: false,
}

function isMarkActive(state: EditorState, markType: MarkType | undefined): boolean {
  if (!markType) {
    return false
  }
  const { from, $from, to, empty } = state.selection
  if (empty) {
    return Boolean(markType.isInSet(state.storedMarks ?? $from.marks()))
  }
  return state.doc.rangeHasMark(from, to, markType)
}

function hasAncestorNode(
  $pos: ResolvedPos,
  nodeType: NodeType | undefined,
  predicate?: (attrs: Record<string, unknown>) => boolean
): boolean {
  if (!nodeType) {
    return false
  }
  for (let depth = $pos.depth; depth >= 0; depth -= 1) {
    const node = $pos.node(depth)
    if (node.type === nodeType && (!predicate || predicate(node.attrs))) {
      return true
    }
  }
  return false
}

/** Reads active formatting & history flags from a live Milkdown ProseMirror `EditorState`. */
export function readMilkdownToolbarState(ctx: Ctx, explicitState?: EditorState): RichToolbarState {
  const state = explicitState ?? ctx.get(editorViewCtx)?.state
  if (!state) {
    return EMPTY_RICH_TOOLBAR_STATE
  }
  const { $from } = state.selection

  const headingType = headingSchema.type(ctx)
  const bulletType = bulletListSchema.type(ctx)
  const orderedType = orderedListSchema.type(ctx)
  const listItemType = listItemSchema.type(ctx)
  const blockquoteType = blockquoteSchema.type(ctx)
  const codeBlockType = codeBlockSchema.type(ctx)
  const tableType = tableSchema.type(ctx)

  const isTaskList = hasAncestorNode($from, listItemType, attrs => typeof attrs.checked === "boolean")
  const inBullet = !isTaskList && hasAncestorNode($from, bulletType)
  const inOrdered = !isTaskList && hasAncestorNode($from, orderedType)

  return {
    h1: hasAncestorNode($from, headingType, attrs => attrs.level === 1),
    h2: hasAncestorNode($from, headingType, attrs => attrs.level === 2),
    h3: hasAncestorNode($from, headingType, attrs => attrs.level === 3),
    h4: hasAncestorNode($from, headingType, attrs => attrs.level === 4),
    bold: isMarkActive(state, strongSchema.type(ctx)),
    italic: isMarkActive(state, emphasisSchema.type(ctx)),
    code: isMarkActive(state, inlineCodeSchema.type(ctx)),
    link: isMarkActive(state, linkSchema.type(ctx)),
    bulletList: inBullet,
    orderedList: inOrdered,
    taskList: isTaskList,
    blockquote: hasAncestorNode($from, blockquoteType),
    codeBlock: hasAncestorNode($from, codeBlockType),
    table: hasAncestorNode($from, tableType),
    canUndo: undoDepth(state) > 0,
    canRedo: redoDepth(state) > 0,
  }
}

/** Reads the `href` attribute of an active link mark at the current selection, or `""` when none. */
export function readActiveLinkHref(ctx: Ctx): string {
  const view = ctx.get(editorViewCtx)
  const linkType = linkSchema.type(ctx)
  const { from, $from, to, empty } = view.state.selection
  if (empty) {
    const mark = linkType.isInSet(view.state.storedMarks ?? $from.marks())
    return typeof mark?.attrs.href === "string" ? mark.attrs.href : ""
  }
  let found = ""
  view.state.doc.nodesBetween(from, to, node => {
    if (found) {
      return false
    }
    const mark = linkType.isInSet(node.marks)
    if (typeof mark?.attrs.href === "string") {
      found = mark.attrs.href
      return false
    }
    return true
  })
  return found
}

/** Focuses the ProseMirror editor view before executing a Milkdown command. */
function focusView(ctx: Ctx): EditorView {
  const view = ctx.get(editorViewCtx)
  view.focus()
  return view
}

function callCommand<T>(ctx: Ctx, key: CmdKey<T>, payload?: T): void {
  focusView(ctx)
  ctx.get(commandsCtx).call(key, payload)
}

function callProseCommand(ctx: Ctx, fn: (state: EditorState, dispatch: EditorView["dispatch"]) => boolean): void {
  const view = focusView(ctx)
  fn(view.state, view.dispatch)
}

export const milkdownCommands = {
  setParagraph: (ctx: Ctx) => callCommand(ctx, turnIntoTextCommand.key),
  toggleHeading: (ctx: Ctx, level: number) => {
    const view = focusView(ctx)
    const active = hasAncestorNode(view.state.selection.$from, headingSchema.type(ctx), attrs => attrs.level === level)
    ctx.get(commandsCtx).call(active ? turnIntoTextCommand.key : wrapInHeadingCommand.key, active ? undefined : level)
  },
  toggleBold: (ctx: Ctx) => callCommand(ctx, toggleStrongCommand.key),
  toggleItalic: (ctx: Ctx) => callCommand(ctx, toggleEmphasisCommand.key),
  toggleCode: (ctx: Ctx) => callCommand(ctx, toggleInlineCodeCommand.key),
  applyLink: (ctx: Ctx, href: string) => {
    const view = focusView(ctx)
    const key = isMarkActive(view.state, linkSchema.type(ctx)) ? updateLinkCommand.key : setLinkCommand.key
    ctx.get(commandsCtx).call(key, { href })
  },
  removeLink: (ctx: Ctx) => callCommand(ctx, removeLinkCommand.key),
  insertImage: (ctx: Ctx, options: { src: string; alt?: string; title?: string }) =>
    callCommand(ctx, insertImageCommand.key, {
      src: options.src,
      alt: options.alt ?? "",
      title: options.title ?? "",
    }),
  toggleBulletList: (ctx: Ctx) => callCommand(ctx, toggleBulletListCommand.key),
  toggleOrderedList: (ctx: Ctx) => callCommand(ctx, toggleOrderedListCommand.key),
  toggleTaskList: (ctx: Ctx) => callCommand(ctx, toggleTaskListCommand.key),
  toggleBlockquote: (ctx: Ctx) => callCommand(ctx, toggleBlockquoteCommand.key),
  toggleCodeBlock: (ctx: Ctx) => {
    const view = focusView(ctx)
    const active = hasAncestorNode(view.state.selection.$from, codeBlockSchema.type(ctx))
    ctx.get(commandsCtx).call(active ? turnIntoTextCommand.key : createCodeBlockCommand.key)
  },
  insertTable: (ctx: Ctx) => callCommand(ctx, insertTableCommand.key, { row: 3, col: 3 }),
  addTableRowAfter: (ctx: Ctx) => callCommand(ctx, addRowAfterCommand.key),
  addTableColumnAfter: (ctx: Ctx) => callCommand(ctx, addColAfterCommand.key),
  deleteTableRow: (ctx: Ctx) => callProseCommand(ctx, deleteRow),
  deleteTableColumn: (ctx: Ctx) => callProseCommand(ctx, deleteColumn),
  deleteTable: (ctx: Ctx) => callProseCommand(ctx, deleteTable),
  setHorizontalRule: (ctx: Ctx) => callCommand(ctx, insertHrCommand.key),
  undo: (ctx: Ctx) => callCommand(ctx, undoCommand.key),
  redo: (ctx: Ctx) => callCommand(ctx, redoCommand.key),
}

/**
 * Extracts a Rich selection excerpt for `Ask AI`, preferring Markdown serialization via Milkdown's
 * serializer so inline formatting (`**bold**`, `` `code` ``, links) matches the `.md` file on disk.
 */
export function extractMilkdownSelectionExcerpt(ctx: Ctx, fullMarkdown: string): string {
  const view = ctx.get(editorViewCtx)
  const { from, to, empty } = view.state.selection
  if (empty || from >= to) {
    return ""
  }

  const plainText = view.state.doc.textBetween(from, to, "\n\n").trim()
  if (!plainText) {
    return ""
  }

  try {
    const slice = view.state.doc.slice(from, to)
    const schema = view.state.schema
    const serializer = ctx.get(serializerCtx)
    const fragment = slice.content
    if (fragment.childCount > 0) {
      const firstChild = fragment.firstChild
      const wrapped =
        firstChild && firstChild.isInline
          ? schema.topNodeType.create(null, paragraphSchema.type(ctx).create(null, fragment))
          : schema.topNodeType.create(null, fragment)
      const serialized = serializer(wrapped).trim()
      if (serialized && fullMarkdown.includes(serialized)) {
        return serialized
      }
    }
  } catch {
    // Fall back to plain ProseMirror text extraction below.
  }

  return plainText
}
