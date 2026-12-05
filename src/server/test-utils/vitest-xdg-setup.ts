import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

/**
 * Vitest globalSetup isolating `XDG_CONFIG_HOME` into a per-run temp directory so server/Electron
 * tests never write `history-owners.json`, `settings.json`, `ui-state.json`, or `recents.json`
 * into the developer's real `~/.config/loreloom/` directory.
 */
export default async function setup(): Promise<() => Promise<void>> {
  const previousXdg = process.env.XDG_CONFIG_HOME
  const tempXdgDir = await fs.mkdtemp(path.join(os.tmpdir(), "loreloom-vitest-xdg-"))
  process.env.XDG_CONFIG_HOME = tempXdgDir

  return async () => {
    if (previousXdg === undefined) {
      delete process.env.XDG_CONFIG_HOME
    } else {
      process.env.XDG_CONFIG_HOME = previousXdg
    }
    await fs.rm(tempXdgDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}
