# Loreloom — Product Requirements Document (Full Prototype Spec)

> **Status**: Locked for v0.1 prototype implementation
> **Stage**: Rapid prototype — runs as a **local Node + Vite web app** (`127.0.0.1`) for fast authoring and browser validation; Electron desktop wrapping is deferred to a later phase behind a clean client/server API boundary.
> **Legacy Reference**: [poc/](poc/) contains the archived "Loreroom" POC for reference only. Do not modify or ship it; `poc/` and `.poc/` are gitignored.
> **Task Tracking**: Orchestrator task files, status logs, and scratch outputs live under gitignored `.local/tasks/` and `.local/`.

---

## 1. Problem Statement

Writers drafting blog posts and long-form articles with AI currently hit a structural gap between two tool categories:

- **Linear chat and code editors** (Cursor, Claude Code, ChatGPT) generate prose quickly, but lose article structure as drafts grow. Reordering arguments, keeping reusable brand/product/ICP context attached per post, or regenerating a single section without clobbering manual edits is clumsy.
- **Visual whiteboards and canvas wikis** (Obsidian Canvas, Miro, the archived [poc/](poc/)) force every thought into a separate file or box, and cannot compile an ordered outline into one clean Markdown article or keep outline and prose synchronized.

Writers need a fast, IDE-grade desktop studio where the outline ("Blueprint") and the Markdown article ("Draft") stay linked in a local folder of plain `.md` files.

---

## 2. Solution

Loreloom is a local-first desktop writing studio built around a **Blueprint → Draft → Polish** loop:

- **Plain-folder workspace**: Open any local folder. Existing folders and `.md` files appear in a sleek IDE file explorer. App metadata lives inside `.loreloom/`, leaving every `.md` file clean and portable.
- **Reusable context documents**: Keep brand voice, product specs, ICP notes, or research in normal folders (e.g., `context/`). Attach any folder or `.md` file as persistent context to an article.
- **Per-article Blueprint Tree**: Each article `.md` file owns an ordered hierarchical tree (`A -> (B, C)`) mapping topics and writing prompts 1:1 to Markdown sections (`##`, `###`, `####`). Reorder, nest, or edit prompts in the tree; regenerate one section in isolation while the agent still sees the full tree structure.
- **Draft Editor with Inline Comments & Diff Review**: Edit the `.md` directly in a clean Markdown editor (TipTap), or highlight text to comment and request targeted rewrites. All agent edits surface as **accept/reject diffs** instead of silent overwrites.
- **Multi-provider Agent Backend (OpenCode SDK)**: One persistent OpenCode chat session per article, giving access to OpenCode's multi-provider models, web search, and file reading, plus custom Loreloom MCP tools for blueprint and section editing.
- **Isolated Local Timeline**: Per-article revision history powered by an isolated Git repository stored at `.loreloom/history.git` (zero `.git` collision with existing repositories).

---

## 3. User Stories

### Workspace & File Explorer
1. As a writer, I want to open any local folder via a native folder picker, so that Loreloom treats that folder as my workspace and initializes `.loreloom/` automatically.
2. As a writer, I want to browse folders ("collections") and `.md` files in a fast keyboard-navigable sidebar tree, so that I can organize context docs and articles naturally.
3. As a writer, I want to create, rename, move, and delete `.md` files and folders from the explorer, so that I can manage my writing workspace without leaving the app.
4. As a writer, I want Loreloom to leave my `.md` files free of mandatory custom frontmatter, so that I can open and edit them in Obsidian, VS Code, or Git at any time.
5. As a writer, I want external edits made to `.md` files outside Loreloom to reload automatically via filesystem watching, so that my workspace never drifts out of sync.

### Context Attachment
6. As a writer, I want to keep reference Markdown files (such as brand voice, product features, ICP, or research notes) in normal workspace folders without turning them into blueprint articles, so that source material stays lightweight.
7. As a writer, I want to attach one or more folders or `.md` files as persistent context to a specific article, so that every generation and chat turn for that article follows my brand and product guidelines.
8. As a writer, I want to see and toggle attached context paths in the sidebar for the active article, so that I always know what context the agent will read.

