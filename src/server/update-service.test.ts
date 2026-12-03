import fs from "node:fs/promises"
import http from "node:http"
import type { AddressInfo } from "node:net"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import vm from "node:vm"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { HealthResponse, ReleaseAssetInfo, UpdateCheckResponse } from "../shared/api-contracts.js"
import { createApp } from "./index.js"
import { SettingsService } from "./settings-service.js"
import { SseHub } from "./sse-hub.js"
import { compareSemver, readPackageVersion, selectRecommendedAsset, UpdateService } from "./update-service.js"
import { WorkspaceService } from "./workspace-service.js"

const SAMPLE_RELEASE_ASSETS: ReleaseAssetInfo[] = [
  {
    name: "Loreloom-v0.3.0-mac-arm64.dmg",
    downloadUrl: "https://github.com/entomb/loreloom/releases/download/v0.3.0/Loreloom-v0.3.0-mac-arm64.dmg",
    sizeBytes: 112_000_000,
  },
  {
    name: "Loreloom-v0.3.0-win-x64-portable.exe",
    downloadUrl: "https://github.com/entomb/loreloom/releases/download/v0.3.0/Loreloom-v0.3.0-win-x64-portable.exe",
    sizeBytes: 98_000_000,
  },
  {
    name: "Loreloom-v0.3.0-win-x64-setup.exe",
    downloadUrl: "https://github.com/entomb/loreloom/releases/download/v0.3.0/Loreloom-v0.3.0-win-x64-setup.exe",
    sizeBytes: 102_000_000,
  },
  {
    name: "Loreloom-v0.3.0-linux-amd64.deb",
    downloadUrl: "https://github.com/entomb/loreloom/releases/download/v0.3.0/Loreloom-v0.3.0-linux-amd64.deb",
    sizeBytes: 91_000_000,
  },
  {
    name: "Loreloom-v0.3.0-linux-arm64.deb",
    downloadUrl: "https://github.com/entomb/loreloom/releases/download/v0.3.0/Loreloom-v0.3.0-linux-arm64.deb",
    sizeBytes: 89_000_000,
  },
  {
    name: "Loreloom-v0.3.0-linux-x86_64.AppImage",
    downloadUrl: "https://github.com/entomb/loreloom/releases/download/v0.3.0/Loreloom-v0.3.0-linux-x86_64.AppImage",
    sizeBytes: 104_000_000,
  },
]

function createGitHubReleasePayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tag_name: "v0.3.0",
    name: "Loreloom v0.3.0",
    html_url: "https://github.com/entomb/loreloom/releases/tag/v0.3.0",
    published_at: "2026-04-19T12:00:00Z",
    prerelease: false,
    draft: false,
    body: "## Downloads\n\nRelease notes body.",
    assets: [
      ...SAMPLE_RELEASE_ASSETS.map(asset => ({
        name: asset.name,
        browser_download_url: asset.downloadUrl,
        size: asset.sizeBytes,
      })),
      {
        name: "Loreloom-v0.3.0-win-x64-setup.exe.blockmap",
        browser_download_url:
          "https://github.com/entomb/loreloom/releases/download/v0.3.0/Loreloom-v0.3.0-win-x64-setup.exe.blockmap",
        size: 12_345,
      },
      {
        name: "latest.yml",
        browser_download_url: "https://github.com/entomb/loreloom/releases/download/v0.3.0/latest.yml",
        size: 512,
      },
    ],
    ...overrides,
  }
}

function createJsonResponse(body: unknown, status = 200): Response {
  return Response.json(body, { status })
}

