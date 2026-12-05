# Contributing to Loreloom

Thanks for your interest in contributing to Loreloom. Read [AGENTS.md](AGENTS.md) for the codebase map, architectural boundaries, and invariants before making changes.

## Local Development Setup

Requirements:

- Node.js 22+
- Git
- Optional: [OpenCode CLI](https://opencode.ai) for testing live AI chat and MCP proposals

Clone and install dependencies:

```bash
git clone https://github.com/entomb/loreloom.git
cd loreloom
npm install
```

Start the browser dev studio (`http://127.0.0.1:3141`):

```bash
npm run dev
```

Or build and run the Electron desktop shell locally:

```bash
npm run electron:dev
```

## Validation & Testing

Run the full verification suite before opening a pull request:

```bash
npm run format:check
npm run lint
npm test
npm run build
```

Useful targeted commands:

```bash
# Run a single test file (server, electron, shared, or client)
npx vitest run src/server/articles/section-reconciler.test.ts

# Watch tests during development
npm run test:watch

# Auto-format files with oxfmt
npm run format

# Auto-fix safe oxlint issues
npm run lint:fix
```

## Coding Conventions

- **TypeScript & ESM**: Use strict TypeScript with `import type` and `export type` (`verbatimModuleSyntax`). Use `.js` extensions on relative imports inside `src/server/`, `src/shared/`, and `src/electron/` (NodeNext ESM).
- **Filenames**: Use `kebab-case` filenames (`unicorn/filename-case`).
- **No barrel re-exports**: Import directly from concrete modules (`oxc/no-barrel-file`).
- **Transport boundary**: Keep HTTP and SSE calls inside `src/client/lib/api.ts` and `src/client/lib/sse-event-bus.ts` rather than calling `fetch` or `EventSource` directly from components or hooks.
- **Formatting**: Managed by `oxfmt` (120 print width, 2 spaces, no semicolons, double quotes, ES5 trailing commas, LF line endings).
- **Security & data invariants**: Keep the server loopback-only (`127.0.0.1`), keep `HostGuard` active, never introduce mandatory custom frontmatter into user `.md` files, and keep AI prose changes routed through pending `EditProposal` diffs.

## Writing Help Articles

The in-app help under **Settings → Help** is plain Markdown in [`src/client/help/`](src/client/help/). The same articles answer `/help <question>` in chat, so write for both a reader and an assistant looking for facts.

- **Add an article**: create `<section>/<article>.md` and add an entry for it under that section in [`index.json`](src/client/help/index.json). The entry carries the `id` (the kebab-case file name without `.md`), the `title`, a one-line `summary`, and optional `keywords` for search terms that do not appear in the article. Manifest order is the reading order.
- **Body**: the file is only the article body, so start at `##` and never use `#`. The title comes from the manifest.
- **Links**: link to other articles with relative `.md` paths, for example `[Set up AI](../ai-chat/set-up-ai.md)`. They open inside the help reader and also work on GitHub.
- **Formatting**: the reader supports GitHub-flavored Markdown (tables, task lists, code blocks). Avoid images, footnotes, and raw HTML: raw HTML is disabled, relative image paths and `#` footnote jump links are stripped, and no image assets are bundled for help. Write keys as inline code, such as `` `⌘K` `` or `` `Ctrl+K` ``, and use a blockquote with a bold lead-in for tips.
- **Length**: one job per article, usually 150–400 words. Lead with the steps, then the explanation.
- **Check facts against the app**: describe what the UI actually says and does. If a feature is missing, file an issue rather than documenting it as if it existed.

`scripts/help-vite-plugin.ts` compiles `src/client/help/` into committed `src/shared/docs.gen.ts` automatically during `npm run dev` (with live watch) and `npm run build:client` / `npm run build`.

A test keeps the wiki honest. It fails on a stale `docs.gen.ts`, a listed article with no file, a broken internal link, an H1, or a shortcut/command table that drifts from the app:

```bash
npx vitest run src/client/help/help-content.test.ts
```

## Pull Request Guidelines

- Keep pull requests focused on one clear change or fix.
- Add or update behavior tests for bug fixes and new features.
- Ensure `npm run format:check`, `npm run lint`, `npm test`, and `npm run build` pass cleanly.
- Describe what changed, why it changed, and how you verified it in the pull request description.

## Security

For security issues, follow [SECURITY.md](SECURITY.md) instead of opening a public issue.