### Blueprint Tree (Per-Article Outline)
9. As a writer, I want each article `.md` file to have its own Blueprint Tree (created lazily when I use blueprint, context, or chat features), so that each post has an isolated outline and conversation.
10. As a writer, I want to add, edit, delete, collapse, and expand section nodes in a top-down tree (`A -> (B, C)`), so that I can structure sections and nested subsections clearly.
11. As a writer, I want to drag and drop nodes to reorder siblings or nest/unnest subsections, so that I can experiment with article flow quickly.
12. As a writer, I want each blueprint node to store a title (section heading), writing prompt/bullet points, and sync status (`empty`, `draft`, `synced`, `stale`, `unlinked`), so that I can capture intent separately from final prose.
13. As a writer, I want to trigger section generation on a single leaf node, a parent branch (e.g., `A` and its children `B, C`), or the entire blueprint, so that I can expand prose at any granularity.
14. As a writer, I want reordering blueprint nodes to reorder the corresponding Markdown sections deterministically without forcing an LLM rewrite, with an optional "Smooth transitions" action afterward, so that my manual edits stay intact.
15. As a writer, I want the blueprint to remain optional, so that I can still edit the `.md` file freely while letting the agent read the blueprint tree whenever helpful.

### Section Mapping & Auto-Recovery
16. As a writer, I want Loreloom to map blueprint nodes 1:1 to Markdown heading sections in the `.md` file via `.loreloom/articles/<id>.json`, so that the `.md` file remains clean standard Markdown.
17. As a writer, I want a node whose section was deleted from the `.md` file to be marked `unlinked` (keeping its prompt intact) rather than silently erased, so that I can regenerate or remove it intentionally.
18. As a writer, I want a new heading added directly in the `.md` file (manually or externally) to be auto-discovered and inserted into the blueprint tree in the right position, so that blueprint and draft stay aligned.
19. As a writer, I want renaming a heading in the `.md` file to preserve the blueprint node's ID and prompt while updating its title, so that manual polish does not break section links.

### Draft Editor, Inline Comments & Diff Review
20. As a writer, I want a responsive rich Markdown editor (with source toggle) for the active `.md` file, so that I can write and polish prose comfortably.
21. As a writer, I want a section gutter/outline linked to blueprint nodes so that I can jump between a blueprint node and its corresponding prose section in one click.
22. As a writer, I want to highlight any text passage in the draft and click a floating comment action to target that exact selection in chat, so that I can request surgical rewrites ("tighten this", "add an example from `product.md`", "verify this stat").
23. As a writer, I want every AI-proposed edit (from blueprint generation, section rewrite, or selection comment) to appear as a clear accept/reject diff before modifying my saved `.md` file, so that I stay in control of final copy.
24. As a writer, I want to accept, reject, or reply with revision feedback on any pending diff proposal, so that iterating on prose feels fast and safe.

### Per-Article AI Chat (OpenCode SDK)
25. As a writer, I want one persistent chat thread per article backed by the OpenCode SDK, so that conversation history stays scoped to that post across restarts.
26. As a writer, I want to choose from any provider and model configured in OpenCode directly inside Loreloom, so that I am not locked to one vendor.
27. As a writer, I want the agent to use OpenCode's built-in web search and file reading tools when researching claims or reading attached context docs, so that drafts are grounded in real sources.
28. As a writer, I want the agent to use Loreloom's custom tools (`get_blueprint`, `update_blueprint`, `get_section`, `propose_section_edit`, `propose_selection_edit`) when modifying structure or prose, so that edits respect section isolation and diff review.
29. As a writer, I want to see live streaming text and tool-call activity (such as searching the web, reading a context file, or proposing an edit) and be able to cancel an active turn, so that agent execution is transparent.

### Version Timeline (Isolated Git)
30. As a writer, I want accepted AI edits and manual checkpoints to record a commit in `.loreloom/history.git`, so that I have a per-article timeline without creating a `.git` folder that clashes with an existing Git repository.
31. As a writer, I want to open an article's History drawer, inspect diffs between past versions, and restore any prior version cleanly, so that I can experiment without fear of losing good drafts.

### IDE Polish & Navigation
32. As a writer, I want a sleek, resizable 3-pane IDE layout (Explorer | Blueprint/Draft | Chat), keyboard shortcuts, a `Cmd/Ctrl+K` command palette, and clean dark/light theming via `shadcn/ui`, so that the app feels fast and focused.

---

## 4. Locked Technical Stack & Architecture

### 4.1 Core Stack

