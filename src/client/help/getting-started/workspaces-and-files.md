A workspace is any folder initialized for Loreloom (marked by `.loreloom/workspace.json`). You can also open any plain folder or individual `.md` file without creating `.loreloom/`.

## Plain Markdown mode vs. Loreloom workspaces

When you open a folder that does not contain `.loreloom/workspace.json`, Loreloom opens it in **plain Markdown mode**:

- You can browse, create, rename, move, delete, search, export, and edit Markdown files (Rich, Source, or Preview mode), and use AI chat with in-memory selection edit diffs.
- Loreloom does **not** create a `.loreloom/` folder, record the folder in Recent Workspaces, or save per-file sidecars or history snapshots.
- Blueprints, attached context files, and Article History stay hidden until you initialize the folder.

Click **Initialize workspace** in the banner above the editor (or run **Initialize Loreloom Workspace** from `⌘K`) to create `.loreloom/` and unlock Blueprints, Context, and History in place without losing open tabs.

## Open or switch a workspace

Press `⌘O` (`Ctrl+O`), click the workspace name in the title bar, or run **Open File or Folder…** in the Command Palette (`⌘K`).

In the **Open File or Folder** dialog you can:

- Paste or type a folder or `.md` file path and press `Enter` (or click **Open Current Folder**).
- Click **Open File…** or **Open Folder…** (Desktop app in Local mode) to use the system picker.
- Navigate directories in the built-in browser (**Home** / **Up**) and click **Open Current Folder** or click a `.md` file directly. Folders already initialized by Loreloom show a **Loreloom** badge.
- Pick from **Recent** on the right (Loreloom keeps your last 10 initialized workspaces).

In the desktop app, opening a `.md` or `.markdown` file with Loreloom (from Finder, Explorer, or the CLI) finds the nearest `.loreloom/workspace.json` parent folder—or falls back to the file's directory in plain Markdown mode—and opens the file in **Document** view.

## Create, rename, move, and delete

From the **Explorer** sidebar (`⌘B`):

- Click **New file** or **New folder** in the header (or hover a folder for **New file in ...**). New files automatically get a `.md` extension.
- Hover any file or folder to rename (`F2`) or delete it.
- Drag and drop files onto a folder to move them, or onto the top drop zone to move them to the workspace root.

Deleting asks for confirmation (**Delete permanently?**) and removes the file or folder directly from disk.

## Search across files and manage tabs

- Press `⇧⌘F` (`Ctrl+Shift+F`) to open **Search** across all `.md` and `.markdown` files in the folder. Toggle **Match Case** (`Aa`) for exact casing. Results cap at 200 matches.
- Press `⌘P` (`Ctrl+P`) to jump to any file or open tab.
- Right-click a tab (or open the tab overflow menu) to **Close**, **Close Others**, **Close All**, **Copy Relative Path**, or (in initialized workspaces) **Attach as Context**. Closing a tab with unsaved edits prompts to **Save & Close**, **Discard Changes**, or **Cancel**.

See also [Where data lives & privacy](../settings-and-data/data-and-privacy.md) and [File conflicts](../writing/file-conflicts.md).
