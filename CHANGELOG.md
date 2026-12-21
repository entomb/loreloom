# Changelog

All notable changes to Loreloom are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.9.0] - 2026-12-21

### Added

- **Workspace image viewing**: Show supported raster images (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.avif`, `.bmp`, `.ico`, `.tif`, `.tiff`, excluding `.svg`) with image icons across the Explorer, tabs, Command Palette, and status bar, plus a built-in pan-and-zoom viewer with `-` / slider / `+` zoom controls (10%–800%), `100%` reset, drag panning, wheel zoom, auto-fit on load, dimensions readout, and a faded theme-aware checkerboard backdrop. Images stay excluded from text search and Attach Context, preserve their extensions on rename, and refresh when modified on disk.

## [0.8.2] - 2026-12-20

### Fixed

- **Windows WSL startup blank window**: Wait for the WSL backend loopback URL to pass a host-side `GET /api/health` probe before loading the Electron window, so slow WSL2 localhost forwarding no longer navigates to an unreachable port and leaves a blank error page; unreachable WSL ports now terminate the child and fall back to Local mode.
- **Window load recovery**: Retry failed main-frame loads with backoff and recover from unexpected renderer process crashes instead of leaving an empty window.

### Added

- **Crash recovery screen & persistent diagnostics**: Added an in-window error harness with copyable logs, retry, open log folder, and quit actions, backed by `%APPDATA%/loreloom/logs/loreloom-main.log`, plus renderer error reporting and a 20-second boot watchdog overlay for pre-mount failures.

## [0.8.1] - 2026-12-07

### Added

- **Home directory `~` path abbreviation**: Exposed `homePath` from `GET /api/health` and abbreviated leading `$HOME` / `%USERPROFILE%` prefixes to `~` across the status bar, Explorer recents, Open File or Folder recents, and Command Palette while keeping click-to-copy on the full absolute path.

### Changed

- **Bundled Help wiki accuracy sync**: Updated 12 help articles and regenerated `src/shared/docs.gen.ts` to match current `v0.8` behavior, including smart Blueprint section deletion, bidirectional cursor ↔ Blueprint sync, status bar save indicators, **Open File or Folder** / **Save As…** flows, Document view labels, Source wrap/find controls, and statically denied interactive OpenCode tools.
- **Landing site & README showcase**: Refreshed all studio screenshots for `v0.8` in both **Loreloom Light** and **Obsidian** dark themes, added a 7-view Light/Dark switcher (**Blueprint**, **Split**, **Source**, **Diff Review**, **History**, **Zen Focus**, **Skills**), and replaced the AI section with four zoomed closeups (OpenCode providers, inline selection comments, clustered document-aware tool calls, and `#section` / `$skill` chat composer).

## [0.8.0] - 2026-12-07

### Added

- **Milkdown Crepe Rich editor (`preserveSource: true`)**: Replaced TipTap in `DraftEditor` with Milkdown Crepe (`CrepeBuilder`), preserving untouched Markdown blocks byte-for-byte (raw HTML, comments, multi-paragraph footnotes, ordered and unordered task lists, tables, linked images, and `<!-- section: Title -->` markers) while pinning canonical `remark-stringify` defaults for edited blocks.
- **Lazy-loaded CodeMirror 6 Source editor**: Replaced the Source `<textarea>` and DOM wrap-measurement mirror with lazy-loaded CodeMirror 6 (`@codemirror/lang-markdown`), featuring a curated 15-language lazy code-block registry shared with Rich code blocks, native wrapped line numbers, CRLF line-ending preservation, per-file Undo isolation, single-transaction undoable Find/Replace, and Blueprint section gutter/line highlights.
- **Read-only Preview mode (`Rich` / `Source` / `Preview`)**: Added a 3-way view toggle in `DraftEditor` powered by `<SafeMarkdown>` with matching editorial typography, preserved YAML frontmatter bar, hidden `<!-- section: Title -->` anchors, safe local workspace image resolution, non-fetching remote image placeholders, and Preview section highlight rails with click-to-sync.
- **Unified 24-theme `--syntax-*` palette**: Exposed `ShikiTokenAccents` (`string`, `keyword`, `function`, `type`, `comment`, `invalid`) as CSS custom properties driving one shared CodeMirror highlight style across all 24 editorial and workbench themes.
- **Bidirectional cursor ↔ Blueprint sync & selection `Blueprint` jump**: Moving the cursor or clicking inside a section in Rich, Source, or Preview activates and passively scrolls the matching Blueprint card (using a thin primary active border vs thick selected border) without scroll bounce, and selecting text inside a linked section adds a **Blueprint** jump button next to **Ask AI**.
- **Smart Blueprint section deletion**: Deleting an unlinked or empty-stub Blueprint section removes it immediately (cleaning up empty heading or comment stubs from `.md`), while deleting a linked section with Draft prose shows a confirmation dialog and atomically removes both the Blueprint node and its Draft prose via `ArticleDocumentService.deleteSection` with a History checkpoint.

### Changed

- **Unified `unified` / `remark-gfm` Markdown stack & TipTap removal**: Migrated `chat-composer.tsx` directly onto ProseMirror (`@milkdown/kit/prose/*`), removed all `@tiptap/*` and `marked` dependencies, unified Rich, Preview, Chat, Help Wiki, Blueprint cards, `codec.ts`, and HTML export on `unified` + `remark-parse` + `remark-gfm`, split `DraftEditor` into modular subcomponents, and updated `AGENTS.md` and the bundled Help wiki.
- **Rich & Preview section highlight rail**: Switched section highlights to a pure-CSS zero-reflow left gutter rail (`2px` focus, `3px` chat target) with zero margin or padding changes, suppressed passive Blueprint focus highlights in Document view, locked the Rich selection bubble to single-line with horizontal bounds clamping, and replaced text-only contextual table buttons with Lucide icons alongside polished inline table handles.

## [0.7.0] - 2026-12-07

### Added

- **Plain Markdown mode & workspace initialization**: Open any standalone `.md` file or plain local folder without creating `.loreloom/` metadata, with in-memory selection proposals, permanent file delete confirmation, large-folder watcher guards, and a one-click banner to initialize a Loreloom workspace in place.
- **In-file Find & Replace (`⌘F` / `⌥⌘F`), local images, and Save As**: Search and replace across Rich and Source views, resolve relative local Markdown images inside the workspace without network fetches, and save copies via **Save As** with native open-file dialogs and unsaved-close confirmation in Electron.
- **Untitled (`P`) sections & automatic Blueprint sync**: Switch any Blueprint card between a depth-derived heading (`H2`–`H6`) and an untitled **Text only** (`P`) section delimited by `<!-- section: Title -->` with lossless Rich-mode `SectionMarker` round-tripping and HTML-export omission. Reordering, nesting, outdenting, or switching `H` ↔ `P` flushes pending edits, saves a history snapshot, and updates `.md` immediately.
- **Per-file chat session history & context indicator**: Keep multiple OpenCode chat sessions per article with an inline session switcher and delete controls when more than one session exists, plus a subtle composer token/context indicator and dismissible **New session** nudge on long threads.
- **Inline Blueprint search & unified command palette prefix**: Filter Blueprint cards by title, notes, or drafted prose directly from the Blueprint toolbar, and type `>` in the title bar search box to jump straight to commands.

### Changed

- **Shell, center layers, and status bar declutter**: Removed redundant title bar and rail controls, moved History to the File bar (before Export), renamed **Draft** view to **Document**, hid Outline in Split view, moved Rich formatting controls inside the editor column, moved Source-mode **Ask AI** and **Wrap** to the right of the Document bar, moved fixed-width save status and muted copyable full file path to the left of the status bar, flattened status bar zoom buttons, and moved the version button to the rightmost slot.
- **Blueprint cards & pending diffs**: Removed card word/line counts and duplicate chat-target icons, hid the default `synced` badge, prioritized `Diff` on cards with pending edits, strengthened collapsed card stacks, unified all pending diff accents on `status-warn`, simplified editor tab diff badges to a dot, gated the bottom diff bar to Bottom display mode, and deduplicated chat pending-edit links.
- **Dialog & modal polish**: Redesigned the two-column File/Folder picker (`Home` then `Up`, Enter-to-navigate on typed paths, footer bar with Cancel left and Open right) and standardized header/body/footer framing across the Accept-all, Unsaved changes, Save As, and Confirm delete dialogs.
- **Help wiki & shortcuts sync**: Updated bundled help articles (`welcome`, `keyboard-shortcuts`, `blueprint-basics`, `editing-and-sync`, `chat-basics`) and **Settings → Keyboard Shortcuts** to match the updated layout and workflows.

### Fixed

- Denied OpenCode interactive native tools (`question`, `todowrite`, `todoread`, `plan_enter`, `plan_exit`, `skill`) at session creation, auto-rejected any `question.asked` SSE prompts on Loreloom-owned sessions (including resumed sessions), and instructed the model to ask clarifying questions in chat instead of hanging.
- Superseded older pending section proposals targeting the same `nodeId` on repeated `propose_section_edit` calls so duplicate diffs do not pile up.
- Prevented phantom dirty edits on standalone files, fixed `stale` badge warning colors on Blueprint cards, fixed keyboard text-selection shortcuts (`Shift+Arrow` / `Shift+Home`) in search inputs, improved Markdown block spacing in the chat sidebar, and extracted headings from `proposedText` when a proposal references an unlinked section ID.

## [0.6.0] - 2026-12-05

### Added

- **Source mode word wrap**: Added a **Wrap** toggle next to **Outline** in Source mode and a matching **Wrap Lines in Source Mode** setting under Settings → Appearance (on by default), with measured fractional line heights so gutter line numbers stay aligned across wrapped lines and viewport resizes.
- **Blueprint-to-Draft section highlighting & passive scroll**: Focusing a Blueprint card subtly highlights its section in both Rich and Source Draft views and passively scrolls it into view without stealing focus; chat-targeted sections get a stronger highlight.
- **Proposal "Accept all" batch flow**: Added `POST /api/proposals/accept-all` and an **Accept all (N)** button with a confirmation dialog in the expanded Pending Diff Review queue strip when two or more edits are pending, applying compatible edits sequentially under a single pre-batch Git checkpoint with partial-conflict tolerance.

### Changed

- Cleaned up Blueprint cards by removing the duplicate header "Go to line" button, keeping card clicks from retargeting chat scope, and showing **Open in Draft** only in Blueprint-only view.
- Refactored server and client internals into domain folders (`src/server/{http,workspace,articles,agent,studio}/`, `src/client/components/{shell,workspace,blueprint,editor,chat,settings}/`, `src/client/lib/{markdown,themes}/`), extracted `AgentRuntimeProvider` / `AgentRuntimeHost` and `app.ts` / `error-handler.ts`, colocated route Zod schemas, and split `section-reconciler.ts` and `markdown-schema.ts`.
- Updated the bundled Help wiki articles for Source mode wrapping, Blueprint section highlighting, and batch proposal review, and trimmed redundant settings and diff-review copy.

### Fixed

- Fixed Source mode outline/search jump selection offsets drifting on Windows CRLF files.
- Fixed "Open in Draft" jumps being dropped on the first animation frame under React StrictMode.
- Isolated `XDG_CONFIG_HOME` during Vitest runs so tests never write temporary workspace entries into `~/.config/loreloom/history-owners.json`.

## [0.5.1] - 2026-12-04

### Fixed

- Resolved `os.tmpdir()` symlinks (`fsp.realpath`) in the Windows/WSL CLI shim unit test so macOS `/var` -> `/private/var` runners match POSIX `pwd` output cleanly.

## [0.5.0] - 2026-12-04

### Added

- Built-in offline Help wiki (21 articles across 6 sections) under **Settings → Help** with instant MiniSearch filtering, cross-article links, rail/Command Palette entry points, `/help` chat command, and `search_help` / `read_help` MCP tools so the assistant answers Loreloom questions from the same bundled docs.
- CLI folder and Markdown launching (`loreloom <file.md>` / `loreloom <folder>`) with automatic WSL backend switching on `--wsl <distro>` or `\\wsl.localhost\...` paths.
- Windows NSIS installer `PATH` registration for `bin/loreloom.cmd` and the POSIX `bin/loreloom` WSL shim (portable `.exe` leaves `PATH` untouched), plus an optional **Shell command** PATH installer in Settings → About for packaged macOS (`.dmg`) and Linux `.AppImage` builds.

### Changed

- Compiled `src/client/help/` Markdown guides automatically into typed `src/shared/docs.gen.ts` via a Vite plugin (`scripts/help-vite-plugin.ts`), replaced inline build scripts with a cross-platform `scripts/build.mjs` runner, and removed manual MCP tool-count tracking.

### Fixed

- Launched WSL backends via `wsl.exe --exec` with a quote-free base64 bootstrap wrapper so `wsl.exe` no longer routes through the distro's default shell and mangles Node.js version checks.

## [0.4.6] - 2026-12-04

### Added

- Registered Loreloom as a `.md` / `.markdown` file opener across macOS (`CFBundleDocumentTypes`), Windows (NSIS file associations), and Linux (`.desktop` `MimeType`), with cold-start `argv` / `open-file`, running-app `second-instance`, WSL UNC path translation, and smart workspace/tab routing straight into Draft view.
- Added `.markdown` file recognition alongside `.md` in `WorkspaceService`.

### Fixed

- Removed the verbose `Enter to send · Shift+Enter for newline` text in the chat composer footer so the model picker has full width.
- Made Source mode flush edge-to-edge inside the editor pane without outer card borders or extra margins.

## [0.4.5] - 2026-12-04

### Added

- Whole-app interface zoom/scale (`50%`–`200%` in `50, 67, 75, 90, 100, 110, 125, 133, 150, 167, 200` steps) with status bar `- 100% +` controls, Settings → Appearance slider, `⌘+` / `⌘-` / `⌘0` shortcuts, Command Palette actions, native Chromium `setZoomFactor` IPC in Electron, and root CSS scaling in browser mode.
- UI Font (`Inter`, `System UI`, `Monospace`) and Inner IDE Content Typography settings: Markdown Font, Monospace Font (`JetBrains Mono`, `System Mono`, `Typewriter`), and shared Small/Medium/Large content sizing across Draft prose, Source mode, code blocks, proposal diffs, and history diffs.
- Diff Review display modes (`Side Drawer` default, `Bottom`, and `Modal`) configurable in Settings → Editor & Workflow and switchable inline from the expanded diff review header.

### Changed

- Standardized all client UI typography onto an IDE-tuned `rem`-based Tailwind v4 scale with zero arbitrary fixed-pixel text classes.
- Simplified Settings by removing per-workspace `.loreloom/settings.json` overrides (keeping all studio settings strictly user-global in `~/.config/loreloom/settings.json`), removing the sidebar `STORAGE` footer and UI Density setting, replacing the Settings sidebar header with a centered logo, moving Color Theme to the bottom of Appearance, and simplifying Editor Width to `Comfortable` and `Full`.
- Reordered expanded diff review header controls and action buttons (`[Revise in chat] [Accept] [Reject]`).

## [0.4.4] - 2026-12-04

### Fixed

- Replaced external `dirname` in the WSL Bash bootstrap script with pure Bash parameter expansion (`${loreloom_best_bin%/*}`) so `PATH` prepending never depends on `/usr/bin/dirname`.
- Updated `agent-service-turns` OpenCode setup assertions to expect Windows PowerShell commands on `win32` CI runners.

## [0.4.3] - 2026-12-04

### Fixed

- Improved WSL Node.js 22+ bootstrap detection in Electron to directly probe `nvm` (including XDG `~/.config/nvm` and installations without a `default` alias), `fnm`, `volta`, `mise`, `asdf`, `nodenv`, `n`, and Linuxbrew, ignore `/mnt/<drive>/` Windows shims, select the highest installed version when an older system Node is on `PATH`, and prepend the chosen Node `bin/` directory to `PATH`.
- Expanded OpenCode binary discovery across XDG `nvm`, `fnm`, `volta`, `mise`, `asdf`, `nodenv`, Linuxbrew, and Windows `npm`/Volta/Scoop directories, ranking native Linux paths ahead of WSL `/mnt/` interop paths and automatically preferring an installed OpenCode v2 binary when a v1 shim appears earlier in `PATH`.
- Made OpenCode setup guidance and `AgentSetupCard` terminal commands platform-aware so native Windows backends show PowerShell commands (`npm install -g @opencode/cli`, plus `scoop uninstall opencode` or `choco uninstall opencode` when a legacy v1 package is detected) instead of Bash `curl | bash`.

## [0.4.2] - 2026-12-04

### Fixed

- Raised `server-electron` Vitest timeout headroom and added Windows temp-directory `fs.rm` retries so multi-Git integration tests pass reliably on Windows CI runners.

## [0.4.1] - 2026-12-04

### Fixed

- Handled synchronous Windows `spawn` errors cleanly in `OpencodeSupervisor.readBinaryVersion` so non-executable binaries fail closed as `unavailable`.
- Recognized Windows `TerminateProcess` timeout errors in `HistoryService` so hung Git operations return `504` consistently across platforms.
- Made `agent-service-turns` and `history-service` subprocess tests cross-platform for Windows CI runners.

## [0.4.0] - 2026-12-04

### Added

- Rich TipTap Markdown extensions for tables, images, task lists, footnotes, and YAML front-matter preservation, plus a lossless round-trip guard that opens unsupported Markdown files in Source mode by default.
- Server-persisted UI session state (`/api/ui-state` stored under `~/.config/loreloom/ui-state.json`) so open tabs, recents, and layout persist across random-port restarts.
- `SHA256SUMS` checksum generation and attachment in the GitHub Releases desktop pipeline.
- Security and contributor documentation (`SECURITY.md`, `CONTRIBUTING.md`, `CHANGELOG.md`) and expanded `README.md` data, network, and threat-model sections.
- Self-hosted SIL OFL fonts for both the app and landing site so cold launch makes zero external requests.
- React error boundaries, scoped Studio contexts, and Vitest `happy-dom` client test harness.

### Changed

- Defaulted `updates.checkOnStartup` and `agent.enrichModelsFromCatalog` to `false` for zero-telemetry cold launches.
- Retired the legacy OpenCode v1 SDK fallback in favor of the OpenCode v2-only `AgentRuntime` seam (`OpencodeSupervisor`, `OpencodeV2Adapter`, `AgentPromptBuilder`).
- Unified server-side article mutations under `ArticleDocumentService` with strict lock ordering, checkpoint-before-overwrite, and revision/freshness conflict checks, paired with headless `ArticleDocumentSession` on the client.
- Moved Vite SPA entry (`src/client/index.html`), static app assets (`src/client/public/`), and the Electron desktop icon (`src/electron/assets/icon.png`) into `src/`, and removed the unused `scripts/sync-shiki-themes.mjs` script, `@shikijs/themes`, and duplicate `docs/` and root `screenshots/` directories.
- Updated the GitHub Pages landing site with developer-focused copy, consistent light-theme studio showcase views, dark chat studio screenshot, 5-color theme palette swatches, direct release asset download links, and consistent `x64`/`ARM` labels.
- Pinned all GitHub Actions workflows to 40-character commit SHAs and updated Linux `.deb` maintainer metadata.

### Security

- Enforced a strict visual-only allowlist (`theme` and `editor.*`) on workspace `.loreloom/settings.json`, keeping `agent.*` and `updates.*` strictly global-only.
- Hardened OpenCode permission replies to default-deny on Loreloom-owned sessions (`loreloom_*` tools only) and fenced MCP calls to the active workspace.
- Hardened `HostGuard` with origin pinning and `X-Loreloom-Client` header validation, added Zod route validation, and removed side-effecting CLI execution from `GET /api/skills/search`.
- Added user-global `.loreloom/history.git` ownership markers (`~/.config/loreloom/history-owners.json`), hardened Git flags/timeouts, strict `articleId` validation, workspace skill symlink containment, and auto-written `.loreloom/.gitignore`.
- Hardened Electron `DesktopShellController` with strict CSP, deny-all permission handler, origin-pinned navigation, and IPC `senderFrame` origin checks.

## [0.3.0] - 2026-12-03

### Added

- In-app GitHub Releases update checker and Settings updates section.
- `models.dev` catalog enrichment and improved model picker filtering.
- TipTap inline triggers (`/` commands, `#section` chips, `$skill` autocomplete), native `/de-slop` command, and Enter-to-send composer.
- `release-it` tag workflow for desktop releases.

### Changed

- Updated Loreloom logo assets, default theme (`nord`), and streamlined status bar / document bar layout.
- Moved Pending Diff Review into a resizable bottom split panel and About info into Settings.
- Restricted `$skill` autocomplete strictly to enabled skills.

## [0.2.1] - 2026-12-03

### Added

- Studio screenshot in `README.md` and streamlined 6-installer desktop release matrix with download table.

## [0.2.0] - 2026-12-03

### Added

- Initial desktop release with Electron shell (macOS ARM, Windows x64 installer + portable, Linux `.deb` + `.AppImage`) and Windows Local / WSL backend switching.
- Plain-Markdown workspace explorer, two-way Blueprint Tree reconciliation, TipTap Draft Editor, inline selection comments, and Accept/Reject Diff Review.
- OpenCode runtime integration with custom Loreloom MCP tools, Agent Skills (`SKILL.md` / `skills.sh`), 24 themes, workspace search, Zen Focus mode, and isolated `.loreloom/history.git` revision timeline.
- MIT License, CI workflow, and release workflow.

[Unreleased]: https://github.com/entomb/loreloom/compare/v0.9.0...HEAD
[0.9.0]: https://github.com/entomb/loreloom/compare/v0.8.2...v0.9.0
[0.8.2]: https://github.com/entomb/loreloom/compare/v0.8.1...v0.8.2
[0.8.1]: https://github.com/entomb/loreloom/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/entomb/loreloom/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/entomb/loreloom/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/entomb/loreloom/compare/v0.5.1...v0.6.0
[0.5.1]: https://github.com/entomb/loreloom/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/entomb/loreloom/compare/v0.4.6...v0.5.0
[0.4.6]: https://github.com/entomb/loreloom/compare/v0.4.5...v0.4.6
[0.4.5]: https://github.com/entomb/loreloom/compare/v0.4.4...v0.4.5
[0.4.4]: https://github.com/entomb/loreloom/compare/v0.4.3...v0.4.4
[0.4.3]: https://github.com/entomb/loreloom/compare/v0.4.2...v0.4.3
[0.4.2]: https://github.com/entomb/loreloom/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/entomb/loreloom/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/entomb/loreloom/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/entomb/loreloom/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/entomb/loreloom/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/entomb/loreloom/releases/tag/v0.2.0