| Layer | Technology | Rationale |
| --- | --- | --- |
| App host & bundler | **Local Node.js (Express/HTTP + SSE) + Vite 7 (TypeScript)** | Fast local iteration and headless/browser validation on `127.0.0.1`. Clean `src/server/`, `src/client/`, `src/shared/` boundary makes wrapping in Electron IPC straightforward later without rewriting UI or domain services. |
| Frontend framework | **React 19 + TypeScript** | Strict typing, modern JSX transform. |
| Styling & UI primitives | **Tailwind CSS v4 + `shadcn/ui` (Base UI)** + `lucide-react` + `react-resizable-panels` + `cmdk` | IDE-grade layout, clean theming, keyboard-first command palette, zero rigid CSS lock-in. |
| Trees (Explorer & Blueprint) | **`@headless-tree/react`** | Headless nested drag-and-drop (reorder + nest/unnest), keyboard navigation, inline rename, typeahead, virtualization, 100% custom `shadcn/ui` node rendering. |
| Markdown Editor | **TipTap (ProseMirror + React, OSS only)** + `diff` | Reliable React lifecycle (avoids CodeMirror 6 wrapper issues), clean Markdown round-tripping, native `BubbleMenu` for selection-to-comment, React-rendered accept/reject diff review without paid TipTap Pro extensions. |
| Agent Runtime | **`@opencode-ai/sdk`** (`createOpencode()`) + **`@modelcontextprotocol/sdk`** (local Loreloom MCP server) | Multi-provider/multi-model support, persistent sessions, built-in web search and file reading, and clean custom tools injected via SDK config without writing `.opencode/` files into user workspaces. |
| Versioning | **Isolated Git (`GIT_DIR=.loreloom/history.git`, `GIT_WORK_TREE=<workspace>`)** | Real Git deltas, per-file log/diff/restore, zero `.git` collision with user repositories. |
| Quality Tooling (`/git-setup-repo`) | **`oxlint` + `oxfmt` + `tsc --noEmit` + `vitest`** | Fast, unified Singular-aligned linting, formatting, type checking, and behavior testing on core seams. |

### 4.2 Process & Module Architecture

Keep HTTP/SSE routes thin so all core domain logic lives in clean, testable TypeScript services inside `src/server/` (ready to mount behind Electron IPC later with zero domain changes):

- **Server / Core services (`src/server/`)**:
  - `WorkspaceService`: Workspace path selection and directory browsing, workspace init (`.loreloom/`), safe path containment (reject lexical traversal and symlink escapes, inherited from POC), `.md` file tree CRUD, `chokidar` debounced watcher.
  - `ArticleStore`: Lazy creation and atomic persistence of `.loreloom/articles/<article-id>.json` (blueprint tree, attached context paths, section anchors, `opencodeSessionId`).
  - `SectionReconciler`: Pure Markdown heading-tree parser + 3-pass matcher (exact heading path → content similarity/hash → sibling position) + deterministic section reorderer + auto-recovery for missing/new/renamed sections.
  - `HistoryService`: Wraps `git` with `GIT_DIR=.loreloom/history.git` and `GIT_WORK_TREE=<workspace>`, explicit exclude rules (`.loreloom/`, `.git/`), per-file commit, log, diff, and restore.
  - `ProposalStore`: Holds pending AI section/selection edit proposals per article (in memory + optional crash-safe cache) until accepted or rejected.
  - `AgentService`: Manages the local OpenCode server (`createOpencode`), per-article session lifecycle, context prompt assembly, SSE/stream forwarding to client, cancellation, and provider/model listing.
  - `LoreloomMcpServer`: Local MCP server exposed to OpenCode via SDK config, translating agent tool calls (`get_blueprint`, `update_blueprint`, `get_section`, `propose_section_edit`, `propose_selection_edit`) into `ArticleStore`, `SectionReconciler`, and `ProposalStore` operations.
  - `ServerApp` (`src/server/index.ts`): Express/HTTP loopback server (`127.0.0.1`) with Host/Origin checks, typed REST routes, SSE event stream (`/api/events`), and Vite dev middleware (or static `dist/client/` in production build).
