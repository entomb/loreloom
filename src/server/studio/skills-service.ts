import { execFile } from "node:child_process"
import crypto from "node:crypto"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import type {
  InstallSkillResponse,
  RemoveSkillResponse,
  SkillContentResponse,
  SkillsListResponse,
  SkillsSearchResponse,
} from "../../shared/api-contracts.js"
import type { DiscoveredSkill, RemoteSkillResult, SkillSource } from "../../shared/domain-types.js"
import { resolveUserConfigPath, resolveXdgConfigBase } from "../lib/atomic-fs.js"
import { SerialQueue } from "../lib/serial-queue.js"
import type { SettingsService } from "./settings-service.js"
import type { SseHub } from "../http/sse-hub.js"
import type { WorkspaceService } from "../workspace/workspace-service.js"
import { WorkspaceError } from "../workspace/workspace-service.js"

const execFileAsync = promisify(execFile)

const SKILL_FILENAME = "SKILL.md"
const MANAGED_METADATA_FILENAME = ".loreloom-skill.json"
const MAX_SKILL_FILE_BYTES = 512 * 1024
const MAX_COPY_DEPTH = 10
const MAX_COPY_FILES = 200
const MAX_SEARCH_QUERY_LENGTH = 120
const SKILLS_API_BASE_URL = "https://skills.sh/api/search"
const SKILLS_API_TIMEOUT_MS = 8_000
const SKILLS_CLI_INSTALL_TIMEOUT_MS = 60_000

/** Version-pinned `skills` CLI npm package spec used for remote skill installation. */
export const SKILLS_CLI_PACKAGE = "skills@1.10.0"

/**
 * Strict validation pattern for remote skills.sh package references (`owner/repo` or `owner/repo@skill`).
 * Every segment must begin with an ASCII alphanumeric character to block leading-dash CLI option injection.
 */
export const SAFE_PACKAGE_REF_RE =
  /^[a-zA-Z0-9][a-zA-Z0-9._-]*\/[a-zA-Z0-9][a-zA-Z0-9._-]*(@[a-zA-Z0-9][a-zA-Z0-9._-]*)?$/

/** Parsed and validated remote skills.sh package reference. */
export interface ParsedSkillPackageRef {
  packageRef: string
  owner: string
  repo: string
  skillName: string | null
}

/** Injectable local directory root scanned for auto-discovered `<skill>/SKILL.md` folders. */
export interface SkillRootSpec {
  dir: string
  label: string
}

/** Injectable remote search callback for deterministic tests. */
export type SkillSearchRunner = (query: string) => Promise<RemoteSkillResult[]>

/** Injectable remote install callback writing staged skill files into `stagingDir` for deterministic tests. */
export type SkillInstallRunner = (params: { packageRef: string; stagingDir: string }) => Promise<void>

/** Enabled skill paired with its raw Markdown and stripped instruction body for agent injection. */
export interface EnabledSkillContent {
  skill: DiscoveredSkill
  content: string
  body: string
}

export interface SkillsServiceOptions {
  workspaceService: WorkspaceService
  settingsService: SettingsService
  sseHub?: SseHub
  /** Injectable Loreloom-managed skills directory (defaults to `~/.config/loreloom/skills`). */
  managedSkillsDir?: string
  /** Injectable list of local auto-discovered skill roots (defaults to standard agent skill folders). */
  localSkillRoots?: readonly SkillRootSpec[]
  /** Injectable skills.sh search runner for tests. */
  searchRunner?: SkillSearchRunner
  /** Injectable skills.sh install runner for tests. */
  installRunner?: SkillInstallRunner
  /** Injectable fetch implementation for deterministic remote search API tests. */
  fetchImpl?: typeof fetch
}

interface ManagedSkillMetadata {
  packageRef?: string
  installedAt?: string
}

interface ScanRootDescriptor {
  dir: string
  source: SkillSource
  sourceLabel: string
  removable: boolean
}

function getDefaultLocalSkillRoots(): SkillRootSpec[] {
  const home = os.homedir()
  const configBase = resolveXdgConfigBase()
  return [
    { dir: path.join(home, ".agents", "skills"), label: "Local (~/.agents)" },
    { dir: path.join(configBase, "opencode", "skills"), label: "Local (OpenCode)" },
    { dir: path.join(home, ".claude", "skills"), label: "Local (Claude)" },
    { dir: path.join(home, ".gemini", "config", "skills"), label: "Local (Gemini)" },
  ]
}

function isStrictlyWithin(candidatePath: string, rootPath: string): boolean {
  const relative = path.relative(rootPath, candidatePath)
  return relative.length > 0 && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

function normalizeSlug(raw: string): string {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
  return normalized || "skill"
}

function isSafePathSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment !== "." &&
    segment !== ".." &&
    !segment.includes("..") &&
    !segment.includes("/") &&
    !segment.includes("\\")
  )
}

