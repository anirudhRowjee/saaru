// Loading a post into the editor and saving it back so that only the blocks
// you actually edited change in the file.
//
// On load every top-level block is parsed on its own and tagged with a blockId.
// We remember its original source and what the editor serializes it to. On
// save, a block whose serialization hasn't changed is written back as its
// original source (keeping hand-wrapped lines, `\` breaks, etc.), and only the
// edited blocks are re-serialized.
import type { Editor, JSONContent } from '@tiptap/core'
import { splitBody, splitFrontmatter } from './markdownDoc'

interface BlockMeta {
  raw: string
  leading: string
  prevId: string | null
  serialized: string
}

export interface LoadedPost {
  frontmatter: string
  firstLeading: string
  trailing: string
  blocks: Map<string, BlockMeta>
}

let nextId = 0
const newId = () => `b${++nextId}`

function parseBlock(editor: Editor, raw: string): JSONContent {
  const parsed = editor.markdown!.parse(raw).content ?? []
  // A block that doesn't map onto exactly one node is kept as raw source.
  return parsed.length === 1 ? reflow(parsed[0]) : { type: 'rawBlock', attrs: { source: raw } }
}

export interface BlockCheck {
  frontmatter: string
  trailing: string
  blocks: { raw: string; leading: string; serialized: string }[]
}

// What the editor would write for each block if it were edited, for the server
// to check against saaru's renderer (see /api/check-blocks).
export function blocksToCheck(editor: Editor, src: string): BlockCheck {
  const { frontmatter, body } = splitFrontmatter(src)
  const split = splitBody(body)
  return {
    frontmatter,
    trailing: split.trailing,
    blocks: split.blocks.map(b => ({
      raw: b.raw,
      leading: b.leading,
      serialized: serializeNode(editor, parseBlock(editor, b.raw)),
    })),
  }
}

// `rawBlocks` lists blocks (by index) to edit as raw source because the editor
// can't rewrite them without changing how saaru renders them.
export function loadMarkdown(editor: Editor, src: string, rawBlocks: ReadonlySet<number> = new Set()): LoadedPost {
  const { frontmatter, body } = splitFrontmatter(src)
  const split = splitBody(body)
  const blocks = new Map<string, BlockMeta>()
  const content: JSONContent[] = []
  let prevId: string | null = null

  split.blocks.forEach((block, i) => {
    const node = rawBlocks.has(i) ? { type: 'rawBlock', attrs: { source: block.raw } } : parseBlock(editor, block.raw)
    const id = newId()
    node.attrs = { ...node.attrs, blockId: id }
    content.push(node)
    blocks.set(id, { raw: block.raw, leading: block.leading, prevId, serialized: '' })
    prevId = id
  })

  editor.commands.setContent({ type: 'doc', content: content.length ? content : [{ type: 'paragraph' }] }, {
    emitUpdate: false,
  })

  // Record serializations from the document as the editor holds it, after
  // schema normalisation, so an untouched block always compares equal.
  editor.state.doc.forEach(node => {
    const meta = blocks.get(node.attrs.blockId)
    if (meta) meta.serialized = serializeNode(editor, node.toJSON())
  })

  return {
    frontmatter,
    firstLeading: split.blocks[0]?.leading ?? '\n',
    trailing: split.blocks.length ? split.trailing : '\n',
    blocks,
  }
}

// Soft line breaks (hand- or prettier-wrapped source) render as spaces on the
// site, so show them that way. Untouched blocks are still written back from
// their original source; an edited paragraph is saved unwrapped.
function reflow(node: JSONContent): JSONContent {
  if (node.type === 'codeBlock' || node.type === 'rawBlock') return node
  if (node.type === 'text' && node.text) return { ...node, text: node.text.replace(/[ \t]*\n[ \t]*/g, ' ') }
  if (node.content) return { ...node, content: node.content.map(reflow) }
  return node
}

export function serializeNode(editor: Editor, node: JSONContent): string {
  return editor.markdown!.serialize({ type: 'doc', content: [node] }).replace(/\s+$/, '')
}

export function saveMarkdown(editor: Editor, post: LoadedPost, frontmatter = post.frontmatter): string {
  return render(editor, post, frontmatter).markdown
}

// Serialize, then make what was written the new baseline, so the next save
// diffs against the file on disk. Block ids are updated in place (outside the
// undo history) so the document, selection and scroll position are untouched.
export function saveAndRebaseline(
  editor: Editor,
  post: LoadedPost,
  frontmatter = post.frontmatter,
): { markdown: string; post: LoadedPost } {
  const { markdown, emitted } = render(editor, post, frontmatter)
  const blocks = new Map<string, BlockMeta>()
  const tr = editor.state.tr
  let prevId: string | null = null
  for (const e of emitted) {
    const id = newId()
    tr.setNodeAttribute(e.pos, 'blockId', id)
    blocks.set(id, { raw: e.text, leading: e.leading, prevId, serialized: e.serialized })
    prevId = id
  }
  tr.setMeta('addToHistory', false)
  editor.view.dispatch(tr)
  const { body } = splitFrontmatter(markdown)
  return {
    markdown,
    post: {
      frontmatter,
      firstLeading: emitted[0]?.leading ?? post.firstLeading,
      trailing: emitted.length ? post.trailing || '\n' : '\n',
      blocks: body.trim() ? blocks : new Map(),
    },
  }
}

interface Emitted {
  pos: number
  text: string
  leading: string
  serialized: string
}

function render(editor: Editor, post: LoadedPost, frontmatter: string): { markdown: string; emitted: Emitted[] } {
  const emitted: Emitted[] = []
  const used = new Set<string>()
  let prevEmitted: string | null = null

  editor.state.doc.forEach((node, pos) => {
    const id: string | null = node.attrs.blockId ?? null
    const meta = id && !used.has(id) ? post.blocks.get(id) : undefined
    if (id) used.add(id)
    const serialized = serializeNode(editor, node.toJSON())
    const unchanged = meta !== undefined && serialized === meta.serialized
    const text = unchanged ? meta.raw : serialized
    if (!text.trim()) return

    let leading: string
    if (emitted.length === 0) leading = post.firstLeading
    else if (unchanged && meta.prevId === prevEmitted) leading = meta.leading
    else leading = '\n\n'

    emitted.push({ pos, text, leading, serialized })
    prevEmitted = unchanged ? id : '#edited'
  })

  const body = emitted.map(e => e.leading + e.text).join('')
  const trailing = post.trailing || '\n'
  return { markdown: frontmatter + body + (emitted.length ? trailing : ''), emitted }
}
