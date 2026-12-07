import { DEFAULT_PLANNER_BASE_URL } from '@shared/types'
import { getSecret } from './secrets'

const REQUEST_TIMEOUT_MS = 45_000

export class LlmError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LlmError'
  }
}

export class LlmKeyMissingError extends LlmError {
  constructor() {
    super('Add a planner API key in Settings so FarmFlow can reason about the Flow UI.')
    this.name = 'LlmKeyMissingError'
  }
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

function chatCompletionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  if (trimmed.endsWith('/chat/completions')) return trimmed
  return `${trimmed}/chat/completions`
}

/**
 * Thin OpenAI-compatible chat helper shared by the scene planner and the Flow
 * UI agent. Uses the same key / base URL / model the user already configured.
 */
export async function chatJson<T>(args: {
  model: string
  baseUrl?: string
  messages: ChatMessage[]
  temperature?: number
}): Promise<T> {
  const apiKey = await getSecret('groqApiKey')
  if (!apiKey) throw new LlmKeyMissingError()

  const endpoint = chatCompletionsUrl(args.baseUrl?.trim() || DEFAULT_PLANNER_BASE_URL)
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)

  let response: Response
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: args.model,
        temperature: args.temperature ?? 0.1,
        response_format: { type: 'json_object' },
        messages: args.messages
      }),
      signal: controller.signal
    })
  } catch (error) {
    throw new LlmError(
      controller.signal.aborted
        ? 'The planner took too long to answer.'
        : `Couldn't reach the planner API: ${error instanceof Error ? error.message : String(error)}`
    )
  } finally {
    clearTimeout(timeout)
  }

  if (!response.ok) {
    const detail = await response
      .json()
      .then((body: unknown) => (body as { error?: { message?: string } })?.error?.message ?? '')
      .catch(() => '')
    throw new LlmError(`Planner returned ${response.status}${detail ? `: ${detail}` : '.'}`)
  }

  const payload = (await response.json().catch(() => null)) as {
    choices?: { message?: { content?: string } }[]
  } | null

  const content = payload?.choices?.[0]?.message?.content
  if (!content) throw new LlmError('The planner returned an empty response.')

  try {
    return JSON.parse(content) as T
  } catch {
    throw new LlmError('The planner did not return valid JSON.')
  }
}

export async function hasPlannerKey(): Promise<boolean> {
  return Boolean(await getSecret('groqApiKey'))
}
