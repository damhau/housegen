/** What the scene page posts while it loads: the files three's loaders fetch, then the first frame. */
export type SceneLoading = { phase: string; loaded?: number; total?: number }

/** The share of the bar the files get; the rest is the first picture (shaders, textures). */
export const FILES_SHARE = 0.9

/** A furnished house's files (240 to 340), for a scene this browser has never loaded. */
const TYPICAL_FILES = 300

const storageKey = (sceneUrl: string) => `housegen:files:${sceneUrl.replace(/\?.*$/, "").replace(/versions\/\d+\//, "")}`

/** How many files this project's scene had on the last visit, or a typical number. */
export function expectedFiles(sceneUrl: string): number {
  try {
    const seen = Number(localStorage.getItem(storageKey(sceneUrl)))
    return Number.isFinite(seen) && seen > 0 ? seen : TYPICAL_FILES
  } catch {
    return TYPICAL_FILES
  }
}

export function rememberFiles(sceneUrl: string, total: number) {
  try {
    if (total > 0) localStorage.setItem(storageKey(sceneUrl), String(total))
  } catch {
    // private window without storage: the typical number serves
  }
}

/**
 * Where the bar is, from 0 to 1. three's own total grows while files are being found, so the
 * files count against the larger of it and `expected`. The caller keeps the bar from going back.
 */
export function loadShare(loading: SceneLoading | null, expected: number): number {
  if (!loading) return 0
  if (loading.phase === "drawing") return FILES_SHARE
  const files = Math.max(expected, loading.total ?? 0)
  return FILES_SHARE * Math.min(1, (loading.loaded ?? 0) / files)
}
