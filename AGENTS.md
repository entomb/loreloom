# Loreloom Agent Guide

Local-first AI writing studio built around a **Blueprint -> Draft -> Polish** loop on plain local Markdown folders. Read `PRD.md` before designing or changing domain contracts.

## Locked Stack (v0.1 Prototype)

- **Runtime & Build**: Local Node.js (Express 5 + SSE on `127.0.0.1`) + Vite 7 + Electron (`electron-builder`) + TypeScript (`npm` with one `package-lock.json`, Node >= 22). Keep domain logic decoupled from HTTP and Electron IPC so browser dev mode and desktop packaging share the exact same server services.
- **Client UI**: React 19, Tailwind CSS v4 (`@tailwindcss/vite`), `shadcn/ui` on Base UI (`@base-ui/react`), `react-resizable-panels`, `cmdk`, `lucide-react`.
- **Upcoming Domain Libraries (per PRD)**: `@headless-tree/react` (Explorer & Blueprint trees), TipTap OSS + `diff` (Draft editor & diff review), `@opencode-ai/sdk` + `@modelcontextprotocol/sdk` (Agent runtime & custom MCP tools), isolated Git via `GIT_DIR=.loreloom/history.git`.
- **Quality Toolchain**: `oxlint`, `oxfmt`, `tsc --noEmit`, `vitest`.

## Architecture Boundaries

- `src/server/`: Node-only Express routes, security middleware (`HostGuard`), SSE hub (`SseHub`), and domain services (`WorkspaceService`, `ArticleStore`, `SectionReconciler`, `HistoryService`, `ProposalStore`, `AgentService`, `LoreloomMcpServer`). Keep HTTP/SSE handlers thin and inject dependencies explicitly. Relative imports inside `src/server/` and `src/shared/` must use `.js` extensions for NodeNext ESM compilation.
- `src/electron/`: Thin Electron desktop shell (`main.ts`, sandboxed CommonJS `preload.ts` -> `dist/electron/preload.cjs`, `backend-manager.ts`, and pure `wsl-utils.ts`) supervising Local in-process and Windows WSL server backends. Relative imports must use `.js` extensions for NodeNext ESM compilation, and `preload.ts` must avoid runtime relative imports for `sandbox: true` compatibility.
- `src/shared/`: Platform-neutral TypeScript domain types, REST contracts, desktop IPC contracts (`desktop-types.ts`), and SSE event shapes shared by client, server, and Electron. Never import Node or browser APIs here.
- `src/client/`: Browser-only React UI, hooks, and styling. `src/client/lib/api.ts` (`LoreloomApiClient`) is the **sole transport adapter** between client and server; components and hooks must not call `fetch` or `EventSource` directly. `src/client/lib/desktop-bridge.ts` is the optional guard around `window.loreloomDesktop` so browser mode remains 100% functional without Electron.

## Security & Data Invariants

- Bind strictly to loopback (`127.0.0.1`) and keep `HostGuard` active on every route (loopback `Host` and `Origin` only).
- Leave user `.md` files free of mandatory custom frontmatter; persist studio state inside `<workspace>/.loreloom/`.
- Reject path traversal and symlink escapes on all workspace filesystem operations.
- Keep revision history isolated in `GIT_DIR=.loreloom/history.git` so it never collides with an existing `.git` directory.
- Surface every AI prose modification as an explicit accept/reject `EditProposal` rather than silently overwriting saved `.md` files.

## Commands

| Command                  | Purpose                                                              |
| ------------------------ | -------------------------------------------------------------------- |
| `npm run dev`            | Start Express + Vite HMR dev server on `127.0.0.1`                   |
| `npm run build`          | Build client (`dist/client/`), server (`dist/server/`), and Electron |
| `npm run build:electron` | Compile Electron main (ESM) and sandboxed preload (`preload.cjs`)    |
| `npm start`              | Serve built production app on `127.0.0.1`                            |
| `npm run electron:dev`   | Build all bundles and launch Electron desktop shell locally          |
| `npm run dist:dir`       | Package unpacked desktop app into `release/` for smoke verification  |
| `npm run dist:win`       | Build Windows NSIS installer + portable `.exe`                       |
| `npm run dist:mac`       | Build macOS `.dmg` + `.zip` (`arm64` + `x64`)                        |
| `npm run dist:linux`     | Build Linux `.AppImage` + `.deb` (`x64`)                             |
| `npm run format`         | Format repository with `oxfmt`                                       |
| `npm run format:check`   | Verify formatting without modifying files                            |
| `npm run lint`           | Run `tsc --noEmit && oxlint .`                                       |
| `npm run lint:fix`       | Auto-fix safe `oxlint` issues                                        |
| `npm test`               | Run Vitest suite once (`vitest run`)                                 |
| `npm run test:watch`     | Run Vitest in watch mode                                             |

## Code & Oxc Conventions

- **Filenames**: Strictly `kebab-case` (`unicorn/filename-case`), except relaxed on test files if needed (prefer `kebab-case` everywhere).
- **No Barrel Files**: Do not create `index.ts` re-export bags (`oxc/no-barrel-file`). Import directly from concrete modules.
- **Type Imports/Exports**: Always use `import type` and `export type` (`typescript/consistent-type-imports`, `typescript/consistent-type-exports`, `verbatimModuleSyntax`).
- **Environment Split**: `.oxlintrc.json` enables `browser` globals only on `src/client/**`, `node` globals only on `src/server/**`, `src/electron/**`, and root `*.config.*` files, and `vitest` globals only on `**/*.test.{ts,tsx}`.
- **Formatting**: `.oxfmtrc.json` enforces 120 print width, 2 spaces, no semicolons, double quotes, ES5 trailing commas (none in JSON), and LF endings.
- **Structure**: Prefer cohesive classes/services with explicit dependency injection over hidden globals or scattered tiny helpers. Add concise comments explaining invariants, ordering, and non-obvious boundaries.

## UI Copy & Visual Priority

- **Visual priority**: Placeholders, hints, helper captions, and empty states must use visibly lower visual priority (`text-foreground-subtle/60`, `placeholder:text-foreground-subtle/50`, or reduced opacity/weight) so they never compete with real user content.
- **Plain English copy**: Write UI labels, placeholders, tooltips, helper captions, and empty states in short, plain, normal English. Never use verbose marketing slogans or AI-slop phrasing (such as "Structure the argument before expanding prose", "surgical AI diff review", "delightful", "elevate", or "unlock").

## Repository Hygiene

- `poc/` and `.poc/` hold the archived legacy prototype for reference only. Never edit, import, or commit anything under them.
- `.local/` holds orchestrator task tickets, worktrees, and local scratch outputs. Never commit `.local/` files.
- Stage explicit paths with `git add <paths>` (never `git add .` or `git add -A`) and never add AI attribution or `Co-Authored-By` trailers to commits.
