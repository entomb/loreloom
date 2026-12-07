# Loreloom

The AI Markdown editor for developers who write. It brings the local-first plan-and-diff workflow you already use for code to blog posts, technical docs, and long-form Markdown.

Download installers from [GitHub Releases](https://github.com/entomb/loreloom/releases/latest) or visit the [project site](https://entomb.github.io/loreloom/).

![Loreloom writing studio showing Explorer, Blueprint Tree, Split Document Editor, and OpenCode Article Chat](site/assets/loreloom-studio.png)

## Highlights

- **Plain Markdown folders**: Open any local folder. Your `.md` files stay standard and metadata-free, with existing YAML front matter preserved.
- **Two-way Blueprint outlines**: Plan an article as nested section cards mapped 1:1 to Markdown headings. Drag cards to reorder sections deterministically, or edit the `.md` directly and let Loreloom keep the outline in sync.
- **Inline comments and diff review**: Highlight any passage to leave a rewrite comment, or target a section in chat. Every AI edit opens as an accept/reject diff instead of overwriting your prose.
- **Uses your local OpenCode setup**: Connects to your locally installed [OpenCode CLI](https://opencode.ai) and uses whichever providers and models you already configured. Loreloom never touches your API keys, and works offline without AI if you do not have OpenCode.
- **Isolated per-article history**: Snapshots live in `.loreloom/history.git`, giving you per-file diffs and one-click restore without touching your repository's `.git` history.
- **Built-in writing commands**: Run commands like `/de-slop`, `/smooth-transitions`, and `/tighten` against the whole document or a single `#section`.
- **Help where you need it**: Browse guides, the command list, and every shortcut under **Settings -> Help**, or ask the assistant with `/help <question>` and it answers from the same articles.
- **Agent skills (`SKILL.md`)**: Auto-discovers local `SKILL.md` files and supports installing skills from `skills.sh`, invoked with `$skill` in chat.
- **24 built-in themes**: Ships with 24 dark and light palettes, including Nord, Catppuccin, Tokyo Night, Solarized, Gruvbox, Rosé Pine, and Warm Paper.
- **Desktop app with Windows WSL support**: Runs on macOS (ARM), Linux (`.deb` and `.AppImage`), and Windows (x64), with status-bar switching between a native Windows backend and WSL.

## Quick Start

### Desktop app

Grab the installer for your platform from [GitHub Releases](https://github.com/entomb/loreloom/releases/latest).

Prebuilt binaries are not code-signed yet, so macOS Gatekeeper (right-click -> **Open**) and Windows SmartScreen (**More info** -> **Run anyway**) will warn on first launch. Every release includes a `SHA256SUMS` file if you want to verify the download first.

### Run from source

Requires Node.js 22+ and Git. Install [OpenCode](https://opencode.ai) too if you want AI chat and diff proposals.

```bash
git clone https://github.com/entomb/loreloom.git
cd loreloom
npm install
npm run dev
```

Open `http://127.0.0.1:3141` in your browser. For packaging desktop builds, running tests, or contributing, see [CONTRIBUTING.md](CONTRIBUTING.md).

## Where Your Data Lives

Loreloom runs locally with zero telemetry. Per-workspace metadata (blueprints, context links, pending diffs, and the isolated `.loreloom/history.git` timeline) lives inside `<workspace>/.loreloom/`, which automatically gets its own `.gitignore` so it stays out of your repository. Global preferences live in `~/.config/loreloom/`, and your LLM credentials stay in OpenCode.

## Practical Notes

- **Windows WSL mode**: Requires Node.js 22+ and Git installed inside the target WSL distribution (plus OpenCode inside WSL for AI features).
- **Lossless Source mode**: Files containing Markdown constructs that the rich editor cannot round-trip cleanly open in Source mode by default so your formatting stays intact.
- **OpenCode not found**: Make sure `opencode --version` works in your shell, or set the binary path in **Settings -> AI & Providers**.

## Links

- [`src/client/help/`](src/client/help/) — the in-app help articles, also used by the assistant for `/help` questions
- [CONTRIBUTING.md](CONTRIBUTING.md) — local dev, tests, desktop packaging, and PR guidelines
- [SECURITY.md](SECURITY.md) — security model and private vulnerability reporting
- [CHANGELOG.md](CHANGELOG.md) — release history
- [AGENTS.md](AGENTS.md) — architecture and codebase map
- [LICENSE](LICENSE) — MIT
