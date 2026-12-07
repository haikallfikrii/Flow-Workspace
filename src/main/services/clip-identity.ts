import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import type { ClipBinding, Generation, GenerationOutput, Scene } from '@shared/types'

/** SHA-256 of raw bytes — stable even when Flow URLs rotate. */
export function hashBuffer(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex')
}

/** Fast path for on-disk verification at join time. */
export function hashFile(path: string): string | null {
  try {
    if (!existsSync(path)) return null
    return hashBuffer(readFileSync(path))
  } catch {
    return null
  }
}

/**
 * Pulls a durable id out of a Flow / Google media URL when possible.
 * Blob URLs are session-local and intentionally ignored.
 */
export function extractMediaId(sourceUrl: string | null | undefined): string | undefined {
  if (!sourceUrl) return undefined
  const trimmed = sourceUrl.trim()
  if (!trimmed || trimmed.startsWith('blob:')) return undefined

  try {
    const url = new URL(trimmed)

    for (const key of ['mediaId', 'videoId', 'clipId', 'mid', 'oid', 'id']) {
      const value = url.searchParams.get(key)
      if (value && value.length >= 6) return value.slice(0, 160)
    }

    const pathMatch = url.pathname.match(
      /\/(?:media|videos?|clips?|generations?|assets?)\/([A-Za-z0-9_=~-]{8,})/i
    )
    if (pathMatch?.[1]) return decodeURIComponent(pathMatch[1]).slice(0, 160)

    const segments = url.pathname.split('/').filter(Boolean)
    const last = segments[segments.length - 1]
    if (last) {
      const decoded = decodeURIComponent(last).replace(/\.[a-z0-9]{2,5}$/i, '')
      if (decoded.length >= 8 && !/^(download|file|video|media|stream)$/i.test(decoded)) {
        return decoded.slice(0, 160)
      }
    }
  } catch {
    /* not a parseable URL — fingerprint the string instead */
  }

  return `url:${createHash('sha256').update(trimmed).digest('hex').slice(0, 24)}`
}

/** Identity stamped onto every saved output so join can refuse swapped files. */
export function identityForOutput(args: {
  path: string
  url: string
  kind: GenerationOutput['kind']
  buffer?: Buffer
  sourceUrl?: string | null
  thumbnailUrl?: string
}): GenerationOutput {
  const contentHash = args.buffer ? hashBuffer(args.buffer) : (hashFile(args.path) ?? undefined)
  const sourceUrl = args.sourceUrl?.startsWith('blob:') ? undefined : (args.sourceUrl ?? undefined)
  const mediaId =
    extractMediaId(sourceUrl) ?? (contentHash ? `sha256:${contentHash.slice(0, 24)}` : undefined)

  return {
    path: args.path,
    url: args.url,
    kind: args.kind,
    ...(args.thumbnailUrl ? { thumbnailUrl: args.thumbnailUrl } : {}),
    ...(sourceUrl ? { sourceUrl: sourceUrl.slice(0, 500) } : {}),
    ...(mediaId ? { mediaId } : {}),
    ...(contentHash ? { contentHash } : {})
  }
}

export function bindingFromGeneration(generation: Generation): ClipBinding {
  const first = generation.outputs[0]
  return {
    generationId: generation.id,
    outputPath: generation.outputPath ?? first?.path,
    mediaId: first?.mediaId ?? generation.mediaId,
    contentHash: first?.contentHash ?? generation.contentHash,
    sourceUrl: first?.sourceUrl ?? generation.sourceUrl
  }
}

/**
 * Resolves the on-disk clip for a scene. Prefers the hard `clipBinding`, then
 * `generationId`. Returns null when the shot is unfinished; throws when a
 * completed binding points at the wrong or missing file (swap protection).
 */
