import { useEffect, useRef } from "react"
import { expectedFiles, FILES_SHARE, loadShare, rememberFiles, type SceneLoading } from "@/lib/loadProgress"
import { cn } from "@/lib/utils"

/** The house's lines and the part of the load each is drawn in: they never go away again. */
const HOUSE_STROKES = [
  { d: "M8 54 H56", from: 0, to: 0.12, muted: true }, // ground
  { d: "M16 54 V32", from: 0.12, to: 0.22 }, // walls
  { d: "M48 54 V32", from: 0.22, to: 0.32 },
  { d: "M10 36 L32 15 L54 36", from: 0.32, to: 0.54 }, // roof
  { d: "M41 23 V14 H47 V29", from: 0.54, to: 0.64 }, // chimney
  { d: "M27 54 V42 H37 V54", from: 0.64, to: 0.76 }, // door
  { d: "M21 36 H27 V41 H21 Z", from: 0.76, to: 0.83 }, // windows
  { d: "M37 36 H43 V41 H37 Z", from: 0.83, to: FILES_SHARE },
]

/**
 * The card in the middle of the viewer while the scene page loads (#60, #149): a house drawn once,
 * in step with a bar that only moves forward, with an error the page reported meanwhile. It fades
 * out once the scene is ready.
 */
export function SceneLoader({
  sceneUrl,
  loading,
  error,
  visible,
}: {
  sceneUrl: string
  loading: SceneLoading | null
  error: string | null
  visible: boolean
}) {
  const files = loading?.total ?? 0
  const lastFiles = useRef(0)
  const furthest = useRef(0)
  if (!loading) {
    lastFiles.current = 0
    furthest.current = 0
  }
  if (files) lastFiles.current = files
  furthest.current = Math.max(furthest.current, loadShare(loading, expectedFiles(sceneUrl)))
  const share = furthest.current
  const drawing = loading?.phase === "drawing"

  useEffect(() => {
    if (!visible) rememberFiles(sceneUrl, lastFiles.current)
  }, [visible, sceneUrl])

  const detail = drawing
    ? "Compiling shaders and uploading textures"
    : loading?.loaded
      ? `${loading.loaded} models and textures loaded`
      : "Starting the 3D viewer"
  return (
    <div
      aria-hidden={!visible}
      className={cn(
        "pointer-events-none absolute inset-0 grid place-items-center bg-[radial-gradient(ellipse_at_center,rgb(0_0_0/0.18),transparent_70%)] p-4 transition-opacity duration-500",
        visible ? "opacity-100" : "opacity-0",
      )}
    >
      <div
        role="status"
        aria-live="polite"
        className="w-full max-w-xs animate-loader-in rounded-2xl border border-white/40 bg-background/80 px-6 py-5 text-center shadow-2xl shadow-black/15 backdrop-blur-xl motion-reduce:animate-none dark:border-white/10"
      >
        <div className="mx-auto grid size-16 place-items-center rounded-2xl bg-primary/10 ring-1 ring-primary/15">
          <svg viewBox="0 0 64 64" className="size-12" fill="none" strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5}>
            {HOUSE_STROKES.map((s) => {
              const drawn = Math.min(1, Math.max(0, (share - s.from) / (s.to - s.from)))
              return (
                <path
                  key={s.d}
                  d={s.d}
                  pathLength={1}
                  strokeDasharray={1}
                  strokeDashoffset={1 - drawn}
                  // a round cap shows as a dot on a line of no length
                  opacity={drawn > 0 ? 1 : 0}
                  className={cn(
                    "transition-[stroke-dashoffset] duration-300 ease-out motion-reduce:transition-none",
                    s.muted ? "stroke-muted-foreground/60" : "stroke-primary",
                  )}
                />
              )
            })}
          </svg>
        </div>
        <p className="mt-4 text-base font-semibold tracking-tight">{drawing ? "Preparing the first picture" : "Loading the scene"}</p>
        <p className="mt-1 text-xs tabular-nums text-muted-foreground">{detail}</p>
        <div className="mt-5 h-1.5 overflow-hidden rounded-full bg-foreground/10">
          {/* moved, not resized: the compositor keeps a transform going while the scene holds the main thread */}
          <div
            className={cn(
              "h-full rounded-full bg-primary transition-transform motion-reduce:transition-none",
              drawing ? "duration-[12s] ease-out" : "duration-300 ease-out",
            )}
            style={{ transform: `translateX(-${100 - 100 * (drawing ? 0.99 : share)}%)` }}
          />
        </div>
        {error && <p className="mt-4 line-clamp-2 text-left text-[11px] text-destructive" title={error}>Scene error: {error}</p>}
      </div>
    </div>
  )
}
