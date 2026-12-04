Open **Settings → Editor & Workflow** with `⌘,` (`Ctrl+,`), the gear icon in the Activity rail or titlebar, or **Command Palette** (`⌘K` → **Open Settings**). This tab controls how Loreloom saves files, records checkpoints, chooses your startup center view, and displays pending AI edit diffs—and most layout options also have live on-screen controls.

## Saving & Version Checkpoints

### Autosave

- **Where in Settings:** **Settings → Editor & Workflow → Saving & Version Checkpoints → Autosave** (default: **on**).
- **When on:** Loreloom writes Draft edits directly to the `.md` file after you pause typing, and flushes dirty Draft edits automatically when you switch back to **Blueprint** view.
- **When off:** edits remain in memory until you press `⌘S` (`Ctrl+S`) or click **Save** in the Draft toolbar. Closing a tab with unsaved changes opens a confirmation dialog (**Save & Close**, **Discard Changes**, or **Cancel**).
- **On-screen status:** the right side of the Draft toolbar always displays the live buffer state—**Saved**, **Unsaved** (alongside a **Save** button), **Saving...**, or **Conflict**. If another program edits the file on disk while you have unsaved edits, autosave pauses automatically until you resolve the conflict; see [File conflicts](../writing/file-conflicts.md).

### Autosave Delay

- **Where in Settings:** **Settings → Editor & Workflow → Saving & Version Checkpoints → Autosave Delay** (disabled while **Autosave** is off).
- **Options:** **`800ms`** (quickest writes), **`1.2s`** (default), or **`3s`** (waits longer after your last keystroke).
- **What changes:** the debounce delay in both **Rich** and **Source** Draft modes. Every keystroke resets the countdown.

### Auto-Checkpoint on Manual Save

- **Where in Settings:** **Settings → Editor & Workflow → Saving & Version Checkpoints → Auto-Checkpoint on Manual Save** (default: **off**).
- **What it does:** when **on**, pressing `⌘S` (`Ctrl+S`) or clicking **Save** also records a snapshot in **Article History** (`.loreloom/history.git`). Autosaves never create manual-save checkpoints even when this option is on.
- **Always-on safety snapshots:** regardless of this setting, Loreloom automatically records a pre-overwrite snapshot before accepting AI proposals, applying Blueprint reorders, or restoring a history version. See [Article history](../history/article-history.md).

## Default Center View

Chooses which workspace view fills the center pane when Loreloom starts.

- **Where in Settings:** **Settings → Editor & Workflow → Default Workspace Layout → Default Center View**.
- **Options:**
  - **Blueprint** (default): shows the structured outline tree across the center pane.
  - **Split**: shows **Blueprint** on the left (44%) and **Draft** on the right (56%) with a draggable vertical divider. In Split view, the Draft **Outline** gutter starts collapsed so your prose has more room.
  - **Draft**: shows the Markdown editor across the full center pane.
- **What changes:** only the initial startup view before you pick a tab in the current session. Selecting a file from Explorer or creating a new file moves from Blueprint into Draft so you can start writing immediately.
- **On-screen & keyboard controls:** click **Blueprint**, **Split**, or **Draft** at the top-left of the center pane toolbar, press `⌘1` / `⌘2` / `⌘3` (`Ctrl+1` / `Ctrl+2` / `Ctrl+3`), or run **Switch to Blueprint View**, **Switch to Split View (Blueprint + Draft)**, or **Switch to Draft View** in the Command Palette (`⌘K`).

## Diff Review Display

Controls where the expanded **Pending Diff Review** viewer opens when the AI proposes prose edits for the active article. See [Review proposals](../ai-chat/review-proposals.md) for the full review workflow.

