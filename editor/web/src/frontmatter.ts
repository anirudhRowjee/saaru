// Reading and editing frontmatter fields without reformatting the rest.
//
// Re-serializing with a YAML library rewrites untouched keys (it reformats 17
// of the site's 93 posts), so edits are surgical: only the lines of the field
// you changed are replaced, keeping its style (quotes, inline or one-per-line
// lists, indentation). Everything else stays byte for byte.
import YAML, { isMap, isScalar, isSeq, Scalar, YAMLSeq } from 'yaml'
import type { Pair } from 'yaml'

export interface Fields {
  title: string
  date: string
  description: string
  tags: string[]
  collections: string[]
  template: string
  wip: boolean
}

const FENCE_RE = /^(---[ \t]*\r?\n)([\s\S]*?\r?\n)?(---[ \t]*(?:\r?\n|$))$/

function split(frontmatter: string): { open: string; body: string; close: string } | null {
  const m = FENCE_RE.exec(frontmatter)
  return m ? { open: m[1], body: m[2] ?? '', close: m[3] } : null
}

function parse(body: string) {
  const doc = YAML.parseDocument(body)
  if (doc.errors.length) return null
  if (doc.contents !== null && !isMap(doc.contents)) return null
  return doc
}

const str = (v: unknown) => (v === null || v === undefined ? '' : String(v))
const list = (v: unknown) => (Array.isArray(v) ? v.map(str).filter(Boolean) : typeof v === 'string' && v ? [v] : [])

// null when the frontmatter isn't a plain YAML map the form can edit.
export function readFields(frontmatter: string): Fields | null {
  const parts = split(frontmatter)
  const doc = parts && parse(parts.body)
  if (!doc) return null
  const js = (doc.toJS() ?? {}) as Record<string, unknown>
  return {
    title: str(js.title),
    date: str(js.date),
    description: str(js.description),
    tags: list(js.tags),
    collections: list(js.collections),
    template: str(js.template),
    wip: js.wip === true,
  }
}

// Top-level keys that are present, whatever their value.
export function presentKeys(frontmatter: string): Set<string> {
  const parts = split(frontmatter)
  const doc = parts && parse(parts.body)
  const map = doc?.contents as YAML.YAMLMap | null | undefined
  return new Set((map?.items ?? []).flatMap(p => (isScalar(p.key) ? [String(p.key.value)] : [])))
}

type Value = string | boolean | string[] | null

// Set one key (null removes it), rewriting only that key's lines.
export function setField(frontmatter: string, key: string, value: Value): string {
  const parts = split(frontmatter)
  const doc = parts && parse(parts.body)
  if (!parts || !doc) return frontmatter
  const body = parts.body
  const map = doc.contents as YAML.YAMLMap | null
  const pair = map?.items.find(p => isScalar(p.key) && p.key.value === key) as Pair<Scalar, unknown> | undefined
  const remove = value === null || (Array.isArray(value) && value.length === 0)

  if (!pair) {
    if (remove) return frontmatter
    const sep = body === '' || body.endsWith('\n') ? '' : '\n'
    return parts.open + body + sep + render(key, value!, undefined) + '\n' + parts.close
  }

  // From the start of the key's line to the end of its value.
  const keyStart = pair.key.range![0]
  const lineStart = body.lastIndexOf('\n', keyStart - 1) + 1
  const valueNode = pair.value as Scalar | YAMLSeq | null
  let end = valueNode?.range ? valueNode.range[1] : pair.key.range![1]
  // Block lists end after their last newline; stop at the last character.
  while (end > keyStart && /\s/.test(body[end - 1])) end--
  let next: string
  if (remove) {
    // Drop the whole line(s), including the newline after them.
    const lineEnd = body.indexOf('\n', end)
    next = body.slice(0, lineStart) + (lineEnd < 0 ? '' : body.slice(lineEnd + 1))
  } else {
    next = body.slice(0, lineStart) + render(key, value!, { node: valueNode, body }) + body.slice(end)
  }
  return parts.open + next + parts.close
}

function render(key: string, value: Exclude<Value, null>, original: { node: Scalar | YAMLSeq | null; body: string } | undefined): string {
  const node = original?.node
  if (Array.isArray(value)) {
    const firstItem = isSeq(node) ? (node.items[0] as Scalar | undefined) : undefined
    const q = (v: string) => scalar(v, isScalar(firstItem) ? firstItem.type : undefined)
    if (isSeq(node) && node.flow) return `${key}: [${value.map(q).join(', ')}]`
    // Match the original list's indentation, else two spaces like the rest of the site.
    let indent = '  '
    if (isSeq(node) && node.range && original) {
      const dash = node.range[0]
      indent = original.body.slice(original.body.lastIndexOf('\n', dash - 1) + 1, dash)
      if (/\S/.test(indent)) indent = '  '
    }
    return `${key}:\n` + value.map(v => `${indent}- ${q(v)}`).join('\n')
  }
  if (typeof value === 'boolean') return `${key}: ${value}`
  return `${key}: ${scalar(value, isScalar(node) ? node.type : undefined)}`
}

// Keep the original quoting style; otherwise plain where YAML allows it.
function scalar(value: string, style: Scalar.Type | undefined): string {
  if (style === 'QUOTE_DOUBLE') return JSON.stringify(value)
  if (style === 'QUOTE_SINGLE') return `'${value.replace(/'/g, "''")}'`
  const plain = YAML.stringify(value, { lineWidth: 0 }).trimEnd()
  // Multi-line output means YAML wanted a block scalar; one line is nicer here.
  return plain.includes('\n') ? JSON.stringify(value) : plain
}