/**
 * Validates a `skills.sh` package reference (`owner/repo` or `owner/repo@skill`),
 * rejecting shell metacharacters, traversal segments, and arbitrary URLs.
 */
export function parseSkillPackageRef(raw: string): ParsedSkillPackageRef {
  const trimmed = typeof raw === "string" ? raw.trim() : ""
  if (!trimmed || !SAFE_PACKAGE_REF_RE.test(trimmed)) {
    throw new WorkspaceError(
      "Invalid skill package reference. Expected format: owner/repo or owner/repo@skill.",
      400,
      "VALIDATION_ERROR"
    )
  }

  const atIndex = trimmed.indexOf("@")
  const repoPart = atIndex === -1 ? trimmed : trimmed.slice(0, atIndex)
  const skillName = atIndex === -1 ? null : trimmed.slice(atIndex + 1)
  const slashIndex = repoPart.indexOf("/")
  const owner = repoPart.slice(0, slashIndex)
  const repo = repoPart.slice(slashIndex + 1)

  if (!isSafePathSegment(owner) || !isSafePathSegment(repo) || (skillName !== null && !isSafePathSegment(skillName))) {
    throw new WorkspaceError(
      "Invalid skill package reference. Path traversal segments are not allowed.",
      400,
      "VALIDATION_ERROR"
    )
  }

  return {
    packageRef: trimmed,
    owner,
    repo,
    skillName,
  }
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\").trim()
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'").trim()
  }
  return trimmed
}

function parseSimpleYamlFrontmatter(yamlBlock: string): Record<string, string> {
  const result: Record<string, string> = {}
  const lines = yamlBlock.split("\n")

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ""
    if (!line.trim() || line.trimStart().startsWith("#")) {
      continue
    }

    const match = /^([a-zA-Z0-9_-]+)[ \t]*:[ \t]*(.*)$/.exec(line)
    if (!match) {
      continue
    }

    const key = match[1]?.toLowerCase() ?? ""
    const rawValue = (match[2] ?? "").trim()
    if (!key) {
      continue
    }

    // Handle YAML folded (>, >-) and literal (|, |-) multiline block scalars.
    if (rawValue === ">" || rawValue === ">-" || rawValue === "|" || rawValue === "|-") {
      const folded = rawValue.startsWith(">")
      const blockLines: string[] = []
      while (index + 1 < lines.length) {
        const nextLine = lines[index + 1] ?? ""
        if (nextLine.trim() === "") {
          blockLines.push("")
          index += 1
          continue
        }
        if (/^[ \t]+/.test(nextLine)) {
          blockLines.push(nextLine.trim())
          index += 1
          continue
        }
        break
      }
      const joined = folded ? blockLines.join(" ").replace(/\s+/g, " ").trim() : blockLines.join("\n").trim()
      if (joined) {
        result[key] = joined
      }
      continue
    }

    if (rawValue.length > 0) {
      result[key] = unquoteYamlScalar(rawValue)
    }
  }

  return result
}

function extractFallbackDescription(body: string): string {
  const lines = body.split("\n")
  let inCodeFence = false
  const paragraphLines: string[] = []

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inCodeFence = !inCodeFence
      if (paragraphLines.length > 0) {
        break
      }
      continue
    }
    if (inCodeFence) {
      continue
    }
    if (!trimmed) {
      if (paragraphLines.length > 0) {
        break
      }
      continue
    }
    // Skip leading Markdown headings, blockquotes, and horizontal rules until prose begins.
    if (paragraphLines.length === 0 && (/^#{1,6}\s+/.test(trimmed) || /^[-*_]{3,}$/.test(trimmed))) {
      continue
    }
    paragraphLines.push(trimmed.replace(/^>\s*/, ""))
  }

  const collapsed = paragraphLines.join(" ").replace(/\s+/g, " ").trim()
  if (collapsed.length <= 260) {
    return collapsed
  }
  return `${collapsed.slice(0, 259)}…`
}

/**
 * Parses `SKILL.md` frontmatter (`name`, `description`) with clean fallback to folder name
 * and the first prose paragraph when frontmatter is missing or partial.
 */
export function parseSkillMarkdown(
  rawMarkdown: string,
  fallbackName: string
): { name: string; description: string; body: string } {
  const normalized = rawMarkdown.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n")
  let frontmatter: Record<string, string> = {}
  let body = normalized

  if (normalized.startsWith("---\n") || normalized === "---") {
    const endMatch = /\n---[ \t]*(?:\n|$)/.exec(normalized.slice(3))
    if (endMatch) {
      const yamlBlock = normalized.slice(4, 3 + endMatch.index)
      frontmatter = parseSimpleYamlFrontmatter(yamlBlock)
      body = normalized.slice(3 + endMatch.index + endMatch[0].length)
    }
  }

  const trimmedBody = body.trim()
  const name = frontmatter.name?.trim() || fallbackName
  const description = frontmatter.description?.trim() || extractFallbackDescription(trimmedBody)

  return {
    name,
    description,
    body: trimmedBody,
  }
}