- **Where in Settings:** **Settings → Editor & Workflow → Default Workspace Layout → Diff Review Display**.
- **Options:**
  - **Side Drawer** (default): opens a wide slide-over panel pinned to the right edge of the window over a dimmed backdrop (matching the Article History drawer). Keeps your Blueprint/Draft split untouched underneath. Close it with the `X` button in the diff header, clicking the backdrop, or pressing `Esc`.
  - **Bottom**: docks the diff review inside the lower half of the center pane directly beneath Blueprint/Draft with a draggable horizontal resize handle. Drag the divider to adjust height—Loreloom saves your split ratio across sessions (restore defaults with Command Palette → **Reset 3-Pane Layout**). Unlike the overlay modes, you can read or interact with Blueprint, Draft, and Chat while the diff stays open, and click the diff header bar to collapse or expand it in place.
  - **Modal**: opens a large centered dialog over a dimmed backdrop for maximum width—ideal when inspecting wide paragraphs, code blocks, or tables in **Split** side-by-side diff layout. Close it with `X`, clicking outside, or pressing `Esc`.
- **On-screen controls to open, collapse, and switch modes:**
  - **Toolbar badge (`N pending diff` / `N pending diffs`):** appears at the top-right of the center toolbar whenever proposals are waiting. Click it to toggle the expanded diff review open or closed.
  - **Collapsed bottom review bar:** while proposals are pending and the expanded diff is closed, a compact **Pending Diff Review** bar stays docked at the bottom of the center pane showing the pending count, target section, `+additions / -deletions`, and quick **Accept** / **Reject** buttons. Click the bar header to expand it in your active display mode.
  - **Live display-mode button (`Side` / `Bottom` / `Modal`):** in the top-right header of the expanded **Pending Diff Review** (right next to **Unified | Split**), click the display button showing your current mode (`Side`, `Bottom`, or `Modal`) to cycle directly in the order **Bottom → Side Drawer → Modal → Bottom**. Clicking this button saves your new choice back to **Diff Review Display** in Settings immediately so future diffs open in that mode too.
  - **Revise in chat behavior:** clicking **Revise in chat** inside **Side Drawer** or **Modal** closes the overlay automatically so you can type in the Chat pane; in **Bottom** mode the diff stays visible while you reply.

## Default Diff Review Layout

Chooses how lines are arranged inside **Pending Diff Review** when a diff opens.

- **Where in Settings:** **Settings → Editor & Workflow → Default Workspace Layout → Default Diff Review Layout**.
- **Options:**
  - **Unified** (default): single-column interleaved diff showing removed (`-`) and added (`+`) lines together with word-level highlight spans. Fits comfortably in **Side Drawer** and **Bottom** modes.
  - **Split**: two-column side-by-side diff with original text on the left and proposed text on the right. Works best in **Modal** or a wide **Side Drawer**.
- **On-screen toggle:** in the top-right header of the expanded **Pending Diff Review**, click **Unified** or **Split** to switch immediately for the current review without leaving the diff. To change what future reviews open with by default, update **Default Diff Review Layout** in Settings.

## Other workspace layout controls

Several workspace layout toggles live directly on screen rather than in Settings:

- **Left sidebar (Explorer / Search):** toggle with the left-panel icon in the top-right titlebar, the Activity rail icons, or `⌘B` (`Ctrl+B`). Drag the divider to resize.
- **Right panel (Article Chat):** toggle with the right-panel icon in the top-right titlebar, the panel close button, or `⌘J` (`Ctrl+J`). Drag the divider to resize.
- **Draft section outline:** click **Outline** on the right side of the Draft toolbar to show or hide the in-editor heading gutter.
- **Zen Focus Mode:** click the expand icon in the titlebar or Activity rail, or press `⇧⌘Z` (`Ctrl+Alt+Z`), to hide the titlebar, Activity rail, status bar, Explorer, and Chat. Click the floating **Exit Focus** pill at bottom-right or press the shortcut again to restore the workspace.
- **Reset 3-Pane Layout:** run **Reset 3-Pane Layout** in the Command Palette (`⌘K`) to restore default Explorer, Center, and Chat widths as well as the **Bottom** diff split height.

> **Tip:** To add standing editorial rules (tone, spelling, audience, or house style) sent on every chat turn, open **Settings → AI & Providers → Writing Instructions**. For reusable per-turn workflows, see [Skills](../ai-chat/skills.md). For themes, zoom, and fonts, see [Appearance: themes, scale, and fonts](appearance.md).
