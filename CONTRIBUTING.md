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
npx vitest run src/server/section-reconciler.test.ts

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

## Pull Request Guidelines

- Keep pull requests focused on one clear change or fix.
- Add or update behavior tests for bug fixes and new features.
- Ensure `npm run format:check`, `npm run lint`, `npm test`, and `npm run build` pass cleanly.
- Describe what changed, why it changed, and how you verified it in the pull request description.

## Code of Conduct

Participation in this project is governed by the [Code of Conduct](CODE_OF_CONDUCT.md). For security issues, follow [SECURITY.md](SECURITY.md) instead of opening a public issue.