const ANSI_ESC = String.fromCodePoint(27)
const ANSI_BEL = String.fromCodePoint(7)
const ANSI_OSC_RE = new RegExp(`${ANSI_ESC}\\][^${ANSI_BEL}${ANSI_ESC}]*(?:${ANSI_BEL}|${ANSI_ESC}\\\\)`, "g")
const ANSI_CSI_RE = new RegExp(`${ANSI_ESC}\\[[0-9;?]*[ -/]*[@-~]`, "g")

function stripAnsiEscapeCodes(input: string): string {
  // Remove OSC hyperlinks and CSI ANSI color sequences from CLI output.
  return input.replace(ANSI_OSC_RE, "").replace(ANSI_CSI_RE, "")
}

function parseInstallCount(rawValue: string): number | null {
  const normalized = rawValue.trim().toUpperCase().replaceAll(",", "")
  const match = /^(\d+(?:\.\d+)?)([KM])?$/.exec(normalized)
  if (!match) {
    return null
  }
  const base = Number(match[1])
  if (!Number.isFinite(base)) {
    return null
  }
  const suffix = match[2]
  if (suffix === "K") {
    return Math.round(base * 1_000)
  }
  if (suffix === "M") {
    return Math.round(base * 1_000_000)
  }
  return Math.round(base)
}

