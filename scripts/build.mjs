#!/usr/bin/env node
/**
 * Build runner for Loreloom bundles (`all`, `client`, `server`, `electron`).
 * Executes local Node CLI entrypoints directly via `process.execPath` so builds stay
 * cross-platform without shell quoting issues or inline package.json scripts.
 */
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

const CLI_SCRIPTS = {
  vite: path.join(ROOT_DIR, "node_modules/vite/bin/vite.js"),
  tsc: path.join(ROOT_DIR, "node_modules/typescript/bin/tsc"),
}

function runCli(name, args) {
  execFileSync(process.execPath, [CLI_SCRIPTS[name], ...args], { cwd: ROOT_DIR, stdio: "inherit" })
}

function buildClient() {
  runCli("vite", ["build"])
}

function buildServer() {
  runCli("tsc", ["-p", "tsconfig.server.json"])
}

function buildElectron() {
  runCli("tsc", ["-p", "tsconfig.electron.json"])
  runCli("tsc", ["-p", "tsconfig.electron-preload.json"])

  const preloadTmp = path.join(ROOT_DIR, "dist/.preload-tmp")
  const compiledPreload = path.join(preloadTmp, "electron/preload.js")
  const targetPreload = path.join(ROOT_DIR, "dist/electron/preload.cjs")
  fs.renameSync(compiledPreload, targetPreload)
  fs.rmSync(preloadTmp, { recursive: true, force: true })
}

const target = process.argv[2] ?? "all"

switch (target) {
  case "all": {
    buildClient()
    buildServer()
    buildElectron()
    break
  }
  case "client": {
    buildClient()
    break
  }
  case "server": {
    buildServer()
    break
  }
  case "electron": {
    buildElectron()
    break
  }
  default: {
    console.error(`Unknown build target "${target}". Expected: all, client, server, or electron.`)
    process.exit(1)
  }
}
