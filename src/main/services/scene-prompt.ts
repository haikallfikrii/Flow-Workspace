import type { Character, Scene, ScenePlan } from '@shared/types'

export interface ScenePromptOptions {
  /** Plan-level look lock restated on every shot for cross-account continuity. */
  consistencyLock?: string
}

/**
 * Builds the prompt actually sent to Flow for one shot.
 *
 * Each shot is rendered by a separate request that cannot see the others, so
 * anything that must stay consistent has to be restated every time. The
 * planner writes `@tag` references; here they are expanded into the character's
 * name and a compact description is appended, which is what keeps a subject
 * recognisable from shot to shot — including when the queue hops to another
 * Google account mid-storyboard.
 */
export function buildScenePrompt(
  scene: Scene,
  characters: Character[],
  options: ScenePromptOptions = {}
): string {
  const cast = characters.filter((character) => scene.characterTags.includes(character.tag))

  let prompt = scene.prompt.trim()

  for (const character of cast) {
    // Word-boundary so `@keeper` does not also rewrite `@keepers_hut`.
    prompt = prompt.replace(new RegExp(`@${escapeRegExp(character.tag)}\\b`, 'gi'), character.name)
  }

  // Any tag the plan never defined would otherwise reach Flow as literal "@x".
  prompt = prompt.replace(/@([a-z0-9_]+)\b/gi, (_match, tag: string) => tag.replace(/_/g, ' '))

  const trailer: string[] = []

  if (cast.length > 0) {
    const described = cast
      .filter((character) => character.description.trim())
      .map((character) => `${character.name}: ${character.description.trim().replace(/\.$/, '')}`)

    if (described.length > 0) {
      trailer.push(
        `Consistent adult cast only — ${described.join('. ')}. Keep the identical face, age, hair and outfit; do not replace them with anyone else.`
      )
    }
  }

  const lock = options.consistencyLock?.trim()
  if (lock) {
    trailer.push(`Same visual world across every shot — ${lock.replace(/\.$/, '')}.`)
  }

  trailer.push(
    'Stay on-brief: photoreal live-action continuity with the same location and lighting language. Never cut to babies, toddlers, nurseries, children’s books, cartoon/illustration looks, or unrelated B-roll that breaks the story.'
  )

  if (trailer.length === 0) return prompt
  return `${prompt}\n\n${trailer.join(' ')}`
}

/** Fallback look lock when a plan was saved before consistencyLock existed. */
export function resolveConsistencyLock(plan: Pick<ScenePlan, 'consistencyLock' | 'aspectRatio' | 'characters' | 'brief'>): string {
  if (plan.consistencyLock?.trim()) return plan.consistencyLock.trim()

  const cast = plan.characters
    .filter((character) => character.description.trim())
    .map((character) => `${character.name}: ${character.description.trim().replace(/\.$/, '')}`)
    .join('; ')

  const framing = plan.aspectRatio === '9:16' ? 'vertical phone framing' : 'widescreen framing'
  const briefHint = plan.brief.trim().slice(0, 220)

  return [
    `One continuous short film (${framing})`,
    'keep lighting, color palette, lens feel and locations matching from shot to shot',
    cast ? `recurring cast must stay identical — ${cast}` : '',
    briefHint ? `overall subject: ${briefHint}` : '',
    'forbidden: babies, children, nursery, cartoon, illustration, unrelated books as main subject',
    'do not change art style mid-sequence'
  ]
    .filter(Boolean)
    .join('; ')
}

function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