- **Shared contracts (`src/shared/`)**: Domain types, API request/response payloads, and SSE event shapes shared between `src/server/` and `src/client/`.
- **Client (`src/client/`)**:
  - Typed client API adapter (`src/client/lib/api.ts`) wrapping HTTP + SSE (single seam to swap to Electron IPC later).
  - IDE 3-pane shell (`react-resizable-panels`) with collapsible sidebars, theme switcher, and `cmdk` command palette.
  - Left pane: Workspace Picker (local path input + server directory browser modal + recents), Workspace Explorer (`@headless-tree/react`), and Attached Context panel for active article.
  - Center pane: Tabbed or split **Blueprint Tree** (`@headless-tree/react` custom section cards) and **Draft Editor** (TipTap + section gutter + selection `BubbleMenu` + inline/section Accept/Reject Diff overlay) + slide-over **History Drawer**.
  - Right pane: Article Chat (active target chip for article/node/selection, model selector, streaming Markdown messages, tool-activity pills, pending diff action cards, Stop button).

### 4.3 Runtime & Electronification Path

- **v0.1 Dev & Production Mode**: `npm run dev` serves Vite HMR + Node API on `127.0.0.1`; `npm run build` builds both client (`dist/client/`) and server (`dist/server/`) cleanly.
- **Later Electronification**: Because `src/client/lib/api.ts` is the sole transport boundary and `src/server/` services take explicit dependencies without HTTP coupling, wrapping Loreloom in Electron later only requires adding a thin main/preload shell around the same services and UI.

---

## 5. Data Contracts & Schemas

### 5.1 Workspace Directory Layout

```text
<workspace-root>/
  context/                      # User's normal Markdown context/source docs
    voice.md
    product.md
    icp.md
  posts/                        # User's normal Markdown articles
    launch-post.md
  .loreloom/
    workspace.json              # Workspace preferences, article path->id index
    articles/
      <article-id>.json         # Per-article blueprint, context refs, section anchors, session ID
    history.git/                # Isolated bare/git-dir repository for per-article timeline
```

### 5.2 Key Type Shapes (Conceptual Contracts)

```ts
export type NodeStatus = "empty" | "draft" | "synced" | "stale" | "unlinked"

export interface SectionAnchor {
  headingText: string
  headingLevel: number // 1..6 (0 for preamble/intro)
  headingPath: string[] // ancestor headings for disambiguation
  contentHash: string // SHA-256 of normalized section body
}

export interface BlueprintNode {
  id: string // e.g. "sec_8f3a12"
  parentId: string | null // null = top-level section under article root
  order: number
  title: string
  prompt: string // bullet points / instructions for the LLM
  status: NodeStatus
  anchor: SectionAnchor | null
}

export interface ArticleSidecar {
  version: 1
  articleId: string
  filePath: string // workspace-relative POSIX path, e.g. "posts/launch-post.md"
  thesis: string // optional article-level goal/angle
  contextPaths: string[] // workspace-relative folder or .md paths
  opencodeSessionId: string | null
  nodes: BlueprintNode[]
  updatedAt: string
}

export interface EditProposal {
  id: string
  articleId: string
  kind: "section" | "selection" | "full-reorder"
  nodeId: string | null
  originalText: string
  proposedText: string
  rationale: string
  status: "pending" | "accepted" | "rejected"
  createdAt: string
}
```

### 5.3 Section Reconciliation Rules (`SectionReconciler`)

1. Parse `.md` into ordered heading blocks (`preamble` if text precedes first heading, plus each `H2`–`H6` block with its nested parent determined by heading depth). Note: `# H1` at top of file maps to article title rather than a subsection unless multiple `H1`s exist.
2. **Pass 1 (Exact Path)**: Match parsed sections whose `headingPath` matches an existing `BlueprintNode.anchor.headingPath`.
3. **Pass 2 (Renamed Heading)**: For unmatched sections and unmatched nodes, compute normalized body hash / line similarity. If a strong match is found, preserve the node's `id` and `prompt`, update `title` and `anchor`, and mark `synced`.
4. **Pass 3 (Positional Fallback)**: Match remaining single-slot positional edits at the same parent/index when heading level matches.
5. **Auto-Recovery**:
   - Remaining unmatched **BlueprintNodes** (deleted from `.md`) → mark `status: "unlinked"`, set `anchor: null`, keep `prompt` intact.
   - Remaining unmatched **Markdown sections** (added externally or manually) → create new `BlueprintNode` inserted at the matching tree parent/order with `status: "synced"` and empty `prompt`.

### 5.4 Loreloom Custom MCP Tools

Exposed to OpenCode via local MCP server registered in `createOpencode({ config: { mcp: { loreloom: ... } } })`:

