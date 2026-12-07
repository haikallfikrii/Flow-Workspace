import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { BrowserContext, Page } from 'playwright-core'
import type { GenerationOutput, GenerationParams } from '@shared/types'
import { identityForOutput } from './clip-identity'
import { agentClick, type UiAgentConfig } from './flow-ui-agent'
import { hasGoogleSession } from './google-session'
import { toMediaUrl } from './media-url'

export const FLOW_URL = 'https://labs.google/fx/tools/flow'

/**
 * Copy that only appears on Flow's public landing page, before you enter the
 * tool proper.
 */
const LANDING_MARKERS = [/render your sketches/i, /explore tools in google flow/i, /unlock your best creative work/i]

/**
 * The landing / empty-state entrance into the tool.
 * NOT "Get started" — that often goes to billing.
 * Flow has rotated this label: "Try in Google Flow", "Try it now!", etc.
 */
const ENTRY_CONTROL_TEXT =
  /create with google flow|try in google flow|try it now!?|try flow|mulai coba|coba sekarang/i

/** Opens or creates a project from the Flow home / empty state. */
const PROJECT_OPEN_TEXT =
  /new project|create project|try it now!?|start (a )?project|buat proyek|proyek baru/i

/** Buttons that advance Flow's first-run consent and privacy dialogs. */
const CONSENT_ADVANCE = [
  'Continue',
  'Next',
  'I agree',
  'Accept all',
  'Accept',
  'Got it',
  'Done',
  'Start',
  'Lanjutkan',
  'Berikutnya',
  'Setuju',
  'Terima semua',
  'Mengerti'
]

const GENERATION_TIMEOUT_MS = 12 * 60_000
const POLL_MS = 6000
/** How often to reload while waiting, so finished media appears in the DOM. */
const REFRESH_INTERVAL_MS = 45_000
/** Real Flow clips are megabytes; UI icons we used to grab were ~2 KB PNGs. */
const MIN_VIDEO_BYTES = 80_000
const MIN_IMAGE_BYTES = 8_000

export class FlowUiError extends Error {
  readonly diagnostics: string[]

  constructor(message: string, diagnostics: string[] = []) {
    super(diagnostics.length > 0 ? `${message} Flow showed: ${diagnostics.join(', ')}.` : message)
    this.name = 'FlowUiError'
    this.diagnostics = diagnostics
  }
}

/**
 * Raised when Flow says this account has no credits left. Distinct from a UI
 * failure because the response is different: don't retry here, move the work
 * to another profile.
 */
export class FlowCreditsExhaustedError extends Error {
  constructor(detail?: string) {
    super(detail ? `This account is out of Flow credits: ${detail}` : 'This account is out of Flow credits.')
    this.name = 'FlowCreditsExhaustedError'
  }
}

/**
 * Phrasings that mean "no credits". Google has not committed to any of these
 * strings, so the list is deliberately broad — a missed match costs a wasted
 * retry on a dead account, which the queue recovers from.
 */
