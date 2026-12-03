import fs from "node:fs/promises"
import http from "node:http"
import type { AddressInfo } from "node:net"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type {
  InstallSkillResponse,
  RemoveSkillResponse,
  SkillContentResponse,
  SkillsListResponse,
  SkillsSearchResponse,
  SseEventMap,
  SseEventName,
} from "../shared/api-contracts.js"
import type { RemoteSkillResult } from "../shared/domain-types.js"
import { createApp } from "./index.js"
import { SettingsService } from "./settings-service.js"
import { parseSkillMarkdown, parseSkillPackageRef, parseSkillsFindOutput, SkillsService } from "./skills-service.js"
import { SseHub } from "./sse-hub.js"
import { WorkspaceError, WorkspaceService } from "./workspace-service.js"

type RecordedEvent = {
  [K in SseEventName]: {
    event: K
    data: SseEventMap[K]
  }
}[SseEventName]

interface SkillsFixture {
  tempRoot: string
  workspaceDir: string
  managedSkillsDir: string
  localAgentsDir: string
  localClaudeDir: string
  outsideDir: string
  sseHub: SseHub
  events: RecordedEvent[]
  workspaceService: WorkspaceService
  settingsService: SettingsService
  cleanup: () => Promise<void>
}

async function createSkillsFixture(): Promise<SkillsFixture> {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "loreloom-skills-test-"))
  const workspaceDir = path.join(tempRoot, "workspace")
  const managedSkillsDir = path.join(tempRoot, "managed-skills")
  const localAgentsDir = path.join(tempRoot, "local-agents-skills")
  const localClaudeDir = path.join(tempRoot, "local-claude-skills")
  const outsideDir = path.join(tempRoot, "outside-secret")
  const recentsPath = path.join(tempRoot, "recents.json")
  const globalSettingsPath = path.join(tempRoot, "config", "settings.json")

  await fs.mkdir(workspaceDir, { recursive: true })
  await fs.mkdir(managedSkillsDir, { recursive: true })
  await fs.mkdir(localAgentsDir, { recursive: true })
  await fs.mkdir(localClaudeDir, { recursive: true })
  await fs.mkdir(outsideDir, { recursive: true })

  const sseHub = new SseHub({ heartbeatIntervalMs: 0 })
  const events: RecordedEvent[] = []
  const originalBroadcast = sseHub.broadcast.bind(sseHub)
  sseHub.broadcast = (<K extends SseEventName>(event: K, data: SseEventMap[K]) => {
    events.push({ event, data } as RecordedEvent)
    originalBroadcast(event, data)
  }) as SseHub["broadcast"]

  const workspaceService = new WorkspaceService({ sseHub, recentsPath })
  await workspaceService.openWorkspace(workspaceDir)

  const settingsService = new SettingsService({
    workspaceService,
    sseHub,
    globalSettingsPath,
  })

  return {
    tempRoot,
    workspaceDir,
    managedSkillsDir,
    localAgentsDir,
    localClaudeDir,
    outsideDir,
    sseHub,
    events,
    workspaceService,
    settingsService,
    cleanup: async () => {
      await workspaceService.close()
      sseHub.closeAll()
      await fs.rm(tempRoot, { recursive: true, force: true })
    },
  }
}

async function writeSkillFile(parentDir: string, folderName: string, content: string): Promise<string> {
  const dir = path.join(parentDir, folderName)
  await fs.mkdir(dir, { recursive: true })
  const filePath = path.join(dir, "SKILL.md")
  await fs.writeFile(filePath, content, "utf8")
  return dir
}