/** Parses `npx skills find <query>` output (stripping ANSI codes) into validated `RemoteSkillResult` items. */
export function parseSkillsFindOutput(rawOutput: string): RemoteSkillResult[] {
  const clean = stripAnsiEscapeCodes(rawOutput).replaceAll("\r\n", "\n")
  const lines = clean.split("\n")
  const results: RemoteSkillResult[] = []
  const seenRefs = new Set<string>()

  for (let index = 0; index < lines.length; index += 1) {
    const line = (lines[index] ?? "").trim()
    const match =
      /^([a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+(?:@[a-zA-Z0-9._-]+)?)(?:\s+([\d.,]+[KMGkmg]?)\s+installs?)?$/.exec(line)
    if (!match?.[1]) {
      continue
    }

    let parsed: ParsedSkillPackageRef | null = null
    try {
      parsed = parseSkillPackageRef(match[1])
    } catch {
      continue
    }

    if (!parsed || seenRefs.has(parsed.packageRef)) {
      continue
    }
    seenRefs.add(parsed.packageRef)

    const installs = match[2] ? parseInstallCount(match[2]) : null
    const nextLine = (lines[index + 1] ?? "").trim()
    const urlMatch = /(https:\/\/skills\.sh\/[^\s]+)/.exec(nextLine)
    const fallbackSlug = parsed.skillName ?? parsed.repo
    const url = urlMatch?.[1] ?? `https://skills.sh/${parsed.owner}/${parsed.repo}/${fallbackSlug}`

    results.push({
      id: `${parsed.owner}/${parsed.repo}/${fallbackSlug}`,
      name: fallbackSlug,
      packageRef: parsed.packageRef,
      owner: parsed.owner,
      repo: parsed.repo,
      description: "",
      installs,
      url,
    })
  }

  return results
}

function mapApiSkillItem(raw: unknown): RemoteSkillResult | null {
  if (typeof raw !== "object" || raw === null) {
    return null
  }
  const item = raw as Record<string, unknown>
  const source = typeof item.source === "string" ? item.source.trim() : ""
  const skillId = typeof item.skillId === "string" ? item.skillId.trim() : ""
  const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : skillId
  const id = typeof item.id === "string" ? item.id.trim() : ""
  const description = typeof item.description === "string" ? item.description.trim() : ""
  const installs = typeof item.installs === "number" && Number.isFinite(item.installs) ? item.installs : null

  if (!source.includes("/")) {
    return null
  }

  const candidateRef = skillId ? `${source}@${skillId}` : source
  let parsed: ParsedSkillPackageRef | null = null
  try {
    parsed = parseSkillPackageRef(candidateRef)
  } catch {
    return null
  }
  if (!parsed) {
    return null
  }

  const fallbackSlug = parsed.skillName ?? parsed.repo
  const canonicalId = id || `${parsed.owner}/${parsed.repo}/${fallbackSlug}`
  const url = `https://skills.sh/${canonicalId.replace(/^\/+/, "")}`

  return {
    id: canonicalId,
    name: name || fallbackSlug,
    packageRef: parsed.packageRef,
    owner: parsed.owner,
    repo: parsed.repo,
    description,
    installs,
    url,
  }
}

async function fetchSkillsShApi(query: string, fetchImpl: typeof fetch): Promise<RemoteSkillResult[]> {
  const url = `${SKILLS_API_BASE_URL}?q=${encodeURIComponent(query)}&limit=20`
  const response = await fetchImpl(url, {
    method: "GET",
    headers: {
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(SKILLS_API_TIMEOUT_MS),
  })

  if (!response.ok) {
    throw new Error(`skills.sh search API returned HTTP ${response.status}`)
  }

  const payload = (await response.json()) as { skills?: unknown[] }
  const rawSkills = Array.isArray(payload.skills) ? payload.skills : []
  const mapped: RemoteSkillResult[] = []
  const seenRefs = new Set<string>()

  for (const entry of rawSkills) {
    const result = mapApiSkillItem(entry)
    if (result && !seenRefs.has(result.packageRef)) {
      seenRefs.add(result.packageRef)
      mapped.push(result)
    }
  }

  return mapped
}

function getNpxCommand(): { command: string; shell: boolean } {
  if (process.platform === "win32") {
    return { command: "npx.cmd", shell: true }
  }
  return { command: "npx", shell: false }
}

async function runDefaultSkillsInstallCli(params: { packageRef: string; stagingDir: string }): Promise<void> {
  const validated = parseSkillPackageRef(params.packageRef)
  const { command, shell } = getNpxCommand()
  try {
    await execFileAsync(
      command,
      ["--yes", SKILLS_CLI_PACKAGE, "add", validated.packageRef, "--yes", "--copy", "--agent", "opencode", "--quiet"],
      {
        cwd: params.stagingDir,
        timeout: SKILLS_CLI_INSTALL_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        shell,
      }
    )
  } catch (error) {
    const detail =
      error instanceof Error
        ? error.message
        : typeof error === "object" && error !== null && "stderr" in error
          ? String((error as { stderr?: unknown }).stderr)
          : String(error)
    throw new WorkspaceError(`Failed to install skill "${validated.packageRef}": ${detail}`, 502)
  }
}

async function readManagedMetadata(skillDir: string): Promise<ManagedSkillMetadata | null> {
  const metadataPath = path.join(skillDir, MANAGED_METADATA_FILENAME)
  try {
    const raw = await fs.readFile(metadataPath, "utf8")
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed !== "object" || parsed === null) {
      return null
    }
    const record = parsed as Record<string, unknown>
    return {
      ...(typeof record.packageRef === "string" && record.packageRef.trim()
        ? { packageRef: record.packageRef.trim() }
        : {}),
      ...(typeof record.installedAt === "string" && record.installedAt.trim()
        ? { installedAt: record.installedAt.trim() }
        : {}),
    }
  } catch {
    return null
  }
}

async function readBoundedUtf8(filePath: string): Promise<string> {
  const stat = await fs.stat(filePath)
  if (!stat.isFile()) {
    throw new WorkspaceError("Skill file is not a regular file.", 400, "VALIDATION_ERROR")
  }
  if (stat.size > MAX_SKILL_FILE_BYTES) {
    throw new WorkspaceError(
      `Skill file exceeds ${MAX_SKILL_FILE_BYTES / 1024} KB safety limit.`,
      413,
      "PAYLOAD_TOO_LARGE"
    )
  }
  return fs.readFile(filePath, "utf8")
}

async function findStagedSkillDirectories(stagingDir: string): Promise<Array<{ dir: string; name: string }>> {
  const realStagingDir = await fs.realpath(stagingDir)
  const candidateContainers = [
    path.join(realStagingDir, ".agents", "skills"),
    path.join(realStagingDir, ".opencode", "skills"),
    path.join(realStagingDir, ".claude", "skills"),
    realStagingDir,
  ]

  const discovered: Array<{ dir: string; name: string }> = []
  const seenRealDirs = new Set<string>()

  for (const container of candidateContainers) {
    let entries: Array<{ name: string }> = []
    try {
      entries = await fs.readdir(container, { withFileTypes: true })
    } catch {
      continue
    }

    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (entry.name.startsWith(".")) {
        continue
      }
      const candidateDir = path.join(container, entry.name)
      try {
        const realDir = await fs.realpath(candidateDir)
        if (!isStrictlyWithin(realDir, realStagingDir) || seenRealDirs.has(realDir)) {
          continue
        }
        const stat = await fs.stat(realDir)
        if (!stat.isDirectory()) {
          continue
        }
        const skillFile = path.join(realDir, SKILL_FILENAME)
        const realSkillFile = await fs.realpath(skillFile)
        if (!isStrictlyWithin(realSkillFile, realDir)) {
          continue
        }
        const fileStat = await fs.stat(realSkillFile)
        if (!fileStat.isFile()) {
          continue
        }
        seenRealDirs.add(realDir)
        discovered.push({ dir: realDir, name: entry.name })
      } catch {
        // Ignore non-skill folders or dangling symlinks.
      }
    }
  }

  return discovered
}