const CREDIT_EXHAUSTED_PATTERNS = [
  /out of (flow )?credits/i,
  /no credits (left|remaining)/i,
  /insufficient credits/i,
  /run out of credits/i,
  /credit limit/i,
  /not enough credits/i,
  /you(?:'ve| have) used all/i,
  /daily limit reached/i,
  /quota (exceeded|reached)/i,
  /credits? (?:are |is )?(?:gone|empty|depleted)/i,
  /limit (?:tercapai|habis|terlampaui)/i,
  /kuota (?:habis|tidak cukup|terlampaui)/i,
  /kredit (?:habis|tidak cukup|tidak tersedia)/i,
  /kehabisan kredit/i,
  /out of flow credits/i
]

/** True when Flow (or our wrapper) says this profile cannot spend more today. */
export function isCreditsExhaustedMessage(text: string): boolean {
  return CREDIT_EXHAUSTED_PATTERNS.some((pattern) => pattern.test(text))
}

export class FlowSignedOutError extends Error {
  constructor() {
    super('That profile is not signed in to Google Flow. Connect a Google account for it in Settings, then try again.')
    this.name = 'FlowSignedOutError'
  }
}

export interface FlowRunOptions {
  context: BrowserContext
  params: GenerationParams
  prompt: string
  generationId: string
  outputDirectory: string
  entryUrl: string
  /** A previously resolved Flow project to reuse, skipping the whole entrance. */
  projectUrl?: string | null
  /** Filename stem for the artifacts; falls back to the generation id. */
  outputBasename?: string
  /** Local image paths to upload and condition this shot on. */
  referenceImagePaths?: string[]
  /** When set, brittle UI misses fall back to the planner LLM reading the tab. */
  agent?: UiAgentConfig | null
  /** Refuse to save clips whose SHA-256 matches an earlier storyboard shot. */
  rejectContentHashes?: string[]
  /** Refuse to save clips whose Flow media id matches an earlier shot. */
  rejectMediaIds?: string[]
  report: (stage: string, progress: number) => void
  throwIfCancelled: () => void
}

/** Thrown when every candidate was an earlier take — caller should keep waiting. */
export class FlowDuplicateClipError extends Error {
  readonly urls: string[]

  constructor(urls: string[]) {
    super('Flow surfaced a clip that already belongs to another shot — waiting for the new take.')
    this.name = 'FlowDuplicateClipError'
    this.urls = urls
  }
}

export interface FlowRunResult {
  outputs: GenerationOutput[]
  creditsUsed?: number
  /** The project this run used, worth remembering for the next one. */
  projectUrl?: string
}

/**
 * Drives Flow's web app inside the account's signed-in browser profile.
 *
 * The sequence was derived by walking the real product, and each step exists
 * because Flow blocks on it: the landing page hides the tool behind a button,
 * first-run consent gates its own dismissal behind scrolling to the end, the
 * generation surface only exists inside a project, and the agent asks for
 * confirmation before spending credits unless told not to.
 *
 * Controls are matched by *substring*, never by exact accessible name: Flow
 * renders Material Symbols as text inside its buttons, so the accessible name
 * of the 16:9 control is literally "crop_16_916:9".
 */
export async function runFlowGeneration(options: FlowRunOptions): Promise<FlowRunResult> {
  const {
    context,
    params,
    prompt,
    generationId,
    outputDirectory,
    entryUrl,
    projectUrl,
    outputBasename,
    referenceImagePaths,
    agent,
    rejectContentHashes = [],
    rejectMediaIds = [],
    report,
    throwIfCancelled
  } = options

  const page = await context.newPage()

  try {
    // A remembered project is the fast path: straight in, no landing page, no
    // consent walk, and no new project cluttering the Flow account.
    const reused = projectUrl ? await openExistingProject(page, projectUrl) : false

    if (!reused) {
      report('Opening Google Flow', 0.06)
      await openFlowApp(page, context, entryUrl, agent)
      throwIfCancelled()

      report('Clearing first-run dialogs', 0.14)
      await dismissConsent(page, agent)
      throwIfCancelled()

      report('Opening a Flow project', 0.2)
      await ensureProject(page, agent)
    } else {
      report('Reopening your Flow project', 0.2)
    }
    throwIfCancelled()

    report('Applying generation settings', 0.28)
    await applyAgentSettings(page, params)
    throwIfCancelled()

    if (referenceImagePaths && referenceImagePaths.length > 0) {
      report('Uploading reference images', 0.3)
      await attachReferenceImages(page, referenceImagePaths)
      throwIfCancelled()
    }

    // Let lazy <video> currentSrc settle, then snapshot EVERYTHING already on
    // the page — earlier storyboard takes, UI loops, icons — so we never treat
    // them as *this* run's result when they later become newly playable.
    await page.waitForTimeout(1500)
    const baselineMedia = await snapshotPageMedia(page, params.mode)
    const networkVideos = watchNetworkVideos(page, baselineMedia)
    const rejectHashes = new Set(rejectContentHashes.filter(Boolean))
    const rejectIds = new Set(rejectMediaIds.filter(Boolean))

    try {
      report('Writing the prompt', 0.34)
      await submitPrompt(page, prompt, params, agent)
      throwIfCancelled()

      // Checked right after submitting: when an account is dry Flow says so
      // straight away, and there is nothing to wait for.
      await assertHasCredits(page)

      const submittedAt = Date.now()
      const deadline = submittedAt + GENERATION_TIMEOUT_MS

      // Keep waiting when downloads only yield earlier takes — common when Flow
      // leaves the previous shot on screen with a fresh CDN/blob URL.
      while (Date.now() < deadline) {
        throwIfCancelled()
        report('Flow is generating', 0.42)

        const mediaUrls = await waitForResults(page, params, {
          throwIfCancelled,
          report,
          excludeUrls: baselineMedia,
          networkVideos,
          submittedAt,
          deadline
        })

        report('Downloading results', 0.88)
        try {
          const outputs = await downloadResults({
            page,
            mediaUrls,
            outputDirectory,
            params,
            basename: outputBasename ?? generationId,
            rejectContentHashes: rejectHashes,
            rejectMediaIds: rejectIds
          })
          return { outputs, projectUrl: page.url() }
        } catch (error) {
          if (!(error instanceof FlowDuplicateClipError)) throw error
          for (const url of error.urls) baselineMedia.add(url)
          report('Skipped an earlier shot’s clip — waiting for the new take', 0.7)
          await page.waitForTimeout(POLL_MS)
        }
      }

      throw new FlowUiError(
        'Flow did not produce a new clip distinct from earlier shots within 12 minutes. Clear & re-render, or Recover after the take appears in Flow.'
      )
    } finally {
      networkVideos.dispose()
    }
  } finally {
    await page.close().catch(() => undefined)
  }
}

/** Candidates + playable video URLs currently on the page (pre-submit baseline). */
async function snapshotPageMedia(page: Page, mode: GenerationParams['mode']): Promise<Set<string>> {
  const urls = new Set<string>([
    ...(await collectMediaCandidates(page, mode)),
    ...(mode === 'video' ? await collectPlayableVideoUrls(page) : [])
  ])
  for (const url of [...urls]) {
    if (looksLikeUiAssetUrl(url)) urls.delete(url)
  }
  return urls
}

/** Any clickable carrying this text, whatever element Flow built it from. */
function clickable(page: Page, text: RegExp) {
  return page.locator('button, [role="button"], a, [role="menuitem"], [role="radio"]').filter({ hasText: text })
}

export async function openFlowApp(
  page: Page,
  context: BrowserContext,
  entryUrl: string,
  agent?: UiAgentConfig | null
): Promise<void> {
  await page.goto(entryUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 })
  await page.waitForTimeout(6000)

  if (page.url().includes('accounts.google.com') || page.url().includes('/signin')) {
    throw new FlowSignedOutError()
  }

  if (!(await isLandingPage(page))) return

  const entrance = clickable(page, ENTRY_CONTROL_TEXT).first()
  if (await entrance.isVisible({ timeout: 6000 }).catch(() => false)) {
    await entrance.click({ timeout: 10_000 }).catch(() => undefined)
    await page.waitForTimeout(7000)
  }

  if (!(await isLandingPage(page))) return

  // Flow renamed the CTA — let the planner pick the right control from the tab.
  if (agent) {
    await agentClick(
      page,
      'Get past the Google Flow marketing / landing page into the actual creative studio. Click Try it now / Create with Google Flow / the main entrance CTA. Do not click More options, social links, or Upgrade.',
      agent
    )
    await page.waitForTimeout(5000)
    if (!(await isLandingPage(page))) return
  }

  if (!(await hasGoogleSession(context))) throw new FlowSignedOutError()

  throw new FlowUiError(
    `Signed in, but couldn't get past Flow's landing page at ${entryUrl}.`,
    await visibleControlLabels(page)
  )
}

async function isLandingPage(page: Page): Promise<boolean> {
  const text = await page
    .locator('body')
    .innerText({ timeout: 6000 })
    .catch(() => '')
  return LANDING_MARKERS.some((marker) => marker.test(text))
}

