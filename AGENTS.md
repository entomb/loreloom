# Loreloom Agent Guide

Local-first AI writing studio built around a **Blueprint → Draft → Polish** loop on plain Markdown folders. Read `PRD.md` before changing domain data contracts, sidecar schemas, or reconciliation rules.

## Architecture & Key Decisions

- **Local Express + SSE with `LoreloomApiClient` sole transport seam**: `src/server/` services take explicit dependencies and stay decoupled from HTTP and Electron IPC; `src/client/lib/api.ts` is the sole client transport adapter (`src/client/lib/desktop-bridge.ts` guards `window.loreloomDesktop`). Keep components and hooks free of direct `fetch` or `EventSource` calls so browser dev mode and Electron share identical services and UI.
- **Frontmatter-free `.md` files + `.loreloom/` sidecars**: Leave user `.md` files clean standard Markdown. Persist workspace preferences in `<workspace>/.loreloom/workspace.json`, workspace settings in `<workspace>/.loreloom/settings.json`, and per-article blueprints, context paths, section anchors, and OpenCode session IDs lazily in `<workspace>/.loreloom/articles/<article-id>.json`.
- **Isolated Git timeline (`GIT_DIR=.loreloom/history.git`)**: `HistoryService` runs `git` with `GIT_DIR=.loreloom/history.git` and `GIT_WORK_TREE=<workspace>` (excluding `.loreloom/` and `.git/`) so per-article history never collides with an existing `.git` repository.
- **Stateless Streamable HTTP MCP (`/api/mcp`) + Bearer auth**: `LoreloomMcpServer` serves stateless `StreamableHTTPServerTransport` requests behind a per-run ephemeral Bearer token and registers 6 tools (`get_blueprint`, `update_blueprint`, `get_section`, `propose_section_edit`, `propose_selection_edit`, `read_skill`). Prose edits always create pending `EditProposal` diffs instead of overwriting `.md` files.
- **`OpencodeV2Client` with v1 SDK fallback**: `AgentService` targets OpenCode v2 HTTP/SSE endpoints (`opencode-v2-client.ts`) and falls back to `@opencode-ai/sdk` v1. Direct file/shell mutation tools (`edit`, `write`, `apply_patch`, `patch`, `bash`, `shell`) are denied so edits flow through Loreloom MCP proposals.
- **Extracted `@shikijs/themes` workbench palettes**: `scripts/sync-shiki-themes.mjs` extracts only upstream VS Code workbench colors and representative accents into `src/client/lib/shiki-palettes.ts` (avoiding full TextMate grammars in the client bundle). `shiki-theme-mapper.ts` maps 21 Shiki palettes plus 3 editorial themes (`loreloom-light`, `obsidian`, `warm-paper`) into 24 CSS-variable themes (16 dark / 8 light).
- **Electron Local + Windows WSL via `asarUnpack`**: `electron-builder.yml` unpacks `package.json`, `dist/{server,client,shared}/**`, and `node_modules/**` into `app.asar.unpacked` so `BackendManager` can run the server in-process locally or spawn it inside a WSL distribution via `wsl.exe` (`wsl-utils.ts`).

## Codebase Map

