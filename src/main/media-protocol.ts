import { protocol } from 'electron'
import { createReadStream, existsSync, statSync } from 'node:fs'
import { extname } from 'node:path'
import { Readable } from 'node:stream'
import { MEDIA_PROTOCOL } from '@shared/ipc'
import { fromMediaUrl } from './services/media-url'

/**
 * Must run before `app.whenReady()`. Registering the scheme as standard and
 * secure lets the renderer treat generated media like any other asset while
 * keeping it out of reach of remote content.
 *
 * `stream: true` is required so Chromium can issue Range requests — without
 * real 206 responses, HTML5 video seeking snaps back to 0 / errors out.
 */
export function registerMediaScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: MEDIA_PROTOCOL,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
        bypassCSP: false,
        corsEnabled: true
      }
    }
  ])
}

function mimeFor(filePath: string): string {
  switch (extname(filePath).toLowerCase()) {
    case '.mp4':
    case '.m4v':
      return 'video/mp4'
    case '.webm':
      return 'video/webm'
    case '.mov':
      return 'video/quicktime'
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg'
    case '.png':
      return 'image/png'
    case '.webp':
      return 'image/webp'
    case '.gif':
      return 'image/gif'
    default:
      return 'application/octet-stream'
  }
}

function parseByteRange(
  header: string | null,
  size: number
): { start: number; end: number } | 'unsatisfiable' | null {
  if (!header) return null
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim())
  if (!match) return 'unsatisfiable'

  const hasStart = match[1] !== ''
  const hasEnd = match[2] !== ''
  if (!hasStart && !hasEnd) return 'unsatisfiable'

  let start = 0
  let end = size - 1

  if (hasStart && hasEnd) {
    start = Number(match[1])
    end = Number(match[2])
  } else if (hasStart) {
    start = Number(match[1])
  } else {
    // suffix form: bytes=-500 → last 500 bytes
    const suffix = Number(match[2])
    if (!Number.isFinite(suffix) || suffix <= 0) return 'unsatisfiable'
    start = Math.max(0, size - suffix)
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start || start >= size) {
    return 'unsatisfiable'
  }

  return { start, end: Math.min(end, size - 1) }
}

function streamBody(
  filePath: string,
  range: { start?: number; end?: number } | undefined,
  signal: AbortSignal | null
): ReadableStream {
  const nodeStream = createReadStream(filePath, range)
  const onAbort = (): void => {
    nodeStream.destroy()
  }
  if (signal) {
    if (signal.aborted) nodeStream.destroy()
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  nodeStream.on('close', () => {
    signal?.removeEventListener('abort', onAbort)
  })
  return Readable.toWeb(nodeStream) as ReadableStream
}

export function handleMediaProtocol(): void {
  protocol.handle(MEDIA_PROTOCOL, async (request) => {
    const filePath = fromMediaUrl(request.url)
    if (!filePath || !existsSync(filePath)) {
      return new Response('Not found', { status: 404 })
    }

    try {
      const { size } = statSync(filePath)
      const mime = mimeFor(filePath)
      const common = {
        'Content-Type': mime,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-cache'
      }

      if (size <= 0) {
        return new Response(null, {
          status: 200,
          headers: {
            ...common,
            'Content-Length': '0'
          }
        })
      }

      const range = parseByteRange(request.headers.get('Range') ?? request.headers.get('range'), size)

      if (range === 'unsatisfiable') {
        return new Response('Range Not Satisfiable', {
          status: 416,
          headers: {
            'Content-Range': `bytes */${size}`,
            'Accept-Ranges': 'bytes'
          }
        })
      }

      if (range) {
        const { start, end } = range
        const chunkSize = end - start + 1
        const body = streamBody(filePath, { start, end }, request.signal)

        return new Response(body, {
          status: 206,
          headers: {
            ...common,
            'Content-Length': String(chunkSize),
            'Content-Range': `bytes ${start}-${end}/${size}`
          }
        })
      }

      const body = streamBody(filePath, undefined, request.signal)

      return new Response(body, {
        status: 200,
        headers: {
          ...common,
          'Content-Length': String(size)
        }
      })
    } catch {
      return new Response('Not found', { status: 404 })
    }
  })
}
