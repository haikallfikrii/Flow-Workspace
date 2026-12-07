import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { copyFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { Account, Generation, Scene, ScenePlan } from '@shared/types'
import { DEFAULT_PLANNER_BASE_URL } from '@shared/types'
import {
  collectMediaCandidates,
  collectPlayableVideoUrls,
  dismissConsent,
  ensureProject,
  fetchMediaBuffer,
  FLOW_URL,
  FlowUiError,
  isLikelyVideoBuffer,
  looksLikeUiAssetUrl,
  openExistingProject,
  openFlowApp
} from './flow-provider'
import { bindingFromGeneration, extractMediaId, hashBuffer, identityForOutput } from './clip-identity'
import { toMediaUrl } from './media-url'
import { paths } from './paths'
import type { ProfileManager } from './profile-manager'
import { getSecret } from './secrets'
import type { WorkspaceStore } from './store'

function sceneBasename(index: number, title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  const number = String(index + 1).padStart(2, '0')
  return slug ? `scene-${number}-${slug}` : `scene-${number}`
}

const run = promisify(execFile)

export class FlowRecoverError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FlowRecoverError'
  }
}

export interface RecoverResult {
  plan: ScenePlan
  assigned: number
  downloaded: number
  usedAi: boolean
  message: string
}

interface DownloadedClip {
  index: number
  path: string
  bytes: number
  durationSeconds: number | null
  sourceUrl: string
  mediaId?: string
  contentHash: string
  accountId: string
  accountName: string
}

/**
 * Pulls clips already sitting in Google Flow across every profile used for
 * this storyboard (same set as Render on), then assigns them onto shots that
 * still need media — with the planner when a key is present.
 */
