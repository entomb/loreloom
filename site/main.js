const win = globalThis
const doc = globalThis.document
const nav = globalThis.navigator
const fetchApi = globalThis.fetch

const REPO_API_LATEST = "https://api.github.com/repos/entomb/loreloom/releases/latest"
const REPO_RELEASES_LATEST = "https://github.com/entomb/loreloom/releases/latest"

const ASSET_PATTERNS = {
  "mac-dmg": /-mac-arm64\.dmg$/i,
  "win-setup": /-win-x64-setup\.exe$/i,
  "win-portable": /-win-x64-portable\.exe$/i,
  "linux-deb-amd64": /-linux-amd64\.deb$/i,
  "linux-deb-arm64": /-linux-arm64\.deb$/i,
  "linux-appimage": /-linux-x86_64\.AppImage$/i,
}

const OS_META = {
  mac: {
    label: "macOS",
    primaryAssetKey: "mac-dmg",
    rowPlatform: "mac",
  },
  win: {
    label: "Windows",
    primaryAssetKey: "win-setup",
    rowPlatform: "win",
  },
  linux: {
    label: "Linux",
    primaryAssetKey: "linux-appimage",
    rowPlatform: "linux-appimage",
  },
}

function detectClientOs() {
  if (!nav) return null
  const uaDataPlatform = nav.userAgentData && nav.userAgentData.platform
  const raw = `${uaDataPlatform || ""} ${nav.platform || ""} ${nav.userAgent || ""}`.toLowerCase()

  if (raw.includes("mac") || raw.includes("darwin")) return "mac"
  if (raw.includes("win")) return "win"
  if (raw.includes("linux") && !raw.includes("android")) return "linux"
  return null
}

function applyDetectedOsUi(osKey) {
  if (!doc || !osKey || !OS_META[osKey]) return

  const meta = OS_META[osKey]
  const heroBtn = doc.getElementById("hero-download-btn")
  if (heroBtn) {
    heroBtn.textContent = `Download for ${meta.label}`
  }

  const row = doc.querySelector(`#release-rows .download-row[data-platform="${meta.rowPlatform}"]`)
  if (row) {
    row.classList.add("is-recommended")
    const platformSlot = row.querySelector(".download-platform")
    if (platformSlot && !platformSlot.querySelector(".os-tag")) {
      const tag = doc.createElement("span")
      tag.className = "os-tag"
      tag.textContent = "Detected"
      platformSlot.appendChild(tag)
    }
  }
}

async function resolveLatestRelease(osKey) {
  if (!doc || typeof fetchApi !== "function") return

  const statusEl = doc.getElementById("release-status")
  const releasePageLink = doc.getElementById("release-page-link")
  const heroBtn = doc.getElementById("hero-download-btn")

  try {
    const response = await fetchApi(REPO_API_LATEST, {
      headers: { Accept: "application/vnd.github+json" },
    })
    if (!response.ok) return

    const release = await response.json()
    const assets = Array.isArray(release.assets) ? release.assets : []
    const tag = typeof release.tag_name === "string" ? release.tag_name : ""
    const releaseUrl = typeof release.html_url === "string" ? release.html_url : REPO_RELEASES_LATEST

    if (releasePageLink) {
      releasePageLink.href = releaseUrl
    }

    const matchedUrls = {}
    const rows = doc.querySelectorAll(".download-row[data-asset-key]")
    for (const row of rows) {
      const key = row.getAttribute("data-asset-key")
      const pattern = key ? ASSET_PATTERNS[key] : null
      if (!pattern) continue

      const asset = assets.find(item => typeof item.name === "string" && pattern.test(item.name))
      if (asset && typeof asset.browser_download_url === "string") {
        row.href = asset.browser_download_url
        row.title = asset.name
        matchedUrls[key] = asset.browser_download_url
      } else {
        row.href = releaseUrl
      }
    }

    if (statusEl && tag) {
      statusEl.textContent = ""
      const prefix = doc.createTextNode("Release ")
      const code = doc.createElement("code")
      code.textContent = tag
      const suffix = doc.createTextNode(" from ")
      const link = doc.createElement("a")
      link.href = releaseUrl
      link.target = "_blank"
      link.rel = "noopener noreferrer"
      link.textContent = "GitHub Releases"
      statusEl.append(prefix, code, suffix, link, doc.createTextNode("."))
    }

    if (heroBtn && osKey && OS_META[osKey]) {
      const directUrl = matchedUrls[OS_META[osKey].primaryAssetKey]
      if (directUrl) {
        heroBtn.href = directUrl
      }
    }
  } catch {
    // Keep fallback links pointing to #download and GitHub Releases when offline or unpublished.
  }
}

function setupQuickstartCopy() {
  if (!doc) return

  const copyBtn = doc.getElementById("copy-quickstart")
  const codeEl = doc.getElementById("quickstart-code")
  const statusEl = doc.getElementById("copy-status")
  if (!copyBtn || !codeEl) return

  let resetTimer = null

  copyBtn.addEventListener("click", async () => {
    const text = codeEl.textContent || ""
    try {
      if (nav && nav.clipboard && nav.clipboard.writeText) {
        await nav.clipboard.writeText(text)
      } else {
        const helper = doc.createElement("textarea")
        helper.value = text
        helper.setAttribute("readonly", "")
        helper.style.position = "absolute"
        helper.style.left = "-9999px"
        doc.body.appendChild(helper)
        helper.select()
        doc.execCommand("copy")
        helper.remove()
      }
      copyBtn.textContent = "Copied"
      if (statusEl) statusEl.textContent = "Quick start commands copied."
    } catch {
      copyBtn.textContent = "Select & copy"
    }

    if (resetTimer) win.clearTimeout(resetTimer)
    resetTimer = win.setTimeout(() => {
      copyBtn.textContent = "Copy"
      if (statusEl) statusEl.textContent = ""
    }, 1800)
  })
}

const detectedOs = detectClientOs()
applyDetectedOsUi(detectedOs)
resolveLatestRelease(detectedOs)
setupQuickstartCopy()