async function copyDirectorySafely(
  sourceRoot: string,
  targetRoot: string,
  state: { filesCopied: number; depth: number } = { filesCopied: 0, depth: 0 }
): Promise<void> {
  if (state.depth > MAX_COPY_DEPTH) {
    return
  }

  const realSourceRoot = await fs.realpath(sourceRoot)
  await fs.mkdir(targetRoot, { recursive: true })

  const copyRecursive = async (currentSource: string, currentTarget: string, depth: number): Promise<void> => {
    if (depth > MAX_COPY_DEPTH) {
      return
    }
    const entries = await fs.readdir(currentSource, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.name === MANAGED_METADATA_FILENAME || entry.name === ".git") {
        continue
      }
      const srcPath = path.join(currentSource, entry.name)
      const dstPath = path.join(currentTarget, entry.name)

      let realSrcPath = ""
      try {
        realSrcPath = await fs.realpath(srcPath)
      } catch {
        continue
      }
      // Reject any symlink escaping the staged skill directory.
      if (!isStrictlyWithin(realSrcPath, realSourceRoot)) {
        continue
      }

      const stat = await fs.stat(realSrcPath)
      if (stat.isDirectory()) {
        await fs.mkdir(dstPath, { recursive: true })
        await copyRecursive(realSrcPath, dstPath, depth + 1)
      } else if (stat.isFile()) {
        if (state.filesCopied >= MAX_COPY_FILES) {
          return
        }
        state.filesCopied += 1
        await fs.copyFile(realSrcPath, dstPath)
      }
    }
  }

  await copyRecursive(realSourceRoot, targetRoot, state.depth)
}

/**
 * Discovers Loreloom-managed, workspace, and local user `SKILL.md` skills (all auto-discovered
 * skills default OFF until explicitly enabled in settings), queries `skills.sh`, and installs
 * or removes Loreloom-managed skills safely without modifying external agent directories.
 */
export class SkillsService {
  private readonly workspaceService: WorkspaceService
  private readonly settingsService: SettingsService
  private readonly sseHub: SseHub | null
  private readonly managedSkillsDir: string
  private readonly localSkillRoots: readonly SkillRootSpec[]
  private readonly searchRunner: SkillSearchRunner | null
  private readonly installRunner: SkillInstallRunner
  private readonly fetchImpl: typeof fetch
  private readonly mutationQueue = new SerialQueue()

