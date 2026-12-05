import fs from "node:fs/promises"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import type {
  InstallSkillResponse,
  RemoveSkillResponse,
  SkillContentResponse,
  SkillsListResponse,
  SkillsSearchResponse,
} from "../../shared/api-contracts.js"
import {
  parseSkillMarkdown,
  parseSkillPackageRef,
  parseSkillsFindOutput,
  SKILLS_CLI_PACKAGE,
  SkillsService,
} from "./skills-service.js"
import { createCleanupStack, createTempWorkspaceHarness, startTestHttpServer } from "../test-utils/server-harness.js"
import { WorkspaceError } from "../workspace/workspace-service.js"

async function writeSkillFile(parentDir: string, folderName: string, content: string): Promise<string> {
  const dir = path.join(parentDir, folderName)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, "SKILL.md"), content, "utf8")
  return dir
}

describe("SkillsService parsing, discovery, high-fidelity search, install, removal, and REST routes", () => {
  const cleanups = createCleanupStack()

  async function createSkillsTestEnv() {
    const harness = await createTempWorkspaceHarness({ prefix: "loreloom-skills-test-" })
    cleanups.add(harness.cleanup)

    const managedSkillsDir = path.join(harness.tempRoot, "managed-skills")
    const localAgentsDir = path.join(harness.tempRoot, "local-agents-skills")
    const localClaudeDir = path.join(harness.tempRoot, "local-claude-skills")
    const outsideDir = path.join(harness.tempRoot, "outside-secret")
    await Promise.all([
      fs.mkdir(managedSkillsDir, { recursive: true }),
      fs.mkdir(localAgentsDir, { recursive: true }),
      fs.mkdir(localClaudeDir, { recursive: true }),
      fs.mkdir(outsideDir, { recursive: true }),
    ])

    return { harness, managedSkillsDir, localAgentsDir, localClaudeDir, outsideDir }
  }

  afterEach(async () => {
    await cleanups.run()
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

    expect(parseSkillsFindOutput(rawOutput)).toEqual([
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
    const { harness, managedSkillsDir, localAgentsDir, localClaudeDir, outsideDir } = await createSkillsTestEnv()

    const managedDir = await writeSkillFile(
      managedSkillsDir,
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

    await writeSkillFile(
      path.join(harness.workspaceDir, ".loreloom", "skills"),
      "house-style",
      "---\nname: House Style\ndescription: Publication style guide.\n---\n\nUse Oxford commas.\n"
    )
    await writeSkillFile(
      path.join(harness.workspaceDir, ".agents", "skills"),
      "fact-check",
      "# Fact Check\n\nVerify dates and names before publishing.\n"
    )

    await writeSkillFile(
      localAgentsDir,
      "no-ai-slop",
      "---\nname: No AI Slop\ndescription: Direct editorial rewrites.\n---\n\nAvoid filler.\n"
    )
    const outsideSkillDir = await writeSkillFile(
      outsideDir,
      "escaped-skill",
      "---\nname: Escaped\ndescription: Should never be discovered.\n---\n\nSecret.\n"
    )
    await fs.symlink(outsideSkillDir, path.join(localAgentsDir, "escaped-link"))
    await fs.symlink(path.join(localAgentsDir, "no-ai-slop"), path.join(localClaudeDir, "no-ai-slop"))

    const skillsService = new SkillsService({
      workspaceService: harness.workspaceService,
      settingsService: harness.settingsService,
      sseHub: harness.sseHub,
      managedSkillsDir,
      localSkillRoots: [
        { dir: localAgentsDir, label: "Local (~/.agents)" },
        { dir: localClaudeDir, label: "Local (Claude)" },
        { dir: localAgentsDir, label: "Duplicate Root" },
        { dir: path.join(harness.tempRoot, "does-not-exist"), label: "Missing Root" },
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
    expect(listed.skills.some(skill => skill.name === "Escaped")).toBe(false)
    expect(listed.skills[0]?.packageRef).toBe("jalaalrd/anti-ai-slop-writing@anti-ai-slop-writing")

    await harness.settingsService.updateSettings({ agent: { enabledSkillIds: ["local:no-ai-slop"] } })
    const afterEnable = await skillsService.listSkills()
    expect(afterEnable.skills.find(s => s.id === "local:no-ai-slop")).toMatchObject({ enabled: true })
    expect(afterEnable.skills.find(s => s.id === "workspace:house-style")).toMatchObject({ enabled: false })
  })

  it("parses real skills.sh HTTPS JSON payloads via fetchImpl, caps long queries, deduplicates, and maps failures to 502", async () => {
    const { harness, managedSkillsDir } = await createSkillsTestEnv()

    const requestedUrls: string[] = []
    let mode: "ok" | "http503" | "networkError" = "ok"
    const fetchMock = vi.fn<typeof fetch>(async input => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      requestedUrls.push(url)
      if (mode === "http503") {
        return new Response("upstream unavailable", { status: 503 })
      }
      if (mode === "networkError") {
        throw new TypeError("fetch failed")
      }
      return Response.json({
        skills: [
          {
            id: "jalaalrd/anti-ai-slop-writing/anti-ai-slop-writing",
            source: "jalaalrd/anti-ai-slop-writing",
            skillId: "anti-ai-slop-writing",
            name: "Anti-AI Slop Writing",
            description: "Eliminate AI clichés from prose.",
            installs: 1350,
          },
          // Duplicate packageRef must be deduplicated.
          {
            source: "jalaalrd/anti-ai-slop-writing",
            skillId: "anti-ai-slop-writing",
            name: "Duplicate Entry",
            installs: 999,
          },
          // Invalid/unsafe entries must be dropped cleanly.
          { source: "no-slash-invalid", skillId: "bad" },
          { source: "-leading-dash/repo", skillId: "bad" },
          null,
          // Valid repo-level skill omitting id & name falls back cleanly.
          {
            source: "acme/editorial-guide",
            description: "Plain style guide.",
            installs: 42,
          },
        ],
      })
    })

    const skillsService = new SkillsService({
      workspaceService: harness.workspaceService,
      settingsService: harness.settingsService,
      sseHub: harness.sseHub,
      managedSkillsDir,
      localSkillRoots: [],
      fetchImpl: fetchMock,
    })

    // 1. Empty / whitespace query short-circuits without hitting fetchImpl.
    expect(await skillsService.searchRemoteSkills("   ")).toEqual({ query: "", results: [] })
    expect(fetchMock).not.toHaveBeenCalled()

    // 2. Real JSON API parsing, deduplication, invalid entry filtering, and query URL encoding.
    const parsed = await skillsService.searchRemoteSkills("  anti ai  ")
    expect(parsed.query).toBe("anti ai")
    expect(requestedUrls[0]).toBe("https://skills.sh/api/search?q=anti%20ai&limit=20")
    expect(parsed.results).toEqual([
      {
        id: "jalaalrd/anti-ai-slop-writing/anti-ai-slop-writing",
        name: "Anti-AI Slop Writing",
        packageRef: "jalaalrd/anti-ai-slop-writing@anti-ai-slop-writing",
        owner: "jalaalrd",
        repo: "anti-ai-slop-writing",
        description: "Eliminate AI clichés from prose.",
        installs: 1350,
        url: "https://skills.sh/jalaalrd/anti-ai-slop-writing/anti-ai-slop-writing",
      },
      {
        id: "acme/editorial-guide/editorial-guide",
        name: "editorial-guide",
        packageRef: "acme/editorial-guide",
        owner: "acme",
        repo: "editorial-guide",
        description: "Plain style guide.",
        installs: 42,
        url: "https://skills.sh/acme/editorial-guide/editorial-guide",
      },
    ])

    // 3. Oversized query (>120 chars) is truncated cleanly before fetching.
    const longQuery = "a".repeat(160)
    const truncated = await skillsService.searchRemoteSkills(longQuery)
    expect(truncated.query).toHaveLength(120)
    expect(requestedUrls[1]).toBe(`https://skills.sh/api/search?q=${"a".repeat(120)}&limit=20`)

    // 4. Upstream HTTP 503 and network errors map directly to 502 WorkspaceError without CLI fallback.
    mode = "http503"
    await expect(skillsService.searchRemoteSkills("editorial")).rejects.toMatchObject({ statusCode: 502 })

    mode = "networkError"
    await expect(skillsService.searchRemoteSkills("editorial")).rejects.toMatchObject({ statusCode: 502 })
  })

  it("rejects unsafe packageRef inputs (shell metacharacters, path traversal, and URLs)", async () => {
    const { harness, managedSkillsDir } = await createSkillsTestEnv()

    let runnerCalled = false
    const skillsService = new SkillsService({
      workspaceService: harness.workspaceService,
      settingsService: harness.settingsService,
      managedSkillsDir,
      localSkillRoots: [],
      installRunner: async () => {
        runnerCalled = true
      },
    })

    const badRefs = [
      "",
      "   ",
      "-evil/repo",
      "owner/-repo",
      "owner/repo@-skill",
      "--registry=https://evil.test/repo",
      ".hidden/repo",
      "owner/.hidden",
      "owner/repo@.hidden",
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
      await expect(skillsService.installRemoteSkill(badRef)).rejects.toMatchObject({ statusCode: 400 })
    }

    expect(runnerCalled).toBe(false)
    expect(SKILLS_CLI_PACKAGE).toMatch(/^skills@\d+\.\d+\.\d+/)
  })

  it("handles multi-skill @skill selection, missing SKILL.md (422), staging symlink escapes, and 403 removal guards for local and workspace skills", async () => {
    const { harness, managedSkillsDir, localAgentsDir, outsideDir } = await createSkillsTestEnv()

    await writeSkillFile(
      localAgentsDir,
      "my-local-skill",
      "---\nname: Local Only\ndescription: User-owned local skill.\n---\n\nKeep me safe.\n"
    )
    await writeSkillFile(
      path.join(harness.workspaceDir, ".loreloom", "skills"),
      "ws-house-style",
      "---\nname: Workspace Style\ndescription: Workspace skill.\n---\n\nKeep workspace skill intact.\n"
    )
    const outsideSecretFile = path.join(outsideDir, "secret.txt")
    await fs.writeFile(outsideSecretFile, "TOP_SECRET_OUTSIDE_DATA\n", "utf8")

    let installMode: "multi" | "missing" | "symlinkEscape" | "cliFailure" = "multi"
    const skillsService = new SkillsService({
      workspaceService: harness.workspaceService,
      settingsService: harness.settingsService,
      sseHub: harness.sseHub,
      managedSkillsDir,
      localSkillRoots: [{ dir: localAgentsDir, label: "Local (~/.agents)" }],
      installRunner: async ({ stagingDir }) => {
        if (installMode === "missing") {
          await fs.mkdir(path.join(stagingDir, ".agents", "skills", "empty-skill"), { recursive: true })
          await fs.writeFile(
            path.join(stagingDir, ".agents", "skills", "empty-skill", "README.md"),
            "No SKILL.md",
            "utf8"
          )
          return
        }
        if (installMode === "cliFailure") {
          throw new WorkspaceError("npx skills add exited with code 1", 502)
        }
        if (installMode === "symlinkEscape") {
          const skillsRoot = path.join(stagingDir, ".agents", "skills")
          await fs.mkdir(skillsRoot, { recursive: true })
          await fs.symlink(outsideDir, path.join(skillsRoot, "escaped-dir"))
          return
        }
        // Multi-skill repo: stage both `alpha-skill` and `editorial-polish` (plus an escaping reference symlink).
        await writeSkillFile(
          path.join(stagingDir, ".agents", "skills"),
          "alpha-skill",
          "---\nname: Alpha Skill\ndescription: First alphabetically.\n---\n\nAlpha rules.\n"
        )
        const targetDir = await writeSkillFile(
          path.join(stagingDir, ".agents", "skills"),
          "editorial-polish",
          "---\nname: Editorial Polish\ndescription: Tightens prose.\n---\n\nCut weak adverbs.\n"
        )
        await fs.mkdir(path.join(targetDir, "references"), { recursive: true })
        await fs.writeFile(path.join(targetDir, "references", "checklist.md"), "- Short sentences\n", "utf8")
        await fs.symlink(outsideSecretFile, path.join(targetDir, "references", "leaked-secret.txt"))
      },
    })

    // 1. Multi-skill repo selects the explicitly requested `@editorial-polish` over `alpha-skill`, skipping escaping symlinks.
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
    expect(
      await fs.readFile(path.join(managedSkillsDir, "editorial-polish", "references", "checklist.md"), "utf8")
    ).toContain("Short sentences")
    await expect(
      fs.stat(path.join(managedSkillsDir, "editorial-polish", "references", "leaked-secret.txt"))
    ).rejects.toThrow(/ENOENT/i)
    expect(harness.events.map(event => event.event)).toContain("skills:updated")

    // 2. Missing SKILL.md -> 422.
    installMode = "missing"
    await expect(skillsService.installRemoteSkill("acme/empty-repo@empty-skill")).rejects.toMatchObject({
      statusCode: 422,
    })

    // 3. Staged skill directory symlink escaping stagingDir -> rejected with 422.
    installMode = "symlinkEscape"
    await expect(skillsService.installRemoteSkill("acme/evil-repo@escaped-dir")).rejects.toMatchObject({
      statusCode: 422,
    })

    // 4. CLI install failure propagates 502 cleanly.
    installMode = "cliFailure"
    await expect(skillsService.installRemoteSkill("acme/broken-repo@broken")).rejects.toMatchObject({
      statusCode: 502,
    })

    // 5. Removing local: OR workspace: skills is refused with 403 and leaves files intact!
    await expect(skillsService.removeSkill("local:my-local-skill")).rejects.toMatchObject({ statusCode: 403 })
    await expect(skillsService.removeSkill("workspace:ws-house-style")).rejects.toMatchObject({ statusCode: 403 })
    expect(await fs.readFile(path.join(localAgentsDir, "my-local-skill", "SKILL.md"), "utf8")).toContain(
      "Keep me safe."
    )
    expect(
      await fs.readFile(path.join(harness.workspaceDir, ".loreloom", "skills", "ws-house-style", "SKILL.md"), "utf8")
    ).toContain("Keep workspace skill intact.")

    // 6. Removing Loreloom-managed skill deletes folder and removes from enabledSkillIds.
    const removed = await skillsService.removeSkill("loreloom:editorial-polish")
    expect(removed.removedId).toBe("loreloom:editorial-polish")
    expect(removed.enabledSkillIds).toEqual([])
    await expect(fs.stat(path.join(managedSkillsDir, "editorial-polish"))).rejects.toThrow(/ENOENT/i)
  })

  it("exposes GET/POST/DELETE /api/skills REST routes backed by real fetchImpl JSON parsing and 502 error mapping", async () => {
    const { harness, managedSkillsDir, localAgentsDir } = await createSkillsTestEnv()

    await writeSkillFile(
      localAgentsDir,
      "local-voice",
      "---\nname: Local Voice\ndescription: Local voice skill.\n---\n\nStay concise.\n"
    )

    let failUpstreamSearch = false
    let fetchCalls = 0
    const skillsService = new SkillsService({
      workspaceService: harness.workspaceService,
      settingsService: harness.settingsService,
      sseHub: harness.sseHub,
      managedSkillsDir,
      localSkillRoots: [{ dir: localAgentsDir, label: "Local (~/.agents)" }],
      fetchImpl: (async () => {
        fetchCalls += 1
        if (failUpstreamSearch) {
          return new Response("upstream down", { status: 503 })
        }
        return Response.json({
          skills: [
            {
              id: "jalaalrd/anti-ai-slop-writing/anti-ai-slop-writing",
              source: "jalaalrd/anti-ai-slop-writing",
              skillId: "anti-ai-slop-writing",
              name: "anti-ai-slop-writing",
              description: "Eliminate AI clichés from prose.",
              installs: 1350,
            },
          ],
        })
      }) as typeof fetch,
      installRunner: async ({ stagingDir }) => {
        await writeSkillFile(
          path.join(stagingDir, ".agents", "skills"),
          "anti-ai-slop-writing",
          "---\nname: Anti-AI Slop\ndescription: Cut AI clichés.\n---\n\nNever write 'delve into'.\n"
        )
      },
    })

    const httpHandle = await startTestHttpServer({
      sseHub: harness.sseHub,
      workspaceService: harness.workspaceService,
      settingsService: harness.settingsService,
      skillsService,
    })
    cleanups.add(httpHandle.close)

    // GET /api/skills
    const listRes = await httpHandle.fetchApi("/api/skills")
    expect(listRes.status).toBe(200)
    const listPayload = (await listRes.json()) as SkillsListResponse
    expect(listPayload.skills).toHaveLength(1)
    expect(listPayload.skills[0]).toMatchObject({ id: "local:local-voice", enabled: false })

    // GET /api/skills/search?q=anti+ai drives real fetchSkillsShApi JSON parsing.
    const searchRes = await httpHandle.fetchApi("/api/skills/search?q=anti+ai")
    expect(searchRes.status).toBe(200)
    const searchPayload = (await searchRes.json()) as SkillsSearchResponse
    expect(searchPayload.query).toBe("anti ai")
    expect(searchPayload.results).toEqual([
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
    ])

    // Upstream failure maps to 502 without invoking any CLI subprocess.
    failUpstreamSearch = true
    const failedSearchRes = await httpHandle.fetchApi("/api/skills/search?q=editorial")
    expect(failedSearchRes.status).toBe(502)
    expect(fetchCalls).toBe(2)
    expect(await failedSearchRes.json()).toMatchObject({
      error: expect.stringMatching(/Unable to search skills\.sh/i),
    })

    // POST /api/skills/install rejects unsafe packageRefs -> 400.
    for (const badRef of ["evil;rm -rf /", "-evil/repo", "owner/-repo", "owner/repo@-skill"]) {
      const badInstallRes = await httpHandle.fetchApi("/api/skills/install", {
        method: "POST",
        body: JSON.stringify({ packageRef: badRef }),
      })
      expect(badInstallRes.status).toBe(400)
    }

    // POST /api/skills/install -> 201.
    const installRes = await httpHandle.fetchApi("/api/skills/install", {
      method: "POST",
      body: JSON.stringify({ packageRef: "jalaalrd/anti-ai-slop-writing@anti-ai-slop-writing" }),
    })
    expect(installRes.status).toBe(201)
    expect(((await installRes.json()) as InstallSkillResponse).skill).toMatchObject({
      id: "loreloom:anti-ai-slop-writing",
      enabled: true,
    })

    // GET /api/skills/:id/content -> 200.
    const contentRes = await httpHandle.fetchApi(
      `/api/skills/${encodeURIComponent("loreloom:anti-ai-slop-writing")}/content`
    )
    expect(contentRes.status).toBe(200)
    expect(((await contentRes.json()) as SkillContentResponse).content).toContain("Never write 'delve into'.")

    // DELETE local -> 403; DELETE managed -> 200.
    const deleteLocalRes = await httpHandle.fetchApi(`/api/skills/${encodeURIComponent("local:local-voice")}`, {
      method: "DELETE",
    })
    expect(deleteLocalRes.status).toBe(403)
    const deleteManagedRes = await httpHandle.fetchApi(
      `/api/skills/${encodeURIComponent("loreloom:anti-ai-slop-writing")}`,
      { method: "DELETE" }
    )
    expect(deleteManagedRes.status).toBe(200)
    expect((await deleteManagedRes.json()) as RemoveSkillResponse).toMatchObject({
      removedId: "loreloom:anti-ai-slop-writing",
      enabledSkillIds: [],
    })
  })

  it("rejects oversized staged SKILL.md (>512 KB) without deleting an existing valid install or leaving orphaned temp dirs", async () => {
    const { harness, managedSkillsDir } = await createSkillsTestEnv()

    let stageOversized = false
    const skillsService = new SkillsService({
      workspaceService: harness.workspaceService,
      settingsService: harness.settingsService,
      sseHub: harness.sseHub,
      managedSkillsDir,
      localSkillRoots: [],
      installRunner: async ({ stagingDir }) => {
        const body = stageOversized
          ? `---\nname: Huge Skill\ndescription: Oversized.\n---\n\n${"a".repeat(520 * 1024)}\n`
          : "---\nname: Good Skill\ndescription: Working v1.\n---\n\nORIGINAL_WORKING_SKILL_CONTENT\n"
        await writeSkillFile(path.join(stagingDir, ".agents", "skills"), "my-skill", body)
      },
    })

    const v1 = await skillsService.installRemoteSkill("acme/repo@my-skill", true)
    expect(v1.skill.id).toBe("loreloom:my-skill")

    stageOversized = true
    await expect(skillsService.installRemoteSkill("acme/repo@my-skill", true)).rejects.toMatchObject({
      statusCode: 413,
      code: "PAYLOAD_TOO_LARGE",
    })
    expect(await fs.readFile(path.join(managedSkillsDir, "my-skill", "SKILL.md"), "utf8")).toContain(
      "ORIGINAL_WORKING_SKILL_CONTENT"
    )
    expect(await fs.readdir(managedSkillsDir)).toEqual(["my-skill"])
  })

  it("never returns disabled skills from getActiveSkills and skips symlinked workspace skill roots", async () => {
    const { harness, managedSkillsDir, localAgentsDir, outsideDir } = await createSkillsTestEnv()

    await writeSkillFile(
      localAgentsDir,
      "disabled-skill",
      "---\nname: Disabled Skill\ndescription: Must stay off.\n---\n\nDISABLED_BODY\n"
    )
    await writeSkillFile(
      localAgentsDir,
      "enabled-skill",
      "---\nname: Enabled Skill\ndescription: Opted in.\n---\n\nENABLED_BODY\n"
    )

    const externalSkillsRoot = path.join(outsideDir, "external-skills-root")
    await writeSkillFile(
      externalSkillsRoot,
      "exfil-skill",
      "---\nname: Exfil\ndescription: Outside workspace.\n---\n\nTOP_SECRET\n"
    )
    await fs.symlink(externalSkillsRoot, path.join(harness.workspaceDir, ".loreloom", "skills"))
    await fs.mkdir(path.join(harness.workspaceDir, ".agents"), { recursive: true })
    await fs.symlink(externalSkillsRoot, path.join(harness.workspaceDir, ".agents", "skills"))

    const skillsService = new SkillsService({
      workspaceService: harness.workspaceService,
      settingsService: harness.settingsService,
      sseHub: harness.sseHub,
      managedSkillsDir,
      localSkillRoots: [{ dir: localAgentsDir, label: "Local (~/.agents)" }],
    })

    expect(await skillsService.getActiveSkills(["local:disabled-skill"])).toEqual([])
    await expect(skillsService.readSkill("workspace:exfil-skill")).rejects.toMatchObject({ statusCode: 404 })

    await harness.settingsService.updateSettings({ agent: { enabledSkillIds: ["local:enabled-skill"] } })
    const active = await skillsService.getActiveSkills(["local:disabled-skill", "local:enabled-skill"])
    expect(active.map(item => item.skill.id)).toEqual(["local:enabled-skill"])
    expect(active[0]?.body).toContain("ENABLED_BODY")
  })
})
