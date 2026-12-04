const win = globalThis
const doc = globalThis.document
const nav = globalThis.navigator
const fetchApi = globalThis.fetch
const UrlCtor = globalThis.URL

const REPO_API_LATEST = "https://api.github.com/repos/entomb/loreloom/releases/latest"
const REPO_RELEASES_LATEST = "https://github.com/entomb/loreloom/releases/latest"
const REPO_RELEASES_PATH_PREFIX = "/entomb/loreloom/releases/"
const ALLOWED_GITHUB_ASSET_HOSTS = new Set(["objects.githubusercontent.com", "release-assets.githubusercontent.com"])

function isAllowedGitHubReleaseUrl(rawUrl, allowAssetHosts = false) {
  if (typeof rawUrl !== "string" || typeof UrlCtor !== "function") {
    return false
  }
  try {
    const parsed = new UrlCtor(rawUrl.trim())
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port !== "") {
      return false
    }
    const host = parsed.hostname.toLowerCase()
    if (host === "github.com") {
      return parsed.pathname.toLowerCase().startsWith(REPO_RELEASES_PATH_PREFIX)
    }
    return allowAssetHosts && ALLOWED_GITHUB_ASSET_HOSTS.has(host) && parsed.pathname.length > 1
  } catch {
    return false
  }
}

const ASSET_PATTERNS = {
  "mac-dmg": /-mac-arm64\.dmg$/i,
  "win-setup": /-win-x64-setup\.exe$/i,
  "win-portable": /-win-x64-portable\.exe$/i,
  "linux-deb-amd64": /-linux-amd64\.deb$/i,
  "linux-deb-arm64": /-linux-arm64\.deb$/i,
  "linux-appimage": /-linux-x86_64\.AppImage$/i,
}

const ASSET_SUFFIXES = {
  "mac-dmg": "mac-arm64.dmg",
  "win-setup": "win-x64-setup.exe",
  "win-portable": "win-x64-portable.exe",
  "linux-deb-amd64": "linux-amd64.deb",
  "linux-deb-arm64": "linux-arm64.deb",
  "linux-appimage": "linux-x86_64.AppImage",
}

