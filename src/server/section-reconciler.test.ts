import { promises as fs } from "node:fs"
import http from "node:http"
import type { AddressInfo } from "node:net"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { ArticleSidecarResponse, FileConflictResponse, ReorderDraftResponse } from "../shared/api-contracts.js"
import type { BlueprintNode } from "../shared/domain-types.js"
import { ArticleStore } from "./article-store.js"
import { createApp } from "./index.js"
import { hashSectionBody, SectionReconciler } from "./section-reconciler.js"
import { SseHub } from "./sse-hub.js"
import { WorkspaceService } from "./workspace-service.js"

function makeSequentialIdGenerator(prefix = "sec_"): () => string {
  let count = 0
  return () => {
    count += 1
    return `${prefix}${count}`
  }
}

describe("SectionReconciler pure Markdown parsing, reconciliation, and reordering", () => {
  const reconciler = new SectionReconciler()

  it("parses H1 title, preamble, and H2/H3/H4 hierarchy with accurate line ranges and content hashes", () => {
    const markdown = [
      "# Shipping Local-First Software",
      "",
      "Opening preamble before any section heading.",
      "Second preamble line.",
      "",
      "## Why Local Files Win",
      "",
      "Plain Markdown outlives every proprietary app.",
      "",
      "### Ownership & Portability",
      "",
      "Users can open files in VS Code or Obsidian anytime.",
      "",
      "#### Syncing Without Lock-In",
      "",
      "Keep studio metadata inside .loreloom/.",
      "",
      "### Offline Resilience",
      "",
      "Zero cloud latency while drafting.",
      "",
      "## Conclusion",
      "",
      "Build on durable primitives.",
      "",
    ].join("\n")

    const parsed = reconciler.parseMarkdownSections(markdown)

    expect(parsed.title).toBe("Shipping Local-First Software")
    expect(parsed.titleLine).toBe(1)
    expect(parsed.preamble).toBe("Opening preamble before any section heading.\nSecond preamble line.")
    expect(parsed.sections).toHaveLength(5)

    const [whyWin, ownership, syncing, offline, conclusion] = parsed.sections
    expect(whyWin).toMatchObject({
      headingText: "Why Local Files Win",
      headingLevel: 2,
      headingPath: ["Why Local Files Win"],
      parentIndex: null,
      order: 0,
      startLine: 6,
      endLine: 8,
      body: "Plain Markdown outlives every proprietary app.",
      contentHash: hashSectionBody("Plain Markdown outlives every proprietary app."),
    })
    expect(ownership).toMatchObject({
      headingText: "Ownership & Portability",
      headingLevel: 3,
      headingPath: ["Why Local Files Win", "Ownership & Portability"],
      parentIndex: 0,
      order: 0,
      startLine: 10,
      endLine: 12,
    })
    expect(syncing).toMatchObject({
      headingText: "Syncing Without Lock-In",
      headingLevel: 4,
      headingPath: ["Why Local Files Win", "Ownership & Portability", "Syncing Without Lock-In"],
      parentIndex: 1,
      order: 0,
      startLine: 14,
      endLine: 16,
    })
    expect(offline).toMatchObject({
      headingText: "Offline Resilience",
      headingLevel: 3,
      headingPath: ["Why Local Files Win", "Offline Resilience"],
      parentIndex: 0,
      order: 1,
      startLine: 18,
      endLine: 20,
    })
    expect(conclusion).toMatchObject({
      headingText: "Conclusion",
      headingLevel: 2,
      headingPath: ["Conclusion"],
      parentIndex: null,
      order: 1,
      startLine: 22,
      endLine: 24,
    })
  })

  it("ignores # heading syntax inside backtick and tilde fenced code blocks", () => {
    const markdown = [
      "# Code Heavy Post",
      "",
      "## Setup Script",
      "",
      "Run this shell block:",
      "",
      "```bash",
      "# Shell comment must not become H1",
      "## Fake H2 inside backtick fence",
      "### Fake H3 inside backtick fence",
      "echo 'ok'",
      "```",
      "",
      "Inline ```not a fence``` followed by real prose.",
      "",
      "~~~markdown",
      "## Fake H2 inside tilde fence",
      "~~~",
      "",
      "## Real Next Section",
      "",
      "Actual second section.",
      "",
    ].join("\n")

    const parsed = reconciler.parseMarkdownSections(markdown)
    expect(parsed.title).toBe("Code Heavy Post")
    expect(parsed.sections.map(s => s.headingText)).toEqual(["Setup Script", "Real Next Section"])
    expect(parsed.sections[0]?.body).toContain("## Fake H2 inside backtick fence")
    expect(parsed.sections[0]?.body).toContain("## Fake H2 inside tilde fence")
  })

  it("matches Pass 1 exact path and unanchored exact title, and preserves status semantics", () => {
    const markdown = [
      "# Draft",
      "",
      "## Intro",
      "",
      "Opening paragraphs here.",
      "",
      "## Empty Section",
      "",
      "## Planned Section",
      "",
      "Fresh prose written manually.",
      "",
    ].join("\n")

    const existing: BlueprintNode[] = [
      {
        id: "n_intro",
        parentId: null,
        order: 0,
        title: "Intro",
        prompt: "Hook the reader quickly.",
        status: "stale",
        anchor: {
          headingText: "Intro",
          headingLevel: 2,
          headingPath: ["Intro"],
          contentHash: hashSectionBody("Opening paragraphs here."),
        },
      },
      {
        id: "n_empty",
        parentId: null,
        order: 1,
        title: "Empty Section",
        prompt: "Fill out later.",
        status: "empty",
        anchor: {
          headingText: "Empty Section",
          headingLevel: 2,
          headingPath: ["Empty Section"],
          contentHash: hashSectionBody(""),
        },
      },
      {
        id: "n_planned",
        parentId: null,
        order: 2,
        title: "Planned Section",
        prompt: "Explain the architecture.",
        status: "empty",
        anchor: null,
      },
      {
        id: "n_future",
        parentId: null,
        order: 3,
        title: "Future Section Not Written Yet",
        prompt: "Keep as empty planned node.",
        status: "empty",
        anchor: null,
      },
    ]

    const result = reconciler.reconcile(existing, markdown, { idGenerator: makeSequentialIdGenerator() })

    expect(result.nodes).toHaveLength(4)
    // Stale stays stale when body hash has not changed since prompt edit.
    expect(result.nodes[0]).toMatchObject({ id: "n_intro", status: "stale", prompt: "Hook the reader quickly." })
    // Empty body in .md remains `empty`.
    expect(result.nodes[1]).toMatchObject({ id: "n_empty", status: "empty" })
    // Unanchored planned node matched by exact title transitions to `synced` and gains an anchor.
    expect(result.nodes[2]).toMatchObject({
      id: "n_planned",
      status: "synced",
      prompt: "Explain the architecture.",
      anchor: { headingText: "Planned Section", headingLevel: 2, headingPath: ["Planned Section"] },
    })
    // Never-anchored planned node not yet in .md remains `empty` (NOT falsely marked `unlinked`).
    expect(result.nodes[3]).toMatchObject({
      id: "n_future",
      status: "empty",
      anchor: null,
      prompt: "Keep as empty planned node.",
    })
  })

  it("preserves node id and prompt when headings are renamed (Pass 2 hash + similarity and Pass 3 positional)", () => {
    const initialMd = [
      "# Architecture Guide",
      "",
      "## Problem Space",
      "",
      "Linear chat tools lose outline structure as drafts grow past 1,500 words.",
      "",
      "## Core Engine",
      "",
      "The section reconciler parses headings cleanly and tracks normalized content hashes.",
      "It matches renamed headings without breaking prompts or manual edits.",
      "",
      "## Wrap Up",
      "",
      "Short closing note.",
      "",
    ].join("\n")

    const initial = reconciler.reconcile([], initialMd, { idGenerator: makeSequentialIdGenerator() })
    const seededNodes: BlueprintNode[] = initial.nodes.map((node, index) => ({
      ...node,
      prompt: `Prompt #${index + 1} for ${node.title}`,
    }))

    /*
     * Rename #1 with identical body (Pass 2a contentHash), rename #2 + tweak a phrase (Pass 2b similarity),
     * and completely rewrite #3 heading + body in-place (Pass 3 positional fallback).
     */
    const editedMd = [
      "# Architecture Guide",
      "",
      "## Why Linear Chat Struggles",
      "",
      "Linear chat tools lose outline structure as drafts grow past 1,500 words.",
      "",
      "## Reconciliation Engine Deep Dive",
      "",
      "The section reconciler parses headings cleanly and tracks normalized content hashes.",
      "It matches renamed headings smoothly without breaking writer prompts or manual edits.",
      "",
      "## Final Takeaways",
      "",
      "Completely rewritten closing paragraph with fresh words.",
      "",
    ].join("\n")

    const reconciled = reconciler.reconcile(seededNodes, editedMd, {
      previousMarkdown: initialMd,
      idGenerator: makeSequentialIdGenerator("unexpected_"),
    })

    expect(reconciled.nodes).toHaveLength(3)
    expect(reconciled.nodes[0]).toMatchObject({
      id: "sec_1",
      title: "Why Linear Chat Struggles",
      prompt: "Prompt #1 for Problem Space",
      status: "synced",
    })
    expect(reconciled.nodes[1]).toMatchObject({
      id: "sec_2",
      title: "Reconciliation Engine Deep Dive",
      prompt: "Prompt #2 for Core Engine",
      status: "synced",
    })
    expect(reconciled.nodes[2]).toMatchObject({
      id: "sec_3",
      title: "Final Takeaways",
      prompt: "Prompt #3 for Wrap Up",
      status: "synced",
    })
  })

  it("auto-recovers deleted sections as unlinked (preserving prompts) and discovers external new headings at the right parent/order", () => {
    const initialMd = [
      "# Post",
      "",
      "## Alpha",
      "",
      "Alpha body.",
      "",
      "## Beta",
      "",
      "Beta body.",
      "",
      "## Delta",
      "",
      "Delta body.",
      "",
    ].join("\n")

    const seeded = reconciler
      .reconcile([], initialMd, { idGenerator: makeSequentialIdGenerator() })
      .nodes.map(node => ({
        ...node,
        prompt: `Intent for ${node.title}`,
      }))

    // Delete `Beta`, insert a child `Alpha Detail` under `Alpha`, and add a new sibling `Gamma` after `Delta`.
    const externallyEditedMd = [
      "# Post",
      "",
      "## Alpha",
      "",
      "Alpha body.",
      "",
      "### Alpha Detail",
      "",
      "Nested subsection added externally.",
      "",
      "## Delta",
      "",
      "Delta body.",
      "",
      "## Gamma",
      "",
      "Brand new top-level section.",
      "",
    ].join("\n")

    const result = reconciler.reconcile(seeded, externallyEditedMd, {
      previousMarkdown: initialMd,
      idGenerator: makeSequentialIdGenerator("new_"),
    })

    const alpha = result.nodes.find(n => n.id === "sec_1")
    const beta = result.nodes.find(n => n.id === "sec_2")
    const delta = result.nodes.find(n => n.id === "sec_3")
    const alphaDetail = result.nodes.find(n => n.title === "Alpha Detail")
    const gamma = result.nodes.find(n => n.title === "Gamma")

    expect(alpha).toMatchObject({ id: "sec_1", parentId: null, status: "synced", prompt: "Intent for Alpha" })
    // Deleted section becomes `unlinked` with `anchor: null`, preserving writer prompt.
    expect(beta).toMatchObject({
      id: "sec_2",
      title: "Beta",
      status: "unlinked",
      anchor: null,
      prompt: "Intent for Beta",
    })
    expect(delta).toMatchObject({ id: "sec_3", parentId: null, status: "synced", prompt: "Intent for Delta" })
    // Nested child discovered under Alpha with `status: "synced"` and empty prompt.
    expect(alphaDetail).toMatchObject({
      id: "new_1",
      parentId: "sec_1",
      order: 0,
      status: "synced",
      prompt: "",
    })
    // Top-level sibling discovered at root after Delta with `status: "synced"` and empty prompt.
    expect(gamma).toMatchObject({
      id: "new_2",
      parentId: null,
      status: "synced",
      prompt: "",
    })
    expect(gamma!.order).toBeGreaterThan(delta!.order)
  })

  it("deterministically reorders sections and adjusts heading levels on nest/unnest without altering prose", () => {
    const markdown = [
      "# Launch Essay",
      "",
      "Keep this preamble untouched.",
      "",
      "## Section A",
      "",
      "Exact prose for A with `inline code` and *emphasis*.",
      "",
      "### Child A1",
      "",
      "Exact prose for A1.",
      "",
      "## Section B",
      "",
      "Exact prose for B.",
      "",
      "## Section C",
      "",
      "Exact prose for C.",
      "",
    ].join("\n")

    const initial = reconciler.reconcile([], markdown, { idGenerator: makeSequentialIdGenerator() })
    // Nodes: sec_1 (A), sec_2 (A1 under A), sec_3 (B), sec_4 (C).
    // Reorder: move C first, unnest A1 to top-level second, and nest B under A (so B becomes ### B).
    const reorderedNodes: BlueprintNode[] = [
      { ...initial.nodes[3]!, parentId: null, order: 0 }, // C (H2)
      { ...initial.nodes[1]!, parentId: null, order: 1 }, // A1 (promoted H3 -> H2)
      { ...initial.nodes[0]!, parentId: null, order: 2 }, // A (H2)
      { ...initial.nodes[2]!, parentId: initial.nodes[0]!.id, order: 0 }, // B (nested H2 -> H3 under A)
    ]

    const nextMarkdown = reconciler.reorderMarkdownSections(markdown, reorderedNodes)

    expect(nextMarkdown).toBe(
      [
        "# Launch Essay",
        "",
        "Keep this preamble untouched.",
        "",
        "## Section C",
        "",
        "Exact prose for C.",
        "",
        "## Child A1",
        "",
        "Exact prose for A1.",
        "",
        "## Section A",
        "",
        "Exact prose for A with `inline code` and *emphasis*.",
        "",
        "### Section B",
        "",
        "Exact prose for B.",
        "",
      ].join("\n")
    )

    // Re-running reorder once aligned is an exact no-op.
    const reconciledAfter = reconciler.reconcile(reorderedNodes, nextMarkdown)
    expect(reconciledAfter).toMatchObject({ orderMatchesDraft: true })
    expect(reconciler.reorderMarkdownSections(nextMarkdown, reconciledAfter.nodes)).toBe(nextMarkdown)
  })

  it("replaces an existing section or inserts a newly planned section in blueprint order via replaceSectionContent", () => {
    const markdown = [
      "# Guide",
      "",
      "Intro preamble.",
      "",
      "## First",
      "",
      "Old first prose.",
      "",
      "## Third",
      "",
      "Third prose stays intact.",
      "",
    ].join("\n")

    const reconciled = reconciler.reconcile([], markdown, { idGenerator: makeSequentialIdGenerator() })
    const plannedMiddle: BlueprintNode = {
      id: "sec_mid",
      parentId: null,
      order: 1,
      title: "Second",
      prompt: "Bridge First and Third.",
      status: "empty",
      anchor: null,
    }
    const nodesWithMiddle: BlueprintNode[] = [
      { ...reconciled.nodes[0]!, order: 0 },
      plannedMiddle,
      { ...reconciled.nodes[1]!, order: 2 },
    ]

    // 1. Replace an existing section using body-only text (automatically keeps heading level).
    const replaced = reconciler.replaceSectionContent(markdown, nodesWithMiddle, "sec_1", "Updated first prose.")
    expect(replaced).toBe(
      [
        "# Guide",
        "",
        "Intro preamble.",
        "",
        "## First",
        "",
        "Updated first prose.",
        "",
        "## Third",
        "",
        "Third prose stays intact.",
        "",
      ].join("\n")
    )

    // 2. Insert a previously unanchored middle section in exact blueprint order.
    const inserted = reconciler.replaceSectionContent(
      replaced,
      nodesWithMiddle,
      "sec_mid",
      "## Second\n\nNewly scaffolded middle prose."
    )
    expect(inserted).toBe(
      [
        "# Guide",
        "",
        "Intro preamble.",
        "",
        "## First",
        "",
        "Updated first prose.",
        "",
        "## Second",
        "",
        "Newly scaffolded middle prose.",
        "",
        "## Third",
        "",
        "Third prose stays intact.",
        "",
      ].join("\n")
    )

    expect(() => reconciler.replaceSectionContent(inserted, nodesWithMiddle, "sec_missing", "Nope")).toThrow(
      /Blueprint node not found/
    )
  })

  it("marks newly discovered empty-body headings as empty immediately during initial reconciliation", () => {
    const markdown = [
      "# Fresh Draft",
      "",
      "## Written Intro",
      "",
      "Real prose lives here.",
      "",
      "## Empty Outline Heading",
      "",
      "### Whitespace Only Child",
      "   ",
      "",
      "## Closing Summary",
      "",
      "Final paragraph.",
      "",
    ].join("\n")

    const initial = reconciler.reconcile([], markdown, { idGenerator: makeSequentialIdGenerator() })
    expect(initial.nodes.map(node => ({ title: node.title, status: node.status }))).toEqual([
      { title: "Written Intro", status: "synced" },
      { title: "Empty Outline Heading", status: "empty" },
      { title: "Whitespace Only Child", status: "empty" },
      { title: "Closing Summary", status: "synced" },
    ])
  })

  it("handles UTF-8 BOM, YAML front matter with # comments, and multi-line HTML comments without corrupting headings (§6-S3)", () => {
    const markdown = [
      "\uFEFF---",
      "# YAML comment must not become an H1",
      "title: Front Matter Post",
      "## Another YAML comment",
      "---",
      "",
      "# Real Article Title",
      "",
      "Preamble after title.",
      "",
      "<!--",
      "## Fake Heading Inside Multi-Line Comment",
      "-->",
      "",
      "<!-- ## Fake Single-Line Comment Heading -->",
      "",
      "## Real Section One",
      "",
      "First body.",
      "",
      "## Real Section Two",
      "",
      "Second body.",
      "",
    ].join("\n")

    const parsed = reconciler.parseMarkdownSections(markdown)
    expect(parsed).toMatchObject({ hasBom: true, title: "Real Article Title" })
    expect(parsed.preamble).toContain("Preamble after title.")
    expect(parsed.rawHeaderBlock).toContain("title: Front Matter Post")
    expect(parsed.rawHeaderBlock).toContain("# Real Article Title")
    expect(parsed.sections.map(section => section.headingText)).toEqual(["Real Section One", "Real Section Two"])

    // Reordering preserves UTF-8 BOM and YAML front matter verbatim.
    const initial = reconciler.reconcile([], markdown, { idGenerator: makeSequentialIdGenerator() })
    const [secOne, secTwo] = initial.nodes
    const reordered = reconciler.reorderMarkdownSections(markdown, [
      { ...secTwo!, order: 0 },
      { ...secOne!, order: 1 },
    ])
    expect(reordered.slice(0, 42)).toBe("\uFEFF---\n# YAML comment must not become an H1\n")
    expect(reordered.indexOf("## Real Section Two")).toBeLessThan(reordered.indexOf("## Real Section One"))
  })

  it("disambiguates duplicate headings in Pass 1a using contentHash (§6-S3)", () => {
    const initialMd = [
      "# Log",
      "",
      "## Notes",
      "",
      "Notes for alpha milestone.",
      "",
      "## Notes",
      "",
      "Notes for beta milestone.",
      "",
    ].join("\n")

    const initial = reconciler.reconcile([], initialMd, { idGenerator: makeSequentialIdGenerator("dup_") })
    const [alphaNode, betaNode] = initial.nodes
    expect(alphaNode?.id).toBe("dup_1")
    expect(betaNode?.id).toBe("dup_2")

    // Swap the two identically titled `## Notes` sections in Markdown; Pass 1a must bind by contentHash.
    const swappedMd = [
      "# Log",
      "",
      "## Notes",
      "",
      "Notes for beta milestone.",
      "",
      "## Notes",
      "",
      "Notes for alpha milestone.",
      "",
    ].join("\n")

    const reconciled = reconciler.reconcile(initial.nodes, swappedMd)
    expect(reconciled.nodeToSectionIndex[betaNode!.id]).toBe(0)
    expect(reconciled.nodeToSectionIndex[alphaNode!.id]).toBe(1)
  })

  it("preserves H1 heading levels when reordering, replacing, and checking orderMatchesDraft on multi-H1 documents (§6-S3)", () => {
    const multiH1 = [
      "# Part One",
      "",
      "First chapter intro.",
      "",
      "## Part One Sub",
      "",
      "Sub details.",
      "",
      "# Part Two",
      "",
      "Second chapter intro.",
      "",
    ].join("\n")

    const initial = reconciler.reconcile([], multiH1, { idGenerator: makeSequentialIdGenerator("h1_") })
    expect(initial.parsed.title).toBeNull()
    expect(initial).toMatchObject({ orderMatchesDraft: true })
    const [partOne, partOneSub, partTwo] = initial.nodes

    // Reorder Part Two before Part One: top-level headings stay `#` (H1), nested stays `##` (H2).
    const reordered = reconciler.reorderMarkdownSections(multiH1, [
      { ...partTwo!, parentId: null, order: 0 },
      { ...partOne!, parentId: null, order: 1 },
      { ...partOneSub!, parentId: partOne!.id, order: 0 },
    ])
    expect(reordered).toContain("# Part Two\n\nSecond chapter intro.")
    expect(reordered).toContain("# Part One\n\nFirst chapter intro.")
    expect(reordered).toContain("## Part One Sub\n\nSub details.")
    expect(reordered).not.toContain("## Part Two")

    // Replacing a top-level multi-H1 section preserves `#` level.
    const replaced = reconciler.replaceSectionContent(
      multiH1,
      initial.nodes,
      partTwo!.id,
      "Updated second chapter prose."
    )
    expect(replaced).toContain("# Part Two\n\nUpdated second chapter prose.")
    expect(replaced).not.toContain("## Part Two")
  })
})

