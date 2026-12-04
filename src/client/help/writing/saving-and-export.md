Loreloom writes directly to the plain `.md` file in your workspace. No export step is required to use your files in Git, static site generators, or other editors.

## Autosave and manual save

- **Autosave** is on by default (1.2s delay). Configure or disable it in **Settings → Editor & Workflow → Autosave** and **Autosave Delay** (`800ms`, `1.2s`, or `3s`); see [Editor, layout, and diff review](../settings-and-data/editor-workflow.md).
- Press `⌘S` (`Ctrl+S`) or click **Save** in the editor toolbar to save immediately.
- The toolbar pill shows the current state: **Saved**, **Unsaved**, **Saving...**, or **Conflict**.

If an external editor modifies the file on disk while you have unsaved edits, autosave pauses to protect your work. See [File conflicts](file-conflicts.md).

## Save checkpoints

Every time Loreloom writes to a file whose content changed on disk, it silently saves a pre-overwrite snapshot into `.loreloom/history.git`.

To also create a named history entry every time you press `⌘S`, turn on **Settings → Editor & Workflow → Auto-Checkpoint on Manual Save** (off by default; autosaves never create manual checkpoints). You can always record a labeled checkpoint from **Article History** (`⌘H`). See [Article history](../history/article-history.md).

## Export an article

Open the **Export** menu in the workspace toolbar or search **Export** in the Command Palette (`⌘K`):

- **Copy Markdown:** copies the full Markdown document to your clipboard.
- **Copy HTML:** renders the article as clean HTML and copies it to your clipboard.
- **Download .md:** downloads a `.md` copy of the active article.

> **Tip:** Loreloom focuses on Markdown and HTML clipboard/file export; PDF, DOCX, and EPUB export are not built in.
