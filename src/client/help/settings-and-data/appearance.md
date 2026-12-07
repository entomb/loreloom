Open **Settings → Appearance** with `⌘,` (`Ctrl+,`), the gear icon, or the Command Palette (`⌘K` → **Open Settings**). Every change applies immediately and saves to your user-global config.

## Interface Scale

Zooms the whole studio from `50%` to `200%` in fixed steps. Default is `100%`.

Change it with the `-` / `+` buttons or slider in Settings, the zoom group in the bottom status bar (click the `%` button to reset to `100%`), or `⌘+` / `⌘-` / `⌘0` (`Ctrl+` / `Ctrl-` / `Ctrl+0`).

## Fonts

Three typefaces cover the whole app:

- **UI Font** (default **Inter**): menus, sidebars, tabs, Blueprint cards, chat, and Help. **System UI** uses your OS font; **Monospace** reuses your monospace pick below.
- **Markdown Font** (default **Editorial Serif**, bundled Newsreader): Rich and Preview prose. Alternatives are **Clean Sans** (bundled Inter) and **Monospace**.
- **Monospace Font** (default **JetBrains Mono**): Source mode, code blocks, and diffs. Alternatives are **System Mono** and a Courier-style **Typewriter**.

Rich prose and Source mode keep their own settings, so changing the UI font never touches your article text.

## Content Font Size

Sizes text inside content views without resizing buttons or sidebars: **Small** (`14px` prose), **Medium** (`16px`, default), or **Large** (`18px`). It scales Rich and Preview prose as well as monospace surfaces (Source mode, diffs, front matter preview). To grow menus and sidebars too, use Interface Scale instead.

## Editor Width

Caps the Rich and Preview line width: **Comfortable** (a centered `72ch` reading column, default) or **Full** (edge-to-edge, handy for wide tables or Split view). Source mode, Blueprint, and diffs are unaffected.

## Show Source Mode Line Numbers

On by default. Shows a line-number gutter in Source mode where each number maps 1-to-1 to a real file line, even when a line wraps. Turn it off to hide the gutter. Rich mode is unaffected. See [Rich & Source mode](../writing/rich-and-source-mode.md).

## Wrap Lines in Source Mode

On by default. Wraps long lines inside the Source pane width instead of scrolling horizontally, keeping each line's number on its first wrapped row with blank rows below it. Toggle it here or click the **Wrap** icon on the right of the Document bar (next to Find). Rich mode is unaffected.

## Color Theme

24 bundled palettes (16 dark, 8 light), all offline. Three Loreloom editorial themes (**Loreloom Light**, **Obsidian**, **Warm Paper**; defaults are **Nord** for dark and **Loreloom Light** for light) plus 21 Shiki / VS Code palettes such as **Dracula**, **Tokyo Night**, and **Catppuccin Mocha**.

Pick one in Settings (filter with **All** / **Dark** / **Light** or search by name), from the moon/sun icon in the Activity rail, or via Command Palette → **Switch Theme...**.

## Resetting defaults

**Reset to Defaults** at the bottom of Settings restores every Appearance, Editor & Workflow, AI & Providers, and Updates setting. Your Markdown files, sidecars, and history are untouched.

> **Tip:** Autosave, startup views, and diff review modes live next door in [Editor, layout, and diff review](editor-workflow.md).
