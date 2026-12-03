# Loreloom

Local-first AI writing studio built around a **Blueprint -> Draft -> Polish** loop on plain local Markdown folders. Your `.md` files remain clean and portable while studio state, Blueprint sidecars, and isolated Git snapshots live in `<workspace>/.loreloom/`.

## Requirements

- **Node.js** `>= 22`
- **Git** (for isolated per-article history in `.loreloom/history.git`)
- **OpenCode CLI** (optional, for AI writing assistance and proposal diffs)

## Local Development

Install dependencies:

```bash
npm install
```

Run the browser dev studio (Express + Vite HMR on `http://127.0.0.1:3141`):

```bash
npm run dev
```

Run the Electron desktop shell locally:

```bash
npm run electron:dev
```

## Windows Local vs. WSL Backend Switching

Inside the Electron desktop app on Windows, Loreloom can run its local backend either natively on Windows or inside any installed WSL distribution:

1. Open the **Backend Host Switcher** in the **Status Bar** (bottom-left) or the **Workspace Picker** modal header.
2. Choose **Local (Windows)** to browse native Windows folders (with the **Browse OS Folder…** OS dialog) and use Windows OpenCode.
3. Choose **WSL (`<distro>`)** to launch Loreloom's unpacked Node.js server inside that WSL distribution, browse Linux paths directly, and connect to OpenCode installed inside WSL.

> **WSL requirement:** The selected WSL distribution must have **Node.js 22+** available in PATH (standard installs, `nvm`, `fnm`, and `volta` are detected automatically). Loreloom remembers your last selected host in Electron's `userData/desktop-state.json` and falls back to Local mode if the saved WSL distro is unavailable on startup.

## Packaging Desktop Installers

### Windows (`.exe` NSIS Installer + Portable)

Run from **Windows PowerShell** (not inside WSL) so `electron-builder` packages native Windows binaries:

```powershell
npm ci
npm run dist:win
```

Output installers are written to `release/`.

### Linux (`.AppImage` + `.deb`)

```bash
npm ci
npm run dist:linux
```

To smoke-test an unpacked desktop bundle without creating installers:

```bash
npm run dist:dir
```

### macOS (`.dmg` + `.zip` for `arm64` + `x64`)

On macOS:

```bash
npm ci
npm run dist:mac
```

Or trigger the multi-platform **Release Desktop App** workflow (`.github/workflows/release.yml`) on GitHub Actions via `workflow_dispatch` or by pushing a `v*` git tag (for example `git tag v0.1.0 && git push origin v0.1.0`).

## Quality & Verification Commands

| Command                  | Purpose                                                              |
| ------------------------ | -------------------------------------------------------------------- |
| `npm run dev`            | Start Express + Vite HMR dev server on `127.0.0.1`                   |
| `npm run electron:dev`   | Build client, server, and Electron shell, then launch desktop window |
| `npm run build`          | Build client (`dist/client/`), server (`dist/server/`), and Electron |
| `npm run build:electron` | Compile `src/electron/` (ESM main + CommonJS `preload.cjs`)          |
| `npm run dist:dir`       | Build unpacked desktop app into `release/` for local smoke testing   |
| `npm run dist:win`       | Build Windows NSIS installer and portable `.exe`                     |
| `npm run dist:mac`       | Build macOS `.dmg` and `.zip` (`arm64` + `x64`)                      |
| `npm run dist:linux`     | Build Linux `.AppImage` and `.deb` (`x64`)                           |
| `npm run lint`           | Run `tsc --noEmit && oxlint .`                                       |
| `npm run format:check`   | Verify formatting with `oxfmt`                                       |
| `npm test`               | Run the Vitest test suite                                            |
