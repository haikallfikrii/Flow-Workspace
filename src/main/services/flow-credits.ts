import type { BrowserContext, Page, Response } from 'playwright-core'
import type { AccountIdentity } from '@shared/types'
import { DEFAULT_PLANNER_BASE_URL, DEFAULT_PLANNER_MODEL } from '@shared/types'
import { FLOW_URL } from './flow-provider'
import { openAccountMenuAndRead, type UiAgentConfig } from './flow-ui-agent'
import { detectGoogleIdentity } from './google-session'

export interface CreditSnapshot {
  identity: AccountIdentity | null
  creditsRemaining: number | null
  source: 'network' | 'dom' | 'agent' | 'heuristic' | 'none'
}

export interface CreditRefreshOptions {
  entryUrl: string
  plannerModel?: string
  plannerBaseUrl?: string
}

const CREDIT_KEY =
  /^(remaining_?credits?|credits?_?remaining|credit_?balance|available_?credits?|credits_?left|user_?credits?|flow_?credits?|credits)$/i

const PLAUSIBLE = (n: number): boolean => Number.isFinite(n) && n >= 0 && n <= 1_000_000 && Number.isInteger(n)

/**
 * Opens Flow in this profile and reads the signed-in email + remaining credits.
 *
 * Strategy:
 * 1. Network payload sniff (fast when Flow exposes the balance in XHR/JSON)
 * 2. Click the Google account avatar (NOT More options) and read the popover
 * 3. Planner LLM agent when heuristics miss / Flow UI moved
 */
export async function refreshAccountStatus(
  context: BrowserContext,
  options: CreditRefreshOptions | string
): Promise<CreditSnapshot> {
  const opts: CreditRefreshOptions =
    typeof options === 'string' ? { entryUrl: options } : options

  const agentConfig: UiAgentConfig = {
    model: opts.plannerModel || DEFAULT_PLANNER_MODEL,
    baseUrl: opts.plannerBaseUrl || DEFAULT_PLANNER_BASE_URL,
    maxSteps: 5
  }

  // Cookie-based identity first (may lack email if ListAccounts is flaky).
  let identity = await detectGoogleIdentity(context)

  const page = await context.newPage()
  let credits: number | null = null
  let source: CreditSnapshot['source'] = 'none'

  const onResponse = (response: Response): void => {
    if (credits !== null) return
    void (async () => {
      try {
        const url = response.url()
        if (!/flow\.google|labs\.google|batchexecute|aisandbox|fx\//i.test(url)) return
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
        /* ignore */
      }
    })()
  }

  page.on('response', onResponse)

  try {
    const urls = unique([opts.entryUrl, 'https://flow.google.com/', FLOW_URL].filter(Boolean))

    for (const url of urls) {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => null)
      await page.waitForTimeout(3500)

      // Prefer account-menu scrape — that is what the user showed us works.
      const menu = await openAccountMenuAndRead(page, agentConfig)
      if (menu.email || menu.credits !== undefined) {
        identity = mergeIdentity(identity, menu)
        if (menu.credits !== undefined) {
          credits = menu.credits
          source = menu.source.startsWith('agent') ? 'agent' : menu.source === 'heuristic' ? 'heuristic' : 'dom'
        } else if (credits === null) {
          source = menu.source.startsWith('agent') ? 'agent' : 'dom'
        }
        break
      }

      if (credits !== null) break
    }

    if (credits === null) await page.waitForTimeout(2000)
  } finally {
    page.off('response', onResponse)
    await page.close().catch(() => undefined)
  }

  // Still connected if cookies say so, even when email scrape failed.
  if (!identity) identity = await detectGoogleIdentity(context)

  return { identity, creditsRemaining: credits, source }
}

function mergeIdentity(
  current: AccountIdentity | null,
  menu: { email?: string; displayName?: string }
): AccountIdentity {
  const base: AccountIdentity = current ?? { connectedAt: new Date().toISOString() }
  if (menu.email) base.email = menu.email
  if (menu.displayName) base.displayName = menu.displayName
  return base
}

function extractCreditsFromPayload(text: string): number | null {
  const trimmed = text.trim()
  if (!trimmed) return null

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

  const keyed =
    text.match(
      /"(?:remaining_?credits?|credits?_?remaining|credit_?balance|flow_?credits?|credits)"\s*[:=]\s*"?(\d{1,7})"?/i
    ) ?? text.match(/\b(?:remaining_?credits?|credits?_?remaining|credit_?balance)\b[^0-9]{0,24}(\d{1,7})/i)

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

function unique<T>(items: T[]): T[] {
  return [...new Set(items)]
}

// Keep Page type import used for future helpers / lint peace.
export type { Page }
