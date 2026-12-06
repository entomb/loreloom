import { execFile } from "node:child_process"
import crypto from "node:crypto"
import { promises as fs } from "node:fs"
import path from "node:path"
import { promisify } from "node:util"
import { createTwoFilesPatch } from "diff"
import type {
  HistoryCheckpointResponse,
  HistoryDiffAgainst,
  HistoryDiffResponse,
  HistoryListResponse,
} from "../../shared/api-contracts.js"
import type { HistoryEntry } from "../../shared/domain-types.js"
import { atomicWriteJsonFile, atomicWriteTextFile, resolveUserConfigPath } from "../lib/atomic-fs.js"
import { SerialQueue } from "../lib/serial-queue.js"
import type { SseHub } from "../http/sse-hub.js"
import type { WorkspaceEntryMoveEvent, WorkspaceService } from "./workspace-service.js"
import { WorkspaceError } from "./workspace-service.js"

const execFileAsync = promisify(execFile)

const LORE_META_DIR = ".loreloom"
const HISTORY_GIT_DIR_REL = path.join(LORE_META_DIR, "history.git")
const HISTORY_OWNER_FILENAME = "loreloom-owner-id"
const HISTORY_OWNERS_FILENAME = "history-owners.json"
const UNTRUSTED_HISTORY_PREFIX = "history.git.untrusted-"
const GIT_MAX_BUFFER_BYTES = 16 * 1024 * 1024
const DEFAULT_GIT_TIMEOUT_MS = 15_000
const DEFAULT_HISTORY_LIMIT = 50
const MAX_HISTORY_LIMIT = 200
const VALID_SHA_PATTERN = /^[0-9a-f]{7,40}$/i
const SAFE_OWNER_ID_RE = /^[0-9a-f]{32}$/

const EXCLUDE_RULES = [".loreloom/", ".git/", "node_modules/", "*.tmp"]
const EXCLUDE_CONTENT = `${EXCLUDE_RULES.join("\n")}\n`

const GIT_USER_NAME = "Loreloom"
const GIT_USER_EMAIL = "loreloom@local"

/** Environment keys stripped before invoking isolated git so host/hook git vars never leak. */
const INHERITED_GIT_ENV_KEYS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_CEILING_DIRECTORIES",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
]

export interface HistoryServiceOptions {
  workspaceService: WorkspaceService
  sseHub?: SseHub
  /** Injectable user-global history ownership registry path (defaults to `~/.config/loreloom/history-owners.json`). */
  historyOwnersPath?: string
  /** Injectable timeout in milliseconds for git subprocesses (defaults to `15_000`). */
  gitTimeoutMs?: number
  /** Injectable git executable path for deterministic tests (defaults to `"git"`). */
  gitBinary?: string
  /** Optional leading arguments prepended before git flags (for cross-platform test wrappers). */
  gitArgsPrefix?: readonly string[]
}

export interface RevisionSnapshot {
  fullSha: string
  shortSha: string
  posixPath: string
  historicalPath: string
  content: string
}

interface ExecGitError extends Error {
  code?: number | string
  killed?: boolean
  signal?: NodeJS.Signals | null
  stderr?: string
  stdout?: string
}

interface HistoryOwnersFile {
  version: 1
  owners: Record<string, string>
}

interface ResolvedRevisionPaths {
  pathAtCommit: string
  pathAtParent: string
}

type HistoryRepoTrustState = "missing" | "trusted" | "untrusted"

function getNullConfigPath(): string {
  return process.platform === "win32" ? "NUL" : "/dev/null"
}

function getDisabledHooksPath(): string {
  // Placing a child segment beneath `/dev/null` (or `NUL`) guarantees the hooks path can never exist.
  return path.join(getNullConfigPath(), "loreloom-no-hooks")
}

function getHardenedGitArgs(): string[] {
  return [
    "-c",
    `core.hooksPath=${getDisabledHooksPath()}`,
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.sshCommand=false",
    "-c",
    "core.pager=cat",
    "-c",
    "protocol.file.allow=never",
  ]
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8")
  const bufB = Buffer.from(b, "utf8")
  if (bufA.length !== bufB.length) {
    return false
  }
  return crypto.timingSafeEqual(bufA, bufB)
}

function isGitTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false
  }
  const gitError = error as ExecGitError
  if (gitError.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
    return false
  }
  // Windows `TerminateProcess` leaves `signal` null while still marking `killed: true`.
  return (
    gitError.code === "ETIMEDOUT" ||
    (gitError.killed === true &&
      (gitError.signal === "SIGKILL" ||
        gitError.signal === "SIGTERM" ||
        gitError.signal === null ||
        gitError.signal === undefined))
  )
}