function buildDirectAssetUrl(tag, assetKey) {
  const suffix = ASSET_SUFFIXES[assetKey]
  if (!suffix || typeof tag !== "string" || !/^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(tag.trim())) {
    return null
  }
  const normalizedTag = tag.trim().startsWith("v") ? tag.trim() : `v${tag.trim()}`
  return `https://github.com/entomb/loreloom/releases/download/${normalizedTag}/Loreloom-${normalizedTag}-${suffix}`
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

const STUDIO_VIEWS = {
  blueprint: {
    src: "assets/screenshots/light-blueprint.webp",
    alt: "Blueprint view showing thesis and nested section cards with sync status",
    width: 2000,
    height: 1250,
    title: "Blueprint.",
    desc: "Spec out your post as nested section cards with per-section prompts, word counts, and live heading sync.",
    accent: "sage",
  },
  diff: {
    src: "assets/screenshots/light-diff.webp",
    alt: "Diff Review view showing proposed section edits with rationale and Accept or Reject controls",
    width: 2600,
    height: 1625,
    title: "Diff Review.",
    desc: "Highlight a passage or target a section—every AI rewrite opens as an inline diff with rationale and Accept or Reject.",
    accent: "terracotta",
  },
  split: {
    src: "assets/screenshots/light-split.webp",
    alt: "Split view with Blueprint outline cards beside the live Markdown draft",
    width: 2000,
    height: 1250,
    title: "Split.",
    desc: "Blueprint outline cards on the left beside the rich or raw Markdown draft.",
    accent: "ochre",
  },
  history: {
    src: "assets/screenshots/light-history.webp",
    alt: "Article History drawer listing isolated Git versions, unified diff, and restore button",
    width: 1800,
    height: 1125,
    title: "History.",
    desc: "Isolated per-article version history with unified diffs and one-click restore.",
    accent: "ochre",
  },
  focus: {
    src: "assets/screenshots/light-zen.webp",
    alt: "Zen Focus mode hiding sidebars to leave only the Markdown prose and pending diff bar",
    width: 2000,
    height: 1250,
    title: "Zen Focus.",
    desc: "Distraction-free prose view that hides sidebars while keeping pending diff controls.",
    accent: "sage",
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

function setupStudioViews() {
  if (!doc) return

  const tablist = doc.querySelector(".view-tabs")
  const tabs = [...doc.querySelectorAll(".view-tab[data-view]")]
  const panel = doc.getElementById("view-panel")
  const img = doc.getElementById("view-img")
  const titleEl = doc.getElementById("view-title")
  const descEl = doc.getElementById("view-desc")
  const dotEl = doc.getElementById("view-caption-dot")

  if (!tablist || tabs.length === 0 || !panel || !img || !titleEl || !descEl || !dotEl) return

  let activeKey = "blueprint"
  let swapTimer = null

  const activateView = (key, moveFocus) => {
    const view = STUDIO_VIEWS[key]
    if (!view || key === activeKey) {
      if (moveFocus) {
        const target = tabs.find(t => t.getAttribute("data-view") === key)
        if (target) target.focus()
      }
      return
    }

    activeKey = key

    for (const tab of tabs) {
      const isSelected = tab.getAttribute("data-view") === key
      tab.classList.toggle("is-active", isSelected)
      tab.setAttribute("aria-selected", String(isSelected))
      tab.setAttribute("tabindex", isSelected ? "0" : "-1")
      if (isSelected) {
        panel.setAttribute("aria-labelledby", tab.id)
        if (moveFocus) tab.focus()
      }
    }

    titleEl.textContent = view.title
    descEl.textContent = view.desc
    dotEl.className = `view-caption-accent accent-dot-${view.accent}`

    if (swapTimer) win.clearTimeout(swapTimer)
    img.classList.add("is-swapping")
    img.width = view.width
    img.height = view.height
    img.alt = view.alt
    img.src = view.src

    swapTimer = win.setTimeout(() => {
      img.classList.remove("is-swapping")
    }, 120)
  }

  for (const tab of tabs) {
    tab.addEventListener("click", () => {
      const key = tab.getAttribute("data-view")
      if (key) activateView(key, false)
    })
  }

  tablist.addEventListener("keydown", event => {
    const currentIdx = tabs.indexOf(doc.activeElement)
    if (currentIdx === -1) return

    let nextIdx = -1
    if (event.key === "ArrowRight") {
      nextIdx = (currentIdx + 1) % tabs.length
    } else if (event.key === "ArrowLeft") {
      nextIdx = (currentIdx - 1 + tabs.length) % tabs.length
    } else if (event.key === "Home") {
      nextIdx = 0
    } else if (event.key === "End") {
      nextIdx = tabs.length - 1
    }

    if (nextIdx !== -1) {
      event.preventDefault()
      const key = tabs[nextIdx].getAttribute("data-view")
      if (key) activateView(key, true)
    }
  })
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
    if (heroBtn && isAllowedGitHubReleaseUrl(row.getAttribute("href"), true)) {
      heroBtn.href = row.href
    }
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
    const rawReleaseUrl = typeof release.html_url === "string" ? release.html_url.trim() : ""
    const releaseUrl = isAllowedGitHubReleaseUrl(rawReleaseUrl) ? rawReleaseUrl : REPO_RELEASES_LATEST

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
      const rawAssetUrl =
        asset && typeof asset.browser_download_url === "string" ? asset.browser_download_url.trim() : ""
      const inferredUrl = buildDirectAssetUrl(tag, key)
      if (asset && isAllowedGitHubReleaseUrl(rawAssetUrl, true)) {
        row.href = rawAssetUrl
        row.title = asset.name
        matchedUrls[key] = rawAssetUrl
      } else if (!asset && inferredUrl && isAllowedGitHubReleaseUrl(inferredUrl, true)) {
        row.href = inferredUrl
        row.title = `Loreloom-${tag.startsWith("v") ? tag : `v${tag}`}-${ASSET_SUFFIXES[key]}`
        matchedUrls[key] = inferredUrl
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
      if (directUrl && isAllowedGitHubReleaseUrl(directUrl, true)) {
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
setupStudioViews()
applyDetectedOsUi(detectedOs)
resolveLatestRelease(detectedOs)
setupQuickstartCopy()
