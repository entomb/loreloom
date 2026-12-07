import type { FormEvent, RefObject } from "react"
import {
  Bold,
  Check,
  ChevronDown,
  Code,
  Columns2,
  Columns2PlusRight,
  FileCode2,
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
  Minus,
  Quote,
  Redo2,
  Rows2,
  Rows2PlusBottom,
  Table2,
  Trash2,
  Type,
  Undo2,
  Unlink,
  X,
} from "lucide-react"
import type { Ctx } from "@milkdown/kit/ctx"
import { Button } from "@/components/ui/button"
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@/components/ui/menu"
import { Tooltip } from "@/components/ui/tooltip"
import type { RichToolbarState } from "@/lib/milkdown/editor-commands"
import { milkdownCommands } from "@/lib/milkdown/editor-commands"
import { cn } from "@/lib/utils"

export interface DraftRichInlineStripsProps {
  toolbarState: RichToolbarState
  linkBarOpen: boolean
  linkUrlInput: string
  linkError: string | null
  linkInputRef: RefObject<HTMLInputElement | null>
  imageBarOpen: boolean
  imageUrlInput: string
  imageAltInput: string
  imageError: string | null
  imageInputRef: RefObject<HTMLInputElement | null>
  onLinkUrlChange: (value: string) => void
  onApplyLink: (event: FormEvent) => void
  onRemoveLink: () => void
  onCloseLinkBar: (focusEditor: boolean) => void
  onImageUrlChange: (value: string) => void
  onImageAltChange: (value: string) => void
  onApplyImage: (event: FormEvent) => void
  onCloseImageBar: (focusEditor: boolean) => void
  onRunCommand: (fn: (ctx: Ctx) => void) => void
}