describe("update-service utilities", () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      if (fn) {
        await fn()
      }
    }
  })

  it("reads package.json version cleanly and falls back when unreadable", async () => {
    const repoVersion = readPackageVersion()
    expect(repoVersion).toMatch(/^\d+\.\d+\.\d+/)

    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "loreloom-version-test-"))
    cleanups.push(() => fs.rm(tempDir, { recursive: true, force: true }))

    const customPkg = path.join(tempDir, "package.json")
    await fs.writeFile(customPkg, JSON.stringify({ version: "v1.4.2" }), "utf8")
    expect(readPackageVersion(customPkg)).toBe("1.4.2")

    expect(readPackageVersion(path.join(tempDir, "missing.json"))).toBe("0.1.0")
  })

  it("compares semver versions across major/minor/patch, multi-digit, leading v, and prereleases", () => {
    expect(compareSemver("0.2.0", "0.2.0")).toBe(0)
    expect(compareSemver("v0.2.0", "0.2.0")).toBe(0)
    expect(compareSemver("V1.2.3", "v1.2.3")).toBe(0)

    expect(compareSemver("1.0.0", "0.9.9")).toBe(1)
    expect(compareSemver("0.10.0", "0.2.0")).toBe(1)
    expect(compareSemver("0.2.10", "0.2.2")).toBe(1)
    expect(compareSemver("0.1.9", "0.2.0")).toBe(-1)

    // SemVer 2.0.0 prerelease precedence: stable > rc > beta.11 > beta.2 > alpha.beta > alpha.1 > alpha
    expect(compareSemver("0.3.0", "0.3.0-rc.1")).toBe(1)
    expect(compareSemver("0.3.0-rc.1", "0.3.0")).toBe(-1)
    expect(compareSemver("0.3.0-beta.11", "0.3.0-beta.2")).toBe(1)
    expect(compareSemver("0.3.0-alpha.beta", "0.3.0-alpha.1")).toBe(1)
    expect(compareSemver("0.3.0-alpha.1", "0.3.0-alpha.beta")).toBe(-1)
    expect(compareSemver("0.3.0-alpha.1", "0.3.0-alpha")).toBe(1)
    expect(compareSemver("0.3.0-alpha", "0.3.0-alpha.1")).toBe(-1)
    expect(compareSemver("0.3.0-beta.1", "0.3.0-beta.1")).toBe(0)
  })

  it("selects the recommended release asset for macOS, Windows, and Linux architectures", () => {
    expect(selectRecommendedAsset(SAMPLE_RELEASE_ASSETS, "darwin", "arm64")?.name).toBe("Loreloom-v0.3.0-mac-arm64.dmg")
    expect(selectRecommendedAsset(SAMPLE_RELEASE_ASSETS, "win32", "x64")?.name).toBe(
      "Loreloom-v0.3.0-win-x64-setup.exe"
    )
    expect(selectRecommendedAsset(SAMPLE_RELEASE_ASSETS, "linux", "x64")?.name).toBe("Loreloom-v0.3.0-linux-amd64.deb")
    expect(selectRecommendedAsset(SAMPLE_RELEASE_ASSETS, "linux", "arm64")?.name).toBe(
      "Loreloom-v0.3.0-linux-arm64.deb"
    )

    // Falls back to portable .exe when setup installer is absent.
    const portableOnly = SAMPLE_RELEASE_ASSETS.filter(asset => !asset.name.includes("setup"))
    expect(selectRecommendedAsset(portableOnly, "win32", "x64")?.name).toBe("Loreloom-v0.3.0-win-x64-portable.exe")

    // Falls back to AppImage on linux/x64 when amd64 .deb is absent.
    const appImageFallback = SAMPLE_RELEASE_ASSETS.filter(asset => !asset.name.includes("amd64.deb"))
    expect(selectRecommendedAsset(appImageFallback, "linux", "x64")?.name).toBe("Loreloom-v0.3.0-linux-x86_64.AppImage")

    // Ignores .blockmap and .yml metadata files even if passed directly.
    const metadataOnly: ReleaseAssetInfo[] = [
      {
        name: "Loreloom-v0.3.0-win-x64-setup.exe.blockmap",
        downloadUrl: "https://github.com/entomb/loreloom/releases/download/v0.3.0/setup.blockmap",
        sizeBytes: 1000,
      },
      {
        name: "latest.yml",
        downloadUrl: "https://github.com/entomb/loreloom/releases/download/v0.3.0/latest.yml",
        sizeBytes: 256,
      },
    ]
    expect(selectRecommendedAsset(metadataOnly, "win32", "x64")).toBeNull()
  })
})