/**
 * Walks Flow's first-run consent flow. The privacy notice keeps its Continue
 * button disabled until the copy has been scrolled to the end, so every
 * scrollable container is driven to the bottom before each attempt.
 */
export async function dismissConsent(page: Page, agent?: UiAgentConfig | null): Promise<void> {
  for (let round = 0; round < 8; round += 1) {
    await page
      .evaluate(() => {
        // Runs in the page; the main process has no DOM lib to type it with.
        type Scrollable = { scrollHeight: number; clientHeight: number; scrollTop: number }
        const doc = (globalThis as unknown as { document: { querySelectorAll(s: string): Iterable<Scrollable> } })
          .document
        for (const element of doc.querySelectorAll('*')) {
          if (element.scrollHeight > element.clientHeight + 40) element.scrollTop = element.scrollHeight
        }
      })
      .catch(() => undefined)
    await page.waitForTimeout(700)

    let advanced = false
    for (const label of CONSENT_ADVANCE) {
      const button = page.getByRole('button', { name: label, exact: true }).first()
      if (!(await button.isVisible({ timeout: 800 }).catch(() => false))) continue
      if (!(await button.isEnabled().catch(() => false))) continue

      await button.click({ timeout: 8000 }).catch(() => undefined)
      advanced = true
      break
    }

    if (!advanced && agent && round === 0) {
      // One LLM assist pass for localised / renamed consent buttons.
      advanced = await agentClick(
        page,
        'Dismiss any first-run consent, privacy, or welcome dialog. Click Continue / Next / I agree / Accept / Got it / Done. Do not click More options.',
        agent
      )
    }

    if (!advanced) return
    await page.waitForTimeout(3000)
  }
}

/**
 * Reopens a known project. Returns false — rather than throwing — when the
 * project is gone or the prompt box never appears, so the caller can fall back
 * to the full entrance instead of failing the run.
 */
export async function openExistingProject(page: Page, projectUrl: string): Promise<boolean> {
  try {
    await page.goto(projectUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 })
    await page.waitForTimeout(7000)

    if (!page.url().includes('/project/')) return false

    const box = page.getByPlaceholder(/what do you want to create/i).first()
    return await box.isVisible({ timeout: 12_000 }).catch(() => false)
  } catch {
    return false
  }
}

/**
 * The prompt box only exists inside a project, so open the current one or make
 * a new one. Flow's empty home often shows "Try it now!" instead of
 * "New project", so both (and a few localised variants) are tried.
 */
