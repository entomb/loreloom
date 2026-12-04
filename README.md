# Loreloom

The AI Markdown editor for developers who write — the local-first plan-and-diff workflow you use for code, tuned for blog posts, technical docs, and long-form Markdown.

![Loreloom writing studio showing Explorer, Blueprint Tree, Split Draft Editor, and Article Chat](site/assets/loreloom-studio.png)

## Highlights

- **Plain Markdown workspaces**: Open any local folder. Your `.md` files stay clean and free of mandatory frontmatter while blueprints, context links, and metadata live in `<workspace>/.loreloom/`.
- **Two-way Blueprint sync**: Plan articles and technical docs as a nested outline mapped 1:1 to Markdown headings, with per-section prompts, deterministic reordering, and automatic recovery when headings change externally.
- **Inline comments & diff-reviewed AI edits**: Highlight any passage to leave an inline rewrite comment, or target a section in chat. Connects to your local OpenCode binary with 6 Loreloom MCP (Model Context Protocol) tools while denying direct file and shell mutation tools, so every prose change opens as an explicit accept/reject diff.
- **Isolated Git history**: Stores per-article snapshots in `.loreloom/history.git` with diff preview and one-click restore, without colliding with a workspace's `.git` repository.
- **24 themes & Agent Skills**: Includes 24 built-in light and dark themes (3 editorial themes and 21 workbench palettes; 16 dark / 8 light), built-in writing commands (`/de-slop`, `/smooth-transitions`, `/tighten`, and more), local `SKILL.md` discovery, and `skills.sh` installs.
- **Desktop app with Windows Local / WSL switching**: Packages via Electron for macOS, Linux, and Windows, and lets Windows users switch between a native local backend and any installed WSL distribution.

## Quick Start

