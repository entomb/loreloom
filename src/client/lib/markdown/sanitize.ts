export interface SanitizeLinkOptions {
  /** Allow root-relative (`/docs/intro.md`), relative (`./`, `../`), and `#fragment` URLs. Defaults to true. */
  allowRelative?: boolean
  /** Automatically prefix bare domains like `example.com` with `https://`. Defaults to true. */
  allowAutoHttps?: boolean
}

const ALLOWED_LINK_SCHEMES = new Set(["http", "https", "mailto"])
const ALLOWED_IMAGE_SCHEMES = new Set(["http", "https"])
const URI_SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):/
const REMOTE_IMAGE_URL_RE = /^https?:/i
const WHITESPACE_RE = /\s/

function hasControlCharacter(value: string): boolean {
  for (let idx = 0; idx < value.length; idx += 1) {
    const code = value.charCodeAt(idx)
    // Reject ASCII C0 control characters (0–31) and DEL (127).
    if (code <= 31 || code === 127) {
      return true
    }
  }
  return false
}

/**
 * Validates and normalizes a Markdown link URL against a strict protocol allowlist.
 * Allows `http:`, `https:`, `mailto:`, optional relative paths (`/`, `./`, `../`) and `#` anchors,
 * and rejects dangerous schemes such as `javascript:`, `vbscript:`, `data:`, and `file:`.
 */
export function sanitizeMarkdownLinkUrl(rawUrl: string, options: SanitizeLinkOptions = {}): string | null {
  const { allowRelative = true, allowAutoHttps = true } = options
  const trimmed = rawUrl.trim()
  if (!trimmed || hasControlCharacter(trimmed)) {
    return null
  }

  // Reject protocol-relative URLs (e.g. `//evil.example`) to avoid ambiguous scheme inheritance.
  if (trimmed.startsWith("//")) {
    return null
  }

  if (trimmed.startsWith("#")) {
    return allowRelative ? trimmed : null
  }

  if (trimmed.startsWith("/") || trimmed.startsWith("./") || trimmed.startsWith("../")) {
    return allowRelative && !WHITESPACE_RE.test(trimmed) ? trimmed : null
  }

  const schemeMatch = URI_SCHEME_RE.exec(trimmed)
  if (schemeMatch?.[1]) {
    const scheme = schemeMatch[1].toLowerCase()
    if (!ALLOWED_LINK_SCHEMES.has(scheme)) {
      return null
    }
    if (scheme === "mailto") {
      const target = trimmed.slice("mailto:".length).trim()
      return target.length > 0 && !WHITESPACE_RE.test(target) ? trimmed : null
    }
    try {
      const parsed = new URL(trimmed)
      return parsed.protocol === `${scheme}:` && parsed.hostname.length > 0 ? trimmed : null
    } catch {
      return null
    }
  }

  if (!allowAutoHttps || WHITESPACE_RE.test(trimmed)) {
    return null
  }

  // Reject obfuscated schemes containing a colon before any path, query, or fragment delimiter.
  const firstDelimiterIdx = trimmed.search(/[/?#]/)
  const authorityPart = firstDelimiterIdx === -1 ? trimmed : trimmed.slice(0, firstDelimiterIdx)
  if (authorityPart.includes(":")) {
    return null
  }

  const candidate = `https://${trimmed}`
  try {
    const parsed = new URL(candidate)
    if (parsed.protocol !== "https:" || !parsed.hostname.includes(".")) {
      return null
    }
    return candidate
  } catch {
    return null
  }
}

/**
 * Validates URLs for read-only Markdown views (ChatPane, Blueprint prose preview),
 * restricting clickable links strictly to `http:`, `https:`, and `mailto:`.
 */
export function sanitizeExternalMarkdownLinkUrl(rawUrl: string): string | null {
  return sanitizeMarkdownLinkUrl(rawUrl, { allowRelative: false, allowAutoHttps: false })
}

/** Returns true when a URL is safe for TipTap Link marks in Rich mode. */
export function isSafeMarkdownLinkUrl(rawUrl: string): boolean {
  return sanitizeMarkdownLinkUrl(rawUrl, { allowRelative: true, allowAutoHttps: false }) !== null
}

/**
 * Validates and normalizes a Markdown image `src` URL.
 * Allows `http:`, `https:`, and relative workspace paths (`./img/a.png`, `../a.png`, `images/a.png`, `/img/a.png`).
 * Rejects dangerous or unsupported schemes (`javascript:`, `vbscript:`, `data:`, `file:`, protocol-relative `//`, and `#` fragments).
 */
export function sanitizeMarkdownImageUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim()
  if (!trimmed || hasControlCharacter(trimmed) || WHITESPACE_RE.test(trimmed)) {
    return null
  }

  // Reject protocol-relative URLs, fragment-only URLs, and Windows backslashes.
  if (trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.includes("\\")) {
    return null
  }

  const schemeMatch = URI_SCHEME_RE.exec(trimmed)
  if (schemeMatch?.[1]) {
    const scheme = schemeMatch[1].toLowerCase()
    if (!ALLOWED_IMAGE_SCHEMES.has(scheme)) {
      return null
    }
    try {
      const parsed = new URL(trimmed)
      return parsed.protocol === `${scheme}:` && parsed.hostname.length > 0 ? trimmed : null
    } catch {
      return null
    }
  }

  // Reject obfuscated schemes containing a colon before any path, query, or fragment delimiter.
  const firstDelimiterIdx = trimmed.search(/[/?#]/)
  const leadingSegment = firstDelimiterIdx === -1 ? trimmed : trimmed.slice(0, firstDelimiterIdx)
  if (leadingSegment.includes(":")) {
    return null
  }

  return trimmed
}

/** Returns true when an image URL is safe for Markdown parsing, editor insertion, and HTML export. */
export function isSafeMarkdownImageUrl(rawUrl: string): boolean {
  return sanitizeMarkdownImageUrl(rawUrl) !== null
}

/** Returns true when an image URL targets an external `http:` or `https:` origin. */
export function isRemoteImageUrl(rawUrl: string): boolean {
  return REMOTE_IMAGE_URL_RE.test(rawUrl.trim())
}

/** Resolves a safe relative workspace image path into Loreloom's local asset proxy URL. */
export function resolveWorkspaceLocalImageUrl(rawSrc: string, fromFilePath: string | null): string {
  const params = new URLSearchParams({ src: rawSrc })
  if (fromFilePath) {
    params.set("from", fromFilePath)
  }
  return `/api/workspace/asset?${params.toString()}`
}

/** Escapes HTML special characters for safe interpolation in exported HTML text and attributes. */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}