function buildSanitizedEnv(overrides: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of INHERITED_GIT_ENV_KEYS) {
    delete env[key]
  }
  return {
    ...env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: getNullConfigPath(),
    GIT_TERMINAL_PROMPT: "0",
    ...overrides,
  }
}

function parseHistoryLog(rawOutput: string): HistoryEntry[] {
  const entries: HistoryEntry[] = []
  const records = rawOutput.split("\x1e")

  for (const record of records) {
    const trimmed = record.trim()
    if (!trimmed) {
      continue
    }
    const [sha, shortSha, message, timestamp, author] = trimmed.split("\x1f")
    if (!sha || !shortSha || !timestamp) {
      continue
    }
    entries.push({
      sha,
      shortSha,
      message: message ?? "",
      timestamp,
      author: author ?? GIT_USER_NAME,
    })
  }

  return entries
}

function sanitizeCommitMessage(rawMessage: string | undefined, posixPath: string): string {
  if (typeof rawMessage !== "string") {
    return `Checkpoint: ${posixPath}`
  }
  const singleLine = rawMessage.replace(/\s+/g, " ").trim()
  return singleLine.length > 0 ? singleLine : `Checkpoint: ${posixPath}`
}

function clampHistoryLimit(rawLimit: number | undefined): number {
  if (rawLimit === undefined || !Number.isFinite(rawLimit)) {
    return DEFAULT_HISTORY_LIMIT
  }
  return Math.max(1, Math.min(MAX_HISTORY_LIMIT, Math.floor(rawLimit)))
}

function validateSha(sha: string): string {
  if (typeof sha !== "string") {
    throw new WorkspaceError("Revision SHA is required.", 400)
  }
  const trimmed = sha.trim()
  if (!VALID_SHA_PATTERN.test(trimmed)) {
    throw new WorkspaceError("Invalid revision SHA.", 400)
  }
  return trimmed
}

function validateDiffAgainst(raw: string | undefined): HistoryDiffAgainst {
  if (raw === undefined || raw === "" || raw === "parent") {
    return "parent"
  }
  if (raw === "current") {
    return "current"
  }
  throw new WorkspaceError("Invalid diff comparison target; expected 'parent' or 'current'.", 400)
}

/**
 * Parses `git log --follow --name-status --format=%x1e%H` output to find the exact blob path
 * of a file at `targetSha` and at its parent commit across renames.
 */
function resolvePathAcrossRenames(
  rawFollowLog: string,
  currentPosixPath: string,
  targetSha: string
): ResolvedRevisionPaths {
  let trackedPath = currentPosixPath
  const records = rawFollowLog.split("\x1e")

  for (const record of records) {
    const lines = record
      .split(/\r?\n/)
      .map(line => line.trimEnd())
      .filter(line => line.length > 0)
    if (lines.length === 0) {
      continue
    }

    const commitSha = (lines[0] ?? "").trim()
    let renamedFrom: string | null = null

    for (let idx = 1; idx < lines.length; idx += 1) {
      const statusLine = lines[idx] ?? ""
      const parts = statusLine.split("\t")
      const statusCode = parts[0] ?? ""
      if ((statusCode.startsWith("R") || statusCode.startsWith("C")) && parts.length >= 3) {
        const oldPath = parts[1] ?? ""
        const newPath = parts[2] ?? ""
        if (newPath === trackedPath && oldPath.length > 0) {
          renamedFrom = oldPath
          break
        }
      }
    }

    if (commitSha === targetSha) {
      return {
        pathAtCommit: trackedPath,
        pathAtParent: renamedFrom ?? trackedPath,
      }
    }

    if (renamedFrom !== null) {
      trackedPath = renamedFrom
    }
  }

  return {
    pathAtCommit: trackedPath,
    pathAtParent: trackedPath,
  }
}

/**
 * Manages per-article version history inside an isolated Git repository at `<workspace>/.loreloom/history.git`
 * (`GIT_DIR=.loreloom/history.git`, `GIT_WORK_TREE=<workspace>`) without ever creating or modifying `<workspace>/.git`.
 * Maintains zero dependency on `ArticleStore` so history never introduces circular lock inversions.
 */
export class HistoryService {
  private readonly workspaceService: WorkspaceService
  private readonly sseHub: SseHub | null
  private readonly historyOwnersPath: string
  private readonly hasExplicitOwnersPath: boolean
  private readonly gitTimeoutMs: number
  private readonly gitBinary: string
  private readonly gitArgsPrefix: readonly string[]
  private readonly unsubscribeWorkspace: () => void
  private readonly inMemoryOwners = new Map<string, string>()
  private readonly writeQueue = new SerialQueue()