  constructor(options: SkillsServiceOptions) {
    this.workspaceService = options.workspaceService
    this.settingsService = options.settingsService
    this.sseHub = options.sseHub ?? null
    this.managedSkillsDir = path.resolve(options.managedSkillsDir ?? resolveUserConfigPath("skills"))
    this.localSkillRoots = options.localSkillRoots ?? getDefaultLocalSkillRoots()
    this.searchRunner = options.searchRunner ?? null
    this.installRunner = options.installRunner ?? runDefaultSkillsInstallCli
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  /** Returns the Loreloom-managed skills directory path. */
  getManagedSkillsDir(): string {
    return this.managedSkillsDir
  }

  /**
   * Auto-discovers Loreloom-managed, active-workspace, and local user skills safely.
   * Marks `enabled` strictly from `settings.agent.enabledSkillIds` so all discovered
   * local and workspace skills default to OFF.
   */
  async listSkills(): Promise<SkillsListResponse> {
    const settingsResponse = await this.settingsService.getSettings()
    const enabledSkillIds = [...settingsResponse.settings.agent.enabledSkillIds]
    const enabledSet = new Set(enabledSkillIds)

    const scanRoots: ScanRootDescriptor[] = [
      {
        dir: this.managedSkillsDir,
        source: "loreloom",
        sourceLabel: "Installed",
        removable: true,
      },
    ]

    const activeWorkspace = this.workspaceService.getCurrentWorkspace()
    if (activeWorkspace) {
      if (activeWorkspace.initialized) {
        scanRoots.push({
          dir: path.join(activeWorkspace.path, ".loreloom", "skills"),
          source: "workspace",
          sourceLabel: "Workspace (.loreloom)",
          removable: false,
        })
      }
      scanRoots.push({
        dir: path.join(activeWorkspace.path, ".agents", "skills"),
        source: "workspace",
        sourceLabel: "Workspace (.agents)",
        removable: false,
      })
    }

    for (const localRoot of this.localSkillRoots) {
      scanRoots.push({
        dir: localRoot.dir,
        source: "local",
        sourceLabel: localRoot.label,
        removable: false,
      })
    }

    const skills: DiscoveredSkill[] = []
    const seenRealSkillPaths = new Set<string>()
    const usedIds = new Set<string>()

    for (const root of scanRoots) {
      const discovered = await this.scanSkillRoot({
        root,
        seenRealSkillPaths,
        usedIds,
        enabledSet,
      })
      skills.push(...discovered)
    }

    return {
      skills,
      enabledSkillIds,
      managedSkillsDir: this.managedSkillsDir,
      updatedAt: new Date().toISOString(),
    }
  }

  /** Reads a discovered skill's `SKILL.md` safely by validating `skillId` against discovered skills. */
  async readSkill(skillId: string): Promise<SkillContentResponse> {
    const normalizedId = typeof skillId === "string" ? skillId.trim() : ""
    if (!normalizedId) {
      throw new WorkspaceError("Skill ID is required.", 400)
    }

    const listed = await this.listSkills()
    const match = listed.skills.find(item => item.id === normalizedId)
    if (!match) {
      throw new WorkspaceError(`Skill not found: ${normalizedId}`, 404)
    }

    const targetFilePath =
      match.source === "workspace" ? await this.verifyWorkspaceSkillFilePath(match.filePath) : match.filePath
    const content = await readBoundedUtf8(targetFilePath)
    return {
      skill: match,
      content,
    }
  }

  /**
   * Reads an enabled skill's `SKILL.md` for MCP tool consumers (`read_skill`).
   * Rejects disabled or unknown skills so local disabled skills never leak into agent context.
   */
  async readEnabledSkill(skillId: string): Promise<SkillContentResponse> {
    const result = await this.readSkill(skillId)
    if (!result.skill.enabled) {
      throw new WorkspaceError(
        `Skill "${result.skill.name}" (${result.skill.id}) is disabled. Enable it in Settings -> Skills first.`,
        403,
        "SKILL_DISABLED"
      )
    }
    return result
  }

  /** Returns all currently enabled skills with their parsed instruction bodies for `AgentService` injection. */
  async getEnabledSkills(): Promise<EnabledSkillContent[]> {
    return this.getActiveSkills()
  }

  /**
   * Returns currently enabled skills with their parsed instruction bodies for `AgentService` injection.
   * Disabled skills are never injected even if named in `turnSkillIds` (matching `readEnabledSkill`).
   * Any enabled skills referenced in `turnSkillIds` are prioritized first and deduplicated.
   */
  async getActiveSkills(turnSkillIds: readonly string[] = []): Promise<EnabledSkillContent[]> {
    const listed = await this.listSkills()
    const turnSkillSet = new Set(turnSkillIds.map(id => id.trim()).filter(Boolean))
    const enabledSkills = listed.skills.filter(item => item.enabled)
    const selectedSkills =
      turnSkillSet.size > 0
        ? [
            ...enabledSkills.filter(item => turnSkillSet.has(item.id)),
            ...enabledSkills.filter(item => !turnSkillSet.has(item.id)),
          ]
        : enabledSkills
    if (selectedSkills.length === 0) {
      return []
    }

    const results: EnabledSkillContent[] = []
    for (const skill of selectedSkills) {
      try {
        const targetFilePath =
          skill.source === "workspace" ? await this.verifyWorkspaceSkillFilePath(skill.filePath) : skill.filePath
        const content = await readBoundedUtf8(targetFilePath)
        const parsed = parseSkillMarkdown(content, skill.name)
        results.push({
          skill,
          content,
          body: parsed.body,
        })
      } catch {
        // Skip unreadable skill files cleanly rather than failing the chat turn.
      }
    }
    return results
  }

  /** Queries `skills.sh` strictly via the direct HTTPS JSON API (never spawns CLI subprocesses on GET). */
  async searchRemoteSkills(rawQuery: string): Promise<SkillsSearchResponse> {
    const query = typeof rawQuery === "string" ? rawQuery.trim().slice(0, MAX_SEARCH_QUERY_LENGTH) : ""
    if (!query) {
      return { query: "", results: [] }
    }

    if (this.searchRunner) {
      const results = await this.searchRunner(query)
      return { query, results }
    }

    try {
      const apiResults = await fetchSkillsShApi(query, this.fetchImpl)
      return { query, results: apiResults }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new WorkspaceError(`Unable to search skills.sh right now: ${message}`, 502)
    }
  }

  /**
   * Installs a `skills.sh` skill into Loreloom's isolated managed skills folder without touching
   * user agent directories (`~/.claude`, `~/.agents`), optionally enabling it immediately.
   * Validates staged `SKILL.md` bounds and performs a backup-and-swap rename so existing installs survive failures.
   */
  async installRemoteSkill(rawPackageRef: string, enableAfterInstall = true): Promise<InstallSkillResponse> {
    const parsed = parseSkillPackageRef(rawPackageRef)

    return this.mutationQueue.enqueue(async () => {
      const stagingDir = await fs.mkdtemp(path.join(os.tmpdir(), "loreloom-skill-install-"))
      try {
        await this.installRunner({
          packageRef: parsed.packageRef,
          stagingDir,
        })

        const stagedSkills = await findStagedSkillDirectories(stagingDir)
        if (stagedSkills.length === 0) {
          throw new WorkspaceError(`No valid SKILL.md was found after installing "${parsed.packageRef}".`, 422)
        }

        // Prefer the explicitly requested `@skill` folder when a multi-skill repo was installed.
        const requestedSlug = parsed.skillName ? normalizeSlug(parsed.skillName) : null
        const chosen =
          (requestedSlug ? stagedSkills.find(item => normalizeSlug(item.name) === requestedSlug) : null) ??
          stagedSkills[0]
        if (!chosen) {
          throw new WorkspaceError(`No valid SKILL.md was found after installing "${parsed.packageRef}".`, 422)
        }

        const targetSlug = normalizeSlug(parsed.skillName ?? chosen.name)
        if (!isSafePathSegment(targetSlug)) {
          throw new WorkspaceError("Resolved skill directory name is unsafe.", 400, "VALIDATION_ERROR")
        }

        // Validate staged SKILL.md size and Markdown structure BEFORE touching targetDir or managedSkillsDir.
        const stagedSkillContent = await readBoundedUtf8(path.join(chosen.dir, SKILL_FILENAME))
        parseSkillMarkdown(stagedSkillContent, targetSlug)

        await fs.mkdir(this.managedSkillsDir, { recursive: true })
        const realManagedRoot = await fs.realpath(this.managedSkillsDir)
        const targetDir = path.join(realManagedRoot, targetSlug)
        if (!isStrictlyWithin(targetDir, realManagedRoot)) {
          throw new WorkspaceError("Target skill path escapes Loreloom managed skills directory.", 403, "FORBIDDEN")
        }

        const swapNonce = `${process.pid}.${crypto.randomBytes(6).toString("hex")}`
        const tempInstallDir = path.join(realManagedRoot, `.${targetSlug}.${swapNonce}.tmp`)
        const backupDir = path.join(realManagedRoot, `.${targetSlug}.${swapNonce}.bak`)

        let movedExistingToBackup = false
        let movedTempToTarget = false
        try {
          await copyDirectorySafely(chosen.dir, tempInstallDir)
          // Re-verify the copied SKILL.md is present and within bounds before swapping.
          const copiedSkillContent = await readBoundedUtf8(path.join(tempInstallDir, SKILL_FILENAME))
          parseSkillMarkdown(copiedSkillContent, targetSlug)

          const metadata: ManagedSkillMetadata = {
            packageRef: parsed.packageRef,
            installedAt: new Date().toISOString(),
          }
          await fs.writeFile(
            path.join(tempInstallDir, MANAGED_METADATA_FILENAME),
            `${JSON.stringify(metadata, null, 2)}\n`,
            "utf8"
          )

          // Move any existing install aside first so rename failures restore the previous working skill.
          try {
            await fs.rename(targetDir, backupDir)
            movedExistingToBackup = true
          } catch (renameError) {
            if ((renameError as NodeJS.ErrnoException).code !== "ENOENT") {
              throw renameError
            }
          }

          await fs.rename(tempInstallDir, targetDir)
          movedTempToTarget = true

          if (movedExistingToBackup) {
            await fs.rm(backupDir, { recursive: true, force: true }).catch(() => undefined)
          }
        } catch (installError) {
          if (!movedTempToTarget && movedExistingToBackup) {
            await fs.rename(backupDir, targetDir).catch(() => undefined)
          }
          await fs.rm(tempInstallDir, { recursive: true, force: true }).catch(() => undefined)
          throw installError
        }

        const expectedId = `loreloom:${targetSlug}`
        if (enableAfterInstall) {
          const currentSettings = await this.settingsService.getSettings()
          const currentEnabled = currentSettings.settings.agent.enabledSkillIds
          if (!currentEnabled.includes(expectedId)) {
            await this.settingsService.updateSettings({
              agent: {
                enabledSkillIds: [...currentEnabled, expectedId],
              },
            })
          }
        }

        const refreshed = await this.listSkills()
        const installedSkill =
          refreshed.skills.find(item => item.id === expectedId) ??
          refreshed.skills.find(item => item.source === "loreloom" && item.packageRef === parsed.packageRef)

        if (!installedSkill) {
          throw new WorkspaceError(`Installed skill "${parsed.packageRef}" could not be verified on disk.`, 500)
        }

        this.broadcastSkillsUpdated(refreshed)
        return {
          skill: installedSkill,
          skills: refreshed.skills,
          enabledSkillIds: refreshed.enabledSkillIds,
        }
      } finally {
        await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined)
      }
    })
  }