export async function recoverPlanFromFlow(args: {
  store: WorkspaceStore
  profiles: ProfileManager
  planId: string
  accountId?: string
}): Promise<RecoverResult> {
  const plan = args.store.findPlan(args.planId)
  if (!plan) throw new FlowRecoverError('That storyboard no longer exists.')

  const project = args.store.findProject(plan.projectId)
  if (!project) throw new FlowRecoverError('That project no longer exists.')

  const accounts = pickRecoverAccounts(args.store, project.id, plan, args.accountId)
  if (accounts.length === 0) {
    throw new FlowRecoverError('Connect a Google account first, then try Recover from Flow.')
  }

  const needing = scenesNeedingMedia(plan, args.store)
  if (needing.length === 0) {
    return {
      plan,
      assigned: 0,
      downloaded: 0,
      usedAi: false,
      message: 'Every shot already has a real video file.'
    }
  }

  const outputDirectory = paths.outputsFor(project.id)
  await mkdir(outputDirectory, { recursive: true })

  const clips: DownloadedClip[] = []
  const accountErrors: string[] = []

  // Open each profile the same way render does — one visible browser per account —
  // so clips generated on Personal and Client 1 are both recoverable.
  for (const account of accounts) {
    try {
      const pulled = await collectClipsFromAccount({
        store: args.store,
        profiles: args.profiles,
        projectId: project.id,
        account,
        outputDirectory,
        limit: Math.max(needing.length + 2, needing.length)
      })
      for (const clip of pulled) {
        clips.push({ ...clip, index: clips.length })
      }
    } catch (error) {
      accountErrors.push(
        `${account.name}: ${error instanceof Error ? error.message : String(error)}`
      )
    }
  }

  if (clips.length === 0) {
    throw new FlowRecoverError(
      accountErrors.length > 0
        ? `No downloadable clips found across ${accounts.length} profile(s). ${accountErrors.join(' · ')}`
        : 'No downloadable clips found in Flow. Open each profile’s Flow project, make sure finished videos are visible, then try again.'
    )
  }

  const apiKey = await getSecret('groqApiKey')
  const baseUrl = args.store.settings.plannerBaseUrl || DEFAULT_PLANNER_BASE_URL
  const model = args.store.settings.plannerModel

  let assignments: { sceneId: string; clipIndex: number }[]
  let usedAi = false

  if (apiKey) {
    try {
      assignments = await assignClipsWithPlanner({
        apiKey,
        baseUrl,
        model,
        scenes: needing,
        clips
      })
      usedAi = true
    } catch {
      assignments = assignClipsInOrder(needing, clips)
      usedAi = false
    }
  } else {
    assignments = assignClipsInOrder(needing, clips)
  }

  // Hashes already bound to shots we are keeping — never paste the same clip
  // onto two storyboard rows (Join would refuse the duplicate).
  const usedHashes = new Set<string>()
  const usedMediaIds = new Set<string>()
  for (const scene of plan.scenes) {
    if (needing.some((item) => item.id === scene.id)) continue
    const generation = scene.generationId ? args.store.findGeneration(scene.generationId) : undefined
    const hash = scene.clipBinding?.contentHash ?? generation?.contentHash ?? generation?.outputs[0]?.contentHash
    const mediaId = scene.clipBinding?.mediaId ?? generation?.mediaId ?? generation?.outputs[0]?.mediaId
    if (hash) usedHashes.add(hash)
    if (mediaId) usedMediaIds.add(mediaId)
  }

  let assigned = 0
  let nextPlan = plan

  for (const assignment of assignments) {
    const scene = nextPlan.scenes.find((item) => item.id === assignment.sceneId)
    const clip = clips[assignment.clipIndex]
    if (!scene || !clip || !existsSync(clip.path)) continue

    if (usedHashes.has(clip.contentHash) || (clip.mediaId && usedMediaIds.has(clip.mediaId))) {
      continue
    }

    const sceneIndex = nextPlan.scenes.findIndex((item) => item.id === scene.id)
    const basename = sceneBasename(sceneIndex, scene.title)
    const finalPath = join(outputDirectory, `${basename}.mp4`)
    if (clip.path !== finalPath) await copyFile(clip.path, finalPath)

    const generation = buildRecoveredGeneration({
      projectId: project.id,
      accountId: clip.accountId,
      scene,
      path: finalPath,
      sourceUrl: clip.sourceUrl,
      mediaId: clip.mediaId,
      contentHash: clip.contentHash,
      model: args.store.settings.defaults.model,
      aspectRatio: nextPlan.aspectRatio
    })

    await args.store.upsertGeneration(generation)

    usedHashes.add(clip.contentHash)
    if (clip.mediaId) usedMediaIds.add(clip.mediaId)

    nextPlan = {
      ...nextPlan,
      scenes: nextPlan.scenes.map((item) =>
        item.id === scene.id
          ? {
              ...item,
              status: 'completed' as const,
              generationId: generation.id,
              clipBinding: bindingFromGeneration(generation),
              // Leave unlocked so a bad match can still be Cleared + re-rendered.
              locked: false
            }
          : item
      ),
      updatedAt: new Date().toISOString()
    }
    assigned += 1
  }

  const saved = await args.store.savePlan(nextPlan)
  const profileNames = accounts.map((account) => account.name).join(', ')

  return {
    plan: saved,
    assigned,
    downloaded: clips.length,
    usedAi,
    message: usedAi
      ? `Recovered ${assigned} shot(s) from ${accounts.length} profile(s) (${profileNames}) — planner matched clips to the storyboard.`
      : `Recovered ${assigned} shot(s) from ${accounts.length} profile(s) (${profileNames})${apiKey ? ' — planner match failed, used order fallback' : ' — add a planner key for smarter matching'}.`
  }
}

async function collectClipsFromAccount(args: {
  store: WorkspaceStore
  profiles: ProfileManager
  projectId: string
  account: Account
  outputDirectory: string
  limit: number
}): Promise<Omit<DownloadedClip, 'index'>[]> {
  const { store, profiles, projectId, account, outputDirectory, limit } = args
  const project = store.findProject(projectId)
  if (!project) return []

  const context = await profiles.acquire(account, { headless: false })
  const page = await context.newPage()
  const collected: Omit<DownloadedClip, 'index'>[] = []

  try {
    const projectUrl = project.flowProjects?.[account.id] ?? null
    const reused = projectUrl ? await openExistingProject(page, projectUrl) : false
    if (!reused) {
      await openFlowApp(page, context, store.settings.flowUrl || FLOW_URL, {
        model: store.settings.plannerModel,
        baseUrl: store.settings.plannerBaseUrl
      })
      await dismissConsent(page)
      await ensureProject(page)
    }

    await page.waitForTimeout(4000)

    if (page.url().includes('/project/')) {
      await store.setProjectFlowUrl(projectId, account.id, page.url())
    }

    const urls = unique([
      ...(await collectPlayableVideoUrls(page)),
      ...(await collectMediaCandidates(page, 'video'))
    ]).filter((url) => !looksLikeUiAssetUrl(url))

    if (urls.length === 0) {
      throw new FlowRecoverError('No clips visible in this Flow project.')
    }

    for (const url of urls) {
      if (collected.length >= limit) break
      try {
        const buffer = await fetchMediaBuffer(page, url)
        if (!isLikelyVideoBuffer(buffer)) continue

        const contentHash = hashBuffer(buffer)
        const mediaId = extractMediaId(url) ?? `sha256:${contentHash.slice(0, 24)}`
        // Deduplicate identical files across profiles (same clip / same decoy).
        // Hash / media id only — same byte length is common across different takes.
        const duplicate = collected.some(
          (clip) => clip.contentHash === contentHash || clip.mediaId === mediaId
        )
        if (duplicate) continue

        const fileName = `recovered-${account.id}-${Date.now()}-${collected.length + 1}.mp4`
        const path = join(outputDirectory, fileName)
        await writeFile(path, buffer)
        collected.push({
          path,
          bytes: buffer.byteLength,
          durationSeconds: await probeDuration(path),
          sourceUrl: url.slice(0, 500),
          mediaId,
          contentHash,
          accountId: account.id,
          accountName: account.name
        })
      } catch {
        /* try next url */
      }
    }

    if (collected.length === 0) {
      throw new FlowUiError(
        `Found media on ${account.name} but none could be downloaded as a real video.`,
        urls.slice(0, 5)
      )
    }

    return collected
  } finally {
    await page.close().catch(() => undefined)
  }
}

