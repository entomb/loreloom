Open **Settings → Editor & Workflow** with `⌘,` (`Ctrl+,`), the gear icon, or the Command Palette (`⌘K` → **Open Settings**). It controls saving, checkpoints, the startup center view, and how AI diffs display. Most layout options also have on-screen controls.

## Saving & Version Checkpoints

**Autosave** (on by default) writes Document edits to the `.md` file after you pause typing. Turn it off to keep edits in memory until you press `⌘S` (`Ctrl+S`) or click **Unsaved** in the bottom status bar. The status bar always shows the buffer state: **Saved**, **Unsaved**, **Saving**, or **Conflict**. If another program edits the file while you have unsaved edits, autosave pauses until you resolve it; see [File conflicts](../writing/file-conflicts.md).

**Autosave Delay** sets how long Loreloom waits after your last keystroke: `800ms`, `1.2s` (default), or `3s`.

**Auto-Checkpoint on Manual Save** (off by default) records a history snapshot every time you press `⌘S`. Autosaves never create checkpoints. Loreloom always snapshots before accepting AI proposals, syncing Blueprint order, or restoring a version, whatever this setting. See [Article history](../history/article-history.md).

## Default Center View

The center pane view Loreloom opens with: **Blueprint** (outline, default), **Split** (Blueprint beside Document), or **Document** (editor only). Switch anytime with the **Blueprint** / **Split** / **Document** buttons, `⌘1` / `⌘2` / `⌘3` (`Ctrl+1` / `Ctrl+2` / `Ctrl+3`), or the Command Palette. Opening a file from the Explorer jumps straight to Document view.

## Diff Review Display

Where the expanded **Pending Diff Review** opens; see [Review proposals](../ai-chat/review-proposals.md) for the review flow itself.

- **Side Drawer** (default): slide-over panel on the right edge. Close with `X`, the backdrop, or `Esc`.
- **Bottom**: docked below Blueprint/Document with a draggable divider. You can keep reading and chatting while it stays open.
- **Modal**: large centered dialog, best for wide tables or Split diffs. Close with `X`, the backdrop, or `Esc`.

The `N pending diffs` badge in the file bar opens and closes the review in every mode (and in **Bottom** mode, a collapsed bar also sits at the bottom of the center pane). The **Side** / **Bottom** / **Modal** button in the diff header cycles the mode and saves it as your new default; **Revise in chat** closes overlay modes so you can type.

**Default Diff Review Layout** arranges lines inside the review: **Unified** (one interleaved column, default) or **Split** (original beside proposal). Toggle it in the diff header for the current review, or in Settings for future ones.

## Other layout controls

Sidebars and focus mode live on screen rather than in Settings: `⌘B` toggles the Explorer, `⌘J` toggles chat, and Zen Focus Mode (`⇧⌘\`) hides everything but the document. **Reset 3-Pane Layout** in the Command Palette restores default widths.

> **Tip:** Standing rules for every chat turn live in **Settings → AI & Providers → Writing Instructions**. For themes, zoom, and fonts, see [Appearance: themes, scale, and fonts](appearance.md).
