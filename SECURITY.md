# Security Policy

## Supported Versions

Security fixes are applied to the latest minor release line on `main`.

| Version   | Supported |
| --------- | --------- |
| `0.3.x`   | Yes       |
| `< 0.3.0` | No        |

## Reporting a Vulnerability

Please do not report security vulnerabilities in public GitHub issues.

Report vulnerabilities privately through [GitHub Security Advisories](https://github.com/entomb/loreloom/security/advisories/new) for `entomb/loreloom`. Include a clear description of the issue, reproduction steps, affected version or commit, and potential impact. We will acknowledge reports within 5 business days and coordinate a fix before public disclosure.

## Security Model & Boundaries

Loreloom is designed for local single-user authoring on plain Markdown folders.

### Local Loopback Server & Electron Shell

- **Loopback binding**: The local Express server binds strictly to `127.0.0.1` and never listens on public network interfaces.
- **Request & origin validation (`HostGuard`)**: Every HTTP request is validated for a loopback `Host` header, origin-pinned `Origin` matching the active server `host:port`, and the `X-Loreloom-Client` header on `/api/*` routes.
- **Electron hardening**: The desktop renderer runs with `contextIsolation: true`, `nodeIntegration: false`, and `sandbox: true`. `DesktopShellController` enforces a strict Content Security Policy, denies runtime permission requests by default, pins navigation to the active loopback origin, and checks `event.senderFrame` origin on IPC handlers.
- **Directory browsing (`GET /api/fs/browse`)**: Intended only for the authenticated local studio UI on loopback so browser dev mode and Electron share the same workspace picker.

### Untrusted Workspaces

Opening an untrusted or downloaded Markdown folder must not execute code or alter agent configuration:

- **Workspace settings allowlist**: `<workspace>/.loreloom/settings.json` can override only visual and editor preferences (`theme` and `editor.*`). All `agent.*` and `updates.*` keys are strictly global-only (`~/.config/loreloom/settings.json`) and are stripped or rejected from workspace settings.
- **Workspace skills**: Skills discovered inside `<workspace>/.loreloom/skills/` default to disabled until explicitly enabled by the user, and symlink escapes outside the workspace are rejected.
- **Filesystem containment**: All workspace file and article operations reject lexical path traversal, invalid article IDs, and symlink escapes outside the active workspace root.
- **Isolated Git hardening**: `HistoryService` passes hardened Git flags and timeouts on every operation and verifies user-global ownership markers in `~/.config/loreloom/history-owners.json` before trusting a workspace `.loreloom/history.git` directory.

### AI Agent Permission Boundary

- **Default-deny permissions**: Loreloom communicates with OpenCode v2 over a per-run ephemeral loopback Bearer token and fences MCP tool calls to the active workspace.
- **Mutation tools stripped**: Direct file and shell mutation tools (`edit`, `write`, `apply_patch`, `patch`, `bash`, `shell`) are denied. Session permission replies default to deny for anything other than Loreloom's own MCP tools on Loreloom-owned sessions.
- **Explicit diff review**: Every AI prose edit is stored as a pending `EditProposal` and applied only when the user explicitly accepts it.
- **Credential ownership**: Loreloom never stores or reads your LLM provider API keys; they remain in OpenCode's auth store.

### Network Policy

Loreloom makes zero outbound network requests on launch and includes zero analytics or crash telemetry. Outbound calls occur only when you invoke AI chat (to providers configured in OpenCode) or explicitly trigger/opt in to GitHub Releases update checks, `models.dev` catalog enrichment, or `skills.sh` search/install.
