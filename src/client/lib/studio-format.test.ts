import { describe, expect, it } from "vitest"
import { abbreviateHomePath } from "@/lib/studio-format"

describe("home path abbreviation", () => {
  it("abbreviates POSIX home directory prefixes and exact matches", () => {
    expect(abbreviateHomePath("/home/alice", "/home/alice")).toBe("~")
    expect(abbreviateHomePath("/home/alice/", "/home/alice")).toBe("~/")
    expect(abbreviateHomePath("/home/alice/fun/loreloom/post.md", "/home/alice")).toBe("~/fun/loreloom/post.md")
    expect(abbreviateHomePath("/home/alice/fun/loreloom/post.md", "/home/alice/")).toBe("~/fun/loreloom/post.md")
  })

  it("does not match sibling POSIX directories with shared prefixes", () => {
    expect(abbreviateHomePath("/home/alice2/docs/post.md", "/home/alice")).toBe("/home/alice2/docs/post.md")
    expect(abbreviateHomePath("/var/tmp/post.md", "/home/alice")).toBe("/var/tmp/post.md")
  })

  it("abbreviates Windows home directory prefixes case-insensitively", () => {
    expect(abbreviateHomePath(String.raw`C:\Users\Alice`, String.raw`C:\Users\Alice`)).toBe("~")
    expect(abbreviateHomePath(String.raw`c:\users\alice\Documents\post.md`, `${String.raw`C:\Users\Alice`}\\`)).toBe(
      String.raw`~\Documents\post.md`
    )
    expect(abbreviateHomePath(String.raw`C:\Users\Alice2\Documents\post.md`, String.raw`C:\Users\Alice`)).toBe(
      String.raw`C:\Users\Alice2\Documents\post.md`
    )
  })

  it("leaves paths unchanged when homePath is empty or root", () => {
    expect(abbreviateHomePath("/home/alice/post.md", null)).toBe("/home/alice/post.md")
    expect(abbreviateHomePath("/home/alice/post.md", undefined)).toBe("/home/alice/post.md")
    expect(abbreviateHomePath("/home/alice/post.md", "")).toBe("/home/alice/post.md")
    expect(abbreviateHomePath("/home/alice/post.md", "/")).toBe("/home/alice/post.md")
    expect(abbreviateHomePath(String.raw`C:\Users\Alice\post.md`, `${String.raw`C:`}\\`)).toBe(
      String.raw`C:\Users\Alice\post.md`
    )
  })
})