/** Inline Link, Image, and contextual Table strips rendered above the Draft surface in Rich mode. */
export function DraftRichInlineStrips({
  toolbarState,
  linkBarOpen,
  linkUrlInput,
  linkError,
  linkInputRef,
  imageBarOpen,
  imageUrlInput,
  imageAltInput,
  imageError,
  imageInputRef,
  onLinkUrlChange,
  onApplyLink,
  onRemoveLink,
  onCloseLinkBar,
  onImageUrlChange,
  onImageAltChange,
  onApplyImage,
  onCloseImageBar,
  onRunCommand,
}: DraftRichInlineStripsProps) {
  return (
    <>
      {linkBarOpen ? (
        <form
          onSubmit={onApplyLink}
          className="flex shrink-0 flex-col gap-1 border-b border-border bg-surface/90 px-3 py-1.5"
        >
          <div className="flex items-center gap-2">
            <Link2 className="size-3.5 shrink-0 text-muted-foreground" />
            <input
              ref={linkInputRef}
              type="text"
              value={linkUrlInput}
              onChange={event => onLinkUrlChange(event.target.value)}
              onKeyDown={event => {
                if (event.key === "Escape") {
                  onCloseLinkBar(true)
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
              <Button type="button" variant="ghost" size="xs" onClick={onRemoveLink}>
                <Unlink className="size-3" />
                <span>Unlink</span>
              </Button>
            ) : null}
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Close link editor"
              onClick={() => onCloseLinkBar(false)}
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

      {imageBarOpen ? (
        <form
          onSubmit={onApplyImage}
          className="flex shrink-0 flex-col gap-1 border-b border-border bg-surface/90 px-3 py-1.5"
        >
          <div className="flex flex-wrap items-center gap-2">
            <ImageIcon className="size-3.5 shrink-0 text-muted-foreground" />
            <input
              ref={imageInputRef}
              type="text"
              value={imageUrlInput}
              onChange={event => onImageUrlChange(event.target.value)}
              onKeyDown={event => {
                if (event.key === "Escape") {
                  onCloseImageBar(true)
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
              onChange={event => onImageAltChange(event.target.value)}
              onKeyDown={event => {
                if (event.key === "Escape") {
                  onCloseImageBar(true)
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
              onClick={() => onCloseImageBar(false)}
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

      {toolbarState.table && !linkBarOpen && !imageBarOpen ? (
        <div
          role="toolbar"
          aria-label="Table controls"
          className="flex shrink-0 flex-wrap items-center gap-0.5 border-b border-border/60 bg-panel/30 px-3 py-1 text-xs"
        >
          <span className="mr-1.5 inline-flex items-center gap-1 font-mono text-xs text-foreground-subtle/75">
            <Table2 className="size-3" />
            <span>Table</span>
          </span>
          <Tooltip content="Add row below" side="bottom">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Add row"
              onClick={() => onRunCommand(milkdownCommands.addTableRowAfter)}
            >
              <Rows2PlusBottom className="size-3.5" />
            </Button>
          </Tooltip>
          <Tooltip content="Add column right" side="bottom">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Add column"
              onClick={() => onRunCommand(milkdownCommands.addTableColumnAfter)}
            >
              <Columns2PlusRight className="size-3.5" />
            </Button>
          </Tooltip>
          <Tooltip content="Remove row" side="bottom">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Remove row"
              onClick={() => onRunCommand(milkdownCommands.deleteTableRow)}
            >
              <span className="relative inline-flex items-center justify-center">
                <Rows2 className="size-3.5" />
                <Minus className="absolute -right-1 -bottom-0.5 size-2.5 rounded-full bg-panel stroke-[3] text-destructive" />
              </span>
            </Button>
          </Tooltip>
          <Tooltip content="Remove column" side="bottom">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Remove column"
              onClick={() => onRunCommand(milkdownCommands.deleteTableColumn)}
            >
              <span className="relative inline-flex items-center justify-center">
                <Columns2 className="size-3.5" />
                <Minus className="absolute -right-1 -bottom-0.5 size-2.5 rounded-full bg-panel stroke-[3] text-destructive" />
              </span>
            </Button>
          </Tooltip>
          <div className="mx-1 h-3.5 w-px shrink-0 bg-border/70" />
          <Tooltip content="Delete table" side="bottom">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Delete table"
              onClick={() => onRunCommand(milkdownCommands.deleteTable)}
              className="text-destructive hover:bg-destructive/15 hover:text-destructive"
            >
              <Trash2 className="size-3.5" />
            </Button>
          </Tooltip>
        </div>
      ) : null}
    </>
  )
}

export interface DraftRichToolbarProps {
  toolbarState: RichToolbarState
  linkBarOpen: boolean
  imageBarOpen: boolean
  onOpenLinkBar: () => void
  onOpenImageBar: () => void
  onRunCommand: (fn: (ctx: Ctx) => void) => void
}

/** Single-row Rich WYSIWYG formatting bar wired to Milkdown commands. */
export function DraftRichToolbar({
  toolbarState,
  linkBarOpen,
  imageBarOpen,
  onOpenLinkBar,
  onOpenImageBar,
  onRunCommand,
}: DraftRichToolbarProps) {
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

  return (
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
          <MenuItem onClick={() => onRunCommand(milkdownCommands.setParagraph)}>
            <span className="flex items-center gap-2">
              <Type className="size-3.5 text-muted-foreground" />
              <span>Normal text</span>
            </span>
            {activeHeadingLabel === "Text" ? <Check className="size-3 text-accent-warm" /> : null}
          </MenuItem>
          <MenuItem onClick={() => onRunCommand(ctx => milkdownCommands.toggleHeading(ctx, 1))}>
            <span className="flex items-center gap-2">
              <Heading1 className="size-3.5 text-muted-foreground" />
              <span>Heading 1</span>
            </span>
            {toolbarState.h1 ? <Check className="size-3 text-accent-warm" /> : null}
          </MenuItem>
          <MenuItem onClick={() => onRunCommand(ctx => milkdownCommands.toggleHeading(ctx, 2))}>
            <span className="flex items-center gap-2">
              <Heading2 className="size-3.5 text-muted-foreground" />
              <span>Heading 2</span>
            </span>
            {toolbarState.h2 ? <Check className="size-3 text-accent-warm" /> : null}
          </MenuItem>
          <MenuItem onClick={() => onRunCommand(ctx => milkdownCommands.toggleHeading(ctx, 3))}>
            <span className="flex items-center gap-2">
              <Heading3 className="size-3.5 text-muted-foreground" />
              <span>Heading 3</span>
            </span>
            {toolbarState.h3 ? <Check className="size-3 text-accent-warm" /> : null}
          </MenuItem>
          <MenuItem onClick={() => onRunCommand(ctx => milkdownCommands.toggleHeading(ctx, 4))}>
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
          onClick={() => onRunCommand(milkdownCommands.toggleBold)}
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
          onClick={() => onRunCommand(milkdownCommands.toggleItalic)}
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
          onClick={() => onRunCommand(milkdownCommands.toggleCode)}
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
          onClick={onOpenLinkBar}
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
          onClick={onOpenImageBar}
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
          <MenuItem onClick={() => onRunCommand(milkdownCommands.toggleBulletList)}>
            <span className="flex items-center gap-2">
              <List className="size-3.5 text-muted-foreground" />
              <span>Bullet list</span>
            </span>
            {toolbarState.bulletList ? <Check className="size-3 text-accent-warm" /> : null}
          </MenuItem>
          <MenuItem onClick={() => onRunCommand(milkdownCommands.toggleOrderedList)}>
            <span className="flex items-center gap-2">
              <ListOrdered className="size-3.5 text-muted-foreground" />
              <span>Numbered list</span>
            </span>
            {toolbarState.orderedList ? <Check className="size-3 text-accent-warm" /> : null}
          </MenuItem>
          <MenuItem onClick={() => onRunCommand(milkdownCommands.toggleTaskList)}>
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
          onClick={() => onRunCommand(milkdownCommands.toggleBlockquote)}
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
          onClick={() => onRunCommand(milkdownCommands.toggleCodeBlock)}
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
          onClick={() => onRunCommand(milkdownCommands.insertTable)}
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
          onClick={() => onRunCommand(milkdownCommands.setHorizontalRule)}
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
          onClick={() => onRunCommand(milkdownCommands.undo)}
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
          onClick={() => onRunCommand(milkdownCommands.redo)}
        >
          <Redo2 className="size-3.5" />
        </Button>
      </Tooltip>
    </div>
  )
}
