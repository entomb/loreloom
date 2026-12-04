On Windows, the Loreloom desktop app can run its local backend either natively on Windows or directly inside any installed WSL (Windows Subsystem for Linux) distribution.

## Switch between Local and WSL

1. Click the host pill in the bottom status bar (or in the **Open Workspace Folder** dialog header). It reads **Local (Windows)** or **WSL (<distro>)**.
2. Choose **Local (Windows)** or pick a discovered WSL distribution from the list (use the refresh icon if you just installed or started a distro).

Loreloom starts the new backend on loopback, verifies it is ready before tearing down the old backend, saves your choice to `desktop-state.json`, and reloads the window.

## Requirements inside WSL

- A native Linux installation of **Node.js 22+** inside the WSL distribution. Loreloom ignores Windows `/mnt/<drive>/...` Node shims when launching inside WSL.
- **Git** installed inside the WSL distro for isolated article history.
- If you want AI chat in WSL mode, install and authenticate **OpenCode** inside that WSL distro.

## What changes in WSL mode

- **Workspace paths:** browse and open Linux paths directly (for example `/home/you/notes`), avoiding slow cross-filesystem I/O.
- **Config and skills:** Loreloom reads `~/.config/loreloom/` inside the WSL distro's Linux home directory rather than your Windows home directory.
- **Opening files from Windows:** opening a Windows UNC WSL path (`\\wsl$\...` or `\\wsl.localhost\...`) or launching with `--wsl <distro>` targets that WSL environment.

> **Tip:** On macOS and Linux, the status bar host pill is a read-only indicator (`Local (macOS)` or `Local (Linux)`). For OpenCode setup issues on Windows or WSL, see [Set up AI](../ai-chat/set-up-ai.md).
