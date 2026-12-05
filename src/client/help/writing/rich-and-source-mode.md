The Draft editor has two modes: **Rich** (formatted visual editor) and **Source** (plain Markdown text). Switch anytime with the **Rich** / **Source** toggle in the editor toolbar.

## What Rich mode supports

Rich mode keeps your file as clean standard Markdown and supports:

- Headings (`H1`–`H4`), bold, italic, inline code, links, blockquotes, fenced code blocks, and horizontal rules
- Bullet lists, numbered lists, and unordered GFM task lists (`- [ ]`)
- GFM tables (with a contextual bar to add or remove rows and columns)
- Single-paragraph footnotes (`[^1]` and `[^1]: note`) and safe images
- Existing YAML front matter, preserved automatically behind a collapsible **Front matter preserved** banner (**Edit in Source** switches straight to raw text)

Highlight text in either mode to open **Ask AI** (`⇧⌘L`). See [Chat basics](../ai-chat/chat-basics.md).

## The lossless Markdown guard

When you open a file, Loreloom checks whether Rich mode can round-trip every Markdown construct in it without changing or dropping syntax.

If a file contains constructs Rich mode cannot preserve yet, Loreloom opens it in **Source** mode automatically and shows a notice naming the reason:

- Raw **HTML** outside code blocks
- **Reference links** (`[label][ref]` / `[ref]: url`)
- Multi-paragraph or indented **footnotes**
- Ordered **task lists** (`1. [ ]`) or standalone checkboxes
- **Images** with unsupported URL schemes or linked images (`[![a](b)](c)`)
- Any other syntax that does not round-trip identically

If you click **Rich** on a guarded file, Loreloom asks you to confirm (**Stay in Source** or **Switch to Rich anyway**) before converting.

## Source mode options

In **Source** mode, line numbers are shown by default and long lines wrap inside the pane. Click **Wrap** in the editor toolbar to switch between wrapping and horizontal scrolling. With wrapping on, a line's number stays on its first row and the rows below it stay blank, so numbers still match file lines 1-to-1. Hide the numbers in **Settings → Appearance → Show Source Mode Line Numbers** (see [Appearance: themes, scale, and fonts](../settings-and-data/appearance.md)), and use the collapsible **Outline** gutter to jump between headings.

> **Tip:** Both modes share the same document buffer and Blueprint sync. See [Saving & export](saving-and-export.md) and [Blueprint sync](../blueprint/editing-and-sync.md).
