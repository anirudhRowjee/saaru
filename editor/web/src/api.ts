import type { BlockCheck } from './fidelity'

export interface PostSummary {
  path: string // relative to the site's src/ directory
  title: string | null
  date: string | null
  tags: string[]
  collections: string[]
}

export interface PostSource {
  path: string
  source: string
  preview_url: string
}

export interface EditorConfig {
  preview_base: string
  r2_ready: boolean
  r2_error: string | null
  new_post_dir: string
  key_prefix: string
  default_template: string | null
}

export interface UnusedImage {
  key: string
  url: string
  size: number
  last_modified: string | null
}

export interface NewPost {
  title: string
  slug: string
  description: string
  dir: string
  tags: string[]
  collections: string[]
}

async function json<T>(res: Response): Promise<T> {
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(body.error || `request failed (${res.status})`)
  return body as T
}

export const api = {
  checkBlocks: (check: BlockCheck) =>
    fetch('/api/check-blocks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(check),
    }).then(r => json<boolean[]>(r)),
  config: () => fetch('/api/config').then(r => json<EditorConfig>(r)),
  posts: () => fetch('/api/posts').then(r => json<PostSummary[]>(r)),
  post: (path: string) => fetch(`/api/post?path=${encodeURIComponent(path)}`).then(r => json<PostSource>(r)),
  save: (path: string, source: string) =>
    fetch(`/api/post?path=${encodeURIComponent(path)}`, {
      method: 'PUT',
      headers: { 'content-type': 'text/markdown; charset=utf-8' },
      body: source,
    }).then(r => json<{ ok: true }>(r)),
  newPost: (post: NewPost) =>
    fetch('/api/post/new', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(post),
    }).then(r => json<{ path: string }>(r)),
  dirs: () => fetch('/api/dirs').then(r => json<string[]>(r)),
  templates: () => fetch('/api/templates').then(r => json<string[]>(r)),
  codeLanguages: () => fetch('/api/code-languages').then(r => json<string[]>(r)),
  unused: () => fetch('/api/unused').then(r => json<{ images: UnusedImage[] }>(r)),
  deleteUnused: (keys: string[]) =>
    fetch('/api/unused/delete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ keys }),
    }).then(r => json<{ deleted: number }>(r)),
}