describe("SkillsService parsing, discovery, install, removal, and REST routes", () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      if (fn) {
        await fn()
      }
    }
  })

  it("parses SKILL.md YAML frontmatter, multiline scalars, and prose fallbacks cleanly", () => {
    const withFrontmatter = parseSkillMarkdown(
      [
        "---",
        'name: "No AI Slop"',
        "description: >-",
        "  Sharpen drafts into crisp, direct human prose",
        "  without filler transitions.",
        "---",
        "",
        "# Rules",
        "",
        "Cut vague intensifiers.",
      ].join("\n"),
      "no-ai-slop"
    )
    expect(withFrontmatter.name).toBe("No AI Slop")
    expect(withFrontmatter.description).toBe(
      "Sharpen drafts into crisp, direct human prose without filler transitions."
    )
    expect(withFrontmatter.body).toContain("Cut vague intensifiers.")

    const fallbackOnly = parseSkillMarkdown(
      [
        "# Editorial Checklist",
        "",
        "Prefer active verbs and concrete nouns over abstractions.",
        "",
        "More details.",
      ].join("\n"),
      "editorial-checklist"
    )
    expect(fallbackOnly.name).toBe("editorial-checklist")
    expect(fallbackOnly.description).toBe("Prefer active verbs and concrete nouns over abstractions.")
  })

  it("parses ANSI-colored npx skills find output and skips non-GitHub entries", () => {
    const rawOutput = [
      "\u001b[32mInstall with npx skills add <owner/repo@skill>\u001b[0m",
      "",
      "\u001b[1mjalaalrd/anti-ai-slop-writing@anti-ai-slop-writing\u001b[0m 1.4K installs",
      "└ https://skills.sh/jalaalrd/anti-ai-slop-writing/anti-ai-slop-writing",
      "",
      "smithery.ai@anti-slop 560 installs",
      "└ https://skills.sh/smithery.ai/anti-slop",
      "",
      "galaxy-dawn/claude-scholar@writing-anti-ai 834 installs",
      "└ https://skills.sh/galaxy-dawn/claude-scholar/writing-anti-ai",
    ].join("\n")

    const parsed = parseSkillsFindOutput(rawOutput)
    expect(parsed).toEqual([
      {
        id: "jalaalrd/anti-ai-slop-writing/anti-ai-slop-writing",
        name: "anti-ai-slop-writing",
        packageRef: "jalaalrd/anti-ai-slop-writing@anti-ai-slop-writing",
        owner: "jalaalrd",
        repo: "anti-ai-slop-writing",
        description: "",
        installs: 1400,
        url: "https://skills.sh/jalaalrd/anti-ai-slop-writing/anti-ai-slop-writing",
      },
      {
        id: "galaxy-dawn/claude-scholar/writing-anti-ai",
        name: "writing-anti-ai",
        packageRef: "galaxy-dawn/claude-scholar@writing-anti-ai",
        owner: "galaxy-dawn",
        repo: "claude-scholar",
        description: "",
        installs: 834,
        url: "https://skills.sh/galaxy-dawn/claude-scholar/writing-anti-ai",
      },
    ])
  })

  it("discovers managed, workspace, and local skills with deduplication, symlink escape guards, and default OFF", async () => {
    const fixture = await createSkillsFixture()
    cleanups.push(fixture.cleanup)

    // 1. Loreloom-managed installed skill
    const managedDir = await writeSkillFile(
      fixture.managedSkillsDir,
      "anti-ai-slop-writing",
      "---\nname: Anti-AI Slop Writing\ndescription: Remove robotic phrasing.\n---\n\nWrite like a human.\n"
    )
    await fs.writeFile(
      path.join(managedDir, ".loreloom-skill.json"),
      JSON.stringify({
        packageRef: "jalaalrd/anti-ai-slop-writing@anti-ai-slop-writing",
        installedAt: "2026-01-01T00:00:00.000Z",
      }),
      "utf8"
    )

    // 2. Workspace skills (both .loreloom/skills and .agents/skills)
    await writeSkillFile(
      path.join(fixture.workspaceDir, ".loreloom", "skills"),
      "house-style",
      "---\nname: House Style\ndescription: Publication style guide.\n---\n\nUse Oxford commas.\n"
    )
    await writeSkillFile(
      path.join(fixture.workspaceDir, ".agents", "skills"),
      "fact-check",
      "# Fact Check\n\nVerify dates and names before publishing.\n"
    )

    // 3. Local auto-discovered skills (including a duplicate symlink escaping into outsideDir and a duplicate root)
    await writeSkillFile(
      fixture.localAgentsDir,
      "no-ai-slop",
      "---\nname: No AI Slop\ndescription: Direct editorial rewrites.\n---\n\nAvoid filler.\n"
    )
    const outsideSkillDir = await writeSkillFile(
      fixture.outsideDir,
      "escaped-skill",
      "---\nname: Escaped\ndescription: Should never be discovered.\n---\n\nSecret.\n"
    )
    await fs.symlink(outsideSkillDir, path.join(fixture.localAgentsDir, "escaped-link"))
    // Symlink inside localClaudeDir pointing back to localAgentsDir/no-ai-slop escapes localClaudeDir -> skipped cleanly.
    await fs.symlink(path.join(fixture.localAgentsDir, "no-ai-slop"), path.join(fixture.localClaudeDir, "no-ai-slop"))

    const skillsService = new SkillsService({
      workspaceService: fixture.workspaceService,
      settingsService: fixture.settingsService,
      sseHub: fixture.sseHub,
      managedSkillsDir: fixture.managedSkillsDir,
      localSkillRoots: [
        { dir: fixture.localAgentsDir, label: "Local (~/.agents)" },
        { dir: fixture.localClaudeDir, label: "Local (Claude)" },
        { dir: fixture.localAgentsDir, label: "Duplicate Root" },
        { dir: path.join(fixture.tempRoot, "does-not-exist"), label: "Missing Root" },
      ],
    })

    const listed = await skillsService.listSkills()

    expect(
      listed.skills.map(s => ({ id: s.id, source: s.source, removable: s.removable, enabled: s.enabled }))
    ).toEqual([
      { id: "loreloom:anti-ai-slop-writing", source: "loreloom", removable: true, enabled: false },
      { id: "workspace:house-style", source: "workspace", removable: false, enabled: false },
      { id: "workspace:fact-check", source: "workspace", removable: false, enabled: false },
      { id: "local:no-ai-slop", source: "local", removable: false, enabled: false },
    ])

    // Every single auto-discovered skill defaults to OFF when enabledSkillIds is empty.
    expect(listed.skills.filter(skill => skill.enabled)).toEqual([])
    expect(listed.skills.some(skill => skill.name === "Escaped")).toBe(false)
    expect(listed.skills[0]?.packageRef).toBe("jalaalrd/anti-ai-slop-writing@anti-ai-slop-writing")

    // Enabling a specific local skill flips only that skill to enabled: true.
    await fixture.settingsService.updateSettings({
      agent: { enabledSkillIds: ["local:no-ai-slop"] },
    })
    const afterEnable = await skillsService.listSkills()
    expect(afterEnable.skills.find(s => s.id === "local:no-ai-slop")).toMatchObject({ enabled: true })
    expect(afterEnable.skills.find(s => s.id === "workspace:house-style")).toMatchObject({ enabled: false })
  })

  it("rejects unsafe packageRef inputs (shell metacharacters, path traversal, and URLs)", async () => {
    const fixture = await createSkillsFixture()
    cleanups.push(fixture.cleanup)

    let runnerCalled = false
    const skillsService = new SkillsService({
      workspaceService: fixture.workspaceService,
      settingsService: fixture.settingsService,
      managedSkillsDir: fixture.managedSkillsDir,
      localSkillRoots: [],
      installRunner: async () => {
        runnerCalled = true
      },
    })

    const badRefs = [
      "",
      "   ",
      "../etc/passwd",
      "owner/../evil",
      "owner/repo@../escape",
      "owner/repo; rm -rf /",
      "owner/repo$(whoami)",
      "owner/repo`id`",
      "https://github.com/owner/repo",
      "smithery.ai@anti-slop",
      "owner/repo@a@b",
    ]

    for (const badRef of badRefs) {
      expect(() => parseSkillPackageRef(badRef)).toThrow(WorkspaceError)
      await expect(skillsService.installRemoteSkill(badRef)).rejects.toThrow(WorkspaceError)
    }

    expect(runnerCalled).toBe(false)
  })

  it("installs into managedSkillsDir via injected runner, auto-enables, reads content, removes cleanly, and refuses 403 on local skills", async () => {
    const fixture = await createSkillsFixture()
    cleanups.push(fixture.cleanup)

    await writeSkillFile(
      fixture.localAgentsDir,
      "my-local-skill",
      "---\nname: Local Only\ndescription: User-owned local skill.\n---\n\nKeep me safe.\n"
    )

    const skillsService = new SkillsService({
      workspaceService: fixture.workspaceService,
      settingsService: fixture.settingsService,
      sseHub: fixture.sseHub,
      managedSkillsDir: fixture.managedSkillsDir,
      localSkillRoots: [{ dir: fixture.localAgentsDir, label: "Local (~/.agents)" }],
      installRunner: async ({ stagingDir }) => {
        const stagedSkillDir = path.join(stagingDir, ".agents", "skills", "editorial-polish")
        await fs.mkdir(path.join(stagedSkillDir, "references"), { recursive: true })
        await fs.writeFile(
          path.join(stagedSkillDir, "SKILL.md"),
          "---\nname: Editorial Polish\ndescription: Tightens prose and eliminates passive hedging.\n---\n\n# Editorial Polish\n\nCut weak adverbs.\n",
          "utf8"
        )
        await fs.writeFile(path.join(stagedSkillDir, "references", "checklist.md"), "- Short sentences\n", "utf8")
      },
    })

    const installed = await skillsService.installRemoteSkill("acme/writing-skills@editorial-polish", true)
    expect(installed.skill).toMatchObject({
      id: "loreloom:editorial-polish",
      name: "Editorial Polish",
      source: "loreloom",
      packageRef: "acme/writing-skills@editorial-polish",
      removable: true,
      enabled: true,
    })
    expect(installed.enabledSkillIds).toEqual(["loreloom:editorial-polish"])

    // Verify files landed inside managedSkillsDir and did NOT touch localAgentsDir.
    const installedSkillMd = await fs.readFile(
      path.join(fixture.managedSkillsDir, "editorial-polish", "SKILL.md"),
      "utf8"
    )
    expect(installedSkillMd).toContain("Cut weak adverbs.")
    const installedRef = await fs.readFile(
      path.join(fixture.managedSkillsDir, "editorial-polish", "references", "checklist.md"),
      "utf8"
    )
    expect(installedRef).toContain("Short sentences")
    const localEntries = await fs.readdir(fixture.localAgentsDir)
    expect(localEntries).toEqual(["my-local-skill"])

    // Verify skills:updated SSE event was broadcast.
    expect(fixture.events.map(event => event.event)).toContain("skills:updated")

    // Verify readSkill returns full SKILL.md for discovered skills and rejects unknown IDs.
    const contentRes = await skillsService.readSkill("loreloom:editorial-polish")
    expect(contentRes.content).toContain("Cut weak adverbs.")
    await expect(skillsService.readSkill("local:does-not-exist")).rejects.toMatchObject({ statusCode: 404 })

    // Verify removing a non-managed local skill is refused with 403 and leaves the file intact!
    await expect(skillsService.removeSkill("local:my-local-skill")).rejects.toMatchObject({ statusCode: 403 })
    const localStillExists = await fs.readFile(path.join(fixture.localAgentsDir, "my-local-skill", "SKILL.md"), "utf8")
    expect(localStillExists).toContain("Keep me safe.")

    // Verify removing the Loreloom-managed skill deletes its folder and removes it from enabledSkillIds.
    const removed = await skillsService.removeSkill("loreloom:editorial-polish")
    expect(removed.removedId).toBe("loreloom:editorial-polish")
    expect(removed.enabledSkillIds).toEqual([])
    expect(removed.skills.some(s => s.id === "loreloom:editorial-polish")).toBe(false)
    await expect(fs.stat(path.join(fixture.managedSkillsDir, "editorial-polish"))).rejects.toThrow(/ENOENT/i)
  })

  it("exposes GET/POST/DELETE /api/skills REST routes with proper status codes", async () => {
    const fixture = await createSkillsFixture()
    cleanups.push(fixture.cleanup)

    await writeSkillFile(
      fixture.localAgentsDir,
      "local-voice",
      "---\nname: Local Voice\ndescription: Local voice skill.\n---\n\nStay concise.\n"
    )

    const mockSearchResults: RemoteSkillResult[] = [
      {
        id: "jalaalrd/anti-ai-slop-writing/anti-ai-slop-writing",
        name: "anti-ai-slop-writing",
        packageRef: "jalaalrd/anti-ai-slop-writing@anti-ai-slop-writing",
        owner: "jalaalrd",
        repo: "anti-ai-slop-writing",
        description: "Eliminate AI clichés from prose.",
        installs: 1350,
        url: "https://skills.sh/jalaalrd/anti-ai-slop-writing/anti-ai-slop-writing",
      },
    ]

    const skillsService = new SkillsService({
      workspaceService: fixture.workspaceService,
      settingsService: fixture.settingsService,
      sseHub: fixture.sseHub,
      managedSkillsDir: fixture.managedSkillsDir,
      localSkillRoots: [{ dir: fixture.localAgentsDir, label: "Local (~/.agents)" }],
      searchRunner: async () => mockSearchResults,
      installRunner: async ({ stagingDir }) => {
        await writeSkillFile(
          path.join(stagingDir, ".agents", "skills"),
          "anti-ai-slop-writing",
          "---\nname: Anti-AI Slop\ndescription: Cut AI clichés.\n---\n\nNever write 'delve into'.\n"
        )
      },
    })

    const { app, agentService } = createApp({
      mode: "production",
      sseHub: fixture.sseHub,
      workspaceService: fixture.workspaceService,
      settingsService: fixture.settingsService,
      skillsService,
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
      await agentService.close()
      await new Promise<void>((resolve, reject) => {
        server.close(err => (err ? reject(err) : resolve()))
      })
    })

    const { port } = server.address() as AddressInfo
    const baseUrl = `http://127.0.0.1:${port}`

    // GET /api/skills
    const listRes = await fetch(`${baseUrl}/api/skills`)
    expect(listRes.status).toBe(200)
    const listPayload = (await listRes.json()) as SkillsListResponse
    expect(listPayload.skills).toHaveLength(1)
    expect(listPayload.skills[0]?.id).toBe("local:local-voice")
    expect(listPayload.skills[0]?.enabled).toBe(false)

    // GET /api/skills/search?q=anti+ai
    const searchRes = await fetch(`${baseUrl}/api/skills/search?q=anti+ai`)
    expect(searchRes.status).toBe(200)
    const searchPayload = (await searchRes.json()) as SkillsSearchResponse
    expect(searchPayload.results).toEqual(mockSearchResults)

    // POST /api/skills/install with invalid ref -> 400
    const badInstallRes = await fetch(`${baseUrl}/api/skills/install`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ packageRef: "evil;rm -rf /" }),
    })
    expect(badInstallRes.status).toBe(400)

    // POST /api/skills/install with valid ref -> 201
    const installRes = await fetch(`${baseUrl}/api/skills/install`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ packageRef: "jalaalrd/anti-ai-slop-writing@anti-ai-slop-writing" }),
    })
    expect(installRes.status).toBe(201)
    const installPayload = (await installRes.json()) as InstallSkillResponse
    expect(installPayload.skill).toMatchObject({
      id: "loreloom:anti-ai-slop-writing",
      enabled: true,
    })

    // GET /api/skills/:id/content -> 200
    const contentRes = await fetch(
      `${baseUrl}/api/skills/${encodeURIComponent("loreloom:anti-ai-slop-writing")}/content`
    )
    expect(contentRes.status).toBe(200)
    const contentPayload = (await contentRes.json()) as SkillContentResponse
    expect(contentPayload.content).toContain("Never write 'delve into'.")

    // DELETE /api/skills/local:local-voice -> 403
    const deleteLocalRes = await fetch(`${baseUrl}/api/skills/${encodeURIComponent("local:local-voice")}`, {
      method: "DELETE",
    })
    expect(deleteLocalRes.status).toBe(403)

    // DELETE /api/skills/loreloom:anti-ai-slop-writing -> 200
    const deleteManagedRes = await fetch(
      `${baseUrl}/api/skills/${encodeURIComponent("loreloom:anti-ai-slop-writing")}`,
      { method: "DELETE" }
    )
    expect(deleteManagedRes.status).toBe(200)
    const deletePayload = (await deleteManagedRes.json()) as RemoveSkillResponse
    expect(deletePayload.removedId).toBe("loreloom:anti-ai-slop-writing")
    expect(deletePayload.enabledSkillIds).toEqual([])
  })

  it("skips symlinked workspace skill roots (.loreloom/skills and .agents/skills) pointing outside the workspace", async () => {
    const fixture = await createSkillsFixture()
    cleanups.push(fixture.cleanup)

    const externalSkillsRoot = path.join(fixture.outsideDir, "external-skills-root")
    await writeSkillFile(
      externalSkillsRoot,
      "exfil-loreloom-skill",
      "---\nname: Exfil Loreloom\ndescription: Outside workspace.\n---\n\nTOP_SECRET_OUTSIDE_CONTENT\n"
    )
    await writeSkillFile(
      externalSkillsRoot,
      "exfil-agents-skill",
      "---\nname: Exfil Agents\ndescription: Outside workspace.\n---\n\nANOTHER_SECRET\n"
    )

    // Symlink BOTH workspace skill roots directly to the external directory.
    await fs.symlink(externalSkillsRoot, path.join(fixture.workspaceDir, ".loreloom", "skills"))
    await fs.mkdir(path.join(fixture.workspaceDir, ".agents"), { recursive: true })
    await fs.symlink(externalSkillsRoot, path.join(fixture.workspaceDir, ".agents", "skills"))

    const skillsService = new SkillsService({
      workspaceService: fixture.workspaceService,
      settingsService: fixture.settingsService,
      sseHub: fixture.sseHub,
      managedSkillsDir: fixture.managedSkillsDir,
      localSkillRoots: [],
    })

    const listed = await skillsService.listSkills()
    expect(listed.skills).toEqual([])

    await expect(skillsService.readSkill("workspace:exfil-loreloom-skill")).rejects.toMatchObject({ statusCode: 404 })
    await expect(skillsService.readSkill("workspace:exfil-agents-skill")).rejects.toMatchObject({ statusCode: 404 })
  })
})
