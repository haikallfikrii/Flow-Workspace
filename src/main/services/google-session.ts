import type { BrowserContext } from 'playwright-core'
import type { AccountIdentity } from '@shared/types'

export const GOOGLE_SIGN_IN_URL = 'https://accounts.google.com/'

/**
 * Cookies Chromium itself treats as "there is a signed-in Google session".
 * Presence of all three is the authoritative signal; everything else in this
 * module is cosmetic.
 */
const SESSION_COOKIES = ['SID', 'HSID', 'SSID']

/**
 * Undocumented endpoint that Chromium uses to enumerate signed-in accounts.
 * It is the only way to read the account's email without an OAuth token, and
 * it can change without notice — every use is best-effort and failure only
 * costs us the display name, never the connection itself.
 */
const LIST_ACCOUNTS_URL = 'https://accounts.google.com/ListAccounts?gpsia=1&source=ChromiumBrowser&json=standard'

/** Full-string email (for ListAccounts string cells). */
const EMAIL_EXACT = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
/** Email anywhere inside a blob (raw ListAccounts / HTML text). */
const EMAIL_ANYWHERE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i

export async function hasGoogleSession(context: BrowserContext): Promise<boolean> {
  try {
    const cookies = await context.cookies('https://accounts.google.com')
    return SESSION_COOKIES.every((name) => cookies.some((cookie) => cookie.name === name && cookie.value.length > 0))
  } catch {
    return false
  }
}

/**
 * Returns the identity of the Google account signed into this profile, or null
 * if there is no session yet.
 */
export async function detectGoogleIdentity(context: BrowserContext): Promise<AccountIdentity | null> {
  if (!(await hasGoogleSession(context))) return null

  const identity: AccountIdentity = { connectedAt: new Date().toISOString() }
  const details = await readAccountDetails(context)

  if (details.email) identity.email = details.email
  if (details.displayName) identity.displayName = details.displayName
  if (details.avatarUrl) identity.avatarUrl = details.avatarUrl

  return identity
}

interface AccountDetails {
  email?: string
  displayName?: string
  avatarUrl?: string
}

async function readAccountDetails(context: BrowserContext): Promise<AccountDetails> {
  let text = ''
  let payload: unknown = null

  try {
    const response = await context.request.get(LIST_ACCOUNTS_URL, { timeout: 10_000 })
    if (!response.ok()) return {}
    text = await response.text()

    // Sometimes ListAccounts returns a JSON blob; other times it can change
    // shape enough that JSON.parse fails. We support both.
    try {
      payload = JSON.parse(text)
    } catch {
      payload = null
    }
  } catch {
    return {}
  }

  // Email extraction: regex the raw payload because the response is
  // positional/undocumented and can change over time.
  const emailMatch = text.match(EMAIL_ANYWHERE)
  if (!emailMatch?.[0]) return {}

  const details: AccountDetails = { email: emailMatch[0] }

  // Best-effort displayName + avatar from structured parse (when available).
  if (payload) {
    const strings = collectStrings(payload)
    const emailIndex = strings.findIndex((value) => EMAIL_EXACT.test(value))
    if (emailIndex !== -1) {
      const previous = strings[emailIndex - 1]
      if (previous && !EMAIL_EXACT.test(previous) && !previous.startsWith('http') && previous.trim().length > 0) {
        details.displayName = previous
      }

      const avatar = strings.find((value) => value.startsWith('https://') && value.includes('googleusercontent.com'))
      if (avatar) details.avatarUrl = avatar
    }
  }

  // Fallback avatar extraction directly from raw text.
  if (!details.avatarUrl) {
    const avatarMatch = text.match(/https:\/\/[^"'\\s]+googleusercontent\.com[^"'\\s]+/)
    if (avatarMatch?.[0]) details.avatarUrl = avatarMatch[0]
  }

  return details
}

/** Flattens every string in an arbitrarily nested array/object, in order. */
function collectStrings(value: unknown, depth = 0): string[] {
  if (depth > 8) return []
  if (typeof value === 'string') return [value]
  if (Array.isArray(value)) return value.flatMap((entry) => collectStrings(entry, depth + 1))
  if (value && typeof value === 'object') {
    return Object.values(value).flatMap((entry) => collectStrings(entry, depth + 1))
  }
  return []
}
