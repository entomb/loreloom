import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type { ReleaseAssetInfo, ReleaseUpdateInfo, UpdateCheckResponse } from "../../shared/api-contracts.js"

const DEFAULT_REPOSITORY = "entomb/loreloom"
const DEFAULT_CACHE_TTL_MS = 15 * 60 * 1000
const DEFAULT_TIMEOUT_MS = 8_000
const FALLBACK_VERSION = "0.1.0"

interface GitHubReleaseAssetPayload {
  name?: unknown
  browser_download_url?: unknown
  size?: unknown
}

interface GitHubReleasePayload {
  tag_name?: unknown
  name?: unknown
  html_url?: unknown
  published_at?: unknown
  prerelease?: unknown
  draft?: unknown
  body?: unknown
  assets?: unknown
}

interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: string[]
}

interface CachedReleaseEntry {
  fetchedAtMs: number
  response: Omit<UpdateCheckResponse, "cached">
}

export interface UpdateServiceOptions {
  currentVersion?: string
  repository?: string
  cacheTtlMs?: number
  timeoutMs?: number
  fetchImpl?: typeof fetch
  now?: () => number
}

export interface CheckForUpdatesOptions {
  force?: boolean
  includePrereleases?: boolean
  platform?: string
  arch?: string
}

/**
 * Reads the current Loreloom version from `package.json`, falling back to `0.1.0` when unavailable.
 * Avoids a hardcoded version string drifting out of sync with release builds stamped via `npm version`.
 */
export function readPackageVersion(packageJsonPath?: string): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url))
  const candidates = packageJsonPath
    ? [packageJsonPath]
    : [path.resolve(currentDir, "../../../package.json"), path.resolve(process.cwd(), "package.json")]

  for (const candidate of candidates) {
    try {
      const raw = fs.readFileSync(candidate, "utf8")
      const parsed = JSON.parse(raw) as { version?: unknown }
      if (typeof parsed.version === "string" && parsed.version.trim().length > 0) {
        return parsed.version.trim().replace(/^v/i, "")
      }
    } catch {
      // Try the next candidate path.
    }
  }
  return FALLBACK_VERSION
}

function parseSemver(raw: string): ParsedSemver | null {
  const cleaned = raw.trim().replace(/^v/i, "")
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(cleaned)
  if (!match || !match[1] || !match[2] || !match[3]) {
    return null
  }
  const major = Number.parseInt(match[1], 10)
  const minor = Number.parseInt(match[2], 10)
  const patch = Number.parseInt(match[3], 10)
  const prerelease = match[4] ? match[4].split(".").filter(Boolean) : []
  return { major, minor, patch, prerelease }
}

/**
 * Compares two semver strings (`-1` if `a < b`, `0` if equal, `1` if `a > b`).
 * Stable releases sort higher than prereleases of the same core version (`0.2.0 > 0.2.0-beta.1`).
 */
export function compareSemver(a: string, b: string): number {
  const left = parseSemver(a)
  const right = parseSemver(b)
  if (!left || !right) {
    return a.localeCompare(b, undefined, { numeric: true })
  }

  if (left.major !== right.major) {
    return left.major > right.major ? 1 : -1
  }
  if (left.minor !== right.minor) {
    return left.minor > right.minor ? 1 : -1
  }
  if (left.patch !== right.patch) {
    return left.patch > right.patch ? 1 : -1
  }

  const leftHasPre = left.prerelease.length > 0
  const rightHasPre = right.prerelease.length > 0
  if (!leftHasPre && !rightHasPre) {
    return 0
  }
  if (!leftHasPre) {
    return 1
  }
  if (!rightHasPre) {
    return -1
  }

  const maxLen = Math.max(left.prerelease.length, right.prerelease.length)
  for (let index = 0; index < maxLen; index += 1) {
    const leftId = left.prerelease[index]
    const rightId = right.prerelease[index]
    if (leftId === undefined) {
      return -1
    }
    if (rightId === undefined) {
      return 1
    }
    if (leftId === rightId) {
      continue
    }
    const leftNumeric = /^\d+$/.test(leftId)
    const rightNumeric = /^\d+$/.test(rightId)
    if (leftNumeric && rightNumeric) {
      return Number.parseInt(leftId, 10) > Number.parseInt(rightId, 10) ? 1 : -1
    }
    if (leftNumeric !== rightNumeric) {
      // SemVer 2.0.0: numeric identifiers always have lower precedence than non-numeric identifiers.
      return leftNumeric ? -1 : 1
    }
    return leftId > rightId ? 1 : -1
  }

  return 0
}

