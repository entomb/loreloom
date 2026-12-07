The Document editor has three modes: **Rich** (formatted visual editor), **Source** (syntax-highlighted raw Markdown), and **Preview** (clean read-only rendering). Switch anytime with the **Rich** / **Source** / **Preview** toggle in the Document bar.

## What Rich mode supports

Rich mode keeps your file as clean standard Markdown—leaving untouched blocks verbatim—and supports:

- Headings (`H1`–`H4`), bold, italic, inline code, links, blockquotes, syntax-highlighted fenced code blocks, and horizontal rules
- Bullet lists, numbered lists, and GFM task lists (`- [ ]`)
- GFM tables (with a contextual bar to add or remove rows and columns)
- Footnotes (`[^1]` and `[^1]: note`), inline HTML/comments, untitled Blueprint section markers (`<!-- section: Title -->`), and safe local images
- Existing YAML front matter, preserved automatically behind a collapsible **Front matter preserved** banner (**Edit in Source** switches straight to raw text)

Highlight text in Rich or Source mode to open **Ask AI** (`⇧⌘L`), or click **Blueprint** beside it to jump straight to that section's Blueprint card. Press `⌘F` (`Ctrl+F`) to find in the open file or `⌥⌘F` (`Ctrl+Alt+F`) for Find & Replace in Rich and Source modes. See [Chat basics](../ai-chat/chat-basics.md).

## Read-only Preview mode

**Preview** renders your Markdown cleanly without editing chrome—omitting YAML front matter into the preserved banner, hiding `<!-- section: ... -->` comments, resolving local workspace images safely, and keeping remote `http(s)` image URLs as non-fetching placeholders.

## The lossless Markdown guard

When you open a file, Loreloom checks whether Rich mode can round-trip every Markdown construct in it without changing or dropping syntax.

If a file contains constructs Rich mode cannot preserve yet, Loreloom opens it in **Source** mode automatically and shows a notice naming the reason:

- **Reference links** (`[label][ref]` / `[ref]: url`)
- **Images** with unsupported URL schemes (such as `javascript:` or `data:`)

If you click **Rich** on a guarded file from **Source** or **Preview**, Loreloom asks you to confirm before switching.

## Source mode options

In **Source** mode, Loreloom provides Markdown and fenced code-block syntax highlighting tuned to your active theme, line numbers, and soft word wrap by default. Click the **Wrap** icon on the right of the Document bar to switch between wrapping and horizontal scrolling. Hide line numbers in **Settings → Appearance → Show Source Mode Line Numbers** (see [Appearance: themes, scale, and fonts](../settings-and-data/appearance.md)), and use the collapsible **Outline** gutter on the left to jump between headings.

> **Tip:** All three modes share the same document buffer and Blueprint sync. See [Saving & export](saving-and-export.md) and [Blueprint sync](../blueprint/editing-and-sync.md).