  /**
   * Removes a Loreloom-managed installed skill and cleans it out of `enabledSkillIds`.
   * Refuses with HTTP 403 for `local` or `workspace` user skills.
   */
  async removeSkill(skillId: string): Promise<RemoveSkillResponse> {
    const normalizedId = typeof skillId === "string" ? skillId.trim() : ""
    if (!normalizedId) {
      throw new WorkspaceError("Skill ID is required.", 400)
    }

    return this.mutationQueue.enqueue(async () => {
      const listed = await this.listSkills()
      const target = listed.skills.find(item => item.id === normalizedId)
      if (!target) {
        throw new WorkspaceError(`Skill not found: ${normalizedId}`, 404)
      }
      if (target.source !== "loreloom" || !target.removable) {
        throw new WorkspaceError(
          "Only Loreloom-installed skills can be removed. Local and workspace skills are read-only.",
          403
        )
      }

      const realManagedRoot = await fs.realpath(this.managedSkillsDir)
      const realTargetDir = await fs.realpath(target.directoryPath)
      if (!isStrictlyWithin(realTargetDir, realManagedRoot)) {
        throw new WorkspaceError("Refusing to remove directory outside Loreloom managed skills folder.", 403)
      }

      await fs.rm(realTargetDir, { recursive: true, force: true })

      const currentSettings = await this.settingsService.getSettings()
      const currentEnabled = currentSettings.settings.agent.enabledSkillIds
      if (currentEnabled.includes(target.id)) {
        await this.settingsService.updateSettings({
          agent: {
            enabledSkillIds: currentEnabled.filter(id => id !== target.id),
          },
        })
      }

      const refreshed = await this.listSkills()
      this.broadcastSkillsUpdated(refreshed)

      return {
        removedId: target.id,
        skills: refreshed.skills,
        enabledSkillIds: refreshed.enabledSkillIds,
      }
    })
  }

