import type { BrowserContext, Page, Response } from 'playwright-core'
import type { AccountIdentity } from '@shared/types'
import { FLOW_URL } from './flow-provider'
import { detectGoogleIdentity } from './google-session'

export interface CreditSnapshot {
  identity: AccountIdentity | null
  creditsRemaining: number | null
  source: 'network' | 'dom' | 'none'
}

/**
 * Keys Flow (and related Google AI surfaces) have used for the remaining
 * balance. Matching by name keeps us resilient when the nesting changes.
 */
const CREDIT_KEY = /^(remaining_?credits?|credits?_?remaining|credit_?balance|available_?credits?|credits_?left|user_?credits?|flow_?credits?|credits)$/i

const PLAUSIBLE = (n: number): boolean => Number.isFinite(n) && n >= 0 && n <= 1_000_000 && Number.isInteger(n)

/**
 * Opens Flow in this profile and reads the signed-in email + remaining credits.
 * Best-effort: Google has no public credits API, so we listen for the same
 * balance payload the app loads, then fall back to on-page text / the avatar menu.
 */
export async function refreshAccountStatus(context: BrowserContext, entryUrl: string): Promise<CreditSnapshot> {
  const identity = await detectGoogleIdentity(context)
  if (!identity) {
    return { identity: null, creditsRemaining: null, source: 'none' }
  }

  const page = await context.newPage()
  let credits: number | null = null
  let source: CreditSnapshot['source'] = 'none'

  const onResponse = (response: Response): void => {
    if (credits !== null) return
    void (async () => {
      try {
        const url = response.url()
        if (!/flow\.google|labs\.google|batchexecute|aisandbox|fx\/|googleusercontent/i.test(url)) return
        if (response.status() < 200 || response.status() >= 300) return

        const contentType = response.headers()['content-type'] ?? ''
        if (!/json|text|javascript|plain|octet/i.test(contentType) && !/batchexecute/i.test(url)) return

        const text = await response.text()
        if (text.length > 2_000_000) return

        const value = extractCreditsFromPayload(text)
        if (value !== null) {
          credits = value
          source = 'network'
        }
      } catch {
        /* response body may already be consumed */
      }
    })()
  }

  page.on('response', onResponse)

  try {
    const urls = unique([entryUrl, 'https://flow.google.com/', FLOW_URL].filter(Boolean))

    for (const url of urls) {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => null)
      await page.waitForTimeout(3500)

      if (credits !== null) break

      const fromDom = await readCreditsFromDom(page)
      if (fromDom !== null) {
        credits = fromDom
        source = 'dom'
        break
      }

      const fromMenu = await readCreditsFromProfileMenu(page)
      if (fromMenu !== null) {
        credits = fromMenu
        source = 'dom'
        break
      }
    }

    // One more beat for late network JSON after navigation settles.
    if (credits === null) await page.waitForTimeout(2500)
  } finally {
    page.off('response', onResponse)
    await page.close().catch(() => undefined)
  }

  return { identity, creditsRemaining: credits, source }
}

function extractCreditsFromPayload(text: string): number | null {
  const trimmed = text.trim()
  if (!trimmed) return null

  // Prefer structured JSON walks when the body parses.
  if (trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith(")]}'")) {
    const jsonText = trimmed.startsWith(")]}'") ? trimmed.replace(/^\)\]\}'\s*/, '') : trimmed
    try {
      const parsed: unknown = JSON.parse(jsonText)
      const fromKeys = walkForCreditKey(parsed)
      if (fromKeys !== null) return fromKeys
    } catch {
      /* batchexecute often isn't pure JSON */
    }
  }

  // batchexecute / loose text: "credits": 42 or remainingCredits=42
  const keyed =
    text.match(/"(?:remaining_?credits?|credits?_?remaining|credit_?balance|flow_?credits?|credits)"\s*[:=]\s*"?(\d{1,7})"?/i) ??
    text.match(/\b(?:remaining_?credits?|credits?_?remaining|credit_?balance)\b[^0-9]{0,24}(\d{1,7})/i)

  if (keyed?.[1]) {
    const n = Number(keyed[1])
    if (PLAUSIBLE(n)) return n
  }

  return null
}

function walkForCreditKey(value: unknown, depth = 0): number | null {
  if (depth > 10 || value == null) return null

  if (Array.isArray(value)) {
    for (const entry of value) {
      const hit = walkForCreditKey(entry, depth + 1)
      if (hit !== null) return hit
    }
    return null
  }

  if (typeof value !== 'object') return null

  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (CREDIT_KEY.test(key)) {
      const n = typeof entry === 'number' ? entry : typeof entry === 'string' ? Number(entry.replace(/,/g, '')) : NaN
      if (PLAUSIBLE(n)) return n
    }
    const nested = walkForCreditKey(entry, depth + 1)
    if (nested !== null) return nested
  }

  return null
}

async function readCreditsFromDom(page: Page): Promise<number | null> {
  const text = await page
    .locator('body')
    .innerText({ timeout: 4000 })
    .catch(() => '')

  return pickCreditsFromText(text)
}

/**
 * Google’s own docs: avatar / initial top-right → remaining credits under the
 * profile information. We open that menu when the badge isn’t already visible.
 */
async function readCreditsFromProfileMenu(page: Page): Promise<number | null> {
  const candidates = [
    page.getByRole('button', { name: /account|profile|google account/i }).first(),
    page.locator('header button').last(),
    page.locator('[aria-label*="Google Account" i], [aria-label*="Account" i]').first()
  ]

  for (const locator of candidates) {
    const visible = await locator.isVisible().catch(() => false)
    if (!visible) continue

    await locator.click({ timeout: 3000 }).catch(() => undefined)
    await page.waitForTimeout(800)

    // Prefer actual menu/dialog containers that contain "credits".
    // Google often renders the balance inside the account popover.
    const menuText = await page
      .locator('[role="menu"], [role="dialog"], [data-menu]')
      .filter({ hasText: /credits?/i })
      .first()
      .innerText({ timeout: 3000 })
      .catch(async () => {
        return (
          (await page
            .locator('[role="menu"], [role="dialog"], [data-menu], body')
            .first()
            .innerText({ timeout: 3000 })
            .catch(() => '')) || ''
        )
      })

    const value = pickCreditsFromText(menuText)
    await page.keyboard.press('Escape').catch(() => undefined)
    if (value !== null) return value
  }

  return null
}

function pickCreditsFromText(text: string): number | null {
  if (!text) return null

  const patterns = [
    /(\d[\d,]*)\s*Google\s*Flow\s*credits?\b/i,
    /(\d[\d,]*)\s*Google\s*credits?\b/i,
    /(\d[\d,]*)\s*(?:google\s+flow\s+)?credits?\b/i,
    /credits?\s*[·•:\-–]?\s*(\d[\d,]*)\b/i,
    /(\d[\d,]*)\s*kredit/i
  ]

  for (const pattern of patterns) {
    const match = text.match(pattern)
    if (!match?.[1]) continue
    const n = Number(match[1].replace(/,/g, ''))
    if (PLAUSIBLE(n)) return n
  }

  return null
}

function unique<T>(items: T[]): T[] {
  return [...new Set(items)]
}