  constructor(options: HistoryServiceOptions) {
    this.workspaceService = options.workspaceService
    this.sseHub = options.sseHub ?? null
    this.hasExplicitOwnersPath = options.historyOwnersPath !== undefined
    this.historyOwnersPath = options.historyOwnersPath ?? resolveUserConfigPath(HISTORY_OWNERS_FILENAME)
    this.gitTimeoutMs =
      typeof options.gitTimeoutMs === "number" && Number.isFinite(options.gitTimeoutMs) && options.gitTimeoutMs > 0
        ? Math.floor(options.gitTimeoutMs)
        : DEFAULT_GIT_TIMEOUT_MS
    this.gitBinary = options.gitBinary ?? "git"
    this.gitArgsPrefix = options.gitArgsPrefix ? [...options.gitArgsPrefix] : []
    this.unsubscribeWorkspace = this.workspaceService.subscribe(event => {
      if (event.type === "entry:moved") {
        return this.handleEntryMoved(event)
      }
    })
  }

  /** Detaches workspace lifecycle hooks on shutdown. */
  dispose(): void {
    this.unsubscribeWorkspace()
  }

  /** Lazily and idempotently initializes `.loreloom/history.git` with strict exclude rules. */
  async ensureInitialized(): Promise<void> {
    this.workspaceService.requireInitialized("Article history")
    await this.writeQueue.enqueue(async () => {
      await this.ensureInitializedLocked()
    })
  }

  /**
   * Captures a pre-overwrite snapshot of the current on-disk Markdown file whenever it differs
   * from the latest commit in `.loreloom/history.git` (or has never been committed yet).
   * Returns a no-op response when the folder is uninitialized, the file is missing, or it already matches `HEAD`.
   */
  async snapshotIfDirty(relPath: string, message: string): Promise<HistoryCheckpointResponse> {
    const posixPath = await this.validateArticlePath(relPath)
    if (!this.workspaceService.isInitialized()) {
      return {
        path: posixPath,
        committed: false,
        sha: null,
        entry: null,
      }
    }
    const entry = await this.workspaceService.statEntry(posixPath)
    if (entry.kind !== "file") {
      return {
        path: posixPath,
        committed: false,
        sha: null,
        entry: null,
      }
    }

    return this.writeQueue.enqueue(async () => this.commitFileLocked(posixPath, message))
  }

  /**
   * Stages a single validated Markdown file and creates a commit in `.loreloom/history.git`
   * when staged changes exist. Safe for concurrent callers via the internal write queue.
   */
  async commitFile(relPath: string, message?: string): Promise<HistoryCheckpointResponse> {
    this.workspaceService.requireInitialized("Article history")
    const posixPath = await this.validateArticlePath(relPath)
    // Verify the file exists and is readable before acquiring the git write lock.
    await this.workspaceService.readFile(posixPath)

    return this.writeQueue.enqueue(async () => this.commitFileLocked(posixPath, message))
  }

  /**
   * Records a rename/move of a previously committed Markdown file or folder inside `.loreloom/history.git`
   * so `git log --follow` and historical diffs remain intact across renames.
   */
  async commitMove(fromRelPath: string, toRelPath: string, isDirectory = false): Promise<HistoryCheckpointResponse> {
    const fromPosix = await this.workspaceService.normalizeRelativePath(fromRelPath)
    const toPosix = await this.workspaceService.normalizeRelativePath(toRelPath)
    return this.writeQueue.enqueue(async () => this.commitMoveLocked(fromPosix, toPosix, isDirectory))
  }

  /** Lists chronological history entries (newest first) for a single workspace Markdown file across renames. */
  async listHistory(relPath: string, limit = DEFAULT_HISTORY_LIMIT): Promise<HistoryListResponse> {
    const posixPath = await this.validateArticlePath(relPath)
    if (!this.workspaceService.isInitialized()) {
      return { path: posixPath, entries: [] }
    }
    const realRoot = this.requireRealRoot()

    // Never run git on a missing or untrusted history repository during read paths.
    const trustState = await this.inspectHistoryRepo(realRoot)
    if (trustState !== "trusted") {
      return { path: posixPath, entries: [] }
    }

    const hasHead = await this.hasHeadCommit(realRoot)
    if (!hasHead) {
      return { path: posixPath, entries: [] }
    }

    const clampedLimit = clampHistoryLimit(limit)
    const output = await this.execGit(
      [
        "log",
        "--no-textconv",
        "--no-ext-diff",
        "--follow",
        "-n",
        String(clampedLimit),
        "--format=%H%x1f%h%x1f%s%x1f%aI%x1f%an%x1e",
        "--",
        posixPath,
      ],
      realRoot
    )

    return {
      path: posixPath,
      entries: parseHistoryLog(output),
    }
  }