| Path                          | Responsibility & Key Modules                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/server/`                 | Node-only Express 5 loopback host (`index.ts`), security middleware (`host-guard.ts`), SSE fan-out (`sse-hub.ts`), filesystem + `chokidar` watcher (`workspace-service.ts`), sidecar persistence (`article-store.ts`), 3-pass heading matcher (`section-reconciler.ts`), isolated Git (`history-service.ts`), pending diffs (`proposal-store.ts`), OpenCode runtime (`agent-service.ts`, `opencode-v2-client.ts`, `model-catalog-service.ts`), MCP tools (`loreloom-mcp-server.ts`), settings (`settings-service.ts`), Agent Skills (`skills-service.ts`), and GitHub Releases update checker (`update-service.ts`).         |
| `src/electron/`               | Thin desktop shell: window & IPC lifecycle (`main.ts`), Local + WSL server supervisor (`backend-manager.ts`), sandboxed CJS preload (`preload.ts` → `dist/electron/preload.cjs`), and pure Windows/WSL path & shell utilities (`wsl-utils.ts`).                                                                                                                                                                                                                                                                                                                                                                              |
| `src/shared/`                 | Platform-neutral TypeScript contracts shared across client, server, and Electron: domain models & `THEME_IDS` (`domain-types.ts`), REST & SSE contracts (`api-contracts.ts`), desktop IPC types (`desktop-types.ts`). Keep free of Node and browser APIs.                                                                                                                                                                                                                                                                                                                                                                    |
| `src/client/components/`      | React 19 UI: shell (`ide-shell.tsx`, `activity-rail.tsx`, `editor-tabs.tsx`, `command-palette.tsx`, `backend-switcher.tsx`), workspace (`explorer-pane.tsx`, `workspace-pane.tsx`, `workspace-tree.tsx`, `workspace-picker-modal.tsx`, `search-pane.tsx`, `context-panel.tsx`), authoring (`blueprint-tree.tsx`, `draft-editor.tsx`, `proposal-diff-review.tsx`, `history-drawer.tsx`), AI & settings (`chat-pane.tsx`, `chat-composer.tsx`, `model-picker.tsx`, `settings-modal.tsx`, `skills-settings-section.tsx`, `updates-settings-section.tsx`, `theme-quick-picker.tsx`), and `ui/` Base UI + `shadcn/ui` primitives. |
| `src/client/hooks/`           | State & SSE hooks: `use-workspace.ts`, `use-article.ts`, `use-agent-chat.ts`, `use-history.ts`, `use-settings.ts`, `use-skills.ts`, `use-update-check.ts`, `use-server-status.ts`, `use-desktop-backend.ts`.                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `src/client/lib/` & `styles/` | Transport (`api.ts`, `desktop-bridge.ts`), theming (`themes.ts`, `shiki-palettes.ts`, `shiki-theme-mapper.ts`, `styles/globals.css`), tree DnD (`blueprint-dnd.ts`), chat commands (`chat-commands.ts`), Markdown/HTML export (`export-article.ts`), and `utils.ts`.                                                                                                                                                                                                                                                                                                                                                         |
| `scripts/`                    | Build/maintenance scripts: `sync-shiki-themes.mjs` regenerates `src/client/lib/shiki-palettes.ts` from `@shikijs/themes`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `build/`                      | Tracked Electron packaging icons (`icon.png`, `icon.svg`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `.github/workflows/`          | CI verification (`ci.yml`) and multi-platform desktop release pipeline (`release.yml`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

## Security & Data Invariants

- Bind strictly to loopback (`127.0.0.1`) and keep `HostGuard` active on every route (loopback `Host` and `Origin` only).
- Leave user `.md` files free of mandatory custom frontmatter; store studio state under `<workspace>/.loreloom/`.
- Reject lexical path traversal and symlink escapes on all workspace filesystem operations.
- Keep revision history isolated in `GIT_DIR=.loreloom/history.git`.
- Surface every AI prose modification as an explicit accept/reject `EditProposal`.
- Use `.js` extensions on relative imports inside `src/server/`, `src/shared/`, and `src/electron/` (NodeNext ESM), and keep `src/electron/preload.ts` free of runtime relative imports for `sandbox: true`.

## Commands

| Command                  | Purpose                                                                         |
| ------------------------ | ------------------------------------------------------------------------------- |
| `npm run dev`            | Start Express + Vite HMR dev server on `127.0.0.1`                              |
| `npm run build`          | Build client (`dist/client/`), server (`dist/server/`), and Electron            |
| `npm run build:electron` | Compile Electron main (ESM) and sandboxed preload (`dist/electron/preload.cjs`) |
| `npm start`              | Serve built production app on `127.0.0.1`                                       |
| `npm run electron:dev`   | Build all bundles and launch Electron desktop shell locally                     |
| `npm run dist:dir`       | Package unpacked desktop app into `release/` for smoke verification             |
| `npm run dist:win`       | Build Windows x64 NSIS installer + portable `.exe`                              |
| `npm run dist:mac`       | Build macOS Apple Silicon `.dmg` (`arm64`)                                      |
| `npm run dist:linux`     | Build Linux `.deb` (`amd64` + `arm64`) and `.AppImage` (`x86_64`)               |
| `npm run release`        | Run interactive `release-it` flow (check, bump, commit, tag, push)              |
| `npm run release:minor`  | Cut a non-interactive minor release via `release-it`                            |
| `npm run release:patch`  | Cut a non-interactive patch release via `release-it`                            |
| `npm run release:major`  | Cut a non-interactive major release via `release-it`                            |
| `npm run release:dry`    | Dry-run a minor release without modifying git or pushing                        |
| `npm run themes:sync`    | Regenerate `src/client/lib/shiki-palettes.ts` from `@shikijs/themes`            |
| `npm run format`         | Format repository with `oxfmt`                                                  |
| `npm run format:check`   | Verify formatting without modifying files                                       |
| `npm run lint`           | Run `tsc --noEmit && oxlint .`                                                  |
| `npm run lint:fix`       | Auto-fix safe `oxlint` issues                                                   |
| `npm test`               | Run Vitest suite once (`vitest run`)                                            |
| `npm run test:watch`     | Run Vitest in watch mode                                                        |

## Code & Oxc Conventions

- **Filenames**: Strictly `kebab-case` (`unicorn/filename-case`).
- **No Barrel Files**: Import directly from concrete modules (`oxc/no-barrel-file`).
- **Type Imports/Exports**: Always use `import type` and `export type` (`verbatimModuleSyntax`).
- **Environment Split**: `.oxlintrc.json` enables `browser` globals only on `src/client/**`, `node` globals only on `src/server/**`, `src/electron/**`, `scripts/**`, and root `*.config.*`, and `vitest` globals only on `**/*.test.{ts,tsx}`.
- **Formatting**: `.oxfmtrc.json` enforces 120 print width, 2 spaces, no semicolons, double quotes, ES5 trailing commas (none in JSON), and LF endings.
- **Structure**: Prefer cohesive classes/services with explicit dependency injection over hidden globals or scattered helpers. Comment invariants, ordering, and non-obvious boundaries concisely.

## UI Copy & Visual Priority

- **Visual priority**: Style placeholders, hints, helper captions, and empty states with visibly lower priority (`text-foreground-subtle/60`, `placeholder:text-foreground-subtle/50`, or reduced opacity/weight) so they never compete with user content.
- **Plain English copy**: Keep UI labels, placeholders, tooltips, helper captions, and empty states short and plain. Avoid marketing slogans or AI-slop phrasing (such as "delightful", "elevate", "unlock", or "surgical AI diff review").

## Repository Hygiene

- `poc/` and `.poc/` hold the archived legacy prototype for reference only. Keep them untracked, unimported, and unmodified.
- `.local/` holds local task tickets, worktrees, and scratch outputs. Keep it untracked.
- Stage explicit paths with `git add <paths>` (avoid `git add .` or `git add -A`) and keep commits free of AI attribution or `Co-Authored-By` trailers.