export async function ensureProject(page: Page, agent?: UiAgentConfig | null): Promise<void> {
  if (page.url().includes('/project/')) return

  // Prefer an existing project card/link before creating another one.
  const existing = page.locator('a[href*="/project/"]').first()
  if (await existing.isVisible({ timeout: 2500 }).catch(() => false)) {
    await existing.click({ timeout: 12_000 }).catch(() => undefined)
    await page.waitForURL(/\/project\//, { timeout: 45_000 }).catch(() => undefined)
    await page.waitForTimeout(5000)
    if (page.url().includes('/project/')) return
  }

  const openers = [
    page.getByRole('button', { name: PROJECT_OPEN_TEXT }),
    clickable(page, PROJECT_OPEN_TEXT),
    page.getByRole('link', { name: PROJECT_OPEN_TEXT })
  ]

  for (const locator of openers) {
    const control = locator.first()
    if (!(await control.isVisible({ timeout: 2500 }).catch(() => false))) continue

    await control.click({ timeout: 12_000 }).catch(() => undefined)
    await page.waitForURL(/\/project\//, { timeout: 45_000 }).catch(() => undefined)
    await page.waitForTimeout(8000)
    if (page.url().includes('/project/')) return

    // Some CTAs open a project without changing the path immediately — the
    // prompt box appearing is enough proof we are inside one.
    const box = page.getByPlaceholder(/what do you want to create/i).first()
    if (await box.isVisible({ timeout: 5000 }).catch(() => false)) return
  }

  if (agent && !page.url().includes('/project/')) {
    await agentClick(
      page,
      'Open or create a Flow project so the prompt box appears. Click New project / Create project / Try it now / an existing project card. Do not click More options, Upgrade, or social links.',
      agent
    )
    await page.waitForTimeout(5000)
    const box = page.getByPlaceholder(/what do you want to create/i).first()
    if (page.url().includes('/project/') || (await box.isVisible({ timeout: 5000 }).catch(() => false))) return
  }

  if (!page.url().includes('/project/')) {
    throw new FlowUiError(
      "Couldn't open a Flow project. This is usually Flow's first-run setup still waiting — open Settings, sign this profile out and back in, and finish the welcome screens in the browser window (click through any 'Try it now!' / welcome dialogs until you see the prompt box).",
      await visibleControlLabels(page)
    )
  }
}

/**
 * Gets a freshly connected account through Flow's one-time welcome flow.
 *
 * Run right after sign-in, while the browser is still visible and the user is
 * present, because these screens are exactly where a headless run gets stuck —
 * and where a person can just click the thing if we cannot.
 */
export async function prepareFlowAccount(page: Page, entryUrl: string): Promise<boolean> {
  try {
    await page.goto(entryUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 })
    await page.waitForTimeout(6000)

    if (await isLandingPage(page)) {
      const entrance = clickable(page, ENTRY_CONTROL_TEXT).first()
      if (await entrance.isVisible({ timeout: 6000 }).catch(() => false)) {
        await entrance.click({ timeout: 10_000 }).catch(() => undefined)
        await page.waitForTimeout(7000)
      }
    }

    await dismissConsent(page)

    // Creating the first project now means the first real generation does not
    // have to, and confirms the account can actually reach the tool.
    await ensureProject(page)
    return true
  } catch {
    return false
  }
}

/**
 * Sets the agent to generate without asking, plus the ratio and output count.
 * Failing to apply a preference is not fatal — Flow's defaults still generate,
 * and a stopped run helps nobody.
 */
async function applyAgentSettings(page: Page, params: GenerationParams): Promise<void> {
  const tune = page.getByRole('button', { name: /tune|settings/i }).last()
  if (!(await tune.isVisible({ timeout: 6000 }).catch(() => false))) return

  await tune.click({ timeout: 8000 }).catch(() => undefined)
  await page.waitForTimeout(3000)

  // Without this the agent stops and waits for a human to confirm the spend.
  const never = clickable(page, /Never/).first()
  if (await never.isVisible({ timeout: 3000 }).catch(() => false)) {
    await never.click({ timeout: 6000 }).catch(() => undefined)
    await page.waitForTimeout(800)
  }

  // Video defaults sit in the lower half of the panel, so take the last match.
  const ratio = clickable(page, new RegExp(escapeRegExp(params.aspectRatio))).last()
  if (await ratio.isVisible({ timeout: 2500 }).catch(() => false)) {
    await ratio.click({ timeout: 6000 }).catch(() => undefined)
    await page.waitForTimeout(500)
  }

  const count = clickable(page, new RegExp(`^x${params.outputCount}$`)).last()
  if (await count.isVisible({ timeout: 2500 }).catch(() => false)) {
    await count.click({ timeout: 6000 }).catch(() => undefined)
    await page.waitForTimeout(500)
  }

  const save = page.getByRole('button', { name: 'Save', exact: true }).first()
  if (await save.isVisible({ timeout: 3000 }).catch(() => false)) {
    await save.click({ timeout: 8000 }).catch(() => undefined)
    await page.waitForTimeout(3000)
  }
}

/**
 * Uploads reference images so the shot is conditioned on them.
 *
 * Flow keeps a hidden `input[type=file][accept=image/*][multiple]` on the
 * project page, which is the whole upload mechanism — setting files on it
 * directly avoids driving a native file picker, which Playwright cannot see
 * into and which differs per platform.
 *
 * Best-effort: a shot rendered without its references is worse, but far better
 * than a run that fails outright.
 */
async function attachReferenceImages(page: Page, paths: string[]): Promise<boolean> {
  try {
    const input = page.locator('input[type="file"][accept*="image"]').first()
    if ((await input.count()) === 0) return false

    await input.setInputFiles(paths, { timeout: 30_000 })
    // Uploads are async; the thumbnail has to land before the prompt is sent.
    await page.waitForTimeout(6000)
    return true
  } catch {
    return false
  }
}

/**
 * Flow's composer is an agent, not a form: duration and output type are not
 * exposed as controls next to the prompt, so they are stated in the request.
 */
function composeInstruction(prompt: string, params: GenerationParams): string {
  const shape =
    params.mode === 'video'
      ? `Generate a ${params.durationSeconds} second ${params.aspectRatio} video`
      : `Generate a ${params.aspectRatio} image`
  return `${shape}: ${prompt}`
}

async function dismissBlockingOverlays(page: Page): Promise<void> {
  // Flow sometimes leaves a CDK backdrop up after a dialog; clicks then hang.
  const backdrop = page.locator('.cdk-overlay-backdrop.cdk-overlay-backdrop-showing').first()
  if (await backdrop.isVisible({ timeout: 500 }).catch(() => false)) {
    await page.keyboard.press('Escape').catch(() => undefined)
    await page.waitForTimeout(500)
    await backdrop.click({ timeout: 2000, force: true }).catch(() => undefined)
    await page.waitForTimeout(500)
  }
}

async function submitPrompt(
  page: Page,
  prompt: string,
  params: GenerationParams,
  agent?: UiAgentConfig | null
): Promise<void> {
  await dismissBlockingOverlays(page)

  let box = page
    .getByPlaceholder(/what do you want to create|apa yang ingin anda buat/i)
    .or(page.locator('[contenteditable="true"][role="textbox"], textarea, [contenteditable="true"]'))
    .first()

  if (!(await box.isVisible({ timeout: 10_000 }).catch(() => false))) {
    if (agent) {
      await agentClick(
        page,
        'Focus the main prompt / create text box in Google Flow so we can type a generation prompt. Do not click More options.',
        agent
      )
      await page.waitForTimeout(800)
      box = page
        .getByPlaceholder(/what do you want to create|apa yang ingin anda buat/i)
        .or(page.locator('[contenteditable="true"][role="textbox"], textarea, [contenteditable="true"]'))
        .first()
    }
  }

  if (!(await box.isVisible({ timeout: 6_000 }).catch(() => false))) {
    throw new FlowUiError("Couldn't find Flow's prompt box.", await visibleControlLabels(page))
  }

  await box.click({ timeout: 8000, force: true }).catch(async () => {
    await dismissBlockingOverlays(page)
    await box.click({ timeout: 8000, force: true })
  })
  await page.keyboard.type(composeInstruction(prompt, params), { delay: 8 })
  await page.waitForTimeout(1200)

  const send = page
    .getByRole('button', { name: /arrow_forward|^create$|kirim|send/i })
    .last()
  if (await send.isVisible({ timeout: 4000 }).catch(() => false)) {
    await send.click({ timeout: 8000 }).catch(() => undefined)
    return
  }

  if (agent) {
    await agentClick(
      page,
      'Submit / send the prompt that was just typed (Create / Send / arrow_forward). Do not click More options or Upgrade.',
      agent
    )
    return
  }
  await page.keyboard.press('Enter')
}

/**
 * Reads the page for Flow's "no credits" messaging.
 *
 * Deliberately a short look: the agent answers a doomed request quickly, and a
 * long wait here would delay the failover to a profile that still has credits.
 */
async function assertHasCredits(page: Page): Promise<void> {
  await page.waitForTimeout(6000)

  const text = await page
    .locator('body')
    .innerText({ timeout: 6000 })
    .catch(() => '')

  if (!isCreditsExhaustedMessage(text)) return

  // Hand back the sentence Flow actually used, so the UI is specific.
  const sentence = text
    .split(/(?<=[.!?])\s+/)
    .find((part) => isCreditsExhaustedMessage(part))
    ?.trim()

  throw new FlowCreditsExhaustedError(sentence?.slice(0, 160))
}

/**
 * Waits for a clip that can actually be downloaded.
 *
 * Flow's DOM has moved around: finished clips often land as `blob:` video
 * sources, or as network URLs that only show up in `currentSrc` / performance
 * entries — not as a plain `video[src]="https://..."`. Reloading the page
 * every 45s also used to wipe a finished result and restart the wait loop.
 */
async function waitForResults(
  page: Page,
  params: GenerationParams,
  hooks: {
    throwIfCancelled: () => void
    report: (stage: string, progress: number) => void
    /** Media already present before this prompt was submitted. */
    excludeUrls: Set<string>
    networkVideos: NetworkVideoWatch
    submittedAt: number
    deadline: number
  }
): Promise<string[]> {
  const deadline = hooks.deadline
  let lastRefresh = Date.now()
  let emptyStreak = 0
  // Return extras so download can skip CORS-blocked / UI decoys / duplicate takes.
  const candidateBudget = Math.max(params.outputCount * 6, 12)
  /** For video, prefer network-captured URLs for the first ~90s after submit. */
  const networkPreferUntil = hooks.submittedAt + 90_000

  while (Date.now() < deadline) {
    hooks.throwIfCancelled()
    await dismissBlockingOverlays(page)

    const bodyText = await page
      .locator('body')
      .innerText({ timeout: 2000 })
      .catch(() => '')
    if (isCreditsExhaustedMessage(bodyText)) {
      const sentence = bodyText
        .split(/(?<=[.!?])\s+/)
        .find((part) => isCreditsExhaustedMessage(part))
        ?.trim()
      throw new FlowCreditsExhaustedError(sentence?.slice(0, 160))
    }

    const networkFresh = hooks.networkVideos
      .urls()
      .filter((url) => !hooks.excludeUrls.has(url) && !looksLikeUiAssetUrl(url))

    const fresh = (await collectMediaCandidates(page, params.mode))
      .concat(networkFresh)
      .filter((url) => !hooks.excludeUrls.has(url))
      .filter((url) => !looksLikeUiAssetUrl(url))

    const ready = (await probeDownloadable(page, fresh)).filter((url) => !looksLikeUiAssetUrl(url))
    const playable = (await collectPlayableVideoUrls(page))
      .filter((url) => !hooks.excludeUrls.has(url))
      .filter((url) => !looksLikeUiAssetUrl(url))

    const networkSet = new Set(networkFresh)
    const pooled = rankMediaUrls(
      [...new Set([...networkFresh, ...ready, ...playable, ...fresh])],
      params,
      networkSet
    ).filter((url) => !hooks.excludeUrls.has(url) && !looksLikeUiAssetUrl(url))

    // Prefer network-captured https clips + playable videos; don't require the
    // fragile in-page ranged probe to succeed (CORS often blocks it).
    let usable =
      params.mode === 'video'
        ? pooled.filter((url) => url.startsWith('blob:') || /^https?:/i.test(url) || playable.includes(url))
        : pooled

    // Early after submit: only trust network-captured responses. DOM playable
    // often still points at the previous take with a new blob URL.
    if (params.mode === 'video' && Date.now() < networkPreferUntil && networkFresh.length > 0) {
      usable = usable.filter((url) => networkSet.has(url) || url.startsWith('blob:'))
      if (networkFresh.length >= params.outputCount) {
        usable = rankMediaUrls(networkFresh, params, networkSet)
      }
    } else if (params.mode === 'video' && Date.now() < networkPreferUntil && networkFresh.length === 0) {
      usable = []
    }

    if (usable.length >= params.outputCount) {
      return usable.slice(0, candidateBudget)
    }

    emptyStreak = usable.length === 0 ? emptyStreak + 1 : 0

    const elapsed = Date.now() - hooks.submittedAt
    const waited = formatWait(elapsed)
    hooks.report(
      usable.length > 0 || networkFresh.length > 0
        ? `New Flow clip detected — preparing download (${waited})`
        : `Flow is rendering — ${waited} elapsed`,
      Math.min(0.85, 0.42 + (elapsed / GENERATION_TIMEOUT_MS) * 0.43)
    )

    await page.waitForTimeout(POLL_MS)

    // Only reload when we have seen *nothing* for a while. Reloading while a
    // finished clip is on screen is what made the wait loop appear stuck.
    if (emptyStreak >= 3 && Date.now() - lastRefresh > REFRESH_INTERVAL_MS) {
      lastRefresh = Date.now()
      emptyStreak = 0
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => undefined)
      await page.waitForTimeout(6000)
      // After reload, old takes get new CDN/blob URLs — fold the current page
      // media back into the exclude set so we don't download yesterday's take.
      for (const url of await snapshotPageMedia(page, params.mode)) {
        hooks.excludeUrls.add(url)
      }
    }
  }

  throw new FlowUiError(
    'Flow did not finish rendering within 12 minutes. If the clip exists in Flow, open the project there and it will be picked up on the next run.'
  )
}

