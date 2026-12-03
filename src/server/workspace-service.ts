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
  DirectoryBrowseResponse,
  MoveEntryResponse,
  SseWorkspaceChangedPayload,
  WorkspaceChangeEventType,
  WorkspaceChangeItem,
  WorkspaceFileResponse,
  WorkspaceSearchFileResult,
  WorkspaceSearchMatch,
  WorkspaceSearchResponse,
  WorkspaceStateResponse,
} from "../shared/api-contracts.js"
import type { RecentWorkspace, WorkspaceConfigFile, WorkspaceInfo, WorkspaceTreeNode } from "../shared/domain-types.js"
import { AppError as WorkspaceError, FileConflictError } from "./lib/app-error.js"
import { atomicWriteJsonFile, atomicWriteTextFile, resolveUserConfigPath } from "./lib/atomic-fs.js"
import type { SseHub } from "./sse-hub.js"

const IGNORED_DIRECTORY_NAMES = new Set([".loreloom", ".git", "node_modules"])
const MAX_RECENT_WORKSPACES = 10
const DEFAULT_SEARCH_MAX_RESULTS = 200
const MAX_SEARCH_RESULTS_LIMIT = 1000
const DEFAULT_WATCH_DEBOUNCE_MS = 120
const DEFAULT_AWAIT_WRITE_FINISH_MS = 100
const LORE_META_DIR = ".loreloom"
const WORKSPACE_CONFIG_REL = ".loreloom/workspace.json"
const LORE_GITIGNORE_REL = ".loreloom/.gitignore"
const LORE_GITIGNORE_CONTENT = "*\n"
const TRASH_DIR_REL = ".loreloom/.trash"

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

export { AppError as WorkspaceError, FileConflictError } from "./lib/app-error.js"

export interface WriteFileOptions {
  /** Expected SHA-256 hash of the file currently on disk before writing. */
  expectedHash?: string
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
}

export interface WorkspaceEntryDeleteEvent {
  path: string
  isDirectory: boolean
}

