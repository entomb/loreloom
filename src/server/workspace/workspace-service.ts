import crypto from "node:crypto"
import { promises as fs } from "node:fs"
import type { Dirent, Stats } from "node:fs"
import os from "node:os"
import path from "node:path"
import { watch } from "chokidar"
import type { FSWatcher } from "chokidar"
import type {
  CreateFolderResponse,
  DeleteEntryResponse,
  DirectoryBrowseEntry,
  DirectoryBrowseFileEntry,
  DirectoryBrowseResponse,
  MoveEntryResponse,
  ResolveTargetResponse,
  SseWorkspaceChangedPayload,
  WorkspaceChangeEventType,
  WorkspaceChangeItem,
  WorkspaceFileResponse,
  WorkspaceSearchFileResult,
  WorkspaceSearchMatch,
  WorkspaceSearchResponse,
  WorkspaceStateResponse,
} from "../../shared/api-contracts.js"
import { isImageFilePath, isMarkdownFilePath } from "../../shared/domain-types.js"
import type {
  RecentWorkspace,
  WorkspaceConfigFile,
  WorkspaceInfo,
  WorkspaceTreeNode,
} from "../../shared/domain-types.js"
import { AppError as WorkspaceError, FileConflictError } from "../lib/app-error.js"
import { atomicWriteJsonFile, atomicWriteTextFile, resolveUserConfigPath } from "../lib/atomic-fs.js"
import { KeyedLock, SerialQueue } from "../lib/serial-queue.js"
import type { SseHub } from "../http/sse-hub.js"

const IGNORED_DIRECTORY_NAMES = new Set([".loreloom", ".git", "node_modules"])
const MAX_RECENT_WORKSPACES = 10
const DEFAULT_SEARCH_MAX_RESULTS = 200
const MAX_SEARCH_RESULTS_LIMIT = 1000
const DEFAULT_WATCH_DEBOUNCE_MS = 120
const DEFAULT_AWAIT_WRITE_FINISH_MS = 100
const WATCHER_READY_TIMEOUT_MS = 5000
const DEFAULT_SELF_WRITE_SUPPRESSION_TTL_MS = 2500
const DEFAULT_MAX_MARKDOWN_FILE_BYTES = 10 * 1024 * 1024
const DEFAULT_MAX_IMAGE_ASSET_BYTES = 20 * 1024 * 1024
const DEFAULT_MAX_TREE_DEPTH = 32
const DEFAULT_MAX_TREE_NODES = 10_000
const DEFAULT_LARGE_FOLDER_MAX_DIRS = 300
const DEFAULT_LARGE_FOLDER_MAX_ENTRIES = 2_000
const DEFAULT_MAX_SCANNED_ENTRIES = 25_000
const LORE_META_DIR = ".loreloom"
const WORKSPACE_CONFIG_REL = ".loreloom/workspace.json"
const LORE_GITIGNORE_REL = ".loreloom/.gitignore"
const LORE_GITIGNORE_CONTENT = "*\n"

const IMAGE_MIME_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".svg": "image/svg+xml",
}

const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/

/** Strict validation pattern for durable Loreloom article sidecar IDs (`art_<12 lowercase hex>`). */
export const SAFE_ARTICLE_ID_RE = /^art_[0-9a-f]{12}$/

/** Type guard verifying that a value is a canonical, traversal-safe Loreloom article ID. */
export function isValidArticleId(value: unknown): value is string {
  return typeof value === "string" && SAFE_ARTICLE_ID_RE.test(value)
}

/** Validates an article ID against `SAFE_ARTICLE_ID_RE`, throwing HTTP 400 on malformed or traversal values. */
export function assertValidArticleId(articleId: unknown): string {
  if (!isValidArticleId(articleId)) {
    throw new WorkspaceError(`Invalid article ID: ${String(articleId)}`, 400, "VALIDATION_ERROR")
  }
  return articleId
}

export { AppError as WorkspaceError, FileConflictError } from "../lib/app-error.js"

export interface WriteFileOptions {
  /** Expected SHA-256 hash of the file currently on disk before writing. */
  expectedHash?: string
  /** True when orchestrated by `ArticleDocumentService` so downstream listeners skip redundant reconciles. */
  managed?: boolean
}

export interface WorkspaceSearchOptions {
  /** Match query case-sensitively when true (defaults to false). */
  caseSensitive?: boolean
  /** Maximum total match entries returned across all files (defaults to 200). */
  maxResults?: number
}

export interface WorkspaceEntryMoveEvent {
  from: string
  to: string
  isDirectory: boolean
  workspacePath: string
}

export interface WorkspaceEntryDeleteEvent {
  path: string
  isDirectory: boolean
  workspacePath: string
}

export interface WorkspaceFileWriteEvent {
  path: string
  previousContent: string | null
  file: WorkspaceFileResponse
  workspacePath: string
  managed: boolean
}

/** Unified discriminated lifecycle event stream emitted by `WorkspaceService.subscribe(...)`. */
export type WorkspaceLifecycleEvent =
  | {
      type: "workspace:will-switch"
      previousWorkspace: WorkspaceInfo | null
      nextPath: string
    }
  | {
      type: "workspace:opened"
      workspace: WorkspaceInfo
      realRoot: string
    }
  | {
      type: "workspace:initialized"
      workspace: WorkspaceInfo
      realRoot: string
    }
  | {
      type: "workspace:closed"
      previousWorkspace: WorkspaceInfo | null
    }
  | ({ type: "entry:moved" } & WorkspaceEntryMoveEvent)
  | ({ type: "entry:deleted" } & WorkspaceEntryDeleteEvent)
  | ({ type: "file:written" } & WorkspaceFileWriteEvent)
  | {
      type: "files:changed"
      payload: SseWorkspaceChangedPayload
    }

export type WorkspaceLifecycleListener = (event: WorkspaceLifecycleEvent) => Promise<void> | void

export type WorkspaceEntryKindOnDisk = "folder" | "file" | "missing"

export interface WorkspaceEntryStat {
  kind: WorkspaceEntryKindOnDisk
  posixPath: string
}

export interface WorkspaceServiceOptions {
  sseHub?: SseHub
  recentsPath?: string
  watchDebounceMs?: number
  watchAwaitWriteFinishMs?: number
  selfWriteSuppressionTtlMs?: number
  maxFileBytes?: number
  maxTreeDepth?: number
  maxTreeNodes?: number
  largeFolderMaxDirs?: number
  largeFolderMaxEntries?: number
}

export interface ResolvedImageAsset {
  absolutePath: string
  contentType: string
  isSvg: boolean
  size: number
  mtimeMs: number
}

interface SelfWriteEntry {
  hash: string
  expiresAt: number
}

export interface SafePathOptions {
  /** Permits access to internal .loreloom/ paths for studio metadata and trash operations. */
  allowInternal?: boolean
  /** Permits resolving the workspace root itself (disabled by default for CRUD safety). */
  allowRoot?: boolean
}

function expandHomeDir(inputPath: string): string {
  const trimmed = inputPath.trim()
  if (trimmed === "~") {
    return os.homedir()
  }
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2))
  }
  return trimmed
}

function toPosixPath(relPath: string): string {
  return relPath.split(path.sep).join("/")
}

function isMarkdownFile(filePath: string): boolean {
  return isMarkdownFilePath(filePath)
}

function isSupportedTreeFile(filePath: string): boolean {
  return isMarkdownFilePath(filePath) || isImageFilePath(filePath)
}

function isIgnoredSegment(segment: string): boolean {
  return IGNORED_DIRECTORY_NAMES.has(segment) || segment.startsWith(".")
}

function hashContent(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex")
}

function compareTreeNodes(a: WorkspaceTreeNode, b: WorkspaceTreeNode): number {
  if (a.kind !== b.kind) {
    return a.kind === "folder" ? -1 : 1
  }
  return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" })
}