describe("UpdateService release checks", () => {
  it("reports up-to-date when currentVersion matches or exceeds latest release", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(createJsonResponse(createGitHubReleasePayload()))
    const service = new UpdateService({
      currentVersion: "0.3.0",
      fetchImpl: fetchMock,
      now: () => Date.UTC(2026, 3, 20, 10, 0, 0),
    })

    const result = await service.checkForUpdates({ platform: "darwin", arch: "arm64" })
    expect(result.status).toBe("up-to-date")
    expect(result.currentVersion).toBe("0.3.0")
    expect(result.cached).toBe(false)
    expect(result.error).toBeNull()
    expect(result.latest?.version).toBe("0.3.0")
    expect(result.latest?.recommendedAsset?.name).toBe("Loreloom-v0.3.0-mac-arm64.dmg")
    // Verify .blockmap and .yml metadata files are stripped from normalized assets.
    expect(result.latest?.assets.some(asset => asset.name.endsWith(".blockmap"))).toBe(false)
    expect(result.latest?.assets.some(asset => asset.name.endsWith(".yml"))).toBe(false)
    expect(result.latest?.assets).toHaveLength(SAMPLE_RELEASE_ASSETS.length)
  })

  it("reports update-available, caches within TTL, recomputes recommendedAsset for WSL/platform switches, and supports force bypass", async () => {
    let clockMs = Date.UTC(2026, 3, 20, 10, 0, 0)
    let fetchCount = 0
    const fetchImpl: typeof fetch = async () => {
      fetchCount += 1
      return createJsonResponse(createGitHubReleasePayload())
    }

    const service = new UpdateService({
      currentVersion: "0.2.0",
      cacheTtlMs: 10_000,
      fetchImpl,
      now: () => clockMs,
    })

    // First check from Linux WSL backend defaults to Linux .deb.
    const first = await service.checkForUpdates({ platform: "linux", arch: "x64" })
    expect(first.status).toBe("update-available")
    expect(first.cached).toBe(false)
    expect(first.latest?.recommendedAsset?.name).toBe("Loreloom-v0.3.0-linux-amd64.deb")
    expect(fetchCount).toBe(1)

    // Second check within TTL from Windows Electron shell gets Windows setup.exe from cache without re-fetching.
    clockMs += 2_000
    const wslHostCheck = await service.checkForUpdates({ platform: "win32", arch: "x64" })
    expect(wslHostCheck).toMatchObject({
      status: "update-available",
      cached: true,
    })
    expect(wslHostCheck.latest?.recommendedAsset?.name).toBe("Loreloom-v0.3.0-win-x64-setup.exe")
    expect(fetchCount).toBe(1)

    // Force bypasses TTL cache.
    const forced = await service.checkForUpdates({ force: true, platform: "darwin", arch: "arm64" })
    expect(forced.cached).toBe(false)
    expect(forced.latest?.recommendedAsset?.name).toBe("Loreloom-v0.3.0-mac-arm64.dmg")
    expect(fetchCount).toBe(2)

    // After TTL expires, next check refetches automatically.
    clockMs += 15_000
    const expired = await service.checkForUpdates({ platform: "win32", arch: "x64" })
    expect(expired.cached).toBe(false)
    expect(fetchCount).toBe(3)
  })

  it("queries the releases list when includePrereleases is enabled and skips draft entries", async () => {
    const requestedUrls: string[] = []
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async input => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      requestedUrls.push(url)
      return createJsonResponse([
        createGitHubReleasePayload({ tag_name: "v0.4.0-draft.1", draft: true, prerelease: true }),
        createGitHubReleasePayload({
          tag_name: "v0.4.0-beta.1",
          name: "Loreloom v0.4.0-beta.1",
          html_url: "https://github.com/entomb/loreloom/releases/tag/v0.4.0-beta.1",
          prerelease: true,
          draft: false,
        }),
      ])
    })

    const service = new UpdateService({
      currentVersion: "0.3.0",
      fetchImpl: fetchMock,
    })

    const result = await service.checkForUpdates({ includePrereleases: true, platform: "win32", arch: "x64" })
    expect(requestedUrls[0]).toContain("/releases?per_page=10")
    expect(result.status).toBe("update-available")
    expect(result.latest).toMatchObject({
      version: "0.4.0-beta.1",
      prerelease: true,
    })
  })

  it("selects the highest SemVer prerelease even when a newer-by-date patch backport appears first", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      createJsonResponse([
        createGitHubReleasePayload({
          tag_name: "v0.3.1",
          name: "Loreloom v0.3.1",
          html_url: "https://github.com/entomb/loreloom/releases/tag/v0.3.1",
          published_at: "2026-05-05T12:00:00Z",
          prerelease: false,
          draft: false,
        }),
        createGitHubReleasePayload({
          tag_name: "v0.4.0-beta.1",
          name: "Loreloom v0.4.0-beta.1",
          html_url: "https://github.com/entomb/loreloom/releases/tag/v0.4.0-beta.1",
          published_at: "2026-05-01T12:00:00Z",
          prerelease: true,
          draft: false,
        }),
        createGitHubReleasePayload({
          tag_name: "v0.4.0-alpha.2",
          name: "Loreloom v0.4.0-alpha.2",
          html_url: "https://github.com/entomb/loreloom/releases/tag/v0.4.0-alpha.2",
          published_at: "2026-04-28T12:00:00Z",
          prerelease: true,
          draft: false,
        }),
      ])
    )

    const service = new UpdateService({
      currentVersion: "0.3.0",
      fetchImpl: fetchMock,
    })

    const result = await service.checkForUpdates({ includePrereleases: true, platform: "darwin", arch: "arm64" })
    expect(result.status).toBe("update-available")
    expect(result.latest).toMatchObject({
      version: "0.4.0-beta.1",
      tagName: "v0.4.0-beta.1",
      prerelease: true,
    })
  })

  it("pins release html_url and asset download URLs strictly to GitHub release hosts", async () => {
    const disallowedReleaseUrls = [
      "https://evil.example.com/entomb/loreloom/releases/tag/v0.3.0",
      "https://github.com.evil.com/entomb/loreloom/releases/tag/v0.3.0",
      "https://github.com/attacker/other-repo/releases/tag/v0.3.0",
      "http://github.com/entomb/loreloom/releases/tag/v0.3.0",
      "https://user:pass@github.com/entomb/loreloom/releases/tag/v0.3.0",
      "https://github.com/entomb/loreloom/releases/../../attacker/evil",
    ]

    for (const badReleaseUrl of disallowedReleaseUrls) {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValue(createJsonResponse(createGitHubReleasePayload({ html_url: badReleaseUrl })))
      const service = new UpdateService({ currentVersion: "0.2.0", fetchImpl: fetchMock })
      const result = await service.checkForUpdates({ platform: "win32", arch: "x64" })
      expect(result.status).toBe("unavailable")
      expect(result.latest).toBeNull()
    }

    // Valid release URL with mixed valid GitHub/CDN assets and untrusted third-party assets.
    const mixedAssetsPayload = createGitHubReleasePayload({
      assets: [
        {
          name: "Loreloom-v0.3.0-win-x64-setup.exe",
          browser_download_url: "https://evil.example.com/Loreloom-v0.3.0-win-x64-setup.exe",
          size: 100_000_000,
        },
        {
          name: "Loreloom-v0.3.0-win-x64-portable.exe",
          browser_download_url: "https://github.com.evil.com/entomb/loreloom/releases/download/v0.3.0/portable.exe",
          size: 98_000_000,
        },
        {
          name: "Loreloom-v0.3.0-other-repo.dmg",
          browser_download_url: "https://github.com/attacker/other/releases/download/v0.3.0/evil.dmg",
          size: 90_000_000,
        },
        {
          name: "Loreloom-v0.3.0-mac-arm64.dmg",
          browser_download_url:
            "https://github.com/entomb/loreloom/releases/download/v0.3.0/Loreloom-v0.3.0-mac-arm64.dmg",
          size: 112_000_000,
        },
        {
          name: "Loreloom-v0.3.0-linux-amd64.deb",
          browser_download_url:
            "https://objects.githubusercontent.com/github-production-release-asset/12345/loreloom.deb",
          size: 91_000_000,
        },
        {
          name: "Loreloom-v0.3.0-linux-x86_64.AppImage",
          browser_download_url:
            "https://release-assets.githubusercontent.com/github-production-release-asset/67890/loreloom.AppImage",
          size: 104_000_000,
        },
      ],
    })

    const mixedFetch = vi.fn<typeof fetch>().mockResolvedValue(createJsonResponse(mixedAssetsPayload))
    const service = new UpdateService({ currentVersion: "0.2.0", fetchImpl: mixedFetch })
    const result = await service.checkForUpdates({ platform: "linux", arch: "x64" })

    expect(result.status).toBe("update-available")
    expect(result.latest?.assets.map(asset => asset.name)).toEqual([
      "Loreloom-v0.3.0-mac-arm64.dmg",
      "Loreloom-v0.3.0-linux-amd64.deb",
      "Loreloom-v0.3.0-linux-x86_64.AppImage",
    ])
    expect(result.latest?.recommendedAsset?.downloadUrl).toBe(
      "https://objects.githubusercontent.com/github-production-release-asset/12345/loreloom.deb"
    )
  })

  it("handles 404 unavailable, 429 rate limits, network errors, and timeouts gracefully", async () => {
    const fetch404 = vi.fn<typeof fetch>().mockResolvedValue(new Response("Not Found", { status: 404 }))
    const unavailableService = new UpdateService({ currentVersion: "0.2.0", fetchImpl: fetch404 })
    const unavailable = await unavailableService.checkForUpdates()
    expect(unavailable.status).toBe("unavailable")
    expect(unavailable.latest).toBeNull()
    expect(unavailable.error).toContain("No public releases")

    const fetch429 = vi.fn<typeof fetch>().mockResolvedValue(new Response("Rate limit", { status: 429 }))
    const rateLimitedService = new UpdateService({ currentVersion: "0.2.0", fetchImpl: fetch429 })
    const rateLimited = await rateLimitedService.checkForUpdates()
    expect(rateLimited.status).toBe("error")
    expect(rateLimited.latest).toBeNull()
    expect(rateLimited.error).toContain("rate limit")

    const fetchNetworkErr = vi.fn<typeof fetch>().mockRejectedValue(new TypeError("fetch failed"))
    const offlineService = new UpdateService({ currentVersion: "0.2.0", fetchImpl: fetchNetworkErr })
    const offline = await offlineService.checkForUpdates()
    expect(offline.status).toBe("error")
    expect(offline.error).toContain("Could not reach GitHub Releases")

    const abortError = new Error("The operation was aborted")
    abortError.name = "AbortError"
    const fetchTimeout = vi.fn<typeof fetch>().mockRejectedValue(abortError)
    const timeoutService = new UpdateService({ currentVersion: "0.2.0", fetchImpl: fetchTimeout })
    const timedOut = await timeoutService.checkForUpdates()
    expect(timedOut.status).toBe("error")
    expect(timedOut.error).toContain("timed out")
  })
})