interface NetworkVideoWatch {
  urls: () => string[]
  dispose: () => void
}

/** Captures large video responses as they arrive — more reliable than DOM src. */
function watchNetworkVideos(page: Page, exclude: Set<string>): NetworkVideoWatch {
  const found = new Set<string>()

  const onResponse = (response: { url: () => string; headers: () => Record<string, string>; status: () => number }): void => {
    try {
      if (response.status() < 200 || response.status() >= 400) return
      const url = response.url()
      if (!url || exclude.has(url) || looksLikeUiAssetUrl(url)) return

      const headers = response.headers()
      const type = headers['content-type'] ?? headers['Content-Type'] ?? ''
      const length = Number(headers['content-length'] ?? headers['Content-Length'] ?? 0)
      const looksVideo =
        /video\//i.test(type) ||
        /\.(mp4|webm|mov|m4v)(\?|$)/i.test(url) ||
        /mime=video|video%2F|\/video\//i.test(url)

      if (!looksVideo) return
      if (length > 0 && length < MIN_VIDEO_BYTES) return
      found.add(url)
    } catch {
      /* ignore */
    }
  }

  page.on('response', onResponse)
  return {
    urls: () => [...found],
    dispose: () => page.off('response', onResponse)
  }
}

/** Tiny icons / favicons / UI chrome that used to be saved as fake “mp4” files. */
export function looksLikeUiAssetUrl(url: string): boolean {
  return (
    /favicon|sprite|icon|logo|avatar|emoji|static\/.*\.(png|svg|gif|webp)/i.test(url) ||
    /\.(png|svg|gif|webp|ico)(\?|$)/i.test(url)
  )
}