export function resolveSceneClip(
  scene: Scene,
  findGeneration: (id: string) => Generation | undefined,
  options?: { minBytes?: number }
): { path: string; binding: ClipBinding; sceneTitle: string } | null {
  const minBytes = options?.minBytes ?? 80_000
  const generationId = scene.clipBinding?.generationId ?? scene.generationId
  if (!generationId) return null

  const generation = findGeneration(generationId)
  const boundPath = scene.clipBinding?.outputPath ?? generation?.outputPath ?? generation?.outputs[0]?.path
  if (!boundPath) {
    if (scene.status === 'completed') {
      throw new Error(
        `Shot “${scene.title}” is marked complete but its video file is missing. Re-render or Recover that shot before joining.`
      )
    }
    return null
  }

  if (!existsSync(boundPath)) {
    throw new Error(
      `Shot “${scene.title}” points to a missing file (${boundPath}). Re-render or Recover that shot before joining.`
    )
  }

  let size = 0
  try {
    size = statSync(boundPath).size
  } catch {
    throw new Error(`Shot “${scene.title}” could not be read from disk.`)
  }

  if (size < minBytes) {
    throw new Error(
      `Shot “${scene.title}” is bound to a tiny/non-video file (${size} bytes). Re-render or Recover that shot.`
    )
  }

  const expectedHash = scene.clipBinding?.contentHash ?? generation?.contentHash ?? generation?.outputs[0]?.contentHash
  if (expectedHash) {
    const actual = hashFile(boundPath)
    if (actual && actual !== expectedHash) {
      throw new Error(
        `Shot “${scene.title}” file no longer matches the recorded video id/hash — refusing to join a swapped clip. Re-render or Recover that shot.`
      )
    }
  }

  const binding: ClipBinding = {
    generationId,
    outputPath: boundPath,
    mediaId: scene.clipBinding?.mediaId ?? generation?.mediaId ?? generation?.outputs[0]?.mediaId,
    contentHash: expectedHash ?? hashFile(boundPath) ?? undefined,
    sourceUrl: scene.clipBinding?.sourceUrl ?? generation?.sourceUrl ?? generation?.outputs[0]?.sourceUrl
  }

  return { path: boundPath, binding, sceneTitle: scene.title }
}

export interface ClipBindingConflict {
  kind: 'path' | 'hash' | 'mediaId'
  left: string
  right: string
  detail?: string
}

/**
 * Validates clip bindings before join.
 *
 * Same on-disk path is a hard error (true swap). Identical content/hash across
 * different files is only a warning — Recover/render can legitimately (or by
 * mistake) stamp the same Flow take onto two rows, and blocking join forever
 * is worse than a duplicated beat the user can Clear + re-render.
 */
export function assertUniqueClipBindings(
  clips: { path: string; binding: ClipBinding; sceneTitle: string }[],
  options?: { allowDuplicateContent?: boolean }
): { warnings: string[] } {
  const allowDuplicateContent = options?.allowDuplicateContent !== false
  const byPath = new Map<string, string>()
  const byHash = new Map<string, string>()
  const byMedia = new Map<string, string>()
  const warnings: string[] = []

  for (const clip of clips) {
    const priorPath = byPath.get(clip.path)
    if (priorPath) {
      throw new Error(
        `Shots “${priorPath}” and “${clip.sceneTitle}” share the same file — join refused to avoid a swapped timeline.`
      )
    }
    byPath.set(clip.path, clip.sceneTitle)

    if (clip.binding.contentHash) {
      const prior = byHash.get(clip.binding.contentHash)
      if (prior) {
        const message = `Shots “${prior}” and “${clip.sceneTitle}” share the same video bytes — the joined cut will repeat that take. Clear & re-render one of them if that was accidental.`
        if (!allowDuplicateContent) throw new Error(message)
        warnings.push(message)
      } else {
        byHash.set(clip.binding.contentHash, clip.sceneTitle)
      }
    }

    if (clip.binding.mediaId) {
      const prior = byMedia.get(clip.binding.mediaId)
      if (prior) {
        const message = `Shots “${prior}” and “${clip.sceneTitle}” share Flow media id ${clip.binding.mediaId}.`
        if (!allowDuplicateContent) throw new Error(message)
        if (!warnings.some((item) => item.includes(clip.sceneTitle) && item.includes(prior))) {
          warnings.push(message)
        }
      } else {
        byMedia.set(clip.binding.mediaId, clip.sceneTitle)
      }
    }
  }

  return { warnings }
}