  /**
   * Returns a revision's historical Markdown content, comparison content (`parent` or `current`),
   * and a readable unified diff for the given workspace Markdown file (resolving paths across renames).
   */
  async getRevisionDiff(
    relPath: string,
    sha: string,
    against: HistoryDiffAgainst = "parent"
  ): Promise<HistoryDiffResponse> {
    this.workspaceService.requireInitialized("Article history")
    const posixPath = await this.validateArticlePath(relPath)
    const cleanSha = validateSha(sha)
    const compareTarget = validateDiffAgainst(against)
    const realRoot = this.requireRealRoot()

    if ((await this.inspectHistoryRepo(realRoot)) !== "trusted") {
      throw new WorkspaceError(`Revision not found: ${cleanSha}`, 404)
    }

    const { fullSha, shortSha } = await this.resolveCommitSha(realRoot, cleanSha)
    const resolvedPaths = await this.resolveHistoricalPaths(realRoot, posixPath, fullSha)
    const revisionContent = await this.readBlobAtRevision({
      realRoot,
      fullSha,
      posixPath: resolvedPaths.pathAtCommit,
      displayPath: posixPath,
      shortSha,
    })

    if (compareTarget === "current") {
      const currentFile = await this.workspaceService.readFile(posixPath)
      const compareContent = currentFile.content
      const unifiedDiff = createTwoFilesPatch(
        `${posixPath} (${shortSha})`,
        `${posixPath} (current)`,
        revisionContent,
        compareContent,
        "",
        "",
        { context: 3 }
      )

      return {
        sha: fullSha,
        shortSha,
        relPath: posixPath,
        against: compareTarget,
        revisionContent,
        compareContent,
        unifiedDiff,
      }
    }

    const parentContent = await this.readParentBlob(realRoot, fullSha, resolvedPaths.pathAtParent)
    const unifiedDiff = createTwoFilesPatch(
      `${posixPath} (parent)`,
      `${posixPath} (${shortSha})`,
      parentContent,
      revisionContent,
      "",
      "",
      { context: 3 }
    )

    return {
      sha: fullSha,
      shortSha,
      relPath: posixPath,
      against: compareTarget,
      revisionContent,
      compareContent: parentContent,
      unifiedDiff,
    }
  }

  /**
   * Reads a historical blob snapshot for `relPath` at `sha` (resolving pre-rename paths)
   * without mutating disk or invoking other stores.
   */
  async readRevisionSnapshot(relPath: string, sha: string): Promise<RevisionSnapshot> {
    this.workspaceService.requireInitialized("Article history")
    const posixPath = await this.validateArticlePath(relPath)
    const cleanSha = validateSha(sha)
    const realRoot = this.requireRealRoot()

    if ((await this.inspectHistoryRepo(realRoot)) !== "trusted") {
      throw new WorkspaceError(`Revision not found: ${cleanSha}`, 404)
    }

    const { fullSha, shortSha } = await this.resolveCommitSha(realRoot, cleanSha)
    const resolvedPaths = await this.resolveHistoricalPaths(realRoot, posixPath, fullSha)
    const content = await this.readBlobAtRevision({
      realRoot,
      fullSha,
      posixPath: resolvedPaths.pathAtCommit,
      displayPath: posixPath,
      shortSha,
    })

    return {
      fullSha,
      shortSha,
      posixPath,
      historicalPath: resolvedPaths.pathAtCommit,
      content,
    }
  }

  private async handleEntryMoved(event: WorkspaceEntryMoveEvent): Promise<void> {
    await this.writeQueue.enqueue(async () => {
      await this.commitMoveLocked(event.from, event.to, event.isDirectory)
    })
  }

  private async commitMoveLocked(
    fromPosix: string,
    toPosix: string,
    isDirectory: boolean
  ): Promise<HistoryCheckpointResponse> {
    if (!this.workspaceService.isInitialized()) {
      return { path: toPosix, committed: false, sha: null, entry: null }
    }
    const realRoot = this.workspaceService.getRealRoot()
    if (!realRoot) {
      return { path: toPosix, committed: false, sha: null, entry: null }
    }

    // Preserve lazy initialization: never create `.loreloom/history.git` solely because a file was renamed.
    if ((await this.inspectHistoryRepo(realRoot)) !== "trusted") {
      return { path: toPosix, committed: false, sha: null, entry: null }
    }
    if (!(await this.hasHeadCommit(realRoot))) {
      return { path: toPosix, committed: false, sha: null, entry: null }
    }

    const trackedOutput = await this.execGit(["ls-files", "--cached", "--", fromPosix], realRoot)
    const trackedPaths = trackedOutput
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => {
        if (!line) {
          return false
        }
        return line === fromPosix || (isDirectory && line.startsWith(`${fromPosix}/`))
      })