/** Prefer network-captured + fresher generation URLs over leftover UI loops. */
function rankMediaUrls(urls: string[], params: GenerationParams, networkUrls?: Set<string>): string[] {
  return [...urls].sort(
    (left, right) =>
      scoreMediaUrl(right, params, networkUrls) - scoreMediaUrl(left, params, networkUrls)
  )
}

function scoreMediaUrl(url: string, params: GenerationParams, networkUrls?: Set<string>): number {
  let score = 0
  if (networkUrls?.has(url)) score += 80
  if (url.startsWith('blob:')) score += 40
  if (/\.(mp4|webm|mov)(\?|$)/i.test(url)) score += 20
  if (/googleusercontent|storage\.googleapis|\/video\//i.test(url)) score += 15
  if (params.mode === 'video' && /image|thumb|poster|png|jpg/i.test(url)) score -= 40
  return score
}

/** Pull every plausible media URL from the live page — DOM + performance log. */
export async function collectMediaCandidates(page: Page, mode: GenerationParams['mode']): Promise<string[]> {
  return page
    .evaluate((mediaMode) => {
      // Runs in the page; the main process has no DOM lib to type it with.
      type MediaEl = {
        currentSrc?: string
        src?: string
        getAttribute(name: string): string | null
        querySelectorAll(s: string): Iterable<{ getAttribute(name: string): string | null }>
      }
      type AnchorEl = { href?: string }
      type ImgEl = { currentSrc?: string; getAttribute(name: string): string | null }
      const doc = (
        globalThis as unknown as {
          document: {
            querySelectorAll(s: string): Iterable<MediaEl | AnchorEl | ImgEl>
          }
          performance: { getEntriesByType(type: string): { name: string }[] }
        }
      ).document
      const perf = (globalThis as unknown as { performance: { getEntriesByType(type: string): { name: string }[] } })
        .performance

      const urls = new Set<string>()
      const looksMedia = (value: string): boolean => {
        if (!value) return false
        if (value.startsWith('blob:')) return true
        if (value.startsWith('data:')) return false
        return (
          /\.(mp4|webm|mov|m4v)(\?|$)/i.test(value) ||
          /googleusercontent|ggpht|storage\.googleapis|video\.google|\/video\/|mime=video|video%2F|\/fx\/(?:api|media)/i.test(
            value
          )
        )
      }

      if (mediaMode === 'video') {
        for (const video of doc.querySelectorAll('video') as Iterable<MediaEl>) {
          const current = video.currentSrc || video.getAttribute('src') || video.src || ''
          if (current) urls.add(current)
          for (const source of video.querySelectorAll('source')) {
            const src = source.getAttribute('src')
            if (src) urls.add(src)
          }
        }
      } else {
        for (const img of doc.querySelectorAll('img') as Iterable<ImgEl>) {
          const src = img.currentSrc || img.getAttribute('src') || ''
          if (looksMedia(src) || /googleusercontent|\/fx\//i.test(src)) urls.add(src)
        }
      }

      for (const anchor of doc.querySelectorAll('a[href]') as Iterable<AnchorEl>) {
        const href = anchor.href ?? ''
        if (looksMedia(href)) urls.add(href)
      }

      for (const entry of perf.getEntriesByType('resource')) {
        if (looksMedia(entry.name)) urls.add(entry.name)
      }

      return Array.from(urls)
    }, mode)
    .catch(() => [] as string[])
}

/**
 * Finished Flow clips often use blob: URLs. Those never pass a ranged HTTPS
 * probe, but the <video> element already knows they are playable.
 */
export async function collectPlayableVideoUrls(page: Page): Promise<string[]> {
  return page
    .evaluate(() => {
      type VideoEl = {
        currentSrc?: string
        src?: string
        readyState: number
        duration: number
        videoWidth: number
        videoHeight: number
      }
      const doc = (globalThis as unknown as { document: { querySelectorAll(s: string): Iterable<VideoEl> } }).document
      const ready: string[] = []
      for (const video of doc.querySelectorAll('video')) {
        const src = video.currentSrc || video.src || ''
        if (!src) continue
        // Ignore UI chrome / tiny decorative videos.
        if (video.videoWidth > 0 && video.videoWidth < 240) continue
        if (video.videoHeight > 0 && video.videoHeight < 240) continue
        // HAVE_CURRENT_DATA or better, or a known duration means the clip exists.
        if (video.readyState >= 2 || (Number.isFinite(video.duration) && video.duration > 0.5)) {
          ready.push(src)
        }
      }
      return Array.from(new Set(ready))
    })
    .catch(() => [] as string[])
}

/**
 * Returns the URLs that actually serve bytes right now. Blob URLs are checked
 * by size; https URLs try a ranged GET then a plain GET (Flow often rejects Range).
 */
async function probeDownloadable(page: Page, urls: string[]): Promise<string[]> {
  if (urls.length === 0) return []

  return page
    .evaluate(async (candidates) => {
      const ready: string[] = []
      for (const url of candidates) {
        try {
          if (url.startsWith('blob:') || url.startsWith('data:')) {
            const response = await fetch(url)
            if (!response.ok) continue
            const buffer = await response.arrayBuffer()
            if (buffer.byteLength > 8_000) ready.push(url)
            continue
          }

          let response = await fetch(url, { headers: { Range: 'bytes=0-2047' } })
          if (!response.ok && response.status !== 206) {
            response = await fetch(url)
          }
          if (!response.ok && response.status !== 206) continue
          const buffer = await response.arrayBuffer()
          if (buffer.byteLength > 512) ready.push(url)
        } catch {
          /* not ready yet */
        }
      }
      return ready
    }, urls)
    .catch(() => [] as string[])
}

export function isLikelyVideoBuffer(buffer: Buffer): boolean {
  if (buffer.byteLength < MIN_VIDEO_BYTES) return false
  // PNG / JPEG / GIF / WebP masquerading as .mp4
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return false
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return false
  if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46) return false
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return false
  // ISO BMFF (mp4/mov) has "ftyp" at byte 4
  if (buffer.toString('ascii', 4, 8) === 'ftyp') return true
  // WebM / Matroska
  if (buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) return true
  // Accept large unknown binary as a last resort — better than a 2 KB PNG.
  return buffer.byteLength > 250_000
}

function isLikelyImageBuffer(buffer: Buffer): boolean {
  if (buffer.byteLength < MIN_IMAGE_BYTES) return false
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return true
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return true
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return true
  return buffer.byteLength > 40_000
}

function bufferFromBase64Binary(base64: string): Buffer {
  return Buffer.from(base64, 'base64')
}

/**
 * Prefer Playwright's authenticated request context for https (avoids page CORS).
 * Blob URLs still have to be read inside the page.
 */
export async function fetchMediaBuffer(page: Page, mediaUrl: string): Promise<Buffer> {
  if (/^https?:\/\//i.test(mediaUrl)) {
    const response = await page.context().request.get(mediaUrl, {
      timeout: 180_000,
      maxRedirects: 10,
      failOnStatusCode: false
    })
    if (response.ok()) {
      const buffer = Buffer.from(await response.body())
      if (buffer.byteLength > 0) return buffer
    }

    // Some CDNs reject the Node client but allow credentialed page fetch.
    try {
      return await fetchMediaBufferInPage(page, mediaUrl)
    } catch {
      throw new Error(`HTTP ${response.status()} fetching media`)
    }
  }

  return fetchMediaBufferInPage(page, mediaUrl)
}

async function fetchMediaBufferInPage(page: Page, mediaUrl: string): Promise<Buffer> {
  const base64 = await page.evaluate(async (source) => {
    const response = await fetch(source, { credentials: 'include', mode: 'cors' })
    if (!response.ok) throw new Error(`Flow returned ${response.status} for the result`)
    const buffer = await response.arrayBuffer()
    if (buffer.byteLength === 0) throw new Error('The result was empty')

    const bytes = new Uint8Array(buffer)
    let binary = ''
    const CHUNK = 0x8000
    for (let offset = 0; offset < bytes.length; offset += CHUNK) {
      binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(offset, offset + CHUNK)))
    }
    return btoa(binary)
  }, mediaUrl)

  return bufferFromBase64Binary(base64)
}