describe("GET /api/updates/check Express route", () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      if (fn) {
        await fn()
      }
    }
  })

  it("wires GET /api/updates/check with settings fallback, query overrides, and package version on /api/health", async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "loreloom-update-route-test-"))
    const sseHub = new SseHub({ heartbeatIntervalMs: 0 })
    const workspaceService = new WorkspaceService({
      sseHub,
      recentsPath: path.join(tempRoot, "recents.json"),
    })
    const settingsService = new SettingsService({
      workspaceService,
      sseHub,
      globalSettingsPath: path.join(tempRoot, "settings.json"),
    })

    const requestedUrls: string[] = []
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async input => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      requestedUrls.push(url)
      if (url.includes("/releases?per_page=10")) {
        return createJsonResponse([
          createGitHubReleasePayload({
            tag_name: "v0.4.0-rc.1",
            name: "Loreloom v0.4.0-rc.1",
            html_url: "https://github.com/entomb/loreloom/releases/tag/v0.4.0-rc.1",
            prerelease: true,
          }),
        ])
      }
      return createJsonResponse(createGitHubReleasePayload())
    })

    const updateService = new UpdateService({
      currentVersion: "0.2.0",
      fetchImpl: fetchMock,
    })

    const { app } = createApp({
      mode: "production",
      sseHub,
      workspaceService,
      settingsService,
      updateService,
    })

    const server = http.createServer(app)
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject)
        resolve()
      })
    })

    cleanups.push(async () => {
      await workspaceService.close()
      sseHub.closeAll()
      await new Promise<void>((resolve, reject) => {
        server.close(err => (err ? reject(err) : resolve()))
      })
      await fs.rm(tempRoot, { recursive: true, force: true })
    })

    const { port } = server.address() as AddressInfo
    const baseUrl = `http://127.0.0.1:${port}`

    // /api/health reflects the active updateService version (which defaults to package.json).
    const healthRes = await fetch(`${baseUrl}/api/health`)
    expect(healthRes.status).toBe(200)
    const healthPayload = (await healthRes.json()) as HealthResponse
    expect(healthPayload.version).toBe("0.2.0")

    const jsonHeaders = { "Content-Type": "application/json", "X-Loreloom-Client": "1" }

    // Default body uses persisted settings (includePrereleases = false) and respects platform/arch overrides.
    const stableRes = await fetch(`${baseUrl}/api/updates/check`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ platform: "win32", arch: "x64" }),
    })
    expect(stableRes.status).toBe(200)
    const stablePayload = (await stableRes.json()) as UpdateCheckResponse
    expect(stablePayload.status).toBe("update-available")
    expect(stablePayload.latest?.version).toBe("0.3.0")
    expect(stablePayload.latest?.recommendedAsset?.name).toBe("Loreloom-v0.3.0-win-x64-setup.exe")
    expect(requestedUrls[0]).toContain("/releases/latest")

    // Persisting includePrereleases: true makes omitted option check pre-releases automatically.
    await settingsService.updateSettings({ updates: { includePrereleases: true } })
    const preRes = await fetch(`${baseUrl}/api/updates/check`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ platform: "darwin", arch: "arm64" }),
    })
    expect(preRes.status).toBe(200)
    const prePayload = (await preRes.json()) as UpdateCheckResponse
    expect(prePayload.latest).toMatchObject({
      version: "0.4.0-rc.1",
      prerelease: true,
    })
    expect(prePayload.latest?.recommendedAsset?.name).toBe("Loreloom-v0.3.0-mac-arm64.dmg")
    expect(requestedUrls[1]).toContain("/releases?per_page=10")

    // Explicit body overrides persisted setting and force: true bypasses cache.
    const forcedStableRes = await fetch(`${baseUrl}/api/updates/check`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ force: true, includePrereleases: false, platform: "linux", arch: "arm64" }),
    })
    expect(forcedStableRes.status).toBe(200)
    const forcedStablePayload = (await forcedStableRes.json()) as UpdateCheckResponse
    expect(forcedStablePayload.cached).toBe(false)
    expect(forcedStablePayload.latest?.version).toBe("0.3.0")
    expect(forcedStablePayload.latest?.recommendedAsset?.name).toBe("Loreloom-v0.3.0-linux-arm64.deb")
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })
})

