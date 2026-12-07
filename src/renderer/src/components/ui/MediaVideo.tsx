import { useCallback, useEffect, useState, type ReactNode, type VideoHTMLAttributes } from 'react'
import { RefreshCw } from 'lucide-react'
import { cn } from '@/lib/cn'
import { Button } from '@/components/ui/Button'

interface MediaVideoProps extends Omit<VideoHTMLAttributes<HTMLVideoElement>, 'src'> {
  src: string
  /** Extra class on the outer wrapper when an error overlay is shown. */
  frameClassName?: string
}

/**
 * Local `flow-media://` clips need real HTTP Range support to seek. When that
 * fails (or the file is mid-write), remounting the element after a short wait
 * is enough — Chromium caches a broken media element otherwise.
 */
export function MediaVideo({
  src,
  className,
  frameClassName,
  poster,
  autoPlay,
  loop,
  muted,
  onLoadedMetadata,
  ...rest
}: MediaVideoProps): ReactNode {
  const [reloadKey, setReloadKey] = useState(0)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    setFailed(false)
  }, [src, reloadKey])

  const retry = useCallback((): void => {
    setFailed(false)
    setReloadKey((value) => value + 1)
  }, [])

  if (failed) {
    return (
      <div
        className={cn(
          'flex flex-col items-center justify-center gap-3 rounded-xl border border-edge-subtle bg-canvas-sunken px-4 py-10',
          frameClassName,
          className
        )}
      >
        <p className="text-center text-xs text-ink-muted">Video could not be played. Try again, or re-join the shots.</p>
        <Button variant="secondary" size="sm" iconLeft={<RefreshCw className="size-3.5" />} onClick={retry}>
          Reload player
        </Button>
      </div>
    )
  }

  return (
    <video
      {...rest}
      key={`${src}:${reloadKey}`}
      src={src}
      poster={poster}
      controls
      playsInline
      preload="auto"
      autoPlay={autoPlay}
      loop={loop}
      muted={muted}
      className={className}
      onError={() => setFailed(true)}
      onLoadedMetadata={(event) => {
        // Force duration discovery so the scrubber is usable even when
        // Chromium initially reports Infinity for progressive media.
        const video = event.currentTarget
        if (!Number.isFinite(video.duration) || video.duration === 0) {
          try {
            video.currentTime = 1e101
            video.addEventListener(
              'timeupdate',
              () => {
                video.currentTime = 0
              },
              { once: true }
            )
          } catch {
            // Some containers reject the Infinity seek trick; Range still works.
          }
        }
        onLoadedMetadata?.(event)
      }}
    />
  )
}
