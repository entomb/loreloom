Open **Settings → Appearance** with `⌘,` (`Ctrl+,`), the gear icon at the bottom of the left Activity rail or top-right titlebar, or **Command Palette** (`⌘K` → **Open Settings**). Every change applies immediately across the app and saves to your user-global config (`Synced` appears in the Settings header).

## Interface Scale

Controls whole-app zoom across the entire studio, from `50%` to `200%` in 11 discrete steps (`50`, `67`, `75`, `90`, `100`, `110`, `125`, `133`, `150`, `167`, `200`). Default is `100%`.

- **Where in Settings:** **Settings → Appearance → Interface Scale & UI Font → Interface Scale**. Use the `-` and `+` buttons, drag the slider, or click **Reset** (shown whenever scale is not `100%`).
- **On-screen controls:** the zoom group on the right side of the bottom status bar has `-`, a clickable `%` button (click it to reset directly to `100%`), and `+`.
- **Keyboard & Command Palette:** `⌘+` / `⌘-` / `⌘0` (`Ctrl+` / `Ctrl-` / `Ctrl+0`), or **Command Palette** → **Zoom In**, **Zoom Out**, and **Reset Zoom (100%)**.
- **What changes:** scales every part of Loreloom uniformly—sidebars, toolbars, tabs, dialogs, Draft prose, Source mode, and diffs. In the desktop app it uses native window zoom; in a browser it scales the root CSS size.

## UI Font

Sets the typeface for studio chrome outside the article text.

- **Where in Settings:** **Settings → Appearance → Interface Scale & UI Font → UI Font**.
- **Options:**
  - **Inter** (default): bundled sans-serif font.
  - **System UI**: your operating system's default interface font.
  - **Monospace**: reuses whichever typeface you select under **Monospace Font** below.
- **What changes:** menus, buttons, editor tabs, Explorer tree, Search results, Blueprint cards, Chat messages, Settings, and Help prose. Rich Draft prose and Source mode keep their own typography settings below.

## Markdown Font

Sets the prose typeface used in the visual **Rich** Draft editor.

- **Where in Settings:** **Settings → Appearance → Inner IDE Content Typography → Markdown Font**.
- **Options:**
  - **Editorial Serif** (default): bundled Newsreader serif.
  - **Clean Sans**: bundled Inter sans-serif.
  - **Monospace**: reuses whichever typeface you select under **Monospace Font**.
- **What changes:** body paragraphs, lists, blockquotes, and `H1`–`H3` headings inside Rich **Draft** mode. Does not change **Source** mode, code blocks, diffs, or studio panels.

## Monospace Font

Sets the fixed-width typeface used for raw Markdown, code, and diffs.

- **Where in Settings:** **Settings → Appearance → Inner IDE Content Typography → Monospace Font**.
- **Options:**
  - **JetBrains Mono** (default): bundled coding font.
  - **System Mono**: your operating system's default monospace font.
  - **Typewriter**: Courier-style monospace stack.
- **What changes:** raw **Source** editor text and its line-number gutter, the preserved YAML front matter preview, **Pending Diff Review** rows, **Article History** diff view, and code blocks. Also updates studio chrome or Rich prose if **UI Font** or **Markdown Font** is set to **Monospace**.

## Content Font Size

Adjusts text size inside content views without resizing buttons, tabs, or sidebars.

- **Where in Settings:** **Settings → Appearance → Inner IDE Content Typography → Content Font Size**.
- **Options:**
  - **Small:** `14px` prose · `12px` mono
  - **Medium** (default): `16px` prose · `14px` mono
  - **Large:** `18px` prose · `16px` mono
- **What changes:** scales both Rich **Draft** prose and inner monospace surfaces (**Source** mode, **Pending Diff Review**, **Article History** diffs, and preserved front matter preview). Use **Interface Scale** instead when you want menus and sidebars to grow with the text.

## Editor Width

Sets the maximum horizontal line width for the Rich **Draft** editor.

- **Where in Settings:** **Settings → Appearance → Inner IDE Content Typography → Editor Width**.
- **Options:**
  - **Comfortable** (default): centered `72ch` reading column for easier long-form scanning.
  - **Full**: edge-to-edge `100%` width across the Draft pane—useful when working with wide tables or narrow **Split** view.
- **What changes:** the Rich **Draft** canvas (including the preserved front matter banner). Does not affect **Source** mode, **Blueprint**, or **Pending Diff Review**.

## Show Source Mode Line Numbers

Controls the numbered gutter and line wrapping in **Source** mode.

- **Where in Settings:** **Settings → Appearance → Inner IDE Content Typography → Show Source Mode Line Numbers** (default: **on**).
- **When on:** displays a line-number gutter along the left edge of the **Source** editor and disables soft wrapping (lines scroll horizontally) so each gutter number maps 1-to-1 to a real file line.
- **When off:** hides the gutter and turns on soft line wrapping so long paragraphs wrap inside the pane width.
- **What changes:** **Source** mode inside the Draft editor only; **Rich** mode is unaffected. See [Rich & Source mode](../writing/rich-and-source-mode.md).

## Color Theme

Choose from 24 bundled color palettes (16 dark and 8 light)—3 Loreloom editorial palettes (**Loreloom Light**, **Obsidian**, **Warm Paper**) plus 21 VS Code / Shiki palettes (including **Nord**, **Catppuccin Mocha/Macchiato/Frappé/Latte**, **Tokyo Night**, **Dracula**, **Rosé Pine/Moon/Dawn**, **Gruvbox Dark/Light**, **One Dark Pro**, **GitHub Dark/Light**, **Solarized Dark/Light**, **Kanagawa Wave**, **Everforest Dark/Light**, and **Vesper**). Default dark theme is **Nord**; default light theme is **Loreloom Light**.

- **Where in Settings:** **Settings → Appearance → Color Theme**. Each theme renders as a miniature 5-zone studio card showing its rail, titlebar, sidebar, canvas, and accent color. Filter with the **All** / **Dark** / **Light** tabs or type in **Search themes...** (matches name, description, `dark`/`light`, `editorial`, or `shiki`/`vscode`).
- **On-screen quick switchers:**
  - **Left Activity rail (bottom):** click the moon/sun icon (with an accent dot) to open the **Theme Quick Picker** popover, search themes, click one to apply, or choose **Open Theme Studio...** to jump to **Settings → Appearance**.
  - **Top-right titlebar:** click the moon/sun icon next to the Settings gear for the same **Theme Quick Picker** popover.
  - **Command Palette (`⌘K`):** choose **Switch Theme...** (or click the **Themes** tab in the palette header) to search and apply any theme, or choose **Switch to Loreloom Light (Light)** / **Switch to Nord (Dark)** to flip light and dark mode in one step.
- **What changes:** colors across every zone of Loreloom—Activity rail, titlebar, tab strip, sidebars, Draft and Blueprint surfaces, borders, warm accents, text selection, scrollbars, and green/red diff highlights. All palettes are bundled offline and cached for flash-free startup.

## Resetting defaults

Click **Reset to Defaults** in the bottom-left footer of **Settings**, then **Confirm Reset**. This restores every setting across **Appearance**, **Editor & Workflow**, **AI & Providers**, and **Updates** to factory defaults without touching your Markdown files, workspace sidecars, or Article History.

> **Tip:** For autosave, startup center view, and diff review modes (Side Drawer, Bottom, Modal), see [Editor, layout, and diff review](editor-workflow.md).