**Requirements:** Node.js 22+, Git, and optionally the [OpenCode CLI](https://opencode.ai) for AI chat and diff proposals. Loreloom works offline without OpenCode as a manual Markdown and Blueprint studio.

```bash
git clone https://github.com/entomb/loreloom.git
cd loreloom
npm install
```

Run the browser dev studio (`http://127.0.0.1:3141`):

```bash
npm run dev
```

Or build and launch the Electron desktop app locally:

```bash
npm run electron:dev
```

Run tests (all or a single test file):

```bash
npm test
npx vitest run src/server/section-reconciler.test.ts
```

## Data & Network

### Local Storage Layout

Loreloom keeps all user content and studio state on your machine:

| Location                                   | Purpose                                                                                             |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| `<workspace>/.loreloom/workspace.json`     | Workspace article path-to-ID index and workspace metadata                                           |
| `<workspace>/.loreloom/settings.json`      | Optional workspace visual overrides (`theme` and `editor.*` only)                                   |
| `<workspace>/.loreloom/.gitignore`         | Automatically written with `*` so your repository ignores `.loreloom/`                              |
| `<workspace>/.loreloom/articles/<id>.json` | Per-article sidecar storing Blueprint tree, context links, section anchors, and OpenCode session ID |
| `<workspace>/.loreloom/proposals/`         | Pending AI edit proposals waiting for accept or reject                                              |
| `<workspace>/.loreloom/skills/`            | Optional workspace-local `SKILL.md` skills (disabled by default until explicitly enabled)           |
| `<workspace>/.loreloom/.trash/`            | Soft-deleted workspace files                                                                        |
| `<workspace>/.loreloom/history.git/`       | Isolated Git repository storing per-article revision snapshots                                      |
| `~/.config/loreloom/settings.json`         | Global user settings (respects `$XDG_CONFIG_HOME`)                                                  |
| `~/.config/loreloom/ui-state.json`         | Persisted studio UI session state (open tabs, recent workspaces, layout)                            |
| `~/.config/loreloom/history-owners.json`   | User-global ownership registry guarding `.loreloom/history.git` initialization                      |
| `~/.config/loreloom/models-dev-cache.json` | 24-hour local cache for optional `models.dev` metadata enrichment                                   |
| `~/.config/loreloom/skills/`               | Loreloom-managed skills installed from `skills.sh`                                                  |
| `<Electron userData>/desktop-state.json`   | Electron desktop backend selection (Local vs. WSL distribution)                                     |

AI provider accounts and API keys are never stored or managed by Loreloom. They stay inside your local OpenCode configuration and auth store.

### Outbound Network Calls

Loreloom sends zero analytics, zero crash reports, and zero unsolicited network requests on launch. All fonts and UI assets are bundled locally.

| Destination                                | When it is contacted                                                                           | Default on cold launch  |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------- | ----------------------- |
| Configured OpenCode LLM providers          | Only when you send an AI chat turn or command via your local OpenCode binary                   | Off until you invoke AI |
| `api.github.com` / `github.com` (Releases) | When you click Check for Updates or opt in to startup update checks (`updates.checkOnStartup`) | Off (`false`)           |
| `models.dev/api.json`                      | Only when you enable model catalog metadata enrichment (`agent.enrichModelsFromCatalog`)       | Off (`false`)           |
| `skills.sh`                                | Only when you explicitly search or install remote skills in Settings                           | Off until triggered     |

## Security

- **Loopback-only host and request guard**: The local server binds strictly to `127.0.0.1`. `HostGuard` rejects non-loopback `Host` headers, pins `Origin` to the active server `host:port`, and requires the `X-Loreloom-Client` header on `/api/*` requests.
- **Agent permission boundary**: Loreloom integrates with OpenCode v2 over a per-run ephemeral loopback Bearer token and fences MCP tool calls to the active workspace. Standard file and shell mutation tools (`edit`, `write`, `apply_patch`, `patch`, `bash`, `shell`) are denied, and session permission replies default to deny for anything outside Loreloom's own MCP tools on Loreloom-owned sessions.
- **Untrusted-workspace containment**: Opening a downloaded or shared folder cannot execute code or hijack agent settings. `<workspace>/.loreloom/settings.json` accepts only visual/editor preferences (`theme` and `editor.*`) and strips `agent.*` and `updates.*`. Workspace skills default to off and reject symlink escapes. Git operations pass hardened flags and verify user-global ownership markers in `~/.config/loreloom/history-owners.json` before trusting a workspace `.loreloom/history.git`.
- **Localhost folder picker (`GET /api/fs/browse`)**: The workspace picker lists local directories on the loopback server so browser dev mode and Electron can browse workspaces using the same API. Because the server binds strictly to `127.0.0.1` and enforces `HostGuard`, remote origins cannot query it.

See [SECURITY.md](SECURITY.md) for the full threat model and vulnerability reporting instructions.

## Desktop Builds & Releases

Prebuilt desktop installers for macOS (ARM `.dmg`), Windows Installer (x64 `.exe`), Windows Portable (x64 `.exe`), Linux `.deb` (x64 and ARM), and Linux AppImage (x64) are published on [GitHub Releases](https://github.com/entomb/loreloom/releases), along with a `SHA256SUMS` checksum file.

To package locally into `release/`:

```bash
npm run dist:win    # Windows x64 installer + portable (run from Windows PowerShell, not WSL)
npm run dist:mac    # macOS ARM (.dmg)
npm run dist:linux  # Linux (.deb x64/ARM + AppImage x64)
npm run dist:dir    # Unpacked smoke build
```

Maintainers cut releases from `main` with `release-it`, which runs checks, bumps `package.json`, commits, tags `v*`, and pushes to trigger `.github/workflows/release.yml` (building all 6 installers, generating `SHA256SUMS`, and publishing the GitHub Release; `workflow_dispatch` remains available as a manual fallback):

```bash
npm run release        # Interactive version bump, commit, tag, and push
npm run release:minor  # Non-interactive minor release
npm run release:patch  # Non-interactive patch release
npm run release:dry    # Preview a minor release without committing or pushing
```

## Platform Notes & Troubleshooting

- **Unsigned desktop installers**: Prebuilt binaries are not yet code-signed or notarized.
  - **macOS (Gatekeeper)**: After dragging Loreloom to Applications, right-click the app and choose **Open** (or remove the quarantine attribute with `xattr -dr com.apple.quarantine /Applications/Loreloom.app`).
  - **Windows (SmartScreen)**: Click **More info** -> **Run anyway** when Windows Defender SmartScreen prompts on first launch.
- **Verifying downloads with `SHA256SUMS`**: Download `SHA256SUMS` alongside your installer from the GitHub Release and verify before installing:
  - Linux: `sha256sum -c --ignore-missing SHA256SUMS`
  - macOS: `shasum -a 256 -c --ignore-missing SHA256SUMS`
  - Windows (PowerShell): `Get-FileHash .\Loreloom-v*-win-x64-setup.exe -Algorithm SHA256` and compare against `SHA256SUMS`.
- **Windows WSL mode**: Switching to a WSL backend requires **Node.js 22+** and **Git** installed inside that WSL distribution (and OpenCode installed inside WSL if you want AI chat in WSL mode). Verify with `wsl -d <distro> -- bash -lc "node -v && git --version"`.
- **Markdown files opening in Source mode**: If an existing `.md` file contains Markdown constructs that TipTap's rich editor cannot round-trip without alteration, Loreloom opens it in lossless Source mode by default to protect your formatting.
- **OpenCode not detected**: Confirm `opencode --version` works in your shell (or inside the selected WSL distro), or set an explicit binary path in **Settings -> AI & Providers**.

## Docs & Community

- [AGENTS.md](AGENTS.md) — codebase map, architecture decisions, and contributor conventions
- [CONTRIBUTING.md](CONTRIBUTING.md) — development setup, testing, and pull request guidelines
- [SECURITY.md](SECURITY.md) — threat model and private vulnerability reporting
- [CHANGELOG.md](CHANGELOG.md) — release history
- [PRD.md](PRD.md) — historical v0.1 product design record
- [LICENSE](LICENSE) — MIT License
