// Pure markdown helpers: frontmatter splitting, top-level block splitting,
// and the photo-group syntax used by the travel posts.
import { marked } from 'marked'

export interface SplitDoc {
  frontmatter: string // including the `---` fences and the newline after them, verbatim
  body: string
}

const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/

export function splitFrontmatter(src: string): SplitDoc {
  const m = FRONTMATTER_RE.exec(src)
  if (!m) return { frontmatter: '', body: src }
  return { frontmatter: m[0], body: src.slice(m[0].length) }
}

export interface SourceBlock {
  raw: string // block source without surrounding blank lines
  leading: string // whitespace between the previous block (or body start) and this block
}

export interface SplitBody {
  blocks: SourceBlock[]
  trailing: string // whitespace after the last block
}

// Split a markdown body into top-level blocks, keeping every byte so that
// `joinBody(splitBody(x)) === x`.
export function splitBody(body: string): SplitBody {
  const tokens = marked.lexer(body)
  const blocks: SourceBlock[] = []
  let pos = 0
  let pendingWs = ''

  for (const token of tokens) {
    if (token.type === 'space') continue
    // Locate the token in the source rather than trusting raw lengths, since
    // marked may normalise some whitespace in `raw`.
    const content = token.raw.replace(/\s+$/, '')
    if (!content) continue
    const idx = body.indexOf(content, pos)
    if (idx < 0) throw new Error(`could not locate block in source: ${content.slice(0, 40)}`)
    const between = body.slice(pos, idx)
    if (between.trim() !== '') {
      // Something marked swallowed (e.g. link reference definitions): keep it as its own block.
      const lead = between.match(/^\s*/)![0]
      const inner = between.slice(lead.length).replace(/\s+$/, '')
      blocks.push({ raw: inner, leading: pendingWs + lead })
      pendingWs = between.slice(lead.length + inner.length)
    } else {
      pendingWs += between
    }
    blocks.push({ raw: content, leading: pendingWs })
    pendingWs = ''
    pos = idx + content.length
  }

  const rest = body.slice(pos)
  if (rest.trim() !== '') {
    const lead = rest.match(/^\s*/)![0]
    const inner = rest.slice(lead.length).replace(/\s+$/, '')
    blocks.push({ raw: inner, leading: pendingWs + lead })
    return { blocks, trailing: rest.slice(lead.length + inner.length) }
  }
  return { blocks, trailing: pendingWs + rest }
}

export function joinBody(split: SplitBody): string {
  return split.blocks.map(b => b.leading + b.raw).join('') + split.trailing
}

// ---------- photo groups ----------
//
// A photo group is one paragraph made only of images, one per line, where
// each image may be followed by an `_italic caption_` (which may wrap):
//
//   ![Imgur](https://i.imgur.com/inF0Gls.jpg) _India_
//   ![Imgur](https://i.imgur.com/14KU2L3.jpg)
//   ![Imgur](https://i.imgur.com/2QYaU5z.jpg) _at the entrance to the Global
//   Village_
//
// The caption may also start on the line after its image.

export interface Photo {
  url: string
  alt: string
  caption: string // caption markdown, wrapped lines joined with spaces; '' for none
  captionDelim: '_' | '*'
  // New images take their alt text from the caption; parsed ones keep theirs.
  autoAlt?: boolean
}

export interface PhotoGroupData {
  photos: Photo[]
}

const IMG_RE = /^!\[([^\]\n]*)\]\(([^)\s]+)\)/
// An emphasis span: the closing delimiter must be followed by whitespace or the
// end, so intra-word delimiters (snake_case) stay part of the caption.
const CAPTION_RE: Record<'_' | '*', RegExp> = {
  _: /^_(?!_)((?:[^_]|_(?!\s|$))+?)_(?=\s|$)/,
  '*': /^\*(?!\*)((?:[^*]|\*(?!\s|$))+?)\*(?=\s|$)/,
}

// Parse a paragraph consisting only of (optionally captioned) images.
// Returns null if the text is anything else.
export function parsePhotoGroup(text: string): PhotoGroupData | null {
  let rest = text.trim()
  const photos: Photo[] = []
  while (rest !== '') {
    const m = IMG_RE.exec(rest)
    if (!m) return null
    const photo: Photo = { alt: m[1], url: m[2], caption: '', captionDelim: '_' }
    rest = rest.slice(m[0].length)
    // The caption follows on the same line or, as in the tech posts, the next one.
    const gap = /^[ \t]*(?:\n[ \t]*)?/.exec(rest)![0]
    for (const delim of ['_', '*'] as const) {
      const c = CAPTION_RE[delim].exec(rest.slice(gap.length))
      if (c && !c[1].includes('![') && c[1].trim() === c[1]) {
        rest = rest.slice(gap.length)
        photo.caption = c[1].replace(/\s*\n\s*/g, ' ')
        photo.captionDelim = delim
        rest = rest.slice(c[0].length)
        break
      }
    }
    photos.push(photo)
    // Photos are separated by whitespace (normally a single newline).
    const sep = /^\s*/.exec(rest)![0]
    if (sep === '' && rest !== '') return null
    rest = rest.slice(sep.length)
  }
  return photos.length ? { photos } : null
}

export function serializePhoto(p: Photo): string {
  const caption = p.caption.replace(/\s+/g, ' ').trim()
  const alt = p.autoAlt ? caption.replace(/[_*`]/g, '') || 'image' : p.alt
  const img = `![${alt.replace(/[\[\]\n]/g, '')}](${p.url})`
  return caption ? `${img} ${p.captionDelim}${caption}${p.captionDelim}` : img
}

export function serializePhotoGroup(g: PhotoGroupData): string {
  return g.photos.map(serializePhoto).join('\n')
}

// Tokenizer helper: if `src` starts with a photo-group paragraph, return its raw
// text (including a single trailing newline, like marked's paragraph tokens).
export function matchPhotoGroupParagraph(src: string): { raw: string; data: PhotoGroupData } | null {
  if (!src.startsWith('![')) return null
  const end = src.search(/\n[ \t]*(?:\n|$)/)
  const para = end < 0 ? src : src.slice(0, end)
  const data = parsePhotoGroup(para)
  if (!data) return null
  const raw = src[para.length] === '\n' ? para + '\n' : para
  return { raw, data }
}
