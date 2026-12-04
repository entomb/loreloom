Loreloom runs locally on `127.0.0.1` with zero accounts, zero telemetry, and zero unsolicited network requests on startup.

## Workspace-local files (`<workspace>/.loreloom/`)

Your `.md` files stay clean standard Markdown with no required Loreloom front matter. Per-workspace metadata lives inside `.loreloom/` (with an auto-written `.gitignore` containing `*`):

- `workspace.json`: article path-to-ID index
- `articles/<article-id>.json`: Blueprint tree, thesis, attached context paths, section anchors, and OpenCode session ID
- `proposals/<article-id>.json`: pending AI diff proposals
- `skills/`: optional workspace-local `SKILL.md` files (disabled by default; `<workspace>/.agents/skills/` is also scanned)
- `.trash/`: soft-deleted files and folders
- `history.git/`: isolated Git repository for [Article history](../history/article-history.md)

## User-global files (`~/.config/loreloom/`)

Loreloom stores global configuration under `$XDG_CONFIG_HOME/loreloom/` (defaulting to `~/.config/loreloom/` on macOS, Linux, and Windows; in WSL mode this uses your Linux home inside the WSL distro):

- `settings.json`: all studio settings (workspace `.loreloom/settings.json` files are ignored so untrusted folders cannot alter settings)
- `ui-state.json`: open tabs, layout, and last workspace
- `recents.json`: up to 10 recent workspace paths
- `history-owners.json`: ownership registry protecting `.loreloom/history.git`
- `models-dev-cache.json`: 24-hour cache when `models.dev` enrichment is enabled
- `skills/`: Loreloom-managed installs from `skills.sh`

In the Electron desktop app, your chosen Local/WSL backend target is stored in Electron's user data folder (`desktop-state.json`).

## When Loreloom uses the network

All fonts, 24 themes, and these help articles are bundled locally. Outbound network requests only happen when you opt in or trigger an action:

1. **GitHub Releases:** when you click **Check Now** in **Settings → Updates** or enable **Check for updates on startup** (off by default).
2. **`models.dev`:** when you enable **Fetch model metadata from models.dev** in **Settings → AI & Providers** (off by default).
3. **`skills.sh`:** when you search or install a remote skill in **Settings → Skills**.
4. **OpenCode AI providers:** when you send a chat message through your local OpenCode installation. Loreloom never reads or stores your API keys.