    if (trackedPaths.length === 0) {
      return { path: toPosix, committed: false, sha: null, entry: null }
    }

    const movedPairs: Array<{ oldPath: string; newPath: string }> = []
    for (const oldPath of trackedPaths) {
      const newPath = oldPath === fromPosix ? toPosix : `${toPosix}/${oldPath.slice(fromPosix.length + 1)}`
      if (newPath !== oldPath) {
        movedPairs.push({ oldPath, newPath })
      }
    }

    if (movedPairs.length === 0) {
      return { path: toPosix, committed: false, sha: null, entry: null }
    }

    const oldPaths = movedPairs.map(pair => pair.oldPath)
    const newPaths = movedPairs.map(pair => pair.newPath)

    await this.execGit(["rm", "--cached", "--ignore-unmatch", "--", ...oldPaths], realRoot)
    const existingNewPaths: string[] = []
    for (const newPath of newPaths) {
      const diskPath = path.join(realRoot, ...newPath.split("/"))
      if (await this.fileExists(diskPath)) {
        existingNewPaths.push(newPath)
      }
    }
    if (existingNewPaths.length > 0) {
      await this.execGit(["add", "-f", "--", ...existingNewPaths], realRoot)
    }

    const affectedPaths = [...oldPaths, ...existingNewPaths]
    let hasChanges = false
    try {
      await this.execGit(
        ["diff", "--no-textconv", "--no-ext-diff", "--cached", "--quiet", "--", ...affectedPaths],
        realRoot
      )
    } catch (error) {
      if ((error as ExecGitError).code === 1) {
        hasChanges = true
      } else {
        throw error
      }
    }

    if (!hasChanges) {
      return { path: toPosix, committed: false, sha: null, entry: null }
    }

    const commitMessage = sanitizeCommitMessage(`Rename ${fromPosix} to ${toPosix}`, toPosix)
    await this.execGit(["commit", "--no-verify", "-m", commitMessage, "--", ...affectedPaths], realRoot)

    const logOutput = await this.execGit(
      ["log", "--no-textconv", "--no-ext-diff", "-1", "--format=%H%x1f%h%x1f%s%x1f%aI%x1f%an%x1e", "HEAD"],
      realRoot
    )
    const entry = parseHistoryLog(logOutput)[0] ?? null
    if (entry) {
      this.broadcastHistoryUpdated(toPosix, entry)
    }

