# Loreloom

Local-first AI writing studio built around a **Blueprint → Draft → Polish** loop on plain Markdown folders.

![Loreloom writing studio showing Explorer, Blueprint Tree, Split Draft Editor, and Article Chat](docs/assets/loreloom-studio.png)

## Highlights

- **Plain Markdown workspaces**: Open any local folder. Your `.md` files stay free of mandatory frontmatter while blueprints, context links, and metadata live in `<workspace>/.loreloom/`.
- **Blueprint Tree ↔ Draft reconciliation**: Organize sections in a nested outline mapped 1:1 to Markdown headings, with deterministic reordering and auto-recovery when headings change externally.
- **Multi-provider AI & diff review**: Connects to OpenCode for multi-provider models and registers 6 Loreloom MCP tools so every prose rewrite opens as an explicit accept/reject diff.
- **Isolated Git history**: Stores per-article snapshots in `GIT_DIR=.loreloom/history.git` with diff preview and one-click restore, without colliding with a workspace's `.git` repo.
- **24 themes & Agent Skills**: Includes 3 editorial themes (`loreloom-light`, `obsidian`, `warm-paper`) and 21 `@shikijs/themes` workbench palettes (16 dark / 8 light), plus auto-discovered `SKILL.md` instructions and `skills.sh` installs.
- **Desktop app with Windows Local / WSL switching**: Packages via Electron for Windows, macOS, and Linux, and lets Windows users switch between a native local backend and any installed WSL distribution.

## Quick Start

**Requirements:** Node.js 22+, Git, and optionally the [OpenCode CLI](https://opencode.ai) for AI chat and diff proposals.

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

## Desktop Builds & Releases

Prebuilt desktop installers for macOS (Apple Silicon `.dmg`), Windows (x64 Installer + Portable `.exe`), and Linux (`amd64` and `arm64` `.deb` + `x86_64` `.AppImage`) are published on [GitHub Releases](https://github.com/entomb/loreloom/releases).

To package locally into `release/`:

```bash
npm run dist:win    # Windows x64 installer + portable (run from Windows PowerShell, not WSL)
npm run dist:mac    # macOS Apple Silicon (.dmg)
npm run dist:linux  # Linux (.deb amd64/arm64 + AppImage x86_64)
npm run dist:dir    # Unpacked smoke build
```

Maintainers cut releases from `main` with `release-it`, which runs checks, bumps `package.json`, commits, tags `v*`, and pushes to trigger `.github/workflows/release.yml` (building all 6 installers and publishing the GitHub Release; `workflow_dispatch` remains available as a manual fallback):

```bash
npm run release        # Interactive version bump, commit, tag, and push
npm run release:minor  # Non-interactive minor release
npm run release:patch  # Non-interactive patch release
npm run release:dry    # Preview a minor release without committing or pushing
```

## Docs & License

- [AGENTS.md](AGENTS.md) — codebase map, architecture decisions, and contributor conventions
- [PRD.md](PRD.md) — product specification and domain data contracts
- [LICENSE](LICENSE) — MIT License
