import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { CliPathInstaller } from "./cli-path-installer.js"

describe("Electron CliPathInstaller platform gating, detection, and symlink installation", () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) {
        await fsp.rm(dir, { recursive: true, force: true })
      }
    }
  })

  it("disables in-app PATH installation on unpackaged dev builds, Windows installers, and Linux .deb builds", async () => {
    const devMac = new CliPathInstaller({ platform: "darwin", isPackaged: false, resourcesPath: "/Applications/App" })
    expect(await devMac.getStatus()).toEqual({
      supported: false,
      installed: false,
      commandPath: null,
      needsPathExport: false,
    })

    const winInstaller = new CliPathInstaller({
      platform: "win32",
      isPackaged: true,
      resourcesPath: String.raw`C:\App`,
    })
    expect(await winInstaller.getStatus()).toEqual({
      supported: false,
      installed: false,
      commandPath: null,
      needsPathExport: false,
    })

    const linuxDeb = new CliPathInstaller({
      platform: "linux",
      isPackaged: true,
      resourcesPath: "/opt/Loreloom/resources",
      appImagePath: null,
    })
    expect(await linuxDeb.getStatus()).toEqual({
      supported: false,
      installed: false,
      commandPath: null,
      needsPathExport: false,
    })
    await expect(linuxDeb.install()).rejects.toThrow(/only available for packaged macOS and Linux AppImage/i)
  })

  it.skipIf(process.platform === "win32")(
    "installs a symlink for packaged macOS and Linux AppImage builds, detects PATH, and refuses to clobber regular files",
    async () => {
      const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "loreloom-cli-path-"))
      tempDirs.push(tmpDir)

      const resourcesDir = path.join(tmpDir, "Loreloom.app", "Contents", "Resources")
      const shimPath = path.join(resourcesDir, "bin", "loreloom")
      await fsp.mkdir(path.dirname(shimPath), { recursive: true })
      await fsp.writeFile(shimPath, "#!/bin/sh\necho ok\n", { mode: 0o644 })

      const targetBinDir = path.join(tmpDir, "local-bin")
      const macInstaller = new CliPathInstaller({
        platform: "darwin",
        isPackaged: true,
        resourcesPath: resourcesDir,
        homeDir: tmpDir,
        env: { PATH: targetBinDir },
        candidateBinDirs: [targetBinDir],
      })

      expect(await macInstaller.getStatus()).toEqual({
        supported: true,
        installed: false,
        commandPath: path.join(targetBinDir, "loreloom"),
        needsPathExport: false,
      })

      const installedStatus = await macInstaller.install()
      expect(installedStatus).toEqual({
        supported: true,
        installed: true,
        commandPath: path.join(targetBinDir, "loreloom"),
        needsPathExport: false,
      })
      expect(await fsp.readlink(path.join(targetBinDir, "loreloom"))).toBe(shimPath)

      // When installed outside PATH, status flags `needsPathExport: true`.
      const offPathInstaller = new CliPathInstaller({
        platform: "darwin",
        isPackaged: true,
        resourcesPath: resourcesDir,
        homeDir: tmpDir,
        env: { PATH: "/usr/bin" },
        candidateBinDirs: [targetBinDir],
      })
      expect(await offPathInstaller.getStatus()).toEqual({
        supported: true,
        installed: true,
        commandPath: path.join(targetBinDir, "loreloom"),
        needsPathExport: true,
      })

      // Linux AppImage refuses to overwrite an existing regular file at the symlink destination.
      const appImageBin = path.join(tmpDir, "Loreloom.AppImage")
      await fsp.writeFile(appImageBin, "#!/bin/sh\n", { mode: 0o755 })
      const conflictBinDir = path.join(tmpDir, "conflict-bin")
      await fsp.mkdir(conflictBinDir, { recursive: true })
      await fsp.writeFile(path.join(conflictBinDir, "loreloom"), "foreign-binary", { mode: 0o755 })

      const appImageInstaller = new CliPathInstaller({
        platform: "linux",
        isPackaged: true,
        resourcesPath: resourcesDir,
        appImagePath: appImageBin,
        homeDir: tmpDir,
        env: { PATH: "/usr/bin" },
        candidateBinDirs: [conflictBinDir],
      })
      await expect(appImageInstaller.install()).rejects.toThrow(/Refusing to overwrite existing non-symlink/i)
    }
  )
})
