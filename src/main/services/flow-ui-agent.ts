import type { Page } from 'playwright-core'
import { chatJson, hasPlannerKey, LlmKeyMissingError, type ChatMessage } from './llm'

export interface UiAgentConfig {
  model: string
  baseUrl?: string
  maxSteps?: number
}

export interface UiElement {
  id: number
  tag: string
  role: string
  name: string
  text: string
  ariaLabel: string
  title: string
  x: number
  y: number
  w: number
  h: number
}

export interface UiAgentResult {
  ok: boolean
  note: string
  extracted: Record<string, string>
  steps: number
}

interface AgentDecision {
  action?: string
  elementId?: number
  reason?: string
  extracted?: Record<string, string>
}

const ATTR = 'data-ff-agent-id'

/**
 * LLM-guided Flow UI driver. Snapshots visible controls, asks the planner which
 * one advances the goal, clicks it, repeats. Used when brittle selectors miss
 * (Flow renames buttons / localises labels / moves the account avatar).
 */
export async function runUiAgent(page: Page, goal: string, config: UiAgentConfig): Promise<UiAgentResult> {
  if (!(await hasPlannerKey())) throw new LlmKeyMissingError()

  const maxSteps = config.maxSteps ?? 6
  const extracted: Record<string, string> = {}
  const history: string[] = []

  for (let step = 0; step < maxSteps; step += 1) {
    await clearAnnotations(page)
    const elements = await annotateElements(page)
    const pageText = await page
      .locator('body')
      .innerText({ timeout: 4000 })
      .catch(() => '')
    const url = page.url()
    const title = await page.title().catch(() => '')

    const decision = await decide({
      goal,
      url,
      title,
      pageText: pageText.slice(0, 6000),
      elements,
      history,
      model: config.model,
      baseUrl: config.baseUrl
    })

    const action = (decision.action ?? '').toLowerCase()
    const reason = decision.reason?.trim() || action

    if (decision.extracted) {
      for (const [key, value] of Object.entries(decision.extracted)) {
        if (typeof value === 'string' && value.trim()) extracted[key] = value.trim()
      }
    }

    if (action === 'done') {
      await clearAnnotations(page)
      return { ok: true, note: reason || 'Done', extracted, steps: step + 1 }
    }

    if (action === 'fail') {
      await clearAnnotations(page)
      return { ok: false, note: reason || 'Agent could not complete the goal', extracted, steps: step + 1 }
    }

    if (action === 'extract') {
      // Model thinks the facts are already on screen — pull them ourselves too.
      const fromDom = extractFactsFromText(pageText)
      Object.assign(extracted, fromDom, decision.extracted ?? {})
      history.push(`extract: ${reason}`)
      if (extracted['email'] || extracted['credits']) {
        await clearAnnotations(page)
        return { ok: true, note: reason || 'Extracted from page', extracted, steps: step + 1 }
      }
      continue
    }

    if (action === 'click') {
      const id = Number(decision.elementId)
      const target = elements.find((element) => element.id === id)
      if (!target) {
        history.push(`click miss: id=${decision.elementId} (${reason})`)
        continue
      }

      if (isForbiddenControl(summarize(target))) {
        history.push(`refused forbidden #${id} "${summarize(target)}" — ${reason}`)
        continue
      }

      history.push(`click #${id} "${summarize(target)}" — ${reason}`)
      await clickAnnotated(page, id)
      await page.waitForTimeout(1200)
      continue
    }

    if (action === 'escape') {
      history.push(`escape — ${reason}`)
      await page.keyboard.press('Escape').catch(() => undefined)
      await page.waitForTimeout(500)
      continue
    }

    history.push(`unknown action "${action}" — ${reason}`)
  }

  await clearAnnotations(page)
  return { ok: false, note: 'Ran out of steps before the goal was met', extracted, steps: maxSteps }
}

/**
 * Heuristic + LLM path for "open Google account menu and read email/credits".
 * Explicitly avoids More options / more_vert / Opsi lainnya.
 */
