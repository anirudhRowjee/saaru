// Upload queue: images are uploaded to the editor server (which processes
// them and pushes them to R2) at most MAX_CONCURRENT at a time. Image nodes
// reference an upload by id until it finishes and its URL is known.

export type UploadStatus = 'queued' | 'uploading' | 'processing' | 'done' | 'error'

export interface Upload {
  id: string
  file: File
  post: string // the post's path under src/, which decides the R2 key
  status: UploadStatus
  preview: string | null // object URL, null when the browser can't display the format (HEIC)
  progress: number // 0..1 of the bytes sent
  url?: string
  error?: string
}

const MAX_CONCURRENT = 3

const uploads = new Map<string, Upload>()
const listeners = new Set<(u: Upload) => void>()
let active = 0

export function isHeic(file: File): boolean {
  return /image\/hei[cf]/i.test(file.type) || /\.hei[cf]$/i.test(file.name)
}

export function isSupportedImage(file: File): boolean {
  return (
    isHeic(file) || /^image\/(jpeg|png|webp|gif|svg\+xml)$/i.test(file.type) || /\.(jpe?g|png|webp|gif|svg)$/i.test(file.name)
  )
}

export function getUpload(id: string): Upload | undefined {
  return uploads.get(id)
}

export function onUploadChange(fn: (u: Upload) => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

function emit(u: Upload) {
  for (const fn of listeners) fn(u)
}

export function enqueueUpload(file: File, post: string): Upload {
  const id = `up-${crypto.randomUUID()}`
  const preview = isHeic(file) && !canShowHeic() ? null : URL.createObjectURL(file)
  const u: Upload = { id, file, post, status: 'queued', preview, progress: 0 }
  uploads.set(id, u)
  pump()
  return u
}

export function retryUpload(id: string) {
  const u = uploads.get(id)
  if (!u || u.status !== 'error') return
  u.status = 'queued'
  u.progress = 0
  u.error = undefined
  emit(u)
  pump()
}

// Counts only uploads still referenced by the document.
export function unfinished(ids: Iterable<string>): { pending: number; failed: number } {
  let pending = 0
  let failed = 0
  for (const id of ids) {
    const u = uploads.get(id)
    if (!u || u.status === 'done') continue
    if (u.status === 'error') failed++
    else pending++
  }
  return { pending, failed }
}

function pump() {
  while (active < MAX_CONCURRENT) {
    const next = [...uploads.values()].find(u => u.status === 'queued')
    if (!next) return
    active++
    next.status = 'uploading'
    emit(next)
    send(next).finally(() => {
      active--
      pump()
    })
  }
}

// XMLHttpRequest rather than fetch: it reports upload progress.
function send(u: Upload): Promise<void> {
  const form = new FormData()
  form.append('file', u.file, u.file.name)
  return new Promise(resolve => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', `/api/upload?post=${encodeURIComponent(u.post)}`)
    xhr.responseType = 'json'
    let lastEmit = 0
    xhr.upload.onprogress = e => {
      if (!e.lengthComputable) return
      u.progress = e.loaded / e.total
      // At most ~10 updates a second.
      if (performance.now() - lastEmit > 100) {
        lastEmit = performance.now()
        emit(u)
      }
    }
    // All bytes sent: the server now converts the image and pushes it to R2.
    xhr.upload.onload = () => {
      u.progress = 1
      u.status = 'processing'
      emit(u)
    }
    const fail = (message: string) => {
      u.status = 'error'
      u.error = message
      emit(u)
      resolve()
    }
    xhr.onload = () => {
      const body = xhr.response ?? {}
      if (xhr.status < 200 || xhr.status >= 300) return fail(body.error || `upload failed (${xhr.status})`)
      u.url = body.url
      u.status = 'done'
      emit(u)
      resolve()
    }
    xhr.onerror = () => fail('network error. Is saaru still running?')
    xhr.send(form)
  })
}

let heicSupport: boolean | undefined
function canShowHeic(): boolean {
  // Only Safari renders HEIC in <img>.
  if (heicSupport === undefined) {
    heicSupport = /^((?!chrome|android|crios|fxios).)*safari/i.test(navigator.userAgent)
  }
  return heicSupport
}