/**
 * Same profile set Render uses, plus any profile that already owns a Flow
 * project URL or a generation for this plan — so recover follows the generate.
 */
function pickRecoverAccounts(
  store: WorkspaceStore,
  projectId: string,
  plan: ScenePlan,
  accountId?: string
): Account[] {
  if (accountId) {
    const chosen = store.findAccount(accountId)
    return chosen?.identity ? [chosen] : []
  }

  const allowed = store.settings.renderAccountIds
  const connected = store.accounts.filter((account) => account.identity)
  const selected =
    allowed.length > 0 ? connected.filter((account) => allowed.includes(account.id)) : connected

  const project = store.findProject(projectId)
  const fromFlowProjects = Object.keys(project?.flowProjects ?? {})
  const fromGenerations = plan.scenes
    .map((scene) => (scene.generationId ? store.findGeneration(scene.generationId)?.accountId : undefined))
    .filter((id): id is string => Boolean(id))

  const preferredIds = new Set([...fromFlowProjects, ...fromGenerations])
  const ordered = [
    ...selected.filter((account) => preferredIds.has(account.id)),
    ...selected.filter((account) => !preferredIds.has(account.id))
  ]

  // Unique by id while preserving order.
  const seen = new Set<string>()
  return ordered.filter((account) => {
    if (seen.has(account.id)) return false
    seen.add(account.id)
    return true
  })
}

function scenesNeedingMedia(plan: ScenePlan, store: WorkspaceStore): Scene[] {
  return plan.scenes.filter((scene) => {
    if (scene.status === 'completed' && scene.generationId) {
      const generation = store.findGeneration(scene.generationId)
      const path = generation?.outputPath
      if (path && existsSync(path)) {
        try {
          if (statSync(path).size >= 80_000) return false
        } catch {
          /* need media */
        }
      }
    }
    return true
  })
}

function assignClipsInOrder(scenes: Scene[], clips: DownloadedClip[]): { sceneId: string; clipIndex: number }[] {
  const count = Math.min(scenes.length, clips.length)
  return Array.from({ length: count }, (_, index) => ({
    sceneId: scenes[index]!.id,
    clipIndex: clips[index]!.index
  }))
}