/**
 * Manages the active local Markdown workspace, safe path containment, atomic disk writes,
 * localhost directory browsing, recursive tree queries, and debounced filesystem watching.
 */
export class WorkspaceService {
  private readonly sseHub: SseHub | null
  private readonly recentsPath: string
  private readonly watchDebounceMs: number
  private readonly watchAwaitWriteFinishMs: number
  private readonly selfWriteSuppressionTtlMs: number
  private readonly maxFileBytes: number
  private readonly maxTreeDepth: number
  private readonly maxTreeNodes: number
  private readonly largeFolderMaxDirs: number
  private readonly largeFolderMaxEntries: number

  private root: string | null = null
  private realRoot: string | null = null
  private currentWorkspace: WorkspaceInfo | null = null
  private watcher: FSWatcher | null = null
  private watcherFileOnly = false
  private readonly watchedSingleFiles = new Set<string>()
  private abortWatcherReady: (() => void) | null = null
  private debounceTimer: NodeJS.Timeout | null = null
  private readonly pendingChanges = new Map<string, WorkspaceChangeEventType>()
  private readonly recentSelfWrites = new Map<string, SelfWriteEntry[]>()
  private readonly lifecycleListeners = new Set<WorkspaceLifecycleListener>()
  private readonly lifecycleQueue = new SerialQueue()
  private readonly pathLock = new KeyedLock()

  constructor(options: WorkspaceServiceOptions = {}) {
    this.sseHub = options.sseHub ?? null
    this.recentsPath = options.recentsPath ?? resolveUserConfigPath("recents.json")
    this.watchDebounceMs = options.watchDebounceMs ?? DEFAULT_WATCH_DEBOUNCE_MS
    this.watchAwaitWriteFinishMs = options.watchAwaitWriteFinishMs ?? DEFAULT_AWAIT_WRITE_FINISH_MS
    this.selfWriteSuppressionTtlMs =
      options.selfWriteSuppressionTtlMs ??
      Math.max(DEFAULT_SELF_WRITE_SUPPRESSION_TTL_MS, (this.watchDebounceMs + this.watchAwaitWriteFinishMs) * 4)
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_MARKDOWN_FILE_BYTES
    this.maxTreeDepth = options.maxTreeDepth ?? DEFAULT_MAX_TREE_DEPTH
    this.maxTreeNodes = options.maxTreeNodes ?? DEFAULT_MAX_TREE_NODES
    this.largeFolderMaxDirs = options.largeFolderMaxDirs ?? DEFAULT_LARGE_FOLDER_MAX_DIRS
    this.largeFolderMaxEntries = options.largeFolderMaxEntries ?? DEFAULT_LARGE_FOLDER_MAX_ENTRIES
  }

  /** Subscribes to the unified typed workspace lifecycle and filesystem event stream. */
  subscribe(listener: WorkspaceLifecycleListener): () => void {
    this.lifecycleListeners.add(listener)
    return () => {
      this.lifecycleListeners.delete(listener)
    }
  }

  /**
   * Records a content hash written by Loreloom so matching chokidar echoes within the
   * short suppression TTL do not broadcast spurious `workspace:changed` notifications.
   */
  recordSelfWrite(posixPath: string, hash: string): void {
    const now = Date.now()
    const existing = (this.recentSelfWrites.get(posixPath) ?? []).filter(entry => entry.expiresAt > now)
    existing.push({ hash, expiresAt: now + this.selfWriteSuppressionTtlMs })
    this.recentSelfWrites.set(posixPath, existing)
  }

  /** Returns the currently active workspace info, or null if none is open. */
  getCurrentWorkspace(): WorkspaceInfo | null {
    return this.currentWorkspace
  }

  /** Returns true when an active folder is open and initialized as a Loreloom workspace. */
  isInitialized(): boolean {
    return Boolean(this.currentWorkspace?.initialized)
  }

  /** Throws HTTP 409 `WORKSPACE_NOT_INITIALIZED` if the open folder has not been initialized as a Loreloom workspace. */
  requireInitialized(featureLabel = "This feature"): void {
    this.requireActiveRoot()
    if (!this.currentWorkspace?.initialized) {
      throw new WorkspaceError(
        `${featureLabel} requires an initialized Loreloom workspace. Initialize this folder first.`,
        409,
        "WORKSPACE_NOT_INITIALIZED"
      )
    }
  }

  /** Returns the canonical (realpath) root of the active workspace, or null if none is open. */
  getRealRoot(): string | null {
    return this.realRoot
  }

  /** Returns the full current workspace state including tree and recent workspaces. */
  async getState(): Promise<WorkspaceStateResponse> {
    const [tree, recents] = await Promise.all([this.listTree(), this.listRecents()])
    return {
      workspace: this.currentWorkspace,
      tree,
      recents,
    }
  }

  /** Lists subdirectories of a local folder so the browser UI can pick workspaces on localhost. */
  async browseDirectory(dirPath?: string): Promise<DirectoryBrowseResponse> {
    const homePath = os.homedir()
    const rawTarget =
      dirPath && dirPath.trim().length > 0
        ? expandHomeDir(dirPath)
        : this.currentWorkspace
          ? path.dirname(this.currentWorkspace.path)
          : homePath
    const resolvedTarget = path.resolve(rawTarget)

    let stats: Stats | null = null
    try {
      stats = await fs.stat(resolvedTarget)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === "ENOENT") {
        throw new WorkspaceError(`Directory not found: ${resolvedTarget}`, 404)
      }
      if (code === "EACCES" || code === "EPERM") {
        throw new WorkspaceError(`Permission denied reading directory: ${resolvedTarget}`, 403)
      }
      throw new WorkspaceError(`Unable to inspect directory: ${resolvedTarget}`, 400)
    }

    if (!stats.isDirectory()) {
      throw new WorkspaceError(`Path is not a directory: ${resolvedTarget}`, 400)
    }

    let entries: Dirent[] = []
    try {
      entries = await fs.readdir(resolvedTarget, { withFileTypes: true })
    } catch {
      throw new WorkspaceError(`Unable to list directory: ${resolvedTarget}`, 403)
    }

    const directories: DirectoryBrowseEntry[] = []
    const files: DirectoryBrowseFileEntry[] = []
    for (const entry of entries) {
      if (isIgnoredSegment(entry.name)) {
        continue
      }
      const entryPath = path.join(resolvedTarget, entry.name)
      let isDir = entry.isDirectory()
      let isFile = entry.isFile()
      if (!isDir && !isFile && entry.isSymbolicLink()) {
        const targetStats = await fs.stat(entryPath).catch(() => null)
        isDir = Boolean(targetStats?.isDirectory())
        isFile = Boolean(targetStats?.isFile())
      }
      if (isDir) {
        const isWorkspace = await this.hasWorkspaceConfigFile(entryPath)
        directories.push({
          name: entry.name,
          path: entryPath,
          isWorkspace,
        })
      } else if (isFile && isMarkdownFile(entry.name)) {
        files.push({
          name: entry.name,
          path: entryPath,
        })
      }
    }

