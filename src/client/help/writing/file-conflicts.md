Because Loreloom works on plain folders, you can edit the same `.md` files in VS Code, Neovim, Git, or another tool alongside Loreloom. A file watcher keeps the editor in sync.

## When your buffer has no unsaved edits

If another tool saves changes to the open file while your Loreloom buffer is clean (**Saved**), Loreloom silently reloads the file from disk, re-checks Rich mode compatibility, and reconciles the Blueprint.

## When you have unsaved edits (Conflict guard)

If the file changes on disk while you have unsaved edits in Loreloom—or if a save detects a newer hash on disk—Loreloom pauses autosave, switches the status bar indicator to **Conflict**, and shows a banner:

`File changed on disk: <file>. Autosave is paused.`

While a conflict is active, switching files or workspaces, syncing Blueprint order, creating checkpoints, and accepting AI proposals on that file are blocked until you choose one of two actions:

1. **Reload from disk:** discards your unsaved Loreloom edits and loads the latest version from disk.
2. **Overwrite disk:** writes your Loreloom buffer to disk. Before overwriting, Loreloom snapshots the external disk version into `.loreloom/history.git` so you can still inspect or recover it from [Article history](../history/article-history.md).

> **Tip:** If you want to compare the two versions before deciding, check the file in your external editor or Git diff first, or choose **Overwrite disk** and then open **Article History** (`⌘H`) to view the diff against the pre-overwrite snapshot.
