import { describe, expect, it } from "vitest"
import {
  parseServerReadyLine,
  parseWslDistroList,
  quotePosixShellArg,
  resolveAsarUnpackedPath,
  windowsPathToWslPath,
} from "./wsl-utils.js"

function encodeUtf16LeWithBom(text: string): Buffer {
  return Buffer.concat([Buffer.from([255, 254]), Buffer.from(text, "utf16le")])
}

describe("wsl-utils", () => {
  it("parses UTF-16LE (with and without BOM) and UTF-8 wsl.exe -l -q output while filtering Docker distros", () => {
    const bomBuffer = encodeUtf16LeWithBom("Ubuntu-24.04\r\ndocker-desktop\r\ndocker-desktop-data\r\nDebian\r\n\r\n")
    expect(parseWslDistroList(bomBuffer)).toEqual(["Ubuntu-24.04", "Debian"])

    const bomlessUtf16Buffer = Buffer.from("Ubuntu\r\n  Arch  \r\nDocker-Desktop\r\nUbuntu\r\n", "utf16le")
    expect(parseWslDistroList(bomlessUtf16Buffer)).toEqual(["Ubuntu", "Arch"])

    const utf8Buffer = Buffer.from("Fedora\n\ndocker-desktop-data\nUbuntu-22.04\n", "utf8")
    expect(parseWslDistroList(utf8Buffer)).toEqual(["Fedora", "Ubuntu-22.04"])

    // Guard against UTF-16LE text naively decoded as UTF-8 containing NUL bytes and BOM.
    const dirtyString = "\uFEFFU\0b\0u\0n\0t\0u\0\r\0\n\0"
    expect(parseWslDistroList(dirtyString)).toEqual(["Ubuntu"])
  })

  it("converts Windows drive paths and WSL UNC paths to POSIX WSL paths", () => {
    expect(windowsPathToWslPath(String.raw`C:\Users\Ada\Loreloom\dist\server\index.js`)).toBe(
      "/mnt/c/Users/Ada/Loreloom/dist/server/index.js"
    )
    expect(windowsPathToWslPath("D:/Projects/Writing Studio")).toBe("/mnt/d/Projects/Writing Studio")
    expect(windowsPathToWslPath(String.raw`\\?\E:\loreloom\app`)).toBe("/mnt/e/loreloom/app")
    expect(windowsPathToWslPath("C:\\")).toBe("/mnt/c")

    expect(windowsPathToWslPath(String.raw`\\wsl.localhost\Ubuntu-24.04\home\ada\notes`)).toBe("/home/ada/notes")
    expect(windowsPathToWslPath(String.raw`\\wsl$\Debian\srv\loreloom\index.js`)).toBe("/srv/loreloom/index.js")
    expect(windowsPathToWslPath(String.raw`\\wsl.localhost\Ubuntu`)).toBe("/")
    expect(windowsPathToWslPath(String.raw`\\wsl.localhost\Ubuntu\home\ada\notes`, { expectedDistro: "ubuntu" })).toBe(
      "/home/ada/notes"
    )
    expect(() =>
      windowsPathToWslPath(String.raw`\\wsl.localhost\OtherDistro\home\ada\notes`, { expectedDistro: "Ubuntu" })
    ).toThrow(/belongs to distro "OtherDistro", expected "Ubuntu"/)
    expect(() =>
      windowsPathToWslPath(String.raw`\\wsl$\Debian\srv\loreloom\index.js`, { expectedDistro: "Ubuntu" })
    ).toThrow(/belongs to distro "Debian", expected "Ubuntu"/)

    expect(windowsPathToWslPath("/home/ada/notes")).toBe("/home/ada/notes")
    expect(() => windowsPathToWslPath("")).toThrow(/cannot be empty/i)
    expect(() => windowsPathToWslPath(String.raw`relative\path`)).toThrow(/Unable to convert/)
  })

  it("parses LORELOOM_READY stdout lines and rejects non-loopback, mismatched-port, or malformed lines", () => {
    expect(
      parseServerReadyLine('LORELOOM_READY {"url":"http://127.0.0.1:41234","port":41234,"mode":"production"}')
    ).toEqual({
      url: "http://127.0.0.1:41234",
      port: 41234,
      mode: "production",
    })

    expect(
      parseServerReadyLine('  LORELOOM_READY {"url":"http://localhost:3141","port":3141,"mode":"development"}  \r')
    ).toEqual({
      url: "http://localhost:3141",
      port: 3141,
      mode: "development",
    })

    expect(
      parseServerReadyLine('LORELOOM_READY {"url":"http://[::1]:41235","port":41235,"mode":"production"}')
    ).toEqual({
      url: "http://[::1]:41235",
      port: 41235,
      mode: "production",
    })

    expect(parseServerReadyLine("Loreloom (production) listening at http://127.0.0.1:41234")).toBeNull()
    expect(parseServerReadyLine("LORELOOM_READY {bad-json")).toBeNull()
    expect(
      parseServerReadyLine('LORELOOM_READY {"url":"ftp://127.0.0.1:3141","port":3141,"mode":"production"}')
    ).toBeNull()
    expect(
      parseServerReadyLine('LORELOOM_READY {"url":"https://127.0.0.1:3141","port":3141,"mode":"production"}')
    ).toBeNull()
    expect(
      parseServerReadyLine('LORELOOM_READY {"url":"https://evil.example:3141","port":3141,"mode":"production"}')
    ).toBeNull()
    expect(
      parseServerReadyLine('LORELOOM_READY {"url":"http://192.168.1.5:3141","port":3141,"mode":"production"}')
    ).toBeNull()
    expect(
      parseServerReadyLine('LORELOOM_READY {"url":"http://127.0.0.1:3141","port":3142,"mode":"production"}')
    ).toBeNull()
    expect(
      parseServerReadyLine('LORELOOM_READY {"url":"http://127.0.0.1:3141/evil","port":3141,"mode":"production"}')
    ).toBeNull()
    expect(parseServerReadyLine('LORELOOM_READY {"url":"http://127.0.0.1:0","port":0,"mode":"production"}')).toBeNull()
    expect(
      parseServerReadyLine('LORELOOM_READY {"url":"http://127.0.0.1:3141","port":3141,"mode":"staging"}')
    ).toBeNull()
  })

  it("maps app.asar paths to app.asar.unpacked and quotes POSIX shell arguments safely", () => {
    expect(resolveAsarUnpackedPath(String.raw`C:\Program Files\Loreloom\resources\app.asar\dist\server\index.js`)).toBe(
      String.raw`C:\Program Files\Loreloom\resources\app.asar.unpacked\dist\server\index.js`
    )
    expect(resolveAsarUnpackedPath("/opt/Loreloom/resources/app.asar/dist/server/index.js")).toBe(
      "/opt/Loreloom/resources/app.asar.unpacked/dist/server/index.js"
    )
    expect(quotePosixShellArg("/mnt/c/Users/O'Brien/Loreloom/index.js")).toBe(
      String.raw`'/mnt/c/Users/O'\''Brien/Loreloom/index.js'`
    )
  })
})