const ALLOWED_GITHUB_ASSET_HOSTS = new Set(["objects.githubusercontent.com", "release-assets.githubusercontent.com"])

function normalizeRepositorySlug(repository: string): string {
  return repository
    .trim()
    .replace(/^\/+|\/+$/g, "")
    .toLowerCase()
}

/** Validates that a release page URL uses HTTPS on `github.com` under `/<repository>/releases/`. */
function isAllowedGitHubReleaseUrl(value: string, repository: string): boolean {
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port !== "") {
      return false
    }
    if (parsed.hostname.toLowerCase() !== "github.com") {
      return false
    }
    const repoSlug = normalizeRepositorySlug(repository)
    return repoSlug.length > 0 && parsed.pathname.toLowerCase().startsWith(`/${repoSlug}/releases/`)
  } catch {
    return false
  }
}

/** Validates that a release asset URL uses HTTPS on `github.com/<repository>/releases/` or official GitHub CDN hosts. */
function isAllowedGitHubAssetUrl(value: string, repository: string): boolean {
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port !== "") {
      return false
    }
    const host = parsed.hostname.toLowerCase()
    if (host === "github.com") {
      const repoSlug = normalizeRepositorySlug(repository)
      return repoSlug.length > 0 && parsed.pathname.toLowerCase().startsWith(`/${repoSlug}/releases/`)
    }
    return ALLOWED_GITHUB_ASSET_HOSTS.has(host) && parsed.pathname.length > 1
  } catch {
    return false
  }
}

function normalizeAssets(rawAssets: unknown, repository: string): ReleaseAssetInfo[] {
  if (!Array.isArray(rawAssets)) {
    return []
  }

  const result: ReleaseAssetInfo[] = []
  for (const item of rawAssets) {
    if (typeof item !== "object" || item === null) {
      continue
    }
    const candidate = item as GitHubReleaseAssetPayload
    const name = typeof candidate.name === "string" ? candidate.name.trim() : ""
    const downloadUrl = typeof candidate.browser_download_url === "string" ? candidate.browser_download_url.trim() : ""
    const sizeBytes = typeof candidate.size === "number" && Number.isFinite(candidate.size) ? candidate.size : 0
    if (!name || !isAllowedGitHubAssetUrl(downloadUrl, repository)) {
      continue
    }
    // Skip update metadata files from direct-download lists when older releases still include them.
    if (name.endsWith(".blockmap") || name.endsWith(".yml") || name.endsWith(".yaml")) {
      continue
    }
    result.push({ name, downloadUrl, sizeBytes })
  }
  return result
}

/**
 * Selects the best-matching direct installer asset for the user's host OS and CPU architecture.
 * Falls back cleanly when asset names come from earlier releases.
 */
