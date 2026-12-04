Loreloom ships as a desktop app for macOS, Windows, and Linux, and can also run from source in a browser.

## Install the desktop app

Download the installer for your platform from [GitHub Releases](https://github.com/entomb/loreloom/releases/latest):

- **macOS (Apple Silicon):** `.dmg`
- **Windows (x64):** Setup `.exe` or Portable `.exe`
- **Linux:** `.deb` (`amd64` / `arm64`) or `.AppImage` (`x86_64`)

Prebuilt installers are currently unsigned, so macOS Gatekeeper or Windows SmartScreen may show a warning on first launch. Every GitHub Release includes a `SHA256SUMS` file so you can verify your download.

## Install the CLI command

Open **Settings → About** and use **Install 'loreloom' in PATH** (when supported on your platform) to launch Loreloom from a terminal with a folder or `.md` file path.

## Run from source

Requires Node.js 22+ and Git:

```bash
git clone https://github.com/entomb/loreloom.git
cd loreloom
npm install
npm run dev
```

Open `http://127.0.0.1:3141` in your browser, or run `npm run electron:dev` to launch the Electron desktop shell locally.

## Check for updates

Loreloom does not check for updates automatically on startup.

1. Open **Settings → Updates** (or run **Check for Updates** from the Command Palette).
2. Click **Check Now** to query GitHub Releases.
3. If a newer version is available, click **Download** to open the release asset in your browser. Loreloom never downloads or installs updates silently.

Optional toggles in **Settings → Updates**:

- **Check for updates on startup** (off by default)
- **Include pre-releases** (off by default)
- **Skip this version** hides the badge for one release until you click **Restore** or a newer release ships.

> **Tip:** To connect an AI provider after installing, see [Set up AI](../ai-chat/set-up-ai.md).