/** Last resort: click Flow's download control and catch the browser download. */
async function downloadViaFlowUi(page: Page): Promise<Buffer | null> {
  const candidates = [
    page.getByRole('button', { name: /download|unduh|save|simpan|file_download/i }),
    page.locator('a[download], a[href*="download"]').filter({ hasText: /download|unduh|save|simpan/i }),
    page.locator('[aria-label*="download" i], [aria-label*="unduh" i], [data-tooltip*="download" i]')
  ]

  for (const locator of candidates) {
    const control = locator.last()
    if (!(await control.isVisible({ timeout: 1500 }).catch(() => false))) continue

    try {
      const downloadPromise = page.waitForEvent('download', { timeout: 45_000 })
      await control.click({ timeout: 8000 }).catch(async () => {
        await control.click({ timeout: 8000, force: true })
      })
      const download = await downloadPromise
      const tempPath = await download.path()
      if (!tempPath) {
        const failure = await download.failure()
        throw new Error(failure ?? 'Download produced no file')
      }
      return await readFile(tempPath)
    } catch {
      /* try the next control */
    }
  }

  return null
}

async function downloadResults(args: {
  page: Page
  mediaUrls: string[]
  outputDirectory: string
  params: GenerationParams
  basename: string
  rejectContentHashes?: Set<string>
  rejectMediaIds?: Set<string>
}): Promise<GenerationOutput[]> {
  const { page, mediaUrls, outputDirectory, params, basename } = args
  const rejectHashes = args.rejectContentHashes ?? new Set<string>()
  const rejectIds = args.rejectMediaIds ?? new Set<string>()
  await mkdir(outputDirectory, { recursive: true })

  const extension = params.mode === 'video' ? 'mp4' : 'png'
  const outputs: GenerationOutput[] = []
  const failures: string[] = []
  const duplicateUrls: string[] = []

  const trySave = async (buffer: Buffer, sourceUrl: string | null, sourceLabel: string): Promise<boolean> => {
    const valid = params.mode === 'video' ? isLikelyVideoBuffer(buffer) : isLikelyImageBuffer(buffer)
    if (!valid) {
      failures.push(`${sourceLabel} (${buffer.byteLength} bytes — rejected as UI/asset)`)
      return false
    }

    const identity = identityForOutput({
      path: join(outputDirectory, `${basename}.${extension}`),
      url: '',
      kind: params.mode,
      buffer,
      sourceUrl
    })

    if (identity.contentHash && rejectHashes.has(identity.contentHash)) {
      if (sourceUrl) duplicateUrls.push(sourceUrl)
      failures.push(`${sourceLabel} — matches an earlier storyboard shot (same bytes)`)
      return false
    }
    if (identity.mediaId && rejectIds.has(identity.mediaId)) {
      if (sourceUrl) duplicateUrls.push(sourceUrl)
      failures.push(`${sourceLabel} — matches an earlier Flow media id`)
      return false
    }

    const suffix = outputs.length > 0 ? `-${outputs.length + 1}` : ''
    const path = join(outputDirectory, `${basename}${suffix}.${extension}`)
    await writeFile(path, buffer)

    let thumbnailUrl: string | undefined
    if (params.mode === 'video') {
      const posterPath = join(outputDirectory, `${basename}${suffix}-poster.jpg`)
      // Poster capture needs a fetchable URL; skip quietly if it fails.
      const httpsSource =
        (sourceUrl && /^https?:/i.test(sourceUrl) ? sourceUrl : null) ??
        mediaUrls.find((url) => /^https?:/i.test(url))
      if (httpsSource && (await capturePoster(page, httpsSource, posterPath))) {
        thumbnailUrl = toMediaUrl('outputs', posterPath)
      }
    }

    outputs.push(
      identityForOutput({
        path,
        url: toMediaUrl('outputs', path),
        kind: params.mode,
        buffer,
        sourceUrl,
        thumbnailUrl
      })
    )
    return true
  }

  for (const mediaUrl of mediaUrls) {
    if (outputs.length >= params.outputCount) break
    try {
      const buffer = await fetchMediaBuffer(page, mediaUrl)
      await trySave(buffer, mediaUrl, mediaUrl.slice(0, 96))
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error))
    }
  }

  if (outputs.length < params.outputCount && params.mode === 'video' && duplicateUrls.length === 0) {
    try {
      const viaUi = await downloadViaFlowUi(page)
      if (viaUi) await trySave(viaUi, null, 'Flow UI download button')
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error))
    }
  }

  if (outputs.length === 0) {
    if (duplicateUrls.length > 0) throw new FlowDuplicateClipError([...new Set(duplicateUrls)])
    throw new FlowUiError(
      'Flow finished but no real shot media could be downloaded (UI background/icons were ignored).',
      failures.slice(0, 6)
    )
  }

  return outputs
}