describe("ArticleStore & HTTP routes for Blueprint, Reorder-Draft, and Reconcile", () => {
  const tempDirs: string[] = []
  const openServices: WorkspaceService[] = []
  const openStores: ArticleStore[] = []
  const openServers: Array<() => Promise<void>> = []

  async function makeTempDir(prefix = "loreloom-bp-"): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  async function setupHttpWorkspace(): Promise<{
    baseUrl: string
    workspaceDir: string
    workspaceService: WorkspaceService
    articleStore: ArticleStore
  }> {
    const workspaceDir = await makeTempDir("loreloom-bp-ws-")
    const configDir = await makeTempDir("loreloom-bp-cfg-")
    const sseHub = new SseHub({ heartbeatIntervalMs: 0 })
    const workspaceService = new WorkspaceService({
      sseHub,
      recentsPath: path.join(configDir, "recents.json"),
      watchDebounceMs: 40,
      watchAwaitWriteFinishMs: 20,
    })
    openServices.push(workspaceService)

    const articleStore = new ArticleStore({ workspaceService, sseHub })
    openStores.push(articleStore)

    const { app } = createApp({ mode: "production", sseHub, workspaceService, articleStore })
    const server = http.createServer(app)
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject)
        resolve()
      })
    })
    openServers.push(async () => {
      sseHub.closeAll()
      await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())))
    })

    const { port } = server.address() as AddressInfo
    await workspaceService.openWorkspace(workspaceDir)
    return {
      baseUrl: `http://127.0.0.1:${port}`,
      workspaceDir,
      workspaceService,
      articleStore,
    }
  }

  afterEach(async () => {
    while (openServers.length > 0) {
      const close = openServers.pop()
      if (close) {
        await close()
      }
    }
    while (openStores.length > 0) {
      openStores.pop()?.dispose()
    }
    while (openServices.length > 0) {
      const svc = openServices.pop()
      if (svc) {
        await svc.close()
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true })
      }
    }
  })

  it("auto-reconciles on GET, marks prompt edits stale on PUT /api/article/blueprint, and reorders Markdown via POST /api/article/reorder-draft", async () => {
    const { baseUrl, workspaceDir, workspaceService } = await setupHttpWorkspace()

    const initialFile = await workspaceService.createFile(
      "posts/blueprint-demo.md",
      [
        "# Blueprint Demo",
        "",
        "Intro paragraph.",
        "",
        "## First Section",
        "",
        "First body prose.",
        "",
        "## Second Section",
        "",
        "Second body prose.",
        "",
      ].join("\n")
    )

    const clientHeaders = { "X-Loreloom-Client": "1" }
    const jsonHeaders = { "Content-Type": "application/json", ...clientHeaders }

    // 1. Lazy GET reconciles Markdown headings into virtual blueprint nodes without writing .loreloom/articles/.
    const getInitialRes = await fetch(`${baseUrl}/api/article?path=${encodeURIComponent("posts/blueprint-demo.md")}`, {
      headers: clientHeaders,
    })
    expect(getInitialRes.status).toBe(200)
    const initialArticle = (await getInitialRes.json()) as ArticleSidecarResponse
    expect(initialArticle.persisted).toBe(false)
    expect(initialArticle.articleTitle).toBe("Blueprint Demo")
    expect(initialArticle.sections).toHaveLength(2)
    expect(initialArticle.sidecar.nodes).toHaveLength(2)
    expect(initialArticle.sectionGutter.map(g => ({ title: g.title, startLine: g.startLine }))).toEqual([
      { title: "First Section", startLine: 5 },
      { title: "Second Section", startLine: 9 },
    ])
    expect(initialArticle).toMatchObject({ orderMatchesDraft: true })

    // 2. PUT /api/article/blueprint saves initial prompts & thesis lazily.
    const seededNodes: BlueprintNode[] = initialArticle.sidecar.nodes.map((node, idx) => ({
      ...node,
      prompt: idx === 0 ? "Original prompt 1" : "Original prompt 2",
    }))
    const putSeedRes = await fetch(`${baseUrl}/api/article/blueprint`, {
      method: "PUT",
      headers: jsonHeaders,
      body: JSON.stringify({
        path: "posts/blueprint-demo.md",
        thesis: "Demonstrate 1:1 section mapping",
        nodes: seededNodes,
      }),
    })
    expect(putSeedRes.status).toBe(200)
    const seededArticle = (await putSeedRes.json()) as ArticleSidecarResponse
    expect(seededArticle).toMatchObject({ persisted: true })
    expect(seededArticle.sidecar.thesis).toBe("Demonstrate 1:1 section mapping")
    expect(seededArticle.sidecar.nodes[0]?.status).toBe("synced")

    // 3. Editing a prompt on a section with existing prose marks it `stale`, and reordering sets orderMatchesDraft = false.
    const [firstNode, secondNode] = seededArticle.sidecar.nodes
    const modifiedNodes: BlueprintNode[] = [
      { ...secondNode!, parentId: null, order: 0 },
      {
        ...firstNode!,
        parentId: secondNode!.id,
        order: 0,
        prompt: "Updated prompt requiring fresh angle",
      },
    ]

    const putEditRes = await fetch(`${baseUrl}/api/article/blueprint`, {
      method: "PUT",
      headers: jsonHeaders,
      body: JSON.stringify({
        path: "posts/blueprint-demo.md",
        nodes: modifiedNodes,
      }),
    })
    expect(putEditRes.status).toBe(200)
    const editedArticle = (await putEditRes.json()) as ArticleSidecarResponse
    expect(editedArticle.orderMatchesDraft).toBe(false)
    const updatedFirst = editedArticle.sidecar.nodes.find(n => n.id === firstNode!.id)
    expect(updatedFirst?.status).toBe("stale")
    expect(updatedFirst?.parentId).toBe(secondNode!.id)

    // 4. Stale expectedHash on POST /api/article/reorder-draft returns 409 Conflict without touching disk.
    const conflictRes = await fetch(`${baseUrl}/api/article/reorder-draft`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        path: "posts/blueprint-demo.md",
        expectedHash: "0".repeat(64),
      }),
    })
    expect(conflictRes.status).toBe(409)
    const conflictBody = (await conflictRes.json()) as FileConflictResponse
    expect(conflictBody.code).toBe("FILE_CONFLICT")

    // 5. Valid POST /api/article/reorder-draft reorders Markdown, nests First Section as ###, and reconciles anchors.
    const reorderRes = await fetch(`${baseUrl}/api/article/reorder-draft`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        path: "posts/blueprint-demo.md",
        expectedHash: initialFile.hash,
      }),
    })
    expect(reorderRes.status).toBe(200)
    const reordered = (await reorderRes.json()) as ReorderDraftResponse
    expect(reordered).toMatchObject({ changed: true })
    expect(reordered.article).toMatchObject({ orderMatchesDraft: true })
    expect(reordered.file.content).toBe(
      [
        "# Blueprint Demo",
        "",
        "Intro paragraph.",
        "",
        "## Second Section",
        "",
        "Second body prose.",
        "",
        "### First Section",
        "",
        "First body prose.",
        "",
      ].join("\n")
    )

    // Disk file matches reordered output and has no custom frontmatter.
    const onDisk = await fs.readFile(path.join(workspaceDir, "posts/blueprint-demo.md"), "utf8")
    expect(onDisk).toBe(reordered.file.content)

    // 6. External .md edit (rename heading + remove child + add new heading) reconciles via POST /api/article/reconcile.
    await fs.writeFile(
      path.join(workspaceDir, "posts/blueprint-demo.md"),
      [
        "# Blueprint Demo",
        "",
        "Intro paragraph.",
        "",
        "## Second Section Renamed",
        "",
        "Second body prose.",
        "",
        "## Brand New Closing",
        "",
        "Added outside Loreloom.",
        "",
      ].join("\n"),
      "utf8"
    )

    const reconcileRes = await fetch(`${baseUrl}/api/article/reconcile`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ path: "posts/blueprint-demo.md" }),
    })
    expect(reconcileRes.status).toBe(200)
    const reconciled = (await reconcileRes.json()) as ArticleSidecarResponse

    const renamedSecond = reconciled.sidecar.nodes.find(n => n.id === secondNode!.id)
    const missingFirst = reconciled.sidecar.nodes.find(n => n.id === firstNode!.id)
    const addedClosing = reconciled.sidecar.nodes.find(n => n.title === "Brand New Closing")

    expect(renamedSecond).toMatchObject({
      id: secondNode!.id,
      title: "Second Section Renamed",
      prompt: "Original prompt 2",
      status: "synced",
    })
    expect(missingFirst).toMatchObject({
      id: firstNode!.id,
      status: "unlinked",
      anchor: null,
      prompt: "Updated prompt requiring fresh angle",
    })
    expect(addedClosing).toMatchObject({
      title: "Brand New Closing",
      status: "synced",
      prompt: "",
    })
  })

  it("automatically reconciles persisted sidecars on PUT /api/workspace/file and external disk watcher edits", async () => {
    const { baseUrl, workspaceDir, workspaceService, articleStore } = await setupHttpWorkspace()

    const created = await workspaceService.createFile(
      "posts/auto-sync.md",
      ["# Auto Sync", "", "## Intro", "", "Opening body text.", ""].join("\n")
    )

    const initial = await articleStore.getSidecar("posts/auto-sync.md")
    const introNode = initial.sidecar.nodes[0]!
    const savedBlueprint = await articleStore.updateBlueprint("posts/auto-sync.md", [
      { ...introNode, prompt: "Keep this prompt across saves." },
    ])
    const sidecarPath = path.join(workspaceDir, ".loreloom", "articles", `${savedBlueprint.sidecar.articleId}.json`)

    // 1. Saving via PUT /api/workspace/file renames Intro and adds a new section; sidecar reconciles automatically.
    const saveRes = await fetch(`${baseUrl}/api/workspace/file`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Loreloom-Client": "1" },
      body: JSON.stringify({
        path: "posts/auto-sync.md",
        expectedHash: created.hash,
        content: [
          "# Auto Sync",
          "",
          "## Polished Intro",
          "",
          "Opening body text.",
          "",
          "## Follow Up",
          "",
          "New follow-up body.",
          "",
        ].join("\n"),
      }),
    })
    expect(saveRes.status).toBe(200)

    const rawAfterSave = JSON.parse(await fs.readFile(sidecarPath, "utf8")) as { nodes: BlueprintNode[] }
    expect(rawAfterSave.nodes).toHaveLength(2)
    expect(rawAfterSave.nodes[0]).toMatchObject({
      id: introNode.id,
      title: "Polished Intro",
      prompt: "Keep this prompt across saves.",
      status: "synced",
    })
    expect(rawAfterSave.nodes[1]).toMatchObject({
      title: "Follow Up",
      status: "synced",
      prompt: "",
    })

    // 2. External filesystem edit picked up by chokidar updates the persisted sidecar automatically.
    await fs.writeFile(
      path.join(workspaceDir, "posts/auto-sync.md"),
      ["# Auto Sync", "", "## Polished Intro", "", "Opening body text.", ""].join("\n"),
      "utf8"
    )

    // Poll briefly for the debounced chokidar watcher reconciliation to persist to disk.
    let finalFollowUp: BlueprintNode | undefined = undefined
    const deadline = Date.now() + 3000
    while (Date.now() < deadline) {
      const rawSidecar = JSON.parse(await fs.readFile(sidecarPath, "utf8")) as { nodes: BlueprintNode[] }
      const followUp = rawSidecar.nodes.find(node => node.title === "Follow Up")
      if (followUp?.status === "unlinked" && followUp.anchor === null) {
        finalFollowUp = followUp
        break
      }
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    expect(finalFollowUp).toMatchObject({ status: "unlinked", anchor: null })
  })

  it("reports empty status for empty-body headings on initial unpersisted GET /api/article", async () => {
    const { baseUrl, workspaceService } = await setupHttpWorkspace()

    await workspaceService.createFile(
      "posts/virtual-empty.md",
      [
        "# Virtual Empty Check",
        "",
        "## Populated Section",
        "",
        "Concrete prose in this section.",
        "",
        "## Empty Heading",
        "",
        "### Empty Nested Heading",
        "",
      ].join("\n")
    )

    const res = await fetch(`${baseUrl}/api/article?path=${encodeURIComponent("posts/virtual-empty.md")}`, {
      headers: { "X-Loreloom-Client": "1" },
    })
    expect(res.status).toBe(200)
    const article = (await res.json()) as ArticleSidecarResponse

    expect(article.persisted).toBe(false)
    expect(article.sidecar.nodes.map(node => ({ title: node.title, status: node.status }))).toEqual([
      { title: "Populated Section", status: "synced" },
      { title: "Empty Heading", status: "empty" },
      { title: "Empty Nested Heading", status: "empty" },
    ])
  })
})
