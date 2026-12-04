Attach reference Markdown files or folders to an article so the assistant grounds its outlines, drafts, and critiques in your source material.

## Attach files or folders

1. Open the **Explorer** sidebar (`⌘B`) and find the **Attached Context** panel at the bottom.
2. Click `+` (**Attach context**) or **Attach files** to open the **Attach Context** dialog.
3. Filter by name, check the Markdown files or folders you want to include, and click **Save Context**.

You can also right-click any open editor tab (or open the tab overflow menu) and choose **Attach as Context** / **Attach Tab as Context**.

## How Loreloom uses attached context

- Attached folders are resolved recursively to every `.md` file inside them; the panel badge shows the resolved file count.
- Loreloom lists the resolved context paths in every chat turn for that article so OpenCode can read them with its native file-read tool.
- Context paths are stored per article in `<workspace>/.loreloom/articles/<article-id>.json`.

## Missing paths and removing context

- If a previously attached file or folder is moved or deleted outside Loreloom, the panel marks it **missing**.
- Click `×` next to any item in **Attached Context** to detach it from the current article without touching the file on disk.

> **Tip:** Put recurring research notes, style guides, or specs in a `context/` folder inside your workspace and attach the whole folder once. For reusable editorial instructions across workspaces, see [Skills](../ai-chat/skills.md).