    directories.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }))
    files.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }))

    const parentCandidate = path.dirname(resolvedTarget)
    const parentPath = parentCandidate === resolvedTarget ? null : parentCandidate

    return {
      currentPath: resolvedTarget,
      parentPath,
      homePath,
      directories,
      files,
    }
  }

  /**
   * Resolves a user-supplied folder or Markdown file path into the workspace root to open
   * (nearest ancestor containing `.loreloom/workspace.json`, or the file's parent folder)
   * plus an optional workspace-relative POSIX file path.
   */
  async resolveTargetPath(rawPath: string): Promise<ResolveTargetResponse> {
    if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
      throw new WorkspaceError("Path is required.", 400)
    }

    const resolvedTarget = path.resolve(expandHomeDir(rawPath))
    let stats: Stats | null = null
    try {
      stats = await fs.stat(resolvedTarget)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === "ENOENT") {
        throw new WorkspaceError(`Path does not exist: ${resolvedTarget}`, 404)
      }
      throw new WorkspaceError(`Unable to access path: ${resolvedTarget}`, 400)
    }

    if (stats.isDirectory()) {
      return {
        workspacePath: resolvedTarget,
        relativeFilePath: null,
      }
    }

    if (!stats.isFile() || !isMarkdownFile(resolvedTarget)) {
      throw new WorkspaceError("Select a folder or a Markdown (.md / .markdown) file.", 400)
    }

    const parentDir = path.dirname(resolvedTarget)
    let current = parentDir
    let workspacePath = parentDir
    for (let depth = 0; depth < this.maxTreeDepth; depth += 1) {
      if (await this.hasWorkspaceConfigFile(current)) {
        workspacePath = current
        break
      }
      const nextParent = path.dirname(current)
      if (nextParent === current) {
        break
      }
      current = nextParent
    }

    const relativeFilePath = toPosixPath(path.relative(workspacePath, resolvedTarget))
    return {
      workspacePath,
      relativeFilePath,
    }
  }

  /**
   * Opens or switches to a local folder. Only initialized Loreloom workspaces (folders containing
   * `.loreloom/workspace.json`) receive metadata maintenance and recent-workspace recording; plain
   * folders open in lightweight Markdown mode without creating `.loreloom/`.
   * Serialized via `lifecycleQueue` so overlapping opens/closes never interleave or hang.
   */
  async openWorkspace(dirPath: string): Promise<WorkspaceStateResponse> {
    if (typeof dirPath !== "string" || dirPath.trim().length === 0) {
      throw new WorkspaceError("Workspace path is required.", 400)
    }

    return this.lifecycleQueue.enqueue(async () => {
      const resolvedRoot = path.resolve(expandHomeDir(dirPath))
      let stats: Stats | null = null
      try {
        stats = await fs.stat(resolvedRoot)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === "ENOENT") {
          throw new WorkspaceError(`Workspace directory does not exist: ${resolvedRoot}`, 404)
        }
        throw new WorkspaceError(`Unable to access workspace directory: ${resolvedRoot}`, 400)
      }

      if (!stats.isDirectory()) {
        throw new WorkspaceError(`Workspace path is not a directory: ${resolvedRoot}`, 400)
      }

      const realRoot = await fs.realpath(resolvedRoot)
      const previousWorkspace = this.currentWorkspace
      await this.emitLifecycleEvent({
        type: "workspace:will-switch",
        previousWorkspace,
        nextPath: resolvedRoot,
      })

      this.recentSelfWrites.clear()
      await this.stopWatcher()

      const initialized = await this.hasWorkspaceConfigFile(realRoot)
      this.root = resolvedRoot
      this.realRoot = realRoot

      const scan = await this.scanTreeWithStats(realRoot)
      const isLargeFolder =
        scan.dirCount > this.largeFolderMaxDirs || scan.scannedEntries > this.largeFolderMaxEntries || scan.truncated

      const openedWorkspace: WorkspaceInfo = {
        path: resolvedRoot,
        name: path.basename(resolvedRoot) || resolvedRoot,
        openedAt: new Date().toISOString(),
        initialized,
        ...(isLargeFolder ? { watcherPaused: true } : {}),
        ...(scan.truncated ? { treeTruncated: true } : {}),
      }
      this.currentWorkspace = openedWorkspace

      if (initialized) {
        await this.ensureWorkspaceMetadata()
      }
      await this.startWatcher(realRoot, resolvedRoot, { fileOnly: isLargeFolder })
      if (initialized) {
        await this.recordRecentWorkspace(openedWorkspace)
      }
      await this.emitLifecycleEvent({
        type: "workspace:opened",
        workspace: openedWorkspace,
        realRoot,
      })

      const recents = await this.listRecents()
      return {
        workspace: openedWorkspace,
        tree: scan.tree,
        recents,
      }
    })
  }

  /**
   * Initializes the currently open plain folder as a Loreloom workspace by writing
   * `.loreloom/workspace.json` and `.loreloom/.gitignore`, recording it in recents,
   * and notifying subscribers without disrupting open editor tabs.
   */
  async initializeWorkspace(): Promise<WorkspaceStateResponse> {
    return this.lifecycleQueue.enqueue(async () => {
      const { realRoot } = this.requireActiveRoot()
      if (!this.currentWorkspace) {
        throw new WorkspaceError("No workspace is currently open.", 400)
      }

      await this.ensureWorkspaceMetadata()
      const wasInitialized = this.currentWorkspace.initialized
      const initializedWorkspace: WorkspaceInfo = {
        ...this.currentWorkspace,
        initialized: true,
      }
      this.currentWorkspace = initializedWorkspace
      await this.recordRecentWorkspace(initializedWorkspace)

      if (!wasInitialized) {
        this.sseHub?.broadcast("workspace:initialized", {
          workspace: initializedWorkspace,
          timestamp: new Date().toISOString(),
        })
        await this.emitLifecycleEvent({
          type: "workspace:initialized",
          workspace: initializedWorkspace,
          realRoot,
        })
      }

      return this.getState()
    })
  }

  /**
   * Resolves a workspace-relative path while rejecting absolute paths, lexical `..` traversal,
   * hidden/runtime paths, and symlink escapes outside the canonical workspace root.
   */
  async resolveSafePath(relPath: string, options: SafePathOptions = {}): Promise<string> {
    const { root, realRoot } = this.requireActiveRoot()

    if (typeof relPath !== "string") {
      throw new WorkspaceError("Expected a workspace-relative path.", 400)
    }
    if (relPath.includes("\0")) {
      throw new WorkspaceError("Path contains an invalid null byte.", 400)
    }
    if (path.isAbsolute(relPath) || relPath.startsWith("/") || relPath.startsWith("\\") || /^[a-zA-Z]:/.test(relPath)) {
      throw new WorkspaceError("Absolute paths are not allowed; expected a workspace-relative path.", 400)
    }

    const normalizedInput = relPath.replaceAll("\\", "/")
    const target = path.resolve(root, normalizedInput)
    const lexicalRel = path.relative(root, target)

    if (lexicalRel === ".." || lexicalRel.startsWith(`..${path.sep}`) || path.isAbsolute(lexicalRel)) {
      throw new WorkspaceError("Path escapes the active workspace.", 400)
    }

    if (lexicalRel === "") {
      if (!options.allowRoot) {
        throw new WorkspaceError("Workspace root cannot be targeted directly by this operation.", 400)
      }
      return target
    }

    const segments = lexicalRel.split(path.sep)
    if (options.allowInternal) {
      if (segments[0] !== LORE_META_DIR) {
        throw new WorkspaceError("Internal workspace operations must remain inside .loreloom/.", 403)
      }
    } else if (segments.some(segment => isIgnoredSegment(segment))) {
      throw new WorkspaceError("Access to hidden or reserved workspace paths is not allowed.", 400)
    }

    const metaRoot = path.join(root, LORE_META_DIR)

    /*
     * Walk up to the nearest existing ancestor to prevent symlink escapes on both existing
     * targets and not-yet-created files nested under symlinked folders.
     */
    let ancestor = target
    while (true) {
      try {
        const canonicalAncestor = await fs.realpath(ancestor)
        this.assertInsideRealRoot(canonicalAncestor, realRoot)
        if (options.allowInternal && this.isAtOrWithinDir(ancestor, metaRoot)) {
          this.assertInsideRealMetaRoot(canonicalAncestor, realRoot)
        }
        break
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== "ENOENT") {
          throw error
        }

        // Catch dangling symlinks pointing outside the workspace before climbing past them.
        const linkStats = await fs.lstat(ancestor).catch(() => null)
        if (linkStats?.isSymbolicLink()) {
          const linkTarget = await fs.readlink(ancestor)
          const resolvedLink = path.resolve(path.dirname(ancestor), linkTarget)
          this.assertInsideRealRoot(resolvedLink, realRoot)
          throw new WorkspaceError("Symlink target does not exist.", 400)
        }

        const parent = path.dirname(ancestor)
        if (parent === ancestor) {
          throw new WorkspaceError("Path escapes the active workspace.", 400)
        }
        ancestor = parent
      }
    }

    return target
  }

  /** Atomically writes UTF-8 content via a same-directory temp file and rename. */
  async atomicWrite(relPath: string, content: string, options: SafePathOptions = {}): Promise<string> {
    const { realRoot } = this.requireActiveRoot()
    const target = await this.resolveSafePath(relPath, options)
    const parentDir = path.dirname(target)
    await fs.mkdir(parentDir, { recursive: true })

    // Re-verify parent directory containment after creation before writing temp files.
    const canonicalParent = await fs.realpath(parentDir)
    this.assertInsideRealRoot(canonicalParent, realRoot)
    if (options.allowInternal) {
      this.assertInsideRealMetaRoot(canonicalParent, realRoot)
    }

    await atomicWriteTextFile(target, content)
    return target
  }

  /** Recursively lists visible workspace folders and `.md` files with workspace-relative POSIX paths. */
  async listTree(): Promise<WorkspaceTreeNode[]> {
    if (!this.realRoot) {
      return []
    }
    const scan = await this.scanTreeWithStats(this.realRoot)
    return scan.tree
  }

  private async scanTreeWithStats(realRoot: string): Promise<{
    tree: WorkspaceTreeNode[]
    dirCount: number
    scannedEntries: number
    truncated: boolean
  }> {
    const visitedRealDirs = new Set<string>([realRoot])
    const counters = {
      nodes: 0,
      dirs: 0,
      scannedEntries: 0,
      truncated: false,
    }
    const tree = await this.walkDirectory({
      dirPath: realRoot,
      parentPosix: null,
      realRoot,
      visitedRealDirs,
      depth: 0,
      counters,
    })
    return {
      tree,
      dirCount: counters.dirs,
      scannedEntries: counters.scannedEntries,
      truncated: counters.truncated,
    }
  }

  /**
   * Performs literal full-text search across all visible `.md` files in the active workspace,
   * ignoring hidden/reserved directories and capping total matches safely.
   */
  async searchWorkspace(query: string, options: WorkspaceSearchOptions = {}): Promise<WorkspaceSearchResponse> {
    this.requireActiveRoot()

    if (typeof query !== "string") {
      throw new WorkspaceError("Search query must be a string.", 400)
    }

    const caseSensitive = Boolean(options.caseSensitive)
    const rawMax = options.maxResults
    const maxResults =
      typeof rawMax === "number" && Number.isFinite(rawMax)
        ? Math.max(1, Math.min(MAX_SEARCH_RESULTS_LIMIT, Math.floor(rawMax)))
        : DEFAULT_SEARCH_MAX_RESULTS

    if (query.trim().length === 0) {
      return {
        query,
        caseSensitive,
        files: [],
        totalMatches: 0,
        truncated: false,
      }
    }

    const tree = await this.listTree()
    const markdownFiles: Array<{ path: string; name: string }> = []
    const collectFiles = (nodes: WorkspaceTreeNode[]): void => {
      for (const node of nodes) {
        if (node.kind === "file" && isMarkdownFile(node.path)) {
          markdownFiles.push({ path: node.path, name: node.name })
        } else if (node.children) {
          collectFiles(node.children)
        }
      }
    }
    collectFiles(tree)

    // Literal substring search avoids regex injection on user input such as `.*+?(`.
    const needle = caseSensitive ? query : query.toLowerCase()
    const files: WorkspaceSearchFileResult[] = []
    let totalMatches = 0
    let truncated = false

    for (const fileEntry of markdownFiles) {
      let target = ""
      try {
        target = await this.resolveSafePath(fileEntry.path)
      } catch {
        continue
      }

      let content = ""
      try {
        const fileStats = await fs.stat(target)
        if (!fileStats.isFile() || fileStats.size > this.maxFileBytes) {
          continue
        }
        content = await fs.readFile(target, "utf8")
      } catch {
        continue
      }

      const lines = content.split(/\r?\n/)
      const matches: WorkspaceSearchMatch[] = []

      for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
        const lineText = lines[lineIdx] ?? ""
        const haystack = caseSensitive ? lineText : lineText.toLowerCase()
        let searchFrom = 0

        while (searchFrom <= haystack.length - needle.length) {
          const matchIndex = haystack.indexOf(needle, searchFrom)
          if (matchIndex === -1) {
            break
          }

          if (totalMatches >= maxResults) {
            truncated = true
            break
          }

          matches.push({
            line: lineIdx + 1,
            column: matchIndex + 1,
            lineText,
            matchLength: query.length,
          })
          totalMatches += 1
          searchFrom = matchIndex + needle.length
        }

        if (truncated) {
          break
        }
      }

      if (matches.length > 0) {
        files.push({
          path: fileEntry.path,
          name: fileEntry.name,
          matches,
        })
      }

      if (truncated) {
        break
      }
    }

    return {
      query,
      caseSensitive,
      files,
      totalMatches,
      truncated,
    }
  }

  /** Reads a Markdown file and returns its UTF-8 content, mtimeMs, and SHA-256 hash. */
  async readFile(relPath: string): Promise<WorkspaceFileResponse> {
    this.assertMarkdownExtension(relPath)
    const target = await this.resolveSafePath(relPath)

    let stats: Stats | null = null
    try {
      stats = await fs.stat(target)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new WorkspaceError(`File not found: ${relPath}`, 404)
      }
      throw error
    }

    if (!stats.isFile()) {
      throw new WorkspaceError(`Path is not a file: ${relPath}`, 400)
    }

    if (stats.size > this.maxFileBytes) {
      throw new WorkspaceError(
        `File exceeds maximum supported size of ${Math.round(this.maxFileBytes / (1024 * 1024))} MB: ${relPath}`,
        413,
        "PAYLOAD_TOO_LARGE"
      )
    }

    let content = ""
    try {
      content = await fs.readFile(target, "utf8")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new WorkspaceError(`File not found: ${relPath}`, 404)
      }
      throw error
    }

    this.watchSingleFileIfPaused(target)

    return {
      path: this.toWorkspaceRelativePosix(target),
      content,
      mtimeMs: stats.mtimeMs,
      hash: hashContent(content),
    }
  }

  /**
   * Resolves a relative Markdown image path against the opened file's directory (or workspace root
   * for leading `/`), enforcing workspace containment, symlink safety, size limits, and an image MIME allowlist.
   */
  async resolveImageAsset(rawSrc: string, fromFilePath?: string): Promise<ResolvedImageAsset> {
    this.requireActiveRoot()

    const trimmed = typeof rawSrc === "string" ? rawSrc.trim() : ""
    if (!trimmed || trimmed.includes("\0") || trimmed.includes("\\") || trimmed.startsWith("//")) {
      throw new WorkspaceError("Invalid local image path.", 400)
    }
    if (URI_SCHEME_RE.test(trimmed)) {
      throw new WorkspaceError("Remote or scheme-prefixed image URLs are not served by the workspace asset route.", 400)
    }

    // Strip query strings and fragments before resolving against the local filesystem.
    const cleanPath = trimmed.split(/[?#]/, 1)[0] ?? ""
    if (!cleanPath) {
      throw new WorkspaceError("Invalid local image path.", 400)
    }

    let decodedPath = cleanPath
    try {
      decodedPath = decodeURIComponent(cleanPath)
    } catch {
      decodedPath = cleanPath
    }

    let candidateRelPosix = ""
    if (decodedPath.startsWith("/")) {
      candidateRelPosix = path.posix.normalize(decodedPath.slice(1))
    } else {
      let baseDirPosix = ""
      if (fromFilePath && fromFilePath.trim().length > 0) {
        const safeFrom = await this.normalizeRelativePath(fromFilePath)
        const dir = path.posix.dirname(safeFrom)
        baseDirPosix = dir === "." ? "" : dir
      }
      candidateRelPosix = path.posix.normalize(baseDirPosix ? `${baseDirPosix}/${decodedPath}` : decodedPath)
    }

    if (
      !candidateRelPosix ||
      candidateRelPosix === "." ||
      candidateRelPosix === ".." ||
      candidateRelPosix.startsWith("../") ||
      candidateRelPosix.startsWith("/")
    ) {
      throw new WorkspaceError("Image path escapes the active workspace.", 400)
    }

    const ext = path.extname(candidateRelPosix).toLowerCase()
    const contentType = IMAGE_MIME_TYPES[ext]
    if (!contentType) {
      throw new WorkspaceError("Unsupported local image type.", 415)
    }

    const absolutePath = await this.resolveSafePath(candidateRelPosix)
    let stats: Stats | null = null
    try {
      stats = await fs.stat(absolutePath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new WorkspaceError(`Image not found: ${candidateRelPosix}`, 404)
      }
      throw error
    }

    if (!stats.isFile()) {
      throw new WorkspaceError(`Image path is not a file: ${candidateRelPosix}`, 400)
    }
    if (stats.size > DEFAULT_MAX_IMAGE_ASSET_BYTES) {
      throw new WorkspaceError("Image exceeds maximum supported size of 20 MB.", 413, "PAYLOAD_TOO_LARGE")
    }

    return {
      absolutePath,
      contentType,
      isSvg: ext === ".svg",
      size: stats.size,
      mtimeMs: stats.mtimeMs,
    }
  }

  /** Resolves a safe workspace-relative path and returns its normalized POSIX form. */
  async normalizeRelativePath(relPath: string): Promise<string> {
    const target = await this.resolveSafePath(relPath)
    return this.toWorkspaceRelativePosix(target)
  }

  /** Inspects a safe workspace-relative path to determine whether it is a folder, Markdown file, or missing. */
  async statEntry(relPath: string): Promise<WorkspaceEntryStat> {
    const target = await this.resolveSafePath(relPath)
    const posixPath = this.toWorkspaceRelativePosix(target)

    let stats: Stats | null = null
    try {
      stats = await fs.stat(target)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { kind: "missing", posixPath }
      }
      throw error
    }

    if (stats.isDirectory()) {
      return { kind: "folder", posixPath }
    }
    if (stats.isFile()) {
      if (!isMarkdownFile(posixPath)) {
        throw new WorkspaceError(`Only Markdown (.md) files or folders can be referenced: ${posixPath}`, 400)
      }
      return { kind: "file", posixPath }
    }
    return { kind: "missing", posixPath }
  }

  /** Recursively collects visible workspace-relative `.md` POSIX paths under a folder safely. */
  async listMarkdownFilesUnder(relFolderPath: string): Promise<string[]> {
    const { realRoot } = this.requireActiveRoot()
    const target = await this.resolveSafePath(relFolderPath)
    const canonicalDir = await fs.realpath(target)
    this.assertInsideRealRoot(canonicalDir, realRoot)

    const stats = await fs.stat(canonicalDir)
    if (!stats.isDirectory()) {
      throw new WorkspaceError(`Path is not a folder: ${relFolderPath}`, 400)
    }

    const folderPosix = this.toWorkspaceRelativePosix(target)
    const visitedRealDirs = new Set<string>([realRoot, canonicalDir])
    const nodes = await this.walkDirectory({
      dirPath: canonicalDir,
      parentPosix: folderPosix,
      realRoot,
      visitedRealDirs,
      depth: 0,
      counters: { nodes: 0, dirs: 0, scannedEntries: 0, truncated: false },
    })

    const collected: string[] = []
    const flatten = (entries: WorkspaceTreeNode[]): void => {
      for (const entry of entries) {
        if (entry.kind === "file" && isMarkdownFile(entry.path)) {
          collected.push(entry.path)
        } else if (entry.children) {
          flatten(entry.children)
        }
      }
    }
    flatten(nodes)
    return collected
  }

  /** Reads `.loreloom/workspace.json`, returning a fresh default object if not yet initialized. */
  async readWorkspaceConfig(): Promise<WorkspaceConfigFile> {
    const raw = await this.readInternalFile(WORKSPACE_CONFIG_REL)
    if (raw === null) {
      const now = new Date().toISOString()
      return {
        version: 1,
        createdAt: now,
        updatedAt: now,
        articles: {},
      }
    }

    try {
      const parsed = JSON.parse(raw) as Partial<WorkspaceConfigFile>
      const now = new Date().toISOString()
      const articles: Record<string, string> = {}
      if (parsed.articles && typeof parsed.articles === "object" && !Array.isArray(parsed.articles)) {
        for (const [articlePath, articleId] of Object.entries(parsed.articles)) {
          // Drop malformed or traversal article IDs so untrusted workspace.json cannot escape .loreloom/.
          if (isValidArticleId(articleId)) {
            articles[articlePath] = articleId
          }
        }
      }
      return {
        version: 1,
        createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : now,
        updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : now,
        articles,
      }
    } catch {
      throw new WorkspaceError("Workspace metadata file (.loreloom/workspace.json) is corrupted.", 500)
    }
  }

  /** Atomically persists `.loreloom/workspace.json` inside an initialized workspace. */
  async writeWorkspaceConfig(config: WorkspaceConfigFile): Promise<void> {
    this.requireInitialized("Workspace metadata")
    for (const articleId of Object.values(config.articles)) {
      assertValidArticleId(articleId)
    }
    await this.atomicWrite(WORKSPACE_CONFIG_REL, `${JSON.stringify(config, null, 2)}\n`, {
      allowInternal: true,
    })
  }

  /** Reads a UTF-8 file under `.loreloom/`, returning null when the file does not exist. */
  async readInternalFile(relPath: string): Promise<string | null> {
    const target = await this.resolveSafePath(relPath, { allowInternal: true })
    try {
      return await fs.readFile(target, "utf8")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return null
      }
      throw error
    }
  }

  /** Removes a file under `.loreloom/` if it exists. */
  async deleteInternalFile(relPath: string): Promise<void> {
    const target = await this.resolveSafePath(relPath, { allowInternal: true })
    await fs.rm(target, { force: true })
  }

  /** Lists entry names inside a directory under `.loreloom/`, returning an empty list if absent. */
  async listInternalDir(relPath: string): Promise<string[]> {
    const target = await this.resolveSafePath(relPath, { allowInternal: true })
    try {
      return await fs.readdir(target)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return []
      }
      throw error
    }
  }

  /** Atomically writes a Markdown file inside the active workspace, serialized per path with optimistic hash checking. */
  async writeFile(relPath: string, content: string, options: WriteFileOptions = {}): Promise<WorkspaceFileResponse> {
    if (typeof content !== "string") {
      throw new WorkspaceError("File content must be a string.", 400)
    }
    this.assertMarkdownExtension(relPath)

    const initialTarget = await this.resolveSafePath(relPath)
    const initialPosix = this.toWorkspaceRelativePosix(initialTarget)
    const workspacePath = this.currentWorkspace?.path ?? this.root ?? ""

    const { writtenFile, previousContent } = await this.pathLock.enqueue(this.pathLockKey(initialPosix), async () => {
      let prev: string | null = null
      if (options.expectedHash !== undefined) {
        const target = await this.resolveSafePath(relPath)
        let currentContent = ""
        let currentStats: Stats | null = null
        try {
          currentStats = await fs.stat(target)
          if (!currentStats.isFile()) {
            throw new WorkspaceError(`Path is not a file: ${relPath}`, 400)
          }
          currentContent = await fs.readFile(target, "utf8")
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            throw new WorkspaceError(`File not found on disk: ${relPath}`, 404)
          }
          throw error
        }

        const currentHash = hashContent(currentContent)
        if (currentHash !== options.expectedHash) {
          throw new FileConflictError("File was modified externally since it was last loaded.", {
            path: this.toWorkspaceRelativePosix(target),
            content: currentContent,
            mtimeMs: currentStats.mtimeMs,
            hash: currentHash,
          })
        }
        prev = currentContent
      } else if (this.lifecycleListeners.size > 0 && !options.managed) {
        const target = await this.resolveSafePath(relPath)
        prev = await fs.readFile(target, "utf8").catch(() => null)
      }

      const nextHash = hashContent(content)
      // Record self-write suppression token before disk rename so fast watcher echoes are matched immediately.
      this.recordSelfWrite(initialPosix, nextHash)

      const target = await this.atomicWrite(relPath, content)
      this.watchSingleFileIfPaused(target)
      const stats = await fs.stat(target)
      const posixPath = this.toWorkspaceRelativePosix(target)
      if (posixPath !== initialPosix) {
        this.recordSelfWrite(posixPath, nextHash)
      }

      const file: WorkspaceFileResponse = {
        path: posixPath,
        content,
        mtimeMs: stats.mtimeMs,
        hash: nextHash,
      }
      return { writtenFile: file, previousContent: prev }
    })

    await this.emitLifecycleEvent({
      type: "file:written",
      path: writtenFile.path,
      previousContent,
      file: writtenFile,
      workspacePath,
      managed: Boolean(options.managed),
    })

    return writtenFile
  }

  /** Creates a new Markdown file without overwriting an existing entry, serialized per path. */
  async createFile(relPath: string, content = ""): Promise<WorkspaceFileResponse> {
    if (typeof content !== "string") {
      throw new WorkspaceError("File content must be a string.", 400)
    }
    this.assertMarkdownExtension(relPath)
    const target = await this.resolveSafePath(relPath)
    const posixPath = this.toWorkspaceRelativePosix(target)

    return this.pathLock.enqueue(this.pathLockKey(posixPath), async () => {
      const resolvedTarget = await this.resolveSafePath(relPath)
      const existing = await fs.lstat(resolvedTarget).catch(() => null)
      if (existing) {
        throw new WorkspaceError(`Entry already exists: ${relPath}`, 409)
      }

      const hash = hashContent(content)
      this.recordSelfWrite(posixPath, hash)
      await this.atomicWrite(relPath, content)
      this.watchSingleFileIfPaused(resolvedTarget)
      const stats = await fs.stat(resolvedTarget)

      return {
        path: this.toWorkspaceRelativePosix(resolvedTarget),
        content,
        mtimeMs: stats.mtimeMs,
        hash,
      }
    })
  }

  /** Creates a new folder (and any missing parents) inside the active workspace, serialized per path. */
  async createFolder(relPath: string): Promise<CreateFolderResponse> {
    const target = await this.resolveSafePath(relPath)
    const posixPath = this.toWorkspaceRelativePosix(target)

    return this.pathLock.enqueue(this.pathLockKey(posixPath), async () => {
      const resolvedTarget = await this.resolveSafePath(relPath)
      const existing = await fs.lstat(resolvedTarget).catch(() => null)
      if (existing) {
        throw new WorkspaceError(`Folder or file already exists: ${relPath}`, 409)
      }

      await fs.mkdir(resolvedTarget, { recursive: true })
      return { path: this.toWorkspaceRelativePosix(resolvedTarget) }
    })
  }

  /** Renames or moves a Markdown file or folder inside the active workspace (including safe case-only renames). */
  async moveEntry(fromRelPath: string, toRelPath: string): Promise<MoveEntryResponse> {
    const initialFrom = await this.resolveSafePath(fromRelPath)
    const initialTo = await this.resolveSafePath(toRelPath)
    const initialFromPosix = this.toWorkspaceRelativePosix(initialFrom)
    const initialToPosix = this.toWorkspaceRelativePosix(initialTo)
    const workspacePath = this.currentWorkspace?.path ?? this.root ?? ""

    const executeMove = async (): Promise<{ from: string; to: string; isDirectory: boolean; moved: boolean }> => {
      const fromTarget = await this.resolveSafePath(fromRelPath)
      const toTarget = await this.resolveSafePath(toRelPath)

      const sourceStats = await fs.lstat(fromTarget).catch(() => null)
      if (!sourceStats) {
        throw new WorkspaceError(`Source entry not found: ${fromRelPath}`, 404)
      }

      if (sourceStats.isFile()) {
        if (isImageFilePath(fromRelPath)) {
          this.assertImageExtension(toRelPath)
        } else {
          this.assertMarkdownExtension(toRelPath)
        }
      }

      const fromPosix = this.toWorkspaceRelativePosix(fromTarget)
      const toPosix = this.toWorkspaceRelativePosix(toTarget)
      if (fromPosix === toPosix) {
        return { from: fromPosix, to: toPosix, isDirectory: sourceStats.isDirectory(), moved: false }
      }

      if (sourceStats.isDirectory() && toTarget.startsWith(`${fromTarget}${path.sep}`)) {
        throw new WorkspaceError("Cannot move a folder into itself or one of its subdirectories.", 400)
      }

      const existingDestination = await fs.lstat(toTarget).catch(() => null)
      const isSameInode =
        existingDestination !== null &&
        sourceStats.ino === existingDestination.ino &&
        sourceStats.dev === existingDestination.dev
      const isCaseOnlyRename = fromPosix.toLowerCase() === toPosix.toLowerCase()

      if (existingDestination && !isSameInode) {
        throw new WorkspaceError(`Destination already exists: ${toPosix}`, 409)
      }

      const isDirectory = sourceStats.isDirectory()
      await fs.mkdir(path.dirname(toTarget), { recursive: true })

      if (existingDestination && isSameInode && isCaseOnlyRename) {
        // Two-step rename via a hidden `.tmp` sibling guarantees case-only renames succeed on APFS/NTFS.
        const tempTarget = path.join(
          path.dirname(toTarget),
          `.loreloom-rename-${Date.now()}-${crypto.randomBytes(6).toString("hex")}.tmp`
        )
        await fs.rename(fromTarget, tempTarget)
        try {
          await fs.rename(tempTarget, toTarget)
        } catch (error) {
          await fs.rename(tempTarget, fromTarget).catch(() => undefined)
          throw error
        }
      } else {
        await fs.rename(fromTarget, toTarget)
      }

      return { from: fromPosix, to: toPosix, isDirectory, moved: true }
    }

    const result = await this.withDualPathLock(initialFromPosix, initialToPosix, executeMove)

    if (result.moved) {
      await this.emitLifecycleEvent({
        type: "entry:moved",
        from: result.from,
        to: result.to,
        isDirectory: result.isDirectory,
        workspacePath,
      })
    }

    return { from: result.from, to: result.to }
  }

  /** Permanently deletes a file or folder inside the active workspace (never deleting the workspace root). */
  async deleteEntry(relPath: string): Promise<DeleteEntryResponse> {
    const initialTarget = await this.resolveSafePath(relPath)
    const initialPosix = this.toWorkspaceRelativePosix(initialTarget)
    const workspacePath = this.currentWorkspace?.path ?? this.root ?? ""

    const deleted = await this.pathLock.enqueue(this.pathLockKey(initialPosix), async () => {
      const sourceTarget = await this.resolveSafePath(relPath)
      const sourceStats = await fs.lstat(sourceTarget).catch(() => null)
      if (!sourceStats) {
        throw new WorkspaceError(`Entry not found: ${relPath}`, 404)
      }

      const isDirectory = sourceStats.isDirectory()
      const sourcePosix = this.toWorkspaceRelativePosix(sourceTarget)

      await fs.rm(sourceTarget, { recursive: isDirectory })

      return {
        path: sourcePosix,
        isDirectory,
      }
    })

    await this.emitLifecycleEvent({
      type: "entry:deleted",
      path: deleted.path,
      isDirectory: deleted.isDirectory,
      workspacePath,
    })

    return {
      path: deleted.path,
    }
  }

  /** Reads the persisted list of recently opened workspaces. */
  async listRecents(): Promise<RecentWorkspace[]> {
    try {
      const raw = await fs.readFile(this.recentsPath, "utf8")
      const parsed = JSON.parse(raw) as unknown
      if (!Array.isArray(parsed)) {
        return []
      }
      return parsed.filter(
        (item): item is RecentWorkspace =>
          typeof item === "object" &&
          item !== null &&
          typeof (item as RecentWorkspace).path === "string" &&
          typeof (item as RecentWorkspace).name === "string" &&
          typeof (item as RecentWorkspace).lastOpenedAt === "string"
      )
    } catch {
      return []
    }
  }

  /** Stops filesystem watching and clears pending debounce timers for clean shutdown. */
  async close(): Promise<void> {
    await this.lifecycleQueue.enqueue(async () => {
      const previousWorkspace = this.currentWorkspace
      await this.stopWatcher()
      this.recentSelfWrites.clear()
      this.root = null
      this.realRoot = null
      this.currentWorkspace = null
      await this.emitLifecycleEvent({
        type: "workspace:closed",
        previousWorkspace,
      })
    })
  }

  private pathLockKey(posixPath: string): string {
    return `${this.realRoot ?? ""}::${posixPath.toLowerCase()}`
  }

  private async withDualPathLock<T>(pathA: string, pathB: string, task: () => Promise<T>): Promise<T> {
    const keyA = this.pathLockKey(pathA)
    const keyB = this.pathLockKey(pathB)
    if (keyA === keyB) {
      return this.pathLock.enqueue(keyA, task)
    }
    // Acquire keys in strict lexicographical order so opposing concurrent moves never deadlock.
    const [first, second] = keyA < keyB ? [keyA, keyB] : [keyB, keyA]
    return this.pathLock.enqueue(first, () => this.pathLock.enqueue(second, task))
  }

  private async emitLifecycleEvent(event: WorkspaceLifecycleEvent): Promise<void> {
    // Isolate post-mutation listener failures so already-committed disk operations never abort.
    for (const listener of this.lifecycleListeners) {
      try {
        await listener(event)
      } catch (error) {
        console.warn(`Workspace lifecycle listener failed on ${event.type}:`, error)
      }
    }
  }

  private requireActiveRoot(): { root: string; realRoot: string } {
    if (!this.root || !this.realRoot) {
      throw new WorkspaceError("No workspace is currently open.", 400)
    }
    return { root: this.root, realRoot: this.realRoot }
  }

  private assertMarkdownExtension(relPath: string): void {
    if (typeof relPath !== "string" || !isMarkdownFile(relPath.trim())) {
      throw new WorkspaceError("Only Markdown (.md) files are supported in the workspace editor.", 400)
    }
  }

  private assertImageExtension(relPath: string): void {
    if (typeof relPath !== "string" || !isImageFilePath(relPath.trim())) {
      throw new WorkspaceError("Destination must keep a supported image extension.", 400)
    }
  }

  private assertInsideRealRoot(candidateRealPath: string, realRoot: string): void {
    const rel = path.relative(realRoot, candidateRealPath)
    if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new WorkspaceError("Symlink points outside the active workspace.", 403)
    }
  }

  private assertInsideRealMetaRoot(candidateRealPath: string, realRoot: string): void {
    const realMetaRoot = path.join(realRoot, LORE_META_DIR)
    const rel = path.relative(realMetaRoot, candidateRealPath)
    if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new WorkspaceError("Internal workspace path escapes .loreloom/.", 403)
    }
  }

  private isAtOrWithinDir(candidatePath: string, dirPath: string): boolean {
    const rel = path.relative(dirPath, candidatePath)
    return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
  }

  private toWorkspaceRelativePosix(absoluteTarget: string): string {
    const { root } = this.requireActiveRoot()
    return toPosixPath(path.relative(root, absoluteTarget))
  }

  private async hasWorkspaceConfigFile(dirPath: string): Promise<boolean> {
    return fs
      .stat(path.join(dirPath, WORKSPACE_CONFIG_REL))
      .then(metaStats => metaStats.isFile())
      .catch(() => false)
  }

  private async ensureWorkspaceMetadata(): Promise<void> {
    const configPath = await this.resolveSafePath(WORKSPACE_CONFIG_REL, { allowInternal: true })
    const configExists = await fs
      .access(configPath)
      .then(() => true)
      .catch(() => false)

    if (!configExists) {
      const now = new Date().toISOString()
      const initialConfig: WorkspaceConfigFile = {
        version: 1,
        createdAt: now,
        updatedAt: now,
        articles: {},
      }
      await this.atomicWrite(WORKSPACE_CONFIG_REL, `${JSON.stringify(initialConfig, null, 2)}\n`, {
        allowInternal: true,
      })
    }

    // Write .loreloom/.gitignore so user Git repos ignore studio metadata without editing root .gitignore.
    const gitignorePath = await this.resolveSafePath(LORE_GITIGNORE_REL, { allowInternal: true })
    const gitignoreExists = await fs
      .access(gitignorePath)
      .then(() => true)
      .catch(() => false)

    if (!gitignoreExists) {
      await this.atomicWrite(LORE_GITIGNORE_REL, LORE_GITIGNORE_CONTENT, {
        allowInternal: true,
      })
    }
  }

  private async walkDirectory(context: {
    dirPath: string
    parentPosix: string | null
    realRoot: string
    visitedRealDirs: Set<string>
    depth: number
    counters: { nodes: number; dirs: number; scannedEntries: number; truncated: boolean }
  }): Promise<WorkspaceTreeNode[]> {
    const { dirPath, parentPosix, realRoot, visitedRealDirs, depth, counters } = context
    if (depth >= this.maxTreeDepth) {
      counters.truncated = true
      return []
    }
    if (counters.nodes >= this.maxTreeNodes || counters.scannedEntries >= DEFAULT_MAX_SCANNED_ENTRIES) {
      counters.truncated = true
      return []
    }
    let entries: Dirent[] = []
    try {
      entries = await fs.readdir(dirPath, { withFileTypes: true })
    } catch {
      return []
    }
    const nodes: WorkspaceTreeNode[] = []

    for (const entry of entries) {
      if (counters.nodes >= this.maxTreeNodes || counters.scannedEntries >= DEFAULT_MAX_SCANNED_ENTRIES) {
        counters.truncated = true
        break
      }
      if (isIgnoredSegment(entry.name)) {
        continue
      }
      counters.scannedEntries += 1

      const fullPath = path.join(dirPath, entry.name)
      const relPosix = parentPosix ? `${parentPosix}/${entry.name}` : entry.name

      if (entry.isSymbolicLink()) {
        // Resolve symlinks carefully so external escapes and directory cycles never leak into the tree.
        const canonical = await fs.realpath(fullPath).catch(() => null)
        if (!canonical) {
          continue
        }
        const relCanonical = path.relative(realRoot, canonical)
        if (relCanonical === ".." || relCanonical.startsWith(`..${path.sep}`) || path.isAbsolute(relCanonical)) {
          continue
        }
        const targetStats = await fs.stat(canonical).catch(() => null)
        if (!targetStats) {
          continue
        }
        if (targetStats.isDirectory()) {
          if (visitedRealDirs.has(canonical)) {
            continue
          }
          visitedRealDirs.add(canonical)
          counters.nodes += 1
          counters.dirs += 1
          const children = await this.walkDirectory({
            dirPath: canonical,
            parentPosix: relPosix,
            realRoot,
            visitedRealDirs,
            depth: depth + 1,
            counters,
          })
          nodes.push({
            path: relPosix,
            name: entry.name,
            kind: "folder",
            parentPath: parentPosix,
            children,
          })
        } else if (targetStats.isFile() && isSupportedTreeFile(entry.name)) {
          counters.nodes += 1
          nodes.push({
            path: relPosix,
            name: entry.name,
            kind: "file",
            parentPath: parentPosix,
          })
        }
        continue
      }

      if (entry.isDirectory()) {
        const canonicalDir = await fs.realpath(fullPath).catch(() => fullPath)
        if (visitedRealDirs.has(canonicalDir)) {
          continue
        }
        visitedRealDirs.add(canonicalDir)
        counters.nodes += 1
        counters.dirs += 1
        const children = await this.walkDirectory({
          dirPath: fullPath,
          parentPosix: relPosix,
          realRoot,
          visitedRealDirs,
          depth: depth + 1,
          counters,
        })
        nodes.push({
          path: relPosix,
          name: entry.name,
          kind: "folder",
          parentPath: parentPosix,
          children,
        })
      } else if (entry.isFile() && isSupportedTreeFile(entry.name)) {
        counters.nodes += 1
        nodes.push({
          path: relPosix,
          name: entry.name,
          kind: "file",
          parentPath: parentPosix,
        })
      }
    }

    nodes.sort(compareTreeNodes)
    return nodes
  }

  private watchSingleFileIfPaused(absoluteTarget: string): void {
    if (!this.watcherFileOnly || !this.watcher) {
      return
    }
    if (this.watchedSingleFiles.has(absoluteTarget)) {
      return
    }
    this.watchedSingleFiles.add(absoluteTarget)
    this.watcher.add(absoluteTarget)
  }

  private async startWatcher(
    realRoot: string,
    workspacePath: string,
    options: { fileOnly?: boolean } = {}
  ): Promise<void> {
    const fileOnly = Boolean(options.fileOnly)
    this.watcherFileOnly = fileOnly
    this.watchedSingleFiles.clear()

    /*
     * Evaluate ignore rules strictly against workspace-relative segments so workspaces living
     * inside dot-prefixed parent folders (e.g. `.local/worktrees/...`) are watched normally.
     * In large folders, start with an empty watch list and attach only opened files on demand.
     */
    const watcher = watch(fileOnly ? [] : realRoot, {
      ignoreInitial: true,
      followSymlinks: false,
      awaitWriteFinish:
        this.watchAwaitWriteFinishMs > 0
          ? {
              stabilityThreshold: this.watchAwaitWriteFinishMs,
              pollInterval: Math.min(40, this.watchAwaitWriteFinishMs),
            }
          : false,
      ignored: (candidatePath, stats) => {
        const rel = path.relative(realRoot, candidatePath)
        if (rel === "") {
          return false
        }
        if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
          return true
        }
        const segments = rel.split(path.sep)
        if (segments.some(segment => isIgnoredSegment(segment))) {
          return true
        }
        if (candidatePath.endsWith(".tmp")) {
          return true
        }
        if (stats?.isFile() && !isSupportedTreeFile(candidatePath)) {
          return true
        }
        return false
      },
    })

    watcher.on("all", (eventName, changedPath) => {
      if (
        eventName !== "add" &&
        eventName !== "change" &&
        eventName !== "unlink" &&
        eventName !== "addDir" &&
        eventName !== "unlinkDir"
      ) {
        return
      }

      const rel = path.relative(realRoot, changedPath)
      if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
        return
      }
      const segments = rel.split(path.sep)
      if (segments.some(segment => isIgnoredSegment(segment)) || changedPath.endsWith(".tmp")) {
        return
      }
      if (
        (eventName === "add" || eventName === "change" || eventName === "unlink") &&
        !isSupportedTreeFile(changedPath)
      ) {
        return
      }

      this.queueChangeNotification(workspacePath, realRoot, {
        type: eventName,
        path: toPosixPath(rel),
      })
    })

    watcher.on("error", error => {
      console.warn("Workspace watcher error:", error)
    })

    this.watcher = watcher

    if (fileOnly) {
      return
    }

    // Guard readiness against error, early stopWatcher(), or timeout so concurrent workspace opens never hang.
    await new Promise<void>(resolve => {
      let settled = false
      const finish = (): void => {
        if (settled) {
          return
        }
        settled = true
        clearTimeout(timeout)
        if (this.abortWatcherReady === finish) {
          this.abortWatcherReady = null
        }
        watcher.off("ready", finish)
        watcher.off("error", finish)
        resolve()
      }
      this.abortWatcherReady = finish
      const timeout = setTimeout(finish, WATCHER_READY_TIMEOUT_MS)
      timeout.unref()
      watcher.once("ready", finish)
      watcher.once("error", finish)
    })
  }

  private queueChangeNotification(workspacePath: string, realRoot: string, item: WorkspaceChangeItem): void {
    this.pendingChanges.set(item.path, item.type)

    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
    }

    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null
      void this.flushPendingChanges(workspacePath, realRoot)
    }, this.watchDebounceMs)
    this.debounceTimer.unref()
  }

  private async flushPendingChanges(workspacePath: string, realRoot: string): Promise<void> {
    if (this.pendingChanges.size === 0 || this.root !== workspacePath) {
      this.pendingChanges.clear()
      return
    }

    const rawEvents: WorkspaceChangeItem[] = [...this.pendingChanges.entries()].map(([changedPath, type]) => ({
      type,
      path: changedPath,
    }))
    this.pendingChanges.clear()

    const filteredEvents: WorkspaceChangeItem[] = []
    for (const item of rawEvents) {
      if ((item.type === "change" || item.type === "add") && (await this.isSuppressedSelfWrite(realRoot, item.path))) {
        continue
      }
      filteredEvents.push(item)
    }

    if (filteredEvents.length === 0 || this.root !== workspacePath) {
      return
    }

    const payload: SseWorkspaceChangedPayload = {
      workspacePath,
      events: filteredEvents,
      timestamp: new Date().toISOString(),
    }

    this.sseHub?.broadcast("workspace:changed", payload)
    await this.emitLifecycleEvent({ type: "files:changed", payload })
  }

  private async isSuppressedSelfWrite(realRoot: string, posixPath: string): Promise<boolean> {
    const entries = this.recentSelfWrites.get(posixPath)
    if (!entries || entries.length === 0) {
      return false
    }

    const now = Date.now()
    const active = entries.filter(entry => entry.expiresAt > now)
    if (active.length === 0) {
      this.recentSelfWrites.delete(posixPath)
      return false
    }
    this.recentSelfWrites.set(posixPath, active)

    const target = path.join(realRoot, ...posixPath.split("/"))
    try {
      const stats = await fs.stat(target)
      if (!stats.isFile() || stats.size > this.maxFileBytes) {
        return false
      }
      const content = await fs.readFile(target, "utf8")
      const diskHash = hashContent(content)
      return active.some(entry => entry.hash === diskHash)
    } catch {
      return false
    }
  }

  private async stopWatcher(): Promise<void> {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
    this.pendingChanges.clear()

    if (this.abortWatcherReady) {
      const abort = this.abortWatcherReady
      this.abortWatcherReady = null
      abort()
    }

    if (this.watcher) {
      const currentWatcher = this.watcher
      this.watcher = null
      await currentWatcher.close()
    }
    this.watcherFileOnly = false
    this.watchedSingleFiles.clear()
  }

  private async recordRecentWorkspace(workspace: WorkspaceInfo): Promise<void> {
    const existing = await this.listRecents()
    const nextEntry: RecentWorkspace = {
      path: workspace.path,
      name: workspace.name,
      lastOpenedAt: workspace.openedAt,
    }
    const merged = [nextEntry, ...existing.filter(item => item.path !== workspace.path)].slice(0, MAX_RECENT_WORKSPACES)

    try {
      await atomicWriteJsonFile(this.recentsPath, merged)
    } catch (error) {
      console.warn("Unable to persist recent workspaces list:", error)
    }
  }
}