/**
 * Draws a frame out of the finished clip to use as its thumbnail.
 *
 * Done inside the page because the media URL is same-origin there, so the
 * canvas is not tainted and can be read back. Best-effort: a missing poster
 * costs a thumbnail, never the generation.
 */
async function capturePoster(page: Page, mediaUrl: string, destination: string): Promise<boolean> {
  try {
    const base64 = await page.evaluate(async (url) => {
      const doc = (globalThis as unknown as { document: { createElement(tag: string): unknown } }).document

      const video = doc.createElement('video') as {
        src: string
        muted: boolean
        currentTime: number
        duration: number
        videoWidth: number
        videoHeight: number
        onloadeddata: (() => void) | null
        onseeked: (() => void) | null
        onerror: (() => void) | null
      }

      video.muted = true
      video.src = url

      await new Promise<void>((resolve, reject) => {
        video.onloadeddata = () => resolve()
        video.onerror = () => reject(new Error('poster: video failed to load'))
        setTimeout(() => reject(new Error('poster: timed out')), 30_000)
      })

      // A frame slightly in tends to be more representative than frame zero,
      // which is often a fade from black.
      video.currentTime = Number.isFinite(video.duration) ? Math.min(1.5, video.duration * 0.2) : 0
      await new Promise<void>((resolve) => {
        video.onseeked = () => resolve()
        setTimeout(resolve, 5000)
      })

      const canvas = doc.createElement('canvas') as {
        width: number
        height: number
        getContext(kind: string): { drawImage(source: unknown, x: number, y: number): void } | null
        toDataURL(type: string, quality: number): string
      }
      canvas.width = video.videoWidth
      canvas.height = video.videoHeight

      const context = canvas.getContext('2d')
      if (!context || canvas.width === 0) throw new Error('poster: no frame available')
      context.drawImage(video, 0, 0)

      return canvas.toDataURL('image/jpeg', 0.82).split(',')[1] ?? ''
    }, mediaUrl)

    if (!base64) return false
    await writeFile(destination, Buffer.from(base64, 'base64'))
    return true
  } catch {
    return false
  }
}

/**
 * Visible control labels, with Material Symbols ligatures stripped — Flow
 * renders icon names as text, so raw labels are half `more_vert` and friends.
 */
async function visibleControlLabels(page: Page): Promise<string[]> {
  try {
    const labels = await page
      .locator('button, [role="button"], [role="option"], [role="tab"], [role="radio"]')
      .evaluateAll((nodes) =>
        nodes
          .filter((node) => (node as unknown as { offsetParent: unknown }).offsetParent !== null)
          .map((node) => (node.textContent ?? '').trim())
          .filter((text) => text.length > 0 && text.length < 45)
      )
    return [...new Set(labels)].map(stripLigatures).filter(Boolean).slice(0, 40)
  } catch {
    return []
  }
}

function stripLigatures(label: string): string {
  return label.replace(/[a-z]+(_[a-z0-9]+)+/g, '').trim()
}

function formatWait(ms: number): string {
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}

function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export interface FlowDiagnostics {
  capturedAt: string
  entryUrl: string
  finalUrl: string
  title: string
  signedIn: boolean
  isLandingPage: boolean
  labels: string[]
  candidateAppUrls: string[]
}

/** Opens Flow and reports what it found, without generating anything. */
export async function inspectFlow(context: BrowserContext, entryUrl: string): Promise<FlowDiagnostics> {
  const page = await context.newPage()

  try {
    await page.goto(entryUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 })
    await page.waitForTimeout(6000)

    if (await isLandingPage(page)) {
      await clickable(page, ENTRY_CONTROL_TEXT)
        .first()
        .click({ timeout: 8000 })
        .catch(() => undefined)
      await page.waitForTimeout(7000)
    }

    await dismissConsent(page)

    const candidateAppUrls = await page
      .locator('a[href]')
      .evaluateAll((nodes) =>
        nodes
          .map((node) => (node as unknown as { href?: string }).href ?? '')
          .filter((href) => href.includes('/fx/tools/flow'))
      )
      .catch(() => [] as string[])

    return {
      capturedAt: new Date().toISOString(),
      entryUrl,
      finalUrl: page.url(),
      title: await page.title().catch(() => ''),
      signedIn: await hasGoogleSession(context),
      isLandingPage: await isLandingPage(page),
      labels: await visibleControlLabels(page),
      candidateAppUrls: [...new Set(candidateAppUrls)].slice(0, 30)
    }
  } finally {
    await page.close().catch(() => undefined)
  }
}