- `get_blueprint({ articlePath })` → Returns `thesis`, `contextPaths`, and the full ordered `BlueprintNode[]` tree with statuses.
- `update_blueprint({ articlePath, operations })` → Adds, updates (`title`, `prompt`), nests, reorders, or removes blueprint nodes when the user asks the agent to outline or restructure.
- `get_section({ articlePath, nodeId })` → Returns the node's prompt, parent/sibling titles, and its current Markdown prose from the `.md` file.
- `propose_section_edit({ articlePath, nodeId, markdown, rationale })` → Creates a pending `EditProposal` scoped to `nodeId` (never silently overwrites `.md`) and notifies the renderer immediately.
- `propose_selection_edit({ articlePath, originalText, replacementText, rationale })` → Creates a pending `EditProposal` scoped to a highlighted text range and notifies the renderer.

System prompt guidance instructs the agent:
- Use OpenCode's native file-read and web-search tools for researching and reading attached `contextPaths`.
- Always call `propose_section_edit` or `propose_selection_edit` for article prose changes instead of raw file writes to the active article `.md`.
- Respect parent/child nesting (`A -> (B, C)`)—when writing child `C`, stay focused on `C` without repeating parent `A` or sibling `B`.

---

## 6. Repository Conventions & Quality Tooling (`/git-setup-repo` Baseline)

Follow Singular repository standards from `git-setup-repo` while keeping v0.1 lightweight for prototyping:

- **Package Manager & Runtime**: Use `npm` with a single `package-lock.json` (matching the local environment). Keep `engines.node` compatible with Node 22+ LTS and current Node 26.
- **Repo Agent Guide**: Create a root `AGENTS.md` in Slice 01 summarizing stack boundaries, `oxlint`/`oxfmt` rules, and `.local/` scratch conventions so every worker stays aligned.
- **Git & Worktrees**: Repository uses Git for parallel agent worktrees and clean diffs. `.gitignore` excludes `poc/`, `.poc/`, `.local/`, `node_modules/`, `out/`, `dist/`, `.loreloom/`, and `coverage/`.
- **Stable Root Scripts**:
  - `dev` (local Node + Vite HMR dev server on `127.0.0.1`)
  - `build` (builds client + server cleanly)
  - `start` (serves built app on `127.0.0.1`)
  - `format` (`oxfmt .`) and `format:check` (`oxfmt --check .`)
  - `lint` (`tsc --noEmit && oxlint .`) and `lint:fix` (`oxlint --fix .`)
  - `test` (`vitest run`) and `test:watch` (`vitest`)
- **Oxlint (`.oxlintrc.json`)**:
  - Plugins: `eslint`, `typescript`, `oxc`, `import`, `unicorn`, `react`.
  - Categories: `correctness: "error"`, `suspicious: "warn"`, `style: "warn"`.
  - Key rules: `typescript/consistent-type-imports: "error"`, `typescript/consistent-type-exports: "error"`, `unicorn/filename-case: ["error", { "cases": { "kebabCase": true } }]`, `react/jsx-no-undef: "error"`, `react/rules-of-hooks: "error"`, `react/react-in-jsx-scope: "off"`, `oxc/no-barrel-file: "warn"`.
  - Split environment overrides: `browser: true` ONLY on `src/client/**`; `node: true` ONLY on `src/server/**` and root config files; Vitest plugin + relaxed test rules on `**/*.test.{ts,tsx}`.
  - Ignore `poc/**`, `.poc/**`, `.local/**`, `out/**`, `dist/**`, `node_modules/**`, `coverage/**`.
- **Oxfmt (`.oxfmtrc.json`)**:
  - `printWidth: 120`, `tabWidth: 2`, `semi: false`, `singleQuote: false`, `trailingComma: "es5"`, `arrowParens: "avoid"`, `endOfLine: "lf"`, JSON override `trailingComma: "none"`.
  - Ignore `poc/**`, `.poc/**`, `out/**`, `dist/**`, lockfiles.
- **Code Style**:
  - Cohesive classes/services with explicit dependency injection over hidden globals or tiny scattered one-line helpers.
  - No barrel re-export files (`index.ts` re-export bags).
  - Concise comments explaining invariants, ordering, and non-obvious boundaries.
- **Git**: Never commit `.local/`, `poc/`, or `.poc/`. Keep atomic, well-scoped commits per slice.

---

## 7. Testing Seams (Prototype Scope)