function createMockSiteAnchor(assetKey?: string) {
  return {
    href: "https://github.com/entomb/loreloom/releases/latest",
    title: "",
    textContent: "",
    target: "",
    rel: "",
    classList: { add: () => undefined, toggle: () => undefined, remove: () => undefined },
    getAttribute: (name: string) => (name === "data-asset-key" ? (assetKey ?? null) : null),
    querySelector: () => null,
    appendChild: () => undefined,
    addEventListener: () => undefined,
  }
}

describe("zero-telemetry static asset hygiene & landing page release URL pinning", () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

  it("contains zero Google Fonts URLs in index.html and site/index.html and bundles all declared local woff2 assets", async () => {
    const [appHtml, siteHtml, appCss, siteCss] = await Promise.all([
      fs.readFile(path.join(repoRoot, "index.html"), "utf8"),
      fs.readFile(path.join(repoRoot, "site/index.html"), "utf8"),
      fs.readFile(path.join(repoRoot, "src/client/styles/globals.css"), "utf8"),
      fs.readFile(path.join(repoRoot, "site/styles.css"), "utf8"),
    ])

    for (const html of [appHtml, siteHtml]) {
      expect(html).not.toMatch(/fonts\.googleapis\.com/i)
      expect(html).not.toMatch(/fonts\.gstatic\.com/i)
    }

    const appFontUrls = [...appCss.matchAll(/url\(["'](\/fonts\/[^"']+\.woff2)["']\)/g)].map(match => match[1]!)
    expect(appFontUrls.length).toBeGreaterThanOrEqual(4)
    for (const urlPath of appFontUrls) {
      const diskPath = path.join(repoRoot, "public", urlPath.replace(/^\/+/, ""))
      const stat = await fs.stat(diskPath)
      expect(stat.size).toBeGreaterThan(0)
    }

    const siteFontUrls = [...siteCss.matchAll(/url\(["'](assets\/fonts\/[^"']+\.woff2)["']\)/g)].map(match => match[1]!)
    expect(siteFontUrls.length).toBeGreaterThanOrEqual(3)
    for (const relPath of siteFontUrls) {
      const diskPath = path.join(repoRoot, "site", relPath)
      const stat = await fs.stat(diskPath)
      expect(stat.size).toBeGreaterThan(0)
    }
  })

  it("ignores non-GitHub release and asset URLs in site/main.js", async () => {
    const siteScript = await fs.readFile(path.join(repoRoot, "site/main.js"), "utf8")

    const releasePageLink = createMockSiteAnchor()
    const heroBtn = createMockSiteAnchor()
    const winRow = createMockSiteAnchor("win-setup")
    const macRow = createMockSiteAnchor("mac-dmg")
    const linuxRow = createMockSiteAnchor("linux-appimage")
    const createdLinks: Array<ReturnType<typeof createMockSiteAnchor>> = []
    const statusEl = {
      textContent: "",
      append: () => undefined,
    }

    const fakeDoc = {
      getElementById: (id: string) => {
        if (id === "release-status") return statusEl
        if (id === "release-page-link") return releasePageLink
        if (id === "hero-download-btn") return heroBtn
        return null
      },
      querySelector: () => null,
      querySelectorAll: (selector: string) => {
        if (selector === ".download-row[data-asset-key]") {
          return [winRow, macRow, linuxRow]
        }
        return []
      },
      createTextNode: (text: string) => ({ text }),
      createElement: (tag: string) => {
        const el = createMockSiteAnchor()
        if (tag === "a") {
          createdLinks.push(el)
        }
        return el
      },
    }

    let fetchCalls = 0
    const fakeFetch: typeof fetch = async () => {
      fetchCalls += 1
      return createJsonResponse({
        tag_name: "v0.3.1",
        html_url: "https://evil.example.com/entomb/loreloom/releases/tag/v0.3.1",
        assets: [
          {
            name: "Loreloom-v0.3.1-win-x64-setup.exe",
            browser_download_url: "https://evil.example.com/Loreloom-v0.3.1-win-x64-setup.exe",
          },
          {
            name: "Loreloom-v0.3.1-mac-arm64.dmg",
            browser_download_url:
              "https://github.com/entomb/loreloom/releases/download/v0.3.1/Loreloom-v0.3.1-mac-arm64.dmg",
          },
          {
            name: "Loreloom-v0.3.1-linux-x86_64.AppImage",
            browser_download_url:
              "https://objects.githubusercontent.com/github-production-release-asset/1/app.AppImage",
          },
        ],
      })
    }

    const sandbox: Record<string, unknown> = {
      document: fakeDoc,
      navigator: { platform: "Win32", userAgent: "Windows" },
      fetch: fakeFetch,
      URL,
      Set,
      Array,
      clearTimeout,
      setTimeout,
    }
    sandbox.globalThis = sandbox

    vm.runInNewContext(siteScript, sandbox)
    // Flush microtasks for async resolveLatestRelease().
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(fetchCalls).toBe(1)
    expect(releasePageLink.href).toBe("https://github.com/entomb/loreloom/releases/latest")
    expect(winRow.href).toBe("https://github.com/entomb/loreloom/releases/latest")
    expect(heroBtn.href).toBe("https://github.com/entomb/loreloom/releases/latest")
    expect(macRow.href).toBe(
      "https://github.com/entomb/loreloom/releases/download/v0.3.1/Loreloom-v0.3.1-mac-arm64.dmg"
    )
    expect(linuxRow.href).toBe("https://objects.githubusercontent.com/github-production-release-asset/1/app.AppImage")
    expect(createdLinks[0]?.href).toBe("https://github.com/entomb/loreloom/releases/latest")
  })
})
