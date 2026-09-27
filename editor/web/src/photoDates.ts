// When photos were taken, read from their EXIF in the browser before upload
// (the server strips EXIF), so a camera-roll drop can be put in order and,
// if it spans several days, split into one group per day.
import exifr from 'exifr/dist/lite.esm.mjs'

// Milliseconds, as the camera's local wall-clock time; null if unknown.
// Only the EXIF blocks that hold the dates. (The lite build doesn't support
// exifr's `pick` option.)
const EXIF_ONLY = { exif: true, gps: false, interop: false, ifd1: false, xmp: false, iptc: false, icc: false, jfif: false, ihdr: false }

export async function captureTime(file: File): Promise<number | null> {
  try {
    const tags = await exifr.parse(file, EXIF_ONLY)
    const date: unknown = tags?.DateTimeOriginal ?? tags?.CreateDate
    return date instanceof Date && !isNaN(date.getTime()) ? date.getTime() : null
  } catch (e) {
    // PNGs, GIFs, SVGs and screenshots have no EXIF to read; anything else is worth knowing about.
    if (!/unknown file format|no (?:exif|tiff)/i.test(String(e))) console.warn(`Couldn't read the date from ${file.name}:`, e)
    return null
  }
}

// Oldest first; photos without a date keep their order, after the dated ones.
export function byCaptureTime<T extends { taken: number | null; index: number }>(a: T, b: T): number {
  if (a.taken !== null && b.taken !== null) return a.taken - b.taken || a.index - b.index
  if (a.taken !== null) return -1
  if (b.taken !== null) return 1
  return a.index - b.index
}

export const dayKey = (ms: number) => {
  const d = new Date(ms)
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
}

export const dayTitle = (ms: number) =>
  new Date(ms).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