  private async scanSkillRoot(params: {
    root: ScanRootDescriptor
    seenRealSkillPaths: Set<string>
    usedIds: Set<string>
    enabledSet: ReadonlySet<string>
  }): Promise<DiscoveredSkill[]> {
    const { root, seenRealSkillPaths, usedIds, enabledSet } = params
    let realRootDir = ""
    try {
      realRootDir = await fs.realpath(root.dir)
      const rootStat = await fs.stat(realRootDir)
      if (!rootStat.isDirectory()) {
        return []
      }
    } catch {
      return []
    }

    const workspaceRealRoot = root.source === "workspace" ? this.workspaceService.getRealRoot() : null
    if (root.source === "workspace" && (!workspaceRealRoot || !isStrictlyWithin(realRootDir, workspaceRealRoot))) {
      // Skip workspace skill roots symlinked outside the active workspace root.
      return []
    }

    let entries: Array<{ name: string }> = []
    try {
      entries = await fs.readdir(realRootDir, { withFileTypes: true })
    } catch {
      return []
    }

    entries.sort((a, b) => a.name.localeCompare(b.name))
    const found: DiscoveredSkill[] = []

    for (const entry of entries) {
      if (entry.name.startsWith(".")) {
        continue
      }

      const candidateDir = path.join(realRootDir, entry.name)
      try {
        const realDir = await fs.realpath(candidateDir)
        // Skip symlinks or entries that escape this skill root or the workspace root.
        if (!isStrictlyWithin(realDir, realRootDir)) {
          continue
        }
        if (workspaceRealRoot && !isStrictlyWithin(realDir, workspaceRealRoot)) {
          continue
        }

        const dirStat = await fs.stat(realDir)
        if (!dirStat.isDirectory()) {
          continue
        }

        const skillFilePath = path.join(realDir, SKILL_FILENAME)
        const realSkillFilePath = await fs.realpath(skillFilePath)
        if (!isStrictlyWithin(realSkillFilePath, realDir)) {
          continue
        }
        if (workspaceRealRoot && !isStrictlyWithin(realSkillFilePath, workspaceRealRoot)) {
          continue
        }

        if (seenRealSkillPaths.has(realSkillFilePath)) {
          continue
        }

        const rawMarkdown = await readBoundedUtf8(realSkillFilePath)
        seenRealSkillPaths.add(realSkillFilePath)

        const parsed = parseSkillMarkdown(rawMarkdown, entry.name)
        const baseId = `${root.source}:${normalizeSlug(entry.name)}`
        let uniqueId = baseId
        let suffix = 2
        while (usedIds.has(uniqueId)) {
          uniqueId = `${baseId}-${suffix}`
          suffix += 1
        }
        usedIds.add(uniqueId)

        const metadata = root.source === "loreloom" ? await readManagedMetadata(realDir) : null

        found.push({
          id: uniqueId,
          name: parsed.name,
          description: parsed.description,
          source: root.source,
          sourceLabel: root.sourceLabel,
          filePath: realSkillFilePath,
          directoryPath: realDir,
          ...(metadata?.packageRef ? { packageRef: metadata.packageRef } : {}),
          removable: root.removable,
          enabled: enabledSet.has(uniqueId),
        })
      } catch {
        // Ignore unreadable subdirectories, missing SKILL.md files, or broken symlinks cleanly.
      }
    }

    return found
  }

  private async verifyWorkspaceSkillFilePath(filePath: string): Promise<string> {
    const workspaceRealRoot = this.workspaceService.getRealRoot()
    if (!workspaceRealRoot) {
      throw new WorkspaceError("No workspace is currently open.", 400)
    }

    let realFilePath = ""
    try {
      realFilePath = await fs.realpath(filePath)
    } catch {
      throw new WorkspaceError("Workspace skill file not found.", 404)
    }

    if (!isStrictlyWithin(realFilePath, workspaceRealRoot)) {
      throw new WorkspaceError("Workspace skill path escapes the active workspace.", 403)
    }
    return realFilePath
  }

  private broadcastSkillsUpdated(listed: SkillsListResponse): void {
    this.sseHub?.broadcast("skills:updated", {
      skills: listed.skills,
      enabledSkillIds: listed.enabledSkillIds,
      timestamp: listed.updatedAt,
    })
  }
}
