import { execFile } from 'node:child_process'
import { constants as fsConstants, existsSync } from 'node:fs'
import { access, mkdir, rm, writeFile } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

/**
 * FFmpeg is resolved from PATH plus common install locations (Homebrew, etc).
 *
 * Packaged Electron apps on macOS inherit a minimal Finder PATH that often
 * omits `/opt/homebrew/bin`, so a brew-installed ffmpeg would look "missing"
 * without this lookup. We still avoid bundling a GPL ffmpeg binary.
 */
export class FfmpegMissingError extends Error {
  constructor() {
    super(
      'FFmpeg was not found. Install it — on Windows: `winget install Gyan.FFmpeg`, macOS: `brew install ffmpeg`, Linux: your package manager — then restart FarmFlow.'
    )
    this.name = 'FfmpegMissingError'
  }
}

export class StitchError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'StitchError'
  }
}

let cachedBinary: string | null | undefined

/** Absolute path (or bare command name) to ffmpeg, or null if unavailable. */
export async function resolveFfmpeg(): Promise<string | null> {
  if (cachedBinary !== undefined) return cachedBinary

  ensureCommonBinDirsOnPath()

  for (const candidate of ffmpegCandidatePaths()) {
    if (!(await isRunnable(candidate))) continue
    try {
      await run(candidate, ['-version'], { timeout: 10_000 })
      cachedBinary = candidate
      return candidate
    } catch {
      /* try next */
    }
  }

  cachedBinary = null
  return null
}

export async function ffmpegVersion(): Promise<string | null> {
  const bin = await resolveFfmpeg()
  if (!bin) return null
  try {
    const { stdout } = await run(bin, ['-version'], { timeout: 10_000 })
    return stdout.split('\n')[0]?.trim() ?? 'ffmpeg'
  } catch {
    return null
  }
}

export interface StitchRequest {
  /** Absolute paths of the clips, already in the order they should play. */
  clips: string[]
  outputPath: string
}

/**
 * Joins clips into a single file.
 *
 * Flow returns every shot from the same model at the same ratio, so the streams
 * match and the concat demuxer can copy them without re-encoding — which is
 * both near-instant and lossless. If a stream turns out to be incompatible,
 * fall back to a real re-encode rather than failing.
 */
export async function stitchClips({ clips, outputPath }: StitchRequest): Promise<string> {
  if (clips.length === 0) throw new StitchError('There are no rendered shots to join yet.')

  const missing = clips.filter((clip) => !existsSync(clip))
  if (missing.length > 0) {
    throw new StitchError(`${missing.length} shot file(s) are missing from disk. Re-render them and try again.`)
  }

  const ffmpeg = await resolveFfmpeg()
  if (!ffmpeg) throw new FfmpegMissingError()

  await mkdir(join(outputPath, '..'), { recursive: true })
  await rm(outputPath, { force: true })

  const listPath = `${outputPath}.concat.txt`
  // The concat demuxer takes a file list; single quotes are escaped per its
  // own quoting rules, not the shell's.
  await writeFile(listPath, clips.map((clip) => `file '${clip.replace(/'/g, "'\\''")}'`).join('\n'), 'utf-8')

  try {
    // +faststart moves the moov atom to the front so the storyboard player
    // can seek without downloading the whole file first.
    await run(
      ffmpeg,
      ['-y', '-f', 'concat', '-safe', '0', '-i', listPath, '-c', 'copy', '-movflags', '+faststart', outputPath],
      {
        timeout: 10 * 60_000,
        maxBuffer: 1024 * 1024 * 16
      }
    )
    return outputPath
  } catch (copyError) {
    try {
      await run(
        ffmpeg,
        [
          '-y',
          '-f',
          'concat',
          '-safe',
          '0',
          '-i',
          listPath,
          '-c:v',
          'libx264',
          '-preset',
          'medium',
          '-crf',
          '18',
          '-c:a',
          'aac',
          '-movflags',
          '+faststart',
          outputPath
        ],
        { timeout: 20 * 60_000, maxBuffer: 1024 * 1024 * 16 }
      )
      return outputPath
    } catch (encodeError) {
      throw new StitchError(describe(encodeError) || describe(copyError) || 'FFmpeg could not join the shots.')
    }
  } finally {
    await rm(listPath, { force: true })
  }
}

function ffmpegCandidatePaths(): string[] {
  const home = process.env.HOME || process.env.USERPROFILE || ''
  const fromEnv = (process.env.FARMFLOW_FFMPEG || process.env.FFMPEG_PATH || '').trim()

  const macLinux = [
    'ffmpeg',
    '/opt/homebrew/bin/ffmpeg',
    '/usr/local/bin/ffmpeg',
    '/usr/bin/ffmpeg',
    home ? join(home, '.local/bin/ffmpeg') : '',
    '/opt/local/bin/ffmpeg'
  ]

  const windows = [
    'ffmpeg.exe',
    'ffmpeg',
    join(process.env.ProgramFiles || 'C:\\Program Files', 'ffmpeg', 'bin', 'ffmpeg.exe'),
    join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'ffmpeg', 'bin', 'ffmpeg.exe'),
    home ? join(home, 'scoop', 'shims', 'ffmpeg.exe') : '',
    join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe'),
    'C:\\ffmpeg\\bin\\ffmpeg.exe'
  ]

  const list = process.platform === 'win32' ? windows : macLinux
  return [fromEnv, ...list].filter(Boolean)
}

/** Prepend common package-manager bins so bare `ffmpeg` works in GUI launches. */
function ensureCommonBinDirsOnPath(): void {
  if (process.platform === 'win32') return

  const extras = ['/opt/homebrew/bin', '/usr/local/bin', '/opt/local/bin']
  const current = process.env.PATH || ''
  const parts = current.split(delimiter).filter(Boolean)
  const missing = extras.filter((dir) => !parts.includes(dir) && existsSync(dir))
  if (missing.length === 0) return
  process.env.PATH = [...missing, ...parts].join(delimiter)
}

async function isRunnable(bin: string): Promise<boolean> {
  // Bare command names are resolved by execFile via PATH — always try them.
  if (!bin.includes('/') && !bin.includes('\\')) return true
  try {
    await access(bin, fsConstants.X_OK)
    return true
  } catch {
    return existsSync(bin)
  }
}

function describe(error: unknown): string {
  const stderr = (error as { stderr?: string })?.stderr
  if (typeof stderr === 'string' && stderr.trim()) {
    // FFmpeg's last line is the actual complaint; the rest is banner noise.
    const lines = stderr.trim().split('\n')
    return lines[lines.length - 1]?.trim() ?? ''
  }
  return error instanceof Error ? error.message : ''
}
