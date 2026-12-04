Loreloom keeps per-article version history in an isolated Git repository at `<workspace>/.loreloom/history.git`. It never touches your project's own `.git` commits, branches, or staging area.

## Open Article History

Press `⌘H` (`Ctrl+H`), click **History** in the workspace toolbar, click the revision counter in the status bar, or click the clock icon in the Activity rail.

## Save a manual checkpoint

1. Type an optional label in **Checkpoint note (optional)...**.
2. Click **Save checkpoint**. If the article has unsaved edits, Loreloom saves them first.

Loreloom also records snapshots automatically before overwriting disk changes, when accepting AI proposals, when syncing Blueprint order, when restoring an older revision, and when renaming or moving files. To commit on every `⌘S`, enable **Auto-Checkpoint on Manual Save** in **Settings → Editor & Workflow**.

## Inspect diffs and restore

Select any revision in the timeline to inspect its changes:

- **Diff vs Parent** (default): shows what changed in that single revision.
- **Diff vs Current:** compares that historical revision against your file on disk right now.
- History follows file renames automatically (`git log --follow`).

To roll back to a revision:

1. Click **Restore this version**.
2. Click **Confirm restore** in the confirmation prompt.

Restoring is non-destructive: Loreloom snapshots any dirty disk content, writes the historical text to the file, reconciles the Blueprint, and creates a new forward `Restore` commit so the previous timeline stays intact.

## Coexisting with your repository's `.git`

Loreloom auto-writes `.loreloom/.gitignore` with `*` and isolates its history using `GIT_DIR=.loreloom/history.git` with `.loreloom/` and `.git/` excluded. Ownership is verified against `~/.config/loreloom/history-owners.json` so untrusted folders cannot hijack Git hooks. See [Where data lives & privacy](../settings-and-data/data-and-privacy.md).