Because this is a prototype, skip heavy Electron E2E suites and coverage thresholds for v0.1. Concentrate fast Vitest behavior tests on the **three high-value pure/filesystem seams** where bugs would destroy user trust:

1. **`SectionReconciler` (pure unit/behavior tests)**: Markdown heading parsing, 3-pass matching, heading renames, missing-section `unlinked` recovery, external new-heading discovery, and deterministic section reordering.
2. **`WorkspaceService` + `ArticleStore` (temp-dir integration tests)**: Atomic writes, path-escape/symlink rejection, lazy sidecar creation, and file rename mapping updates.
3. **`HistoryService` + `ProposalStore` (temp-dir integration tests)**: Isolated `GIT_DIR=.loreloom/history.git` commit/log/diff/restore inside a folder that *already* contains a separate `.git` directory (proving zero collision), plus proposal accept/reject state transitions.

Agent integration (`AgentService` + `LoreloomMcpServer`) is verified with a mock/stub OpenCode client for tool routing plus manual smoke testing against a live local OpenCode server.

---

## 8. Tracer-Bullet Vertical Slices (Roadmap for `/to-tickets` & `/teamwork`)

Each slice cuts vertically through `src/server/`, `src/shared/`, and `src/client/` and produces a demoable milestone:

| Slice | Title | Blocked By | What It Delivers |
| --- | --- | --- | --- |
| **01** | **Repo Bootstrap & IDE Shell** | None | Local Node + Vite 7 + React 19 + TS + Tailwind v4 + `shadcn/ui` (Base UI) + `oxlint`/`oxfmt`/`vitest` configured (`poc/` ignored); resizable 3-pane IDE layout with dark/light theme toggle, `Cmd/Ctrl+K` command palette, `/api/health` + SSE skeleton, and Electron-ready `api.ts` transport layer. |
| **02** | **Workspace Folder & File Explorer** | 01 | Workspace Picker modal (path input + server folder browser + recents), `.loreloom/workspace.json` init, safe filesystem service + `chokidar` watcher over SSE, `@headless-tree/react` Workspace Explorer with create/rename/move/delete `.md` files and folders, opening any `.md` file in the center pane. |
| **03** | **Draft Markdown Editor & Context Attachment** | 02 | TipTap Markdown editor with source toggle, autosave/dirty handling, and the Attached Context panel allowing users to attach/detach workspace folders and `.md` files to the active article (persisted lazily in `.loreloom/articles/<id>.json`). |
| **04** | **Blueprint Tree & Section Reconciliation** | 03 | `@headless-tree/react` Blueprint Tree view (add/edit/nest/drag-reorder/delete nodes with title, prompt, status), `SectionReconciler` 1:1 Markdown mapping with auto-recovery (`unlinked`, new heading discovery, rename preservation), deterministic reorder-to-Markdown, and section gutter jump between Blueprint and Draft. |
| **05** | **Isolated Git History Timeline** | 02 | `HistoryService` using `GIT_DIR=.loreloom/history.git` (zero `.git` collision), automatic commit on accepted edits/checkpoints, and slide-over History Drawer with version list, diff preview, and one-click restore. |
| **06** | **OpenCode SDK Chat & Custom MCP Tools** | 04 | `AgentService` driving `@opencode-ai/sdk` (`createOpencode()`), local `LoreloomMcpServer` (`get_blueprint`, `update_blueprint`, `get_section`, `propose_section_edit`, `propose_selection_edit`), per-article persistent chat pane with streaming responses, provider/model selector, tool-activity indicators, and Cancel button. |
| **07** | **Blueprint Generation, Inline Selection Comments & Diff Review** | 05, 06 | "Generate section / branch / all" triggers from Blueprint Tree, TipTap `BubbleMenu` highlight-to-comment targeting into chat, `ProposalStore` + Accept/Reject Diff Review UI inside the editor/chat, and automatic timeline commit on Accept. |

---

## 9. Explicitly Out of Scope (v0.1)

- Electron desktop packaging, native OS auto-updater, code signing/notarization, and automated E2E test suites (deferred until after the local Node+Vite prototype is validated).
- Multi-user collaboration, cloud sync, or web hosting.
- Parallel concurrent agents editing the same article simultaneously.
- Non-linear DAG graphs (cycles, merges, diamonds) — v0.1 uses an ordered tree.
- Binary image/attachment galleries and moodboards.
- External CMS publishing integrations (Ghost, WordPress, Substack).