    return {
      path: toPosix,
      committed: entry !== null,
      sha: entry?.sha ?? null,
      entry,
    }
  }

  private async ensureInitializedLocked(): Promise<string> {
    this.workspaceService.requireInitialized("Article history")
    const realRoot = this.requireRealRoot()
    const metaDir = path.join(realRoot, LORE_META_DIR)
    const gitDir = this.getHistoryGitDir(realRoot)

    const trustState = await this.inspectHistoryRepo(realRoot)
    if (trustState === "trusted") {
      await this.ensureExcludeFile(gitDir)
      return realRoot
    }

    await this.assertMetaDirContained(realRoot, metaDir)

    if (trustState === "untrusted") {
      await this.quarantineUntrustedHistoryRepo(gitDir)
    }

    await fs.mkdir(metaDir, { recursive: true })
    await this.assertMetaDirContained(realRoot, metaDir)

    await this.execInitGit(["init", "--bare", gitDir], realRoot)

    const ownerId = crypto.randomBytes(16).toString("hex")
    await atomicWriteTextFile(path.join(gitDir, HISTORY_OWNER_FILENAME), `${ownerId}\n`)
    await this.recordHistoryOwner(realRoot, ownerId)

    await this.execGit(["config", "core.bare", "false"], realRoot)
    await this.execGit(["config", "core.worktree", realRoot], realRoot)
    await this.execGit(["config", "commit.gpgsign", "false"], realRoot)
    await this.ensureExcludeFile(gitDir)
    return realRoot
  }

  private async ensureExcludeFile(gitDir: string): Promise<void> {
    const infoDir = path.join(gitDir, "info")
    const excludePath = path.join(infoDir, "exclude")
    await fs.mkdir(infoDir, { recursive: true })

    const existing = await fs.readFile(excludePath, "utf8").catch(() => null)
    if (existing !== null && EXCLUDE_RULES.every(rule => existing.includes(rule))) {
      return
    }

    await fs.writeFile(excludePath, EXCLUDE_CONTENT, "utf8")
  }

  private async commitFileLocked(posixPath: string, message?: string): Promise<HistoryCheckpointResponse> {
    const realRoot = await this.ensureInitializedLocked()

    // Force-add only this validated workspace file so user `.gitignore` rules do not block Loreloom snapshots.
    await this.execGit(["add", "-f", "--", posixPath], realRoot)

    const hasHead = await this.hasHeadCommit(realRoot)
    const hasChanges = hasHead
      ? await this.hasStagedChangesForFile(realRoot, posixPath)
      : await this.isFileInIndex(realRoot, posixPath)

    if (!hasChanges) {
      return {
        path: posixPath,
        committed: false,
        sha: null,
        entry: null,
      }
    }

    const commitMessage = sanitizeCommitMessage(message, posixPath)
    await this.execGit(["commit", "--no-verify", "-m", commitMessage, "--", posixPath], realRoot)

    const logOutput = await this.execGit(
      ["log", "--no-textconv", "--no-ext-diff", "-1", "--format=%H%x1f%h%x1f%s%x1f%aI%x1f%an%x1e", "HEAD"],
      realRoot
    )
    const entry = parseHistoryLog(logOutput)[0] ?? null

    if (entry) {
      this.broadcastHistoryUpdated(posixPath, entry)
    }

    return {
      path: posixPath,
      committed: entry !== null,
      sha: entry?.sha ?? null,
      entry,
    }
  }

  private broadcastHistoryUpdated(posixPath: string, entry: HistoryEntry): void {
    const workspacePath = this.workspaceService.getCurrentWorkspace()?.path
    this.sseHub?.broadcast("history:updated", {
      path: posixPath,
      sha: entry.sha,
      message: entry.message,
      ...(workspacePath ? { workspacePath } : {}),
      timestamp: entry.timestamp,
    })
  }

  private async resolveCommitSha(realRoot: string, sha: string): Promise<{ fullSha: string; shortSha: string }> {
    const gitDir = this.getHistoryGitDir(realRoot)
    if (!(await this.fileExists(path.join(gitDir, "HEAD")))) {
      throw new WorkspaceError(`Revision not found: ${sha}`, 404)
    }

    try {
      const rawFullSha = await this.execGit(["rev-parse", "--verify", `${sha}^{commit}`], realRoot)
      const fullSha = rawFullSha.trim()
      const rawShortSha = await this.execGit(["rev-parse", "--short", fullSha], realRoot)
      const shortSha = rawShortSha.trim()
      return { fullSha, shortSha }
    } catch {
      throw new WorkspaceError(`Revision not found: ${sha}`, 404)
    }
  }

  private async resolveHistoricalPaths(
    realRoot: string,
    currentPosixPath: string,
    fullSha: string
  ): Promise<ResolvedRevisionPaths> {
    try {
      const followOutput = await this.execGit(
        [
          "log",
          "--no-textconv",
          "--no-ext-diff",
          "--follow",
          "--name-status",
          "--format=%x1e%H",
          "--",
          currentPosixPath,
        ],
        realRoot
      )
      return resolvePathAcrossRenames(followOutput, currentPosixPath, fullSha)
    } catch {
      return {
        pathAtCommit: currentPosixPath,
        pathAtParent: currentPosixPath,
      }
    }
  }

  private async readBlobAtRevision(params: {
    realRoot: string
    fullSha: string
    posixPath: string
    displayPath?: string
    shortSha: string
  }): Promise<string> {
    const { realRoot, fullSha, posixPath, displayPath, shortSha } = params
    try {
      return await this.execGit(["show", `${fullSha}:${posixPath}`], realRoot)
    } catch {
      throw new WorkspaceError(`File "${displayPath ?? posixPath}" not found in revision ${shortSha}.`, 404)
    }
  }

  private async readParentBlob(realRoot: string, fullSha: string, posixPath: string): Promise<string> {
    const revList = await this.execGit(["rev-list", "--parents", "-n", "1", fullSha], realRoot)
    const parts = revList.trim().split(/\s+/)
    const parentSha = parts[1]
    if (!parentSha) {
      return ""
    }

    try {
      return await this.execGit(["show", `${parentSha}:${posixPath}`], realRoot)
    } catch {
      // File did not exist in the parent commit (first snapshot of this article).
      return ""
    }
  }

  private async hasHeadCommit(realRoot: string): Promise<boolean> {
    try {
      await this.execGit(["rev-parse", "--verify", "HEAD"], realRoot)
      return true
    } catch {
      return false
    }
  }

  private async isFileInIndex(realRoot: string, posixPath: string): Promise<boolean> {
    const output = await this.execGit(["ls-files", "--cached", "--", posixPath], realRoot)
    return output.trim().length > 0
  }

  private async hasStagedChangesForFile(realRoot: string, posixPath: string): Promise<boolean> {
    try {
      await this.execGit(["diff", "--no-textconv", "--no-ext-diff", "--cached", "--quiet", "--", posixPath], realRoot)
      return false
    } catch (error) {
      const gitError = error as ExecGitError
      if (gitError.code === 1) {
        return true
      }
      throw error
    }
  }

  private async validateArticlePath(relPath: string): Promise<string> {
    const posixPath = await this.workspaceService.normalizeRelativePath(relPath)
    if (!posixPath.toLowerCase().endsWith(".md")) {
      throw new WorkspaceError("History is only supported for Markdown (.md) files.", 400)
    }
    return posixPath
  }

  private requireRealRoot(): string {
    const realRoot = this.workspaceService.getRealRoot()
    if (!realRoot) {
      throw new WorkspaceError("No workspace is currently open.", 400)
    }
    return realRoot
  }

  private getHistoryGitDir(realRoot: string): string {
    return path.join(realRoot, HISTORY_GIT_DIR_REL)
  }

  private async fileExists(targetPath: string): Promise<boolean> {
    try {
      await fs.access(targetPath)
      return true
    } catch {
      return false
    }
  }

  private async assertMetaDirContained(realRoot: string, metaDir: string): Promise<void> {
    const metaStat = await fs.lstat(metaDir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") {
        return null
      }
      throw error
    })
    if (!metaStat) {
      return
    }
    if (metaStat.isSymbolicLink() || !metaStat.isDirectory()) {
      throw new WorkspaceError("Refusing to use symlinked or non-directory .loreloom metadata path.", 403)
    }
    const realMetaDir = await fs.realpath(metaDir)
    if (realMetaDir !== path.join(realRoot, LORE_META_DIR)) {
      throw new WorkspaceError("Refusing to initialize history outside workspace .loreloom directory.", 403)
    }
  }

  /**
   * Verifies that `<workspace>/.loreloom/history.git` is a real directory owned by Loreloom
   * according to the user-global ownership registry (never trusting markers inside the workspace).
   */
  private async inspectHistoryRepo(realRoot: string): Promise<HistoryRepoTrustState> {
    const metaDir = path.join(realRoot, LORE_META_DIR)
    const metaStat = await fs.lstat(metaDir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") {
        return null
      }
      return "invalid" as const
    })
    if (metaStat === null) {
      return "missing"
    }
    if (metaStat === "invalid" || metaStat.isSymbolicLink() || !metaStat.isDirectory()) {
      return "untrusted"
    }
    const realMetaDir = await fs.realpath(metaDir).catch(() => null)
    if (realMetaDir !== path.join(realRoot, LORE_META_DIR)) {
      return "untrusted"
    }

    const gitDir = this.getHistoryGitDir(realRoot)
    const gitDirStat = await fs.lstat(gitDir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") {
        return null
      }
      return "invalid" as const
    })
    if (gitDirStat === null) {
      return "missing"
    }
    if (gitDirStat === "invalid" || gitDirStat.isSymbolicLink() || !gitDirStat.isDirectory()) {
      return "untrusted"
    }

    const headStat = await fs.lstat(path.join(gitDir, "HEAD")).catch(() => null)
    if (!headStat || headStat.isSymbolicLink() || !headStat.isFile()) {
      return "untrusted"
    }

    const ownerFilePath = path.join(gitDir, HISTORY_OWNER_FILENAME)
    const ownerStat = await fs.lstat(ownerFilePath).catch(() => null)
    if (!ownerStat || ownerStat.isSymbolicLink() || !ownerStat.isFile()) {
      return "untrusted"
    }

    const diskOwnerId = await fs
      .readFile(ownerFilePath, "utf8")
      .then(raw => raw.trim())
      .catch(() => "")
    if (!SAFE_OWNER_ID_RE.test(diskOwnerId)) {
      return "untrusted"
    }

    const expectedOwnerId = await this.lookupHistoryOwner(realRoot)
    if (!expectedOwnerId || !timingSafeStringEqual(diskOwnerId, expectedOwnerId)) {
      return "untrusted"
    }

    return "trusted"
  }

  private async quarantineUntrustedHistoryRepo(gitDir: string): Promise<string> {
    const parentDir = path.dirname(gitDir)
    let targetPath = path.join(parentDir, `${UNTRUSTED_HISTORY_PREFIX}${Date.now()}`)
    const exists = await fs
      .lstat(targetPath)
      .then(() => true)
      .catch(() => false)
    if (exists) {
      targetPath = `${targetPath}-${crypto.randomBytes(4).toString("hex")}`
    }
    await fs.rename(gitDir, targetPath)
    return targetPath
  }

  private async readHistoryOwnersFile(): Promise<HistoryOwnersFile> {
    try {
      const raw = await fs.readFile(this.historyOwnersPath, "utf8")
      const parsed = JSON.parse(raw) as Partial<HistoryOwnersFile>
      const owners: Record<string, string> = {}
      if (parsed && typeof parsed === "object" && parsed.owners && typeof parsed.owners === "object") {
        for (const [workspaceRoot, ownerId] of Object.entries(parsed.owners)) {
          if (typeof ownerId === "string" && SAFE_OWNER_ID_RE.test(ownerId)) {
            owners[workspaceRoot] = ownerId
          }
        }
      }
      return { version: 1, owners }
    } catch {
      return { version: 1, owners: {} }
    }
  }

  private async lookupHistoryOwner(realRoot: string): Promise<string | null> {
    const file = await this.readHistoryOwnersFile()
    const fromDisk = file.owners[realRoot]
    if (fromDisk && SAFE_OWNER_ID_RE.test(fromDisk)) {
      return fromDisk
    }
    return this.inMemoryOwners.get(realRoot) ?? null
  }

  private async recordHistoryOwner(realRoot: string, ownerId: string): Promise<void> {
    this.inMemoryOwners.set(realRoot, ownerId)
    const file = await this.readHistoryOwnersFile()
    file.owners[realRoot] = ownerId
    try {
      await atomicWriteJsonFile(this.historyOwnersPath, file)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (
        !this.hasExplicitOwnersPath &&
        (code === "EACCES" || code === "EPERM" || code === "EROFS" || code === "ENOENT")
      ) {
        console.warn(
          "Unable to persist user-global history ownership registry; keeping ownership in memory:",
          error instanceof Error ? error.message : String(error)
        )
        return
      }
      throw error
    }
  }

  private async execInitGit(args: string[], realRoot: string): Promise<string> {
    const fullArgs = [...this.gitArgsPrefix, ...getHardenedGitArgs(), "-c", "init.defaultBranch=main", ...args]
    try {
      const { stdout } = await execFileAsync(this.gitBinary, fullArgs, {
        cwd: realRoot,
        env: buildSanitizedEnv({}),
        maxBuffer: GIT_MAX_BUFFER_BYTES,
        encoding: "utf8",
        timeout: this.gitTimeoutMs,
        killSignal: "SIGKILL",
        windowsHide: true,
      })
      return stdout
    } catch (error) {
      if (isGitTimeoutError(error)) {
        throw new WorkspaceError(`Git history operation timed out after ${this.gitTimeoutMs}ms.`, 504)
      }
      throw error
    }
  }

  private async execGit(args: string[], realRoot: string): Promise<string> {
    if ((await this.inspectHistoryRepo(realRoot)) !== "trusted") {
      throw new WorkspaceError("Refusing to invoke git on an untrusted history repository.", 403)
    }

    const gitDir = this.getHistoryGitDir(realRoot)
    const fullArgs = [
      ...this.gitArgsPrefix,
      ...getHardenedGitArgs(),
      "-c",
      `user.name=${GIT_USER_NAME}`,
      "-c",
      `user.email=${GIT_USER_EMAIL}`,
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.autocrlf=false",
      "-c",
      "core.quotepath=false",
      ...args,
    ]
    try {
      const { stdout } = await execFileAsync(this.gitBinary, fullArgs, {
        cwd: realRoot,
        env: buildSanitizedEnv({
          GIT_DIR: gitDir,
          GIT_WORK_TREE: realRoot,
        }),
        maxBuffer: GIT_MAX_BUFFER_BYTES,
        encoding: "utf8",
        timeout: this.gitTimeoutMs,
        killSignal: "SIGKILL",
        windowsHide: true,
      })
      return stdout
    } catch (error) {
      if (isGitTimeoutError(error)) {
        throw new WorkspaceError(`Git history operation timed out after ${this.gitTimeoutMs}ms.`, 504)
      }
      throw error
    }
  }
}