export function selectRecommendedAsset(
  assets: readonly ReleaseAssetInfo[],
  platform: string,
  arch: string
): ReleaseAssetInfo | null {
  if (assets.length === 0) {
    return null
  }

  const normalizedPlatform = platform.trim().toLowerCase()
  const normalizedArch = arch.trim().toLowerCase()
  const matchFirst = (predicates: ReadonlyArray<(lowerName: string) => boolean>): ReleaseAssetInfo | null => {
    for (const predicate of predicates) {
      const hit = assets.find(asset => predicate(asset.name.toLowerCase()))
      if (hit) {
        return hit
      }
    }
    return null
  }

  if (normalizedPlatform === "darwin" || normalizedPlatform === "mac" || normalizedPlatform === "macos") {
    const prefersArm64 = normalizedArch !== "x64" && normalizedArch !== "amd64"
    return matchFirst(
      prefersArm64
        ? [name => name.endsWith(".dmg") && name.includes("arm64"), name => name.endsWith(".dmg")]
        : [name => name.endsWith(".dmg") && !name.includes("arm64"), name => name.endsWith(".dmg")]
    )
  }

  if (normalizedPlatform === "win32" || normalizedPlatform === "win" || normalizedPlatform === "windows") {
    return matchFirst([
      name => name.endsWith(".exe") && name.includes("setup"),
      name => name.endsWith(".exe") && !name.includes("portable"),
      name => name.endsWith(".exe"),
    ])
  }

  if (normalizedPlatform === "linux") {
    if (normalizedArch === "arm64" || normalizedArch === "aarch64") {
      return matchFirst([
        name => name.endsWith(".deb") && name.includes("arm64"),
        name => name.endsWith(".appimage") && name.includes("arm64"),
      ])
    }
    return matchFirst([
      name => name.endsWith(".deb") && (name.includes("amd64") || name.includes("x64")),
      name => name.endsWith(".appimage"),
      name => name.endsWith(".deb"),
    ])
  }

  return null
}

function parseReleasePayload(
  raw: unknown,
  context: { platform: string; arch: string; repository: string }
): ReleaseUpdateInfo | null {
  if (typeof raw !== "object" || raw === null) {
    return null
  }
  const payload = raw as GitHubReleasePayload
  if (payload.draft === true) {
    return null
  }
  const tagName = typeof payload.tag_name === "string" ? payload.tag_name.trim() : ""
  const releaseUrl = typeof payload.html_url === "string" ? payload.html_url.trim() : ""
  if (!tagName || !isAllowedGitHubReleaseUrl(releaseUrl, context.repository)) {
    return null
  }
  const version = tagName.replace(/^v/i, "")
  if (!parseSemver(version)) {
    return null
  }

  const name = typeof payload.name === "string" && payload.name.trim().length > 0 ? payload.name.trim() : tagName
  const publishedAt = typeof payload.published_at === "string" ? payload.published_at : null
  const prerelease = payload.prerelease === true
  const notes = typeof payload.body === "string" ? payload.body.trim() : ""
  const assets = normalizeAssets(payload.assets, context.repository)

  return {
    version,
    tagName,
    name,
    releaseUrl,
    publishedAt,
    prerelease,
    notes,
    assets,
    recommendedAsset: selectRecommendedAsset(assets, context.platform, context.arch),
  }
}

/**
 * Queries GitHub Releases for newer versions of Loreloom with an in-memory TTL cache.
 * Never downloads or executes binaries automatically; surfaces links for explicit user download.
 */
export class UpdateService {
  private readonly currentVersion: string
  private readonly repository: string
  private readonly cacheTtlMs: number
  private readonly timeoutMs: number
  private readonly fetchImpl: typeof fetch
  private readonly now: () => number
  private readonly cache = new Map<string, CachedReleaseEntry>()

  constructor(options: UpdateServiceOptions = {}) {
    this.currentVersion = (options.currentVersion ?? readPackageVersion()).trim().replace(/^v/i, "")
    this.repository = options.repository ?? DEFAULT_REPOSITORY
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.fetchImpl = options.fetchImpl ?? fetch
    this.now = options.now ?? (() => Date.now())
  }

  /** Returns the running application version read from `package.json`. */
  getCurrentVersion(): string {
    return this.currentVersion
  }