export async function openAccountMenuAndRead(
  page: Page,
  config: UiAgentConfig | null
): Promise<{ email?: string; credits?: number; displayName?: string; source: string }> {
  // 1) Deterministic click: top-right Google avatar / account control.
  const clicked = await clickGoogleAccountAvatar(page)
  if (clicked) {
    await page.waitForTimeout(900)
    const facts = await readAccountPopover(page)
    if (facts.email || facts.credits !== undefined) {
      return { ...facts, source: 'heuristic' }
    }
  }

  // 2) LLM agent if a planner key is configured.
  if (config && (await hasPlannerKey())) {
    const result = await runUiAgent(
      page,
      [
        'Open the Google ACCOUNT profile menu inside the Google Flow WEB APP.',
        'It is the circular avatar / letter button at the TOP-RIGHT of the Flow page content.',
        'Do NOT click: More options, Opsi lainnya, more_vert, three-dot menus, Help, Apps grid, Chrome browser profile, Upgrade, Try it now, New project.',
        'After the account popup opens, EXTRACT email and remaining Google Flow credits.',
        'Credits look like "50 Google Flow credits". Email looks like name@gmail.com.',
        'When extracted, action=done.'
      ].join(' '),
      { ...config, maxSteps: 5 }
    )

    const email = result.extracted['email']
    const creditsRaw = result.extracted['credits']
    const credits = creditsRaw !== undefined ? Number(String(creditsRaw).replace(/,/g, '')) : undefined

    if (email || (credits !== undefined && Number.isFinite(credits))) {
      return {
        email,
        credits: Number.isFinite(credits) ? credits : undefined,
        displayName: result.extracted['displayName'],
        source: 'agent'
      }
    }

    // Agent may have opened the menu without extracting — read DOM ourselves.
    const facts = await readAccountPopover(page)
    if (facts.email || facts.credits !== undefined) {
      return { ...facts, source: 'agent+dom' }
    }
  }

  // 3) Last try: scan whole page text (menu already open somehow).
  const body = await page
    .locator('body')
    .innerText({ timeout: 3000 })
    .catch(() => '')
  const fromBody = extractFactsFromText(body)
  const credits = fromBody['credits'] ? Number(fromBody['credits'].replace(/,/g, '')) : undefined
  return {
    email: fromBody['email'],
    credits: Number.isFinite(credits) ? credits : undefined,
    displayName: fromBody['displayName'],
    source: 'dom-scan'
  }
}

/** Click a control by goal when heuristics fail (landing, send, consent, …). */
export async function agentClick(page: Page, goal: string, config: UiAgentConfig): Promise<boolean> {
  try {
    const result = await runUiAgent(page, `${goal} Prefer a single precise click. When the goal is achieved, action=done.`, {
      ...config,
      maxSteps: 4
    })
    return result.ok
  } catch {
    return false
  }
}

