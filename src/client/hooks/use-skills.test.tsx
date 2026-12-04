import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it } from "vitest"
import type { InstallSkillResponse, RemoveSkillResponse, SkillsListResponse } from "@shared/api-contracts"
import type { DiscoveredSkill } from "@shared/domain-types"
import { useSkills } from "@/hooks/use-skills"
import { createClientTestWrapper, createFakeTransport } from "@/test-utils/fake-transport"

const noop = () => {}

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = noop
  let reject: (reason?: unknown) => void = noop
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeSkill(id: string, name: string): DiscoveredSkill {
  return {
    id,
    name,
    description: `${name} description`,
    source: "loreloom",
    sourceLabel: "Loreloom",
    filePath: `/skills/${id}/SKILL.md`,
    directoryPath: `/skills/${id}`,
    removable: true,
    enabled: true,
  }
}

function makeSkillsList(skills: DiscoveredSkill[]): SkillsListResponse {
  return {
    skills,
    enabledSkillIds: skills.map(s => s.id),
    managedSkillsDir: "/home/user/.config/loreloom/skills",
    updatedAt: "2026-01-01T00:00:00.000Z",
  }
}

describe("useSkills sequencing and workspace switch hardening (NEW-7)", () => {
  afterEach(() => {
    cleanup()
  })

  it("prevents a stale listSkills response from reverting installed skills or overwriting a switched workspace", async () => {
    const staleRefreshDeferred = createDeferred<SkillsListResponse>()
    const wsBListDeferred = createDeferred<SkillsListResponse>()
    const installDeferred = createDeferred<InstallSkillResponse>()

    const skillA = makeSkill("skill-a", "Skill A")
    const skillInstalled = makeSkill("skill-new", "Skill New")
    const skillB = makeSkill("skill-b", "Skill B")

    let listCallCount = 0
    const transport = createFakeTransport({
      listSkills: async () => {
        listCallCount += 1
        if (listCallCount === 1) {
          return makeSkillsList([skillA])
        }
        if (listCallCount === 2) {
          return staleRefreshDeferred.promise
        }
        return wsBListDeferred.promise
      },
      installSkill: async () => installDeferred.promise,
      removeSkill: async (skillId): Promise<RemoveSkillResponse> => ({
        removedId: skillId,
        skills: [],
        enabledSkillIds: [],
      }),
    })
    const wrapper = createClientTestWrapper({ transport, autoStartSse: false })

    const { result, rerender } = renderHook(
      ({ workspacePath }: { workspacePath: string }) =>
        useSkills({
          workspacePath,
          enabledSkillIds: ["skill-a", "skill-new", "skill-b"],
        }),
      {
        wrapper,
        initialProps: { workspacePath: "/ws-a" },
      }
    )

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false)
      expect(result.current.skills.map(s => s.id)).toEqual(["skill-a"])
    })

    // Start a slow refreshSkills (listCallCount = 2), then install a new skill which completes first.
    let refreshPromise: Promise<void> | undefined = undefined
    let installPromise: Promise<InstallSkillResponse | null> | undefined = undefined
    act(() => {
      refreshPromise = result.current.refreshSkills()
      installPromise = result.current.installSkill("acme/skill-new")
    })

    await act(async () => {
      installDeferred.resolve({
        skill: skillInstalled,
        skills: [skillA, skillInstalled],
        enabledSkillIds: ["skill-a", "skill-new"],
      })
      await installPromise
    })

    expect(result.current.skills.map(s => s.id)).toEqual(["skill-a", "skill-new"])

    // Stale refreshSkills resolves AFTER installSkill -> must NOT revert skill-new!
    await act(async () => {
      staleRefreshDeferred.resolve(makeSkillsList([skillA]))
      await refreshPromise
    })

    expect(result.current.skills.map(s => s.id)).toEqual(["skill-a", "skill-new"])
    expect(result.current.isLoading).toBe(false)

    // Switch workspace while an installSkill is in flight: Workspace A's install must not overwrite Workspace B.
    const staleInstallDeferred = createDeferred<InstallSkillResponse>()
    transport.installSkill = async () => staleInstallDeferred.promise

    let staleInstallPromise: Promise<InstallSkillResponse | null> | undefined = undefined
    act(() => {
      staleInstallPromise = result.current.installSkill("acme/ws-a-only")
    })

    rerender({ workspacePath: "/ws-b" })

    await act(async () => {
      wsBListDeferred.resolve(makeSkillsList([skillB]))
    })

    await waitFor(() => {
      expect(result.current.skills.map(s => s.id)).toEqual(["skill-b"])
    })

    await act(async () => {
      staleInstallDeferred.resolve({
        skill: makeSkill("ws-a-only", "WS A Only"),
        skills: [skillA, makeSkill("ws-a-only", "WS A Only")],
        enabledSkillIds: ["skill-a", "ws-a-only"],
      })
      await staleInstallPromise
    })

    expect(result.current.skills.map(s => s.id)).toEqual(["skill-b"])
  })
})