  /** Checks GitHub Releases for a newer version, returning cached results within the TTL unless `force` is set. */
  async checkForUpdates(options: CheckForUpdatesOptions = {}): Promise<UpdateCheckResponse> {
    const includePrereleases = options.includePrereleases === true
    const platform = options.platform?.trim() || process.platform
    const arch = options.arch?.trim() || process.arch
    const cacheKey = includePrereleases ? "prerelease" : "stable"

    if (!options.force) {
      const cached = this.cache.get(cacheKey)
      if (cached && this.now() - cached.fetchedAtMs < this.cacheTtlMs) {
        return {
          ...cached.response,
          latest: cached.response.latest
            ? {
                ...cached.response.latest,
                recommendedAsset: selectRecommendedAsset(cached.response.latest.assets, platform, arch),
              }
            : null,
          cached: true,
        }
      }
    }

    const checkedAt = new Date(this.now()).toISOString()
    const endpoint = includePrereleases
      ? `https://api.github.com/repos/${this.repository}/releases?per_page=10`
      : `https://api.github.com/repos/${this.repository}/releases/latest`

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)

    try {
      const response = await this.fetchImpl(endpoint, {
        method: "GET",
        signal: controller.signal,
        headers: {
          Accept: "application/vnd.github+json",
          "User-Agent": `Loreloom/${this.currentVersion}`,
        },
      })

      if (response.status === 404) {
        const unavailable: Omit<UpdateCheckResponse, "cached"> = {
          status: "unavailable",
          currentVersion: this.currentVersion,
          latest: null,
          checkedAt,
          error: "No public releases found yet.",
        }
        this.cache.set(cacheKey, { fetchedAtMs: this.now(), response: unavailable })
        return { ...unavailable, cached: false }
      }

      if (response.status === 403 || response.status === 429) {
        return {
          status: "error",
          currentVersion: this.currentVersion,
          latest: null,
          checkedAt,
          cached: false,
          error: "GitHub API rate limit reached. Try again later.",
        }
      }

      if (!response.ok) {
        return {
          status: "error",
          currentVersion: this.currentVersion,
          latest: null,
          checkedAt,
          cached: false,
          error: `GitHub returned HTTP ${response.status}.`,
        }
      }

      const payload = (await response.json()) as unknown
      let latest: ReleaseUpdateInfo | null = null

      const parseContext = { platform, arch, repository: this.repository }
      if (includePrereleases) {
        if (Array.isArray(payload)) {
          // Select the highest SemVer release across the page so a newer-by-date patch backport never hides a higher prerelease.
          for (const item of payload) {
            const parsed = parseReleasePayload(item, parseContext)
            if (!parsed) {
              continue
            }
            if (!latest || compareSemver(parsed.version, latest.version) > 0) {
              latest = parsed
            }
          }
        }
      } else {
        latest = parseReleasePayload(payload, parseContext)
      }

      if (!latest) {
        const unavailable: Omit<UpdateCheckResponse, "cached"> = {
          status: "unavailable",
          currentVersion: this.currentVersion,
          latest: null,
          checkedAt,
          error: "No published releases found.",
        }
        this.cache.set(cacheKey, { fetchedAtMs: this.now(), response: unavailable })
        return { ...unavailable, cached: false }
      }

      const hasNewerVersion = compareSemver(latest.version, this.currentVersion) > 0
      const fresh: Omit<UpdateCheckResponse, "cached"> = {
        status: hasNewerVersion ? "update-available" : "up-to-date",
        currentVersion: this.currentVersion,
        latest,
        checkedAt,
        error: null,
      }
      this.cache.set(cacheKey, { fetchedAtMs: this.now(), response: fresh })
      return { ...fresh, cached: false }
    } catch (error) {
      const isAbort = error instanceof Error && error.name === "AbortError"
      return {
        status: "error",
        currentVersion: this.currentVersion,
        latest: null,
        checkedAt,
        cached: false,
        error: isAbort ? "Update check timed out." : "Could not reach GitHub Releases.",
      }
    } finally {
      clearTimeout(timer)
    }
  }
}