async function clickGoogleAccountAvatar(page: Page): Promise<boolean> {
  // Prefer explicit Google Account aria-labels used by Google chromelets.
  const labeled = page.locator(
    [
      'button[aria-label*="Google Account" i]',
      'a[aria-label*="Google Account" i]',
      '[role="button"][aria-label*="Google Account" i]',
      'button[aria-label*="Akun Google" i]',
      '[aria-label*="Akun Google" i]',
      '[aria-label*="Google Account" i]',
      '[aria-label*="Account" i][aria-label*="@" i]'
    ].join(', ')
  )

  const labeledCount = await labeled.count().catch(() => 0)
  for (let i = 0; i < labeledCount; i += 1) {
    const node = labeled.nth(i)
    if (!(await node.isVisible().catch(() => false))) continue
    const label = ((await node.getAttribute('aria-label').catch(() => '')) ?? '').toLowerCase()
    const text = ((await node.innerText().catch(() => '')) ?? '').toLowerCase()
    if (isForbiddenControl(`${label} ${text}`)) continue
    const box = await node.boundingBox().catch(() => null)
    // Prefer controls in the top header band.
    if (box && box.y > 180) continue
    await node.click({ timeout: 4000 }).catch(() => undefined)
    return true
  }

  // Profile photo in Flow header → click nearest button/parent.
  const photos = page.locator('img[src*="googleusercontent"]')
  const photoCount = await photos.count().catch(() => 0)
  for (let i = 0; i < photoCount; i += 1) {
    const img = photos.nth(i)
    if (!(await img.isVisible().catch(() => false))) continue
    const box = await img.boundingBox().catch(() => null)
    if (!box || box.y > 180) continue
    const viewport = page.viewportSize()
    if (viewport && box.x < viewport.width * 0.55) continue
    const clickable = img.locator('xpath=ancestor-or-self::*[@role="button" or self::button or self::a][1]')
    if (await clickable.count().catch(() => 0)) {
      await clickable.first().click({ timeout: 4000 }).catch(() => undefined)
      return true
    }
    await img.click({ timeout: 4000 }).catch(() => undefined)
    return true
  }

  // Top-right circular avatar: single letter, or googleusercontent image, in the header band.
  // Typed via globalThis — main-process TS has no DOM lib.
  const picked = await page.evaluate(() => {
    type DomEl = {
      tagName: string
      textContent: string | null
      getAttribute(name: string): string | null
      getBoundingClientRect(): { width: number; height: number; top: number; left: number }
      querySelector(sel: string): DomEl | null
      closest(sel: string): DomEl | null
      click(): void
    }
    type DomWin = {
      innerWidth: number
      document: { querySelectorAll(sel: string): Iterable<DomEl> }
    }
    const win = globalThis as unknown as DomWin
    const forbidden =
      /more(_|\s)?options|opsi lainnya|more_vert|more_horiz|settings|help|help_outline|apps|grid_view|discord|instagram|twitter|upgrade|try it now|new project|keyboard_arrow|expand_more|close|search/i
    const materialOnly =
      /^(more_vert|more_horiz|settings|help|help_outline|apps|menu|close|search|add|edit|share|download|info|check|arrow_drop_down)$/i
    const nodes = [...win.document.querySelectorAll('button, [role="button"], a, img')]
    const viewportW = win.innerWidth
    const candidates: { el: DomEl; score: number }[] = []

    for (const el of nodes) {
      const rect = el.getBoundingClientRect()
      if (rect.width < 8 || rect.height < 8) continue
      if (rect.top > 180) continue
      if (rect.left < viewportW * 0.5) continue

      const aria = (el.getAttribute('aria-label') ?? '').trim()
      const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim()
      const title = (el.getAttribute('title') ?? '').trim()
      const hay = `${aria} ${text} ${title}`.toLowerCase()
      if (forbidden.test(hay) || materialOnly.test(text)) continue

      let score = 0
      if (/google account|akun google/i.test(aria)) score += 120
      if (/@gmail\.|@googlemail\./i.test(aria)) score += 110
      if (el.tagName === 'IMG' && (el.getAttribute('src') ?? '').includes('googleusercontent')) score += 90
      if (el.querySelector('img[src*="googleusercontent"]')) score += 85
      // Circular-ish avatar with a single letter (e.g. "K").
      if (/^[A-Za-z]$/.test(text) && Math.abs(rect.width - rect.height) < 10 && rect.width >= 24 && rect.width <= 56) {
        score += 70
      }
      // Empty circular button on the far right often wraps the avatar.
      if (!text && Math.abs(rect.width - rect.height) < 8 && rect.width >= 28 && rect.width <= 56) score += 35
      if (rect.left > viewportW * 0.88) score += 25
      else if (rect.left > viewportW * 0.75) score += 10
      if (score === 0) continue

      const clickTarget =
        el.tagName === 'IMG' ? el.closest('button, [role="button"], a') || el : el
      candidates.push({ el: clickTarget, score: score + rect.left / 1000 })
    }

    candidates.sort((a, b) => b.score - a.score)
    const best = candidates[0]?.el
    if (!best) return false
    best.click()
    return true
  })

  return Boolean(picked)
}

function isForbiddenControl(label: string): boolean {
  return /more(_|\s)?options|opsi lainnya|more_vert|more_horiz|settings|help_outline|\bhelp\b|\bapps\b|grid_view|discord|instagram|twitter|upgrade|try it now|new project/i.test(
    label
  )
}