export interface WorkspaceFileWriteEvent {
  path: string
  previousContent: string | null
  file: WorkspaceFileResponse
}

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
  onWorkspaceChanged?: (payload: SseWorkspaceChangedPayload) => void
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
  return filePath.toLowerCase().endsWith(".md")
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
  private readonly onWorkspaceChanged?: (payload: SseWorkspaceChangedPayload) => void

  private root: string | null = null
  private realRoot: string | null = null
  private currentWorkspace: WorkspaceInfo | null = null
  private watcher: FSWatcher | null = null
  private debounceTimer: NodeJS.Timeout | null = null
  private readonly pendingChanges = new Map<string, WorkspaceChangeEventType>()
  private readonly entryMovedListeners = new Set<(event: WorkspaceEntryMoveEvent) => Promise<void> | void>()
  private readonly entryDeletedListeners = new Set<(event: WorkspaceEntryDeleteEvent) => Promise<void> | void>()
  private readonly fileWrittenListeners = new Set<(event: WorkspaceFileWriteEvent) => Promise<void> | void>()
  private readonly filesChangedListeners = new Set<(payload: SseWorkspaceChangedPayload) => Promise<void> | void>()

  constructor(options: WorkspaceServiceOptions = {}) {
    this.sseHub = options.sseHub ?? null
    this.recentsPath = options.recentsPath ?? resolveUserConfigPath("recents.json")
    this.watchDebounceMs = options.watchDebounceMs ?? DEFAULT_WATCH_DEBOUNCE_MS
    this.watchAwaitWriteFinishMs = options.watchAwaitWriteFinishMs ?? DEFAULT_AWAIT_WRITE_FINISH_MS
    this.onWorkspaceChanged = options.onWorkspaceChanged
  }

  /** Returns the currently active workspace info, or null if none is open. */
  getCurrentWorkspace(): WorkspaceInfo | null {
    return this.currentWorkspace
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
    for (const entry of entries) {
      if (isIgnoredSegment(entry.name)) {
        continue
      }
      const entryPath = path.join(resolvedTarget, entry.name)
      let isDir = entry.isDirectory()
      if (!isDir && entry.isSymbolicLink()) {
        const targetStats = await fs.stat(entryPath).catch(() => null)
        isDir = Boolean(targetStats?.isDirectory())
      }
      if (!isDir) {
        continue
      }

      const isWorkspace = await fs
        .stat(path.join(entryPath, LORE_META_DIR))
        .then(metaStats => metaStats.isDirectory())
        .catch(() => false)

      directories.push({
        name: entry.name,
        path: entryPath,
        isWorkspace,
      })
    }

    directories.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }))

    const parentCandidate = path.dirname(resolvedTarget)
    const parentPath = parentCandidate === resolvedTarget ? null : parentCandidate

    return {
      currentPath: resolvedTarget,
      parentPath,
      homePath,
      directories,
    }
  }

  /**
   * Opens or switches to a local workspace folder, initializes `.loreloom/workspace.json`
   * without touching existing Markdown files, starts filesystem watching, and records recents.
   */
  async openWorkspace(dirPath: string): Promise<WorkspaceStateResponse> {
    if (typeof dirPath !== "string" || dirPath.trim().length === 0) {
      throw new WorkspaceError("Workspace path is required.", 400)
    }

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
    await this.stopWatcher()

    this.root = resolvedRoot
    this.realRoot = realRoot
    this.currentWorkspace = {
      path: resolvedRoot,
      name: path.basename(resolvedRoot) || resolvedRoot,
      openedAt: new Date().toISOString(),
    }

    await this.ensureWorkspaceMetadata()
    await this.startWatcher(realRoot, resolvedRoot)
    await this.recordRecentWorkspace(this.currentWorkspace)

    return this.getState()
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
    const visitedRealDirs = new Set<string>([this.realRoot])
    return this.walkDirectory({
      dirPath: this.realRoot,
      parentPosix: null,
      realRoot: this.realRoot,
      visitedRealDirs,
    })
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
        if (node.kind === "file") {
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

    let content = ""
    let stats: Stats | null = null
    try {
      ;[content, stats] = await Promise.all([fs.readFile(target, "utf8"), fs.stat(target)])
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new WorkspaceError(`File not found: ${relPath}`, 404)
      }
      throw error
    }

    if (!stats.isFile()) {
      throw new WorkspaceError(`Path is not a file: ${relPath}`, 400)
    }

    return {
      path: this.toWorkspaceRelativePosix(target),
      content,
      mtimeMs: stats.mtimeMs,
      hash: hashContent(content),
    }
  }

  /** Registers a listener invoked after a file or folder is renamed/moved inside the workspace. */
  onEntryMoved(listener: (event: WorkspaceEntryMoveEvent) => Promise<void> | void): () => void {
    this.entryMovedListeners.add(listener)
    return () => {
      this.entryMovedListeners.delete(listener)
    }
  }

  /** Registers a listener invoked after a file or folder is moved to `.loreloom/.trash/`. */
  onEntryDeleted(listener: (event: WorkspaceEntryDeleteEvent) => Promise<void> | void): () => void {
    this.entryDeletedListeners.add(listener)
    return () => {
      this.entryDeletedListeners.delete(listener)
    }
  }

  /** Registers a listener invoked after a workspace Markdown file is saved via `writeFile`. */
  onFileWritten(listener: (event: WorkspaceFileWriteEvent) => Promise<void> | void): () => void {
    this.fileWrittenListeners.add(listener)
    return () => {
      this.fileWrittenListeners.delete(listener)
    }
  }

  /** Registers a listener invoked when debounced filesystem watcher changes flush. */
  onFilesChanged(listener: (payload: SseWorkspaceChangedPayload) => Promise<void> | void): () => void {
    this.filesChangedListeners.add(listener)
    return () => {
      this.filesChangedListeners.delete(listener)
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
    })

    const collected: string[] = []
    const flatten = (entries: WorkspaceTreeNode[]): void => {
      for (const entry of entries) {
        if (entry.kind === "file") {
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

  /** Atomically persists `.loreloom/workspace.json` inside the active workspace. */
  async writeWorkspaceConfig(config: WorkspaceConfigFile): Promise<void> {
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

  /** Atomically writes a Markdown file inside the active workspace, with optional optimistic hash checking. */
  async writeFile(relPath: string, content: string, options: WriteFileOptions = {}): Promise<WorkspaceFileResponse> {
    if (typeof content !== "string") {
      throw new WorkspaceError("File content must be a string.", 400)
    }
    this.assertMarkdownExtension(relPath)

    let previousContent: string | null = null
    if (options.expectedHash !== undefined) {
      const target = await this.resolveSafePath(relPath)
      let currentContent = ""
      let currentStats: Stats | null = null
      try {
        ;[currentContent, currentStats] = await Promise.all([fs.readFile(target, "utf8"), fs.stat(target)])
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          throw new WorkspaceError(`File not found on disk: ${relPath}`, 404)
        }
        throw error
      }

      if (!currentStats.isFile()) {
        throw new WorkspaceError(`Path is not a file: ${relPath}`, 400)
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
      previousContent = currentContent
    } else if (this.fileWrittenListeners.size > 0) {
      const target = await this.resolveSafePath(relPath)
      previousContent = await fs.readFile(target, "utf8").catch(() => null)
    }

    const target = await this.atomicWrite(relPath, content)
    const stats = await fs.stat(target)

    const writtenFile: WorkspaceFileResponse = {
      path: this.toWorkspaceRelativePosix(target),
      content,
      mtimeMs: stats.mtimeMs,
      hash: hashContent(content),
    }

    for (const listener of this.fileWrittenListeners) {
      await listener({
        path: writtenFile.path,
        previousContent,
        file: writtenFile,
      })
    }

    return writtenFile
  }

  /** Creates a new Markdown file without overwriting an existing entry. */
  async createFile(relPath: string, content = ""): Promise<WorkspaceFileResponse> {
    if (typeof content !== "string") {
      throw new WorkspaceError("File content must be a string.", 400)
    }
    this.assertMarkdownExtension(relPath)
    const target = await this.resolveSafePath(relPath)

    const existing = await fs.lstat(target).catch(() => null)
    if (existing) {
      throw new WorkspaceError(`Entry already exists: ${relPath}`, 409)
    }

    await this.atomicWrite(relPath, content)
    const stats = await fs.stat(target)

    return {
      path: this.toWorkspaceRelativePosix(target),
      content,
      mtimeMs: stats.mtimeMs,
      hash: hashContent(content),
    }
  }

  /** Creates a new folder (and any missing parents) inside the active workspace. */
  async createFolder(relPath: string): Promise<CreateFolderResponse> {
    const target = await this.resolveSafePath(relPath)
    const existing = await fs.lstat(target).catch(() => null)
    if (existing) {
      throw new WorkspaceError(`Folder or file already exists: ${relPath}`, 409)
    }

    await fs.mkdir(target, { recursive: true })
    return { path: this.toWorkspaceRelativePosix(target) }
  }

  /** Renames or moves a Markdown file or folder inside the active workspace. */
  async moveEntry(fromRelPath: string, toRelPath: string): Promise<MoveEntryResponse> {
    const fromTarget = await this.resolveSafePath(fromRelPath)
    const toTarget = await this.resolveSafePath(toRelPath)

    const sourceStats = await fs.lstat(fromTarget).catch(() => null)
    if (!sourceStats) {
      throw new WorkspaceError(`Source entry not found: ${fromRelPath}`, 404)
    }

    if (sourceStats.isFile()) {
      this.assertMarkdownExtension(toRelPath)
    }

    const fromPosix = this.toWorkspaceRelativePosix(fromTarget)
    const toPosix = this.toWorkspaceRelativePosix(toTarget)
    if (fromPosix === toPosix) {
      return { from: fromPosix, to: toPosix }
    }

    if (sourceStats.isDirectory() && toTarget.startsWith(`${fromTarget}${path.sep}`)) {
      throw new WorkspaceError("Cannot move a folder into itself or one of its subdirectories.", 400)
    }

    const existingDestination = await fs.lstat(toTarget).catch(() => null)
    if (existingDestination) {
      throw new WorkspaceError(`Destination already exists: ${toPosix}`, 409)
    }

    const isDirectory = sourceStats.isDirectory()
    await fs.mkdir(path.dirname(toTarget), { recursive: true })
    await fs.rename(fromTarget, toTarget)
    await this.remapArticleIndexOnMove(fromPosix, toPosix, isDirectory)

    for (const listener of this.entryMovedListeners) {
      await listener({ from: fromPosix, to: toPosix, isDirectory })
    }

    return { from: fromPosix, to: toPosix }
  }

  /** Safely moves a file or folder into `.loreloom/.trash/` (never deleting the workspace root). */
  async deleteEntry(relPath: string): Promise<DeleteEntryResponse> {
    const sourceTarget = await this.resolveSafePath(relPath)
    const sourceStats = await fs.lstat(sourceTarget).catch(() => null)
    if (!sourceStats) {
      throw new WorkspaceError(`Entry not found: ${relPath}`, 404)
    }

    const isDirectory = sourceStats.isDirectory()
    const sourcePosix = this.toWorkspaceRelativePosix(sourceTarget)
    const trashRel = `${TRASH_DIR_REL}/${Date.now()}-${crypto.randomUUID().slice(0, 8)}-${path.basename(sourceTarget)}`
    const trashTarget = await this.resolveSafePath(trashRel, { allowInternal: true })

    await fs.mkdir(path.dirname(trashTarget), { recursive: true })
    await fs.rename(sourceTarget, trashTarget)

    for (const listener of this.entryDeletedListeners) {
      await listener({ path: sourcePosix, isDirectory })
    }

    return {
      path: sourcePosix,
      trashedPath: toPosixPath(trashRel),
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
    await this.stopWatcher()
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

  private async remapArticleIndexOnMove(fromPosix: string, toPosix: string, isDirectory: boolean): Promise<void> {
    const configPath = await this.resolveSafePath(WORKSPACE_CONFIG_REL, { allowInternal: true })
    let config: WorkspaceConfigFile | null = null
    try {
      config = JSON.parse(await fs.readFile(configPath, "utf8")) as WorkspaceConfigFile
    } catch {
      return
    }

    if (!config || !config.articles || typeof config.articles !== "object") {
      return
    }

    let changed = false
    const updatedArticles: Record<string, string> = {}
    const folderPrefix = `${fromPosix}/`

    for (const [articlePath, articleId] of Object.entries(config.articles)) {
      if (!isValidArticleId(articleId)) {
        changed = true
        continue
      }
      if (articlePath === fromPosix) {
        updatedArticles[toPosix] = articleId
        changed = true
      } else if (isDirectory && articlePath.startsWith(folderPrefix)) {
        updatedArticles[`${toPosix}/${articlePath.slice(folderPrefix.length)}`] = articleId
        changed = true
      } else {
        updatedArticles[articlePath] = articleId
      }
    }

    if (!changed) {
      return
    }

    const nextConfig: WorkspaceConfigFile = {
      ...config,
      updatedAt: new Date().toISOString(),
      articles: updatedArticles,
    }
    await this.atomicWrite(WORKSPACE_CONFIG_REL, `${JSON.stringify(nextConfig, null, 2)}\n`, {
      allowInternal: true,
    })
  }

  private async walkDirectory(context: {
    dirPath: string
    parentPosix: string | null
    realRoot: string
    visitedRealDirs: Set<string>
  }): Promise<WorkspaceTreeNode[]> {
    const { dirPath, parentPosix, realRoot, visitedRealDirs } = context
    const entries = await fs.readdir(dirPath, { withFileTypes: true })
    const nodes: WorkspaceTreeNode[] = []

    for (const entry of entries) {
      if (isIgnoredSegment(entry.name)) {
        continue
      }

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
          const children = await this.walkDirectory({
            dirPath: canonical,
            parentPosix: relPosix,
            realRoot,
            visitedRealDirs,
          })
          nodes.push({
            path: relPosix,
            name: entry.name,
            kind: "folder",
            parentPath: parentPosix,
            children,
          })
        } else if (targetStats.isFile() && isMarkdownFile(entry.name)) {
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
        const children = await this.walkDirectory({
          dirPath: fullPath,
          parentPosix: relPosix,
          realRoot,
          visitedRealDirs,
        })
        nodes.push({
          path: relPosix,
          name: entry.name,
          kind: "folder",
          parentPath: parentPosix,
          children,
        })
      } else if (entry.isFile() && isMarkdownFile(entry.name)) {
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

  private async startWatcher(realRoot: string, workspacePath: string): Promise<void> {
    /*
     * Evaluate ignore rules strictly against workspace-relative segments so workspaces living
     * inside dot-prefixed parent folders (e.g. `.local/worktrees/...`) are watched normally.
     */
    const watcher = watch(realRoot, {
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
        if (stats?.isFile() && !isMarkdownFile(candidatePath)) {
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
      if ((eventName === "add" || eventName === "change" || eventName === "unlink") && !isMarkdownFile(changedPath)) {
        return
      }

      this.queueChangeNotification(workspacePath, {
        type: eventName,
        path: toPosixPath(rel),
      })
    })

    watcher.on("error", error => {
      console.warn("Workspace watcher error:", error)
    })

    this.watcher = watcher

    await new Promise<void>(resolve => {
      watcher.once("ready", () => resolve())
    })
  }

  private queueChangeNotification(workspacePath: string, item: WorkspaceChangeItem): void {
    this.pendingChanges.set(item.path, item.type)

    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
    }

    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null
      if (this.pendingChanges.size === 0 || this.root !== workspacePath) {
        this.pendingChanges.clear()
        return
      }

      const events: WorkspaceChangeItem[] = [...this.pendingChanges.entries()].map(([changedPath, type]) => ({
        type,
        path: changedPath,
      }))
      this.pendingChanges.clear()

      const payload: SseWorkspaceChangedPayload = {
        workspacePath,
        events,
        timestamp: new Date().toISOString(),
      }

      this.sseHub?.broadcast("workspace:changed", payload)
      this.onWorkspaceChanged?.(payload)
      for (const listener of this.filesChangedListeners) {
        void Promise.resolve(listener(payload)).catch(error => {
          console.warn("Workspace change listener failed:", error)
        })
      }
    }, this.watchDebounceMs)
    this.debounceTimer.unref()
  }

  private async stopWatcher(): Promise<void> {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
    this.pendingChanges.clear()

    if (this.watcher) {
      const currentWatcher = this.watcher
      this.watcher = null
      await currentWatcher.close()
    }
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