async function assignClipsWithPlanner(args: {
  apiKey: string
  baseUrl: string
  model: string
  scenes: Scene[]
  clips: DownloadedClip[]
}): Promise<{ sceneId: string; clipIndex: number }[]> {
  const endpoint = `${args.baseUrl.replace(/\/+$/, '').replace(/\/chat\/completions$/, '')}/chat/completions`

  const payload = {
    model: args.model,
    temperature: 0.1,
    response_format: { type: 'json_object' },
    messages: [
      {
        role: 'system',
        content: [
          'You assign already-generated Flow video clips to storyboard shots.',
          'Clips may come from several Google accounts that rendered in parallel.',
          'Return ONLY JSON: {"assignments":[{"sceneId":"...","clipIndex":0}]}',
          'Rules:',
          '- Use each clipIndex at most once.',
          '- Use each sceneId at most once.',
          '- Prefer storyboard order when content is ambiguous.',
          '- Match by title/prompt meaning when possible.',
          '- Prefer clip duration close to the shot durationSeconds when known.',
          '- accountName is metadata only — do not refuse a good match because of which profile produced it.',
          '- Only assign scenes listed as needing media.',
          '- Never assign the same clip to two scenes.'
        ].join('\n')
      },
      {
        role: 'user',
        content: JSON.stringify(
          {
            scenes: args.scenes.map((scene, order) => ({
              sceneId: scene.id,
              order,
              title: scene.title,
              prompt: scene.prompt.slice(0, 280),
              durationSeconds: scene.durationSeconds
            })),
            clips: args.clips.map((clip) => ({
              clipIndex: clip.index,
              accountName: clip.accountName,
              bytes: clip.bytes,
              durationSeconds: clip.durationSeconds,
              mediaId: clip.mediaId,
              contentHash: clip.contentHash.slice(0, 16)
            }))
          },
          null,
          2
        )
      }
    ]
  }

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${args.apiKey}`
    },
    body: JSON.stringify(payload)
  })

  if (!response.ok) {
    throw new FlowRecoverError(`Planner returned ${response.status}`)
  }

  const body = (await response.json()) as { choices?: { message?: { content?: string } }[] }
  const content = body.choices?.[0]?.message?.content
  if (!content) throw new FlowRecoverError('Planner returned an empty match response.')

  const parsed = JSON.parse(content) as { assignments?: { sceneId?: unknown; clipIndex?: unknown }[] }
  const sceneIds = new Set(args.scenes.map((scene) => scene.id))
  const clipIndexes = new Set(args.clips.map((clip) => clip.index))
  const usedClips = new Set<number>()
  const usedScenes = new Set<string>()
  const assignments: { sceneId: string; clipIndex: number }[] = []

  for (const entry of parsed.assignments ?? []) {
    const sceneId = typeof entry.sceneId === 'string' ? entry.sceneId : ''
    const clipIndex = typeof entry.clipIndex === 'number' ? entry.clipIndex : Number(entry.clipIndex)
    if (!sceneIds.has(sceneId) || !clipIndexes.has(clipIndex)) continue
    if (usedClips.has(clipIndex) || usedScenes.has(sceneId)) continue
    usedClips.add(clipIndex)
    usedScenes.add(sceneId)
    assignments.push({ sceneId, clipIndex })
  }

  // Fill gaps in storyboard order with leftover clips so under-assignment
  // from the planner does not leave finished Flow takes stranded.
  const assignedScenes = new Set(assignments.map((item) => item.sceneId))
  const assignedClips = new Set(assignments.map((item) => item.clipIndex))
  for (const scene of args.scenes) {
    if (assignedScenes.has(scene.id)) continue
    const nextClip = args.clips.find((clip) => !assignedClips.has(clip.index))
    if (!nextClip) break
    assignedScenes.add(scene.id)
    assignedClips.add(nextClip.index)
    assignments.push({ sceneId: scene.id, clipIndex: nextClip.index })
  }

  if (assignments.length === 0) throw new FlowRecoverError('Planner produced no usable assignments.')
  return assignments
}

function buildRecoveredGeneration(args: {
  projectId: string
  accountId: string
  scene: Scene
  path: string
  sourceUrl?: string
  mediaId?: string
  contentHash?: string
  model: string
  aspectRatio: ScenePlan['aspectRatio']
}): Generation {
  const now = new Date().toISOString()
  const url = toMediaUrl('outputs', args.path)
  const output = identityForOutput({
    path: args.path,
    url,
    kind: 'video',
    sourceUrl: args.sourceUrl
  })
  // Prefer the hash/id captured at download time — recover already hashed
  // the buffer before the scene-named copy was written.
  if (args.contentHash) output.contentHash = args.contentHash
  if (args.mediaId) output.mediaId = args.mediaId
  if (args.sourceUrl) output.sourceUrl = args.sourceUrl.slice(0, 500)

  return {
    id: randomUUID(),
    projectId: args.projectId,
    accountId: args.accountId,
    prompt: args.scene.prompt,
    status: 'completed',
    createdAt: now,
    completedAt: now,
    engine: 'google-flow',
    mode: 'video',
    inputMode: 'ingredients',
    aspectRatio: args.aspectRatio,
    model: args.model,
    durationSeconds: args.scene.durationSeconds,
    outputCount: 1,
    outputs: [output],
    outputPath: args.path,
    outputUrl: url,
    sourceUrl: output.sourceUrl,
    mediaId: output.mediaId,
    contentHash: output.contentHash,
    attachments: []
  }
}

async function probeDuration(path: string): Promise<number | null> {
  try {
    const { stdout } = await run(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', path],
      { timeout: 15_000 }
    )
    const value = Number(stdout.trim())
    return Number.isFinite(value) ? value : null
  } catch {
    return null
  }
}

function unique(urls: string[]): string[] {
  return [...new Set(urls)]
}