async function readAccountPopover(page: Page): Promise<{ email?: string; credits?: number; displayName?: string }> {
  const containers = page.locator('[role="dialog"], [role="menu"], [aria-modal="true"]')
  const count = await containers.count().catch(() => 0)

  for (let i = 0; i < Math.min(count, 6); i += 1) {
    const text = await containers
      .nth(i)
      .innerText({ timeout: 1500 })
      .catch(() => '')
    if (!/credits?|@|gmail|google flow/i.test(text)) continue
    return parseAccountFacts(text)
  }

  const body = await page
    .locator('body')
    .innerText({ timeout: 2000 })
    .catch(() => '')
  return parseAccountFacts(body)
}

function parseAccountFacts(text: string): { email?: string; credits?: number; displayName?: string } {
  const facts = extractFactsFromText(text)
  const credits = facts['credits'] ? Number(facts['credits'].replace(/,/g, '')) : undefined
  return {
    email: facts['email'],
    displayName: facts['displayName'],
    credits: Number.isFinite(credits) ? credits : undefined
  }
}

function extractFactsFromText(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  if (!text) return out

  const email = text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i)?.[0]
  if (email) out['email'] = email

  const credits =
    text.match(/(\d[\d,]*)\s*Google\s*Flow\s*credits?\b/i)?.[1] ??
    text.match(/(\d[\d,]*)\s*(?:google\s+flow\s+)?credits?\b/i)?.[1]
  if (credits) out['credits'] = credits.replace(/,/g, '')

  // Display name is usually the non-email line above the email in the popup.
  if (email) {
    const lines = text
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
    const idx = lines.findIndex((line) => line.includes(email))
    if (idx > 0) {
      const prev = lines[idx - 1]
      if (prev && !prev.includes('@') && prev.length < 80 && !/credit|upgrade|sign out|privacy|terms/i.test(prev)) {
        out['displayName'] = prev
      }
    }
  }

  return out
}

async function annotateElements(page: Page): Promise<UiElement[]> {
  return page.evaluate((attr) => {
    type DomEl = {
      tagName: string
      innerText?: string
      textContent: string | null
      getAttribute(name: string): string | null
      setAttribute(name: string, value: string): void
      getBoundingClientRect(): {
        width: number
        height: number
        top: number
        left: number
        bottom: number
        right: number
      }
    }
    type DomWin = {
      innerWidth: number
      innerHeight: number
      getComputedStyle(el: DomEl): { visibility: string; display: string; opacity: string }
      document: { querySelectorAll(sel: string): Iterable<DomEl> }
    }
    const win = globalThis as unknown as DomWin
    const selectors = [
      'button',
      '[role="button"]',
      'a[href]',
      '[role="link"]',
      '[role="menuitem"]',
      '[role="tab"]',
      'img[src*="googleusercontent"]'
    ].join(',')

    const nodes = [...win.document.querySelectorAll(selectors)]
    const out: {
      id: number
      tag: string
      role: string
      name: string
      text: string
      ariaLabel: string
      title: string
      x: number
      y: number
      w: number
      h: number
    }[] = []

    let id = 1
    for (const el of nodes) {
      const rect = el.getBoundingClientRect()
      if (rect.width < 4 || rect.height < 4) continue
      if (rect.bottom < 0 || rect.top > win.innerHeight || rect.right < 0 || rect.left > win.innerWidth) continue

      const style = win.getComputedStyle(el)
      if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) continue

      const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80)
      const ariaLabel = (el.getAttribute('aria-label') || '').trim().slice(0, 120)
      const title = (el.getAttribute('title') || '').trim().slice(0, 80)
      // Skip obvious chrome clutter so the planner never sees them as options.
      const hay = `${ariaLabel} ${text} ${title}`.toLowerCase()
      if (
        /more(_|\s)?options|opsi lainnya|more_vert|more_horiz/.test(hay) ||
        /^(more_vert|more_horiz|settings|help|help_outline|apps|menu)$/i.test(text)
      ) {
        continue
      }

      el.setAttribute(attr, String(id))
      const role = (el.getAttribute('role') || el.tagName.toLowerCase()).trim()

      out.push({
        id,
        tag: el.tagName.toLowerCase(),
        role,
        name: ariaLabel || text || title,
        text,
        ariaLabel,
        title,
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        w: Math.round(rect.width),
        h: Math.round(rect.height)
      })
      id += 1
      if (out.length >= 80) break
    }

    return out
  }, ATTR)
}

async function clickAnnotated(page: Page, id: number): Promise<void> {
  const locator = page.locator(`[${ATTR}="${id}"]`).first()
  if (await locator.isVisible().catch(() => false)) {
    await locator.click({ timeout: 5000 }).catch(async () => {
      await locator.click({ timeout: 5000, force: true })
    })
    return
  }

  await page.evaluate(
    ({ attr, id }) => {
      type DomEl = { click(): void }
      type DomWin = { document: { querySelector(sel: string): DomEl | null } }
      const win = globalThis as unknown as DomWin
      win.document.querySelector(`[${attr}="${id}"]`)?.click()
    },
    { attr: ATTR, id }
  )
}

async function clearAnnotations(page: Page): Promise<void> {
  await page
    .evaluate((attr) => {
      type DomEl = { removeAttribute(name: string): void }
      type DomWin = { document: { querySelectorAll(sel: string): Iterable<DomEl> } }
      const win = globalThis as unknown as DomWin
      for (const node of win.document.querySelectorAll(`[${attr}]`)) node.removeAttribute(attr)
    }, ATTR)
    .catch(() => undefined)
}

async function decide(args: {
  goal: string
  url: string
  title: string
  pageText: string
  elements: UiElement[]
  history: string[]
  model: string
  baseUrl?: string
}): Promise<AgentDecision> {
  const catalog = args.elements
    .filter((el) => !isForbiddenControl(`${el.ariaLabel} ${el.text} ${el.title} ${el.name}`))
    .map((el) => ({
      id: el.id,
      role: el.role,
      name: el.name,
      text: el.text,
      ariaLabel: el.ariaLabel,
      x: el.x,
      y: el.y,
      xy: `${el.x},${el.y}`,
      size: `${el.w}x${el.h}`,
      cornerHint: el.y < 160 ? 'top' : 'body'
    }))

  const maxX = Math.max(0, ...catalog.map((el) => el.x))
  for (const el of catalog) {
    if (el.y < 160 && maxX > 0 && el.x >= maxX * 0.85) el.cornerHint = 'TOP_RIGHT'
  }

  const messages: ChatMessage[] = [
    {
      role: 'system',
      content: [
        'You are FarmFlow\'s browser co-pilot for Google Flow (labs.google / flow.google.com).',
        'You READ the live tab: URL, visible text, and a catalog of interactive elements.',
        'Think: what is on screen now? which single control advances the goal? Then answer JSON only:',
        '{"action":"click"|"extract"|"escape"|"done"|"fail","elementId":number?,"reason":string,"extracted":object?}',
        '',
        'Hard rules:',
        '- NEVER click More options / Opsi lainnya / more_vert / three-dot / overflow menus unless the goal explicitly names that menu.',
        '- Those forbidden controls are already removed from the catalog — do not invent them.',
        '- For account/email/credits: click the Google account avatar (circular letter OR googleusercontent photo) with cornerHint=TOP_RIGHT. Not Chrome browser profile UI.',
        '- Prefer aria-label / visible name matches over vague guesses.',
        '- If the account popup already shows email and "N Google Flow credits", action=extract or done and fill extracted.',
        '- extracted keys when relevant: email, credits (digits only), displayName.',
        '- If the goal is already satisfied, action=done.',
        '- If impossible after reading the tab, action=fail with a short reason.',
        '- One action per turn. Be precise — Flow UI labels change by locale; use meaning, not exact English only.'
      ].join('\n')
    },
    {
      role: 'user',
      content: JSON.stringify(
        {
          goal: args.goal,
          url: args.url,
          title: args.title,
          history: args.history.slice(-8),
          pageTextPreview: args.pageText.slice(0, 3500),
          elements: catalog
        },
        null,
        0
      )
    }
  ]

  return chatJson<AgentDecision>({
    model: args.model,
    baseUrl: args.baseUrl,
    messages,
    temperature: 0
  })
}

function summarize(element: UiElement): string {
  return (element.ariaLabel || element.text || element.name || element.role).slice(0, 60)
}
