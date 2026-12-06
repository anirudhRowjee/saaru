// Keeps the editor and the preview scrolled to the same place.
//
// Blocks in the two panes are paired up (headings and paragraphs by their
// text, images by URL, code by its first line), and scroll positions are
// interpolated between neighbouring pairs, so panes whose images or code
// render at different heights stay aligned. Works in both directions.
import type { Editor } from '@tiptap/core'
import type { PhotoAttr } from './photoGroup'

interface Pair {
  editor: HTMLElement
  preview: HTMLElement
}

// Where the reading line sits: just below the sticky top bar and toolbar.
const EDITOR_LINE = 120
const PREVIEW_LINE = 40
// Skip the preview's site header and nav when looking for matches.
const PREVIEW_BLOCKS = 'p, h1, h2, h3, h4, h5, h6, li, pre, blockquote, img, dt, dd, table'

const INPUT_EVENTS = ['wheel', 'touchmove', 'keydown', 'mousedown', 'mouseup'] as const
const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '])
// Momentum scrolling keeps going briefly after the last wheel event.
const INPUT_WINDOW_MS = 1000

// Whitespace is dropped entirely: a hard line break is a space in the preview
// but nothing in the editor's text, and list items join without separators.
const fingerprint = (s: string) => s.replace(/\s+/g, '').toLowerCase().slice(0, 40)

function editorKeys(editor: Editor): { el: HTMLElement; key: string }[] {
  const out: { el: HTMLElement; key: string }[] = []
  editor.state.doc.forEach((node, offset) => {
    const el = editor.view.nodeDOM(offset) as HTMLElement | null
    if (!el) return
    if (node.type.name === 'photoGroup') {
      const url = (node.attrs.photos as PhotoAttr[])[0]?.url
      if (url && !url.startsWith('blob:')) out.push({ el, key: `img:${url}` })
    } else if (node.type.name === 'codeBlock') {
      const first = node.textContent.split('\n').find(l => l.trim())
      if (first) out.push({ el, key: `code:${fingerprint(first)}` })
    } else if (node.type.name !== 'rawBlock') {
      const text = fingerprint(node.textContent)
      if (text.length >= 4) out.push({ el, key: `text:${text}` })
    }
  })
  return out
}

function previewKey(el: Element): string | null {
  if (el.tagName === 'IMG') {
    const src = el.getAttribute('src')
    return src ? `img:${src}` : null
  }
  if (el.tagName === 'PRE') {
    const first = (el.textContent ?? '').split('\n').find(l => l.trim())
    return first ? `code:${fingerprint(first)}` : null
  }
  const text = fingerprint(el.textContent ?? '')
  return text.length >= 4 ? `text:${text}` : null
}

// Editor text is a prefix-match: a preview <li> or <blockquote> may carry more
// text than the block it came from, and fingerprints are truncated.
const matches = (editorKey: string, previewKey: string) =>
  editorKey === previewKey ||
  (editorKey.startsWith('text:') && previewKey.startsWith('text:') && (previewKey.startsWith(editorKey) || editorKey.startsWith(previewKey)))

function pairUp(editor: Editor, doc: Document): Pair[] {
  const candidates = [...doc.body.querySelectorAll<HTMLElement>(PREVIEW_BLOCKS)]
    .map(el => ({ el, key: previewKey(el) }))
    .filter((c): c is { el: HTMLElement; key: string } => c.key !== null)
  const pairs: Pair[] = []
  let from = 0
  for (const { el, key } of editorKeys(editor)) {
    // Search ahead in document order only, so pairs stay monotonic; a bounded
    // window keeps a repeated phrase from pulling the sync far off.
    const end = Math.min(candidates.length, from + 60)
    for (let i = from; i < end; i++) {
      if (matches(key, candidates[i].key)) {
        pairs.push({ editor: el, preview: candidates[i].el })
        from = i + 1
        break
      }
    }
  }
  return pairs
}

export class ScrollSync {
  private pairs: Pair[] = []
  private enabled = true
  // Only scrolling you do counts. The browser also scrolls panes by itself
  // (scroll anchoring as images load above you, our own corrections), and
  // following those makes the panes chase each other.
  private lastInput = { editor: -Infinity, preview: -Infinity }
  private previewWin: Window | null = null
  private previewDoc: Document | null = null
  // The pane you scrolled last leads; the other follows it.
  private leader: 'editor' | 'preview' = 'editor'
  private repairTimer = 0
  private watchTimer = 0
  private raf = 0

  constructor(
    private editor: Editor,
    private iframe: HTMLIFrameElement,
  ) {
    window.addEventListener('scroll', this.onEditorScroll, { passive: true })
    for (const type of INPUT_EVENTS) window.addEventListener(type, this.onEditorInput, { passive: true, capture: true })
    editor.on('update', this.scheduleRepair)
    // Images loading in either pane shift the layout; re-align to the leader.
    editor.view.dom.addEventListener('load', this.onLayoutShift, true)
    // The iframe's load event waits for every image (129 of them on a photo
    // post), so watch for each new preview document (first load, and every
    // live reload) and attach as soon as it's parsed.
    this.watchTimer = window.setInterval(this.watchPreview, 150)
    this.watchPreview()
  }

  setEnabled(on: boolean) {
    this.enabled = on
    if (on) this.syncFrom('editor')
  }

  destroy() {
    window.removeEventListener('scroll', this.onEditorScroll)
    for (const type of INPUT_EVENTS) window.removeEventListener(type, this.onEditorInput, { capture: true })
    this.detachPreview()
    this.previewDoc?.removeEventListener('load', this.onLayoutShift, true)
    this.editor.off('update', this.scheduleRepair)
    this.editor.view.dom.removeEventListener('load', this.onLayoutShift, true)
    clearTimeout(this.repairTimer)
    clearInterval(this.watchTimer)
    cancelAnimationFrame(this.raf)
  }

  private watchPreview = () => {
    let doc: Document | null = null
    try {
      doc = this.iframe.contentDocument // null unless same-origin
    } catch {
      return
    }
    if (!doc || doc === this.previewDoc || doc.readyState === 'loading' || doc.URL === 'about:blank') return
    this.detachPreview()
    this.previewDoc = doc
    this.previewWin = this.iframe.contentWindow
    this.previewWin?.addEventListener('scroll', this.onPreviewScroll, { passive: true })
    for (const type of INPUT_EVENTS) this.previewWin?.addEventListener(type, this.onPreviewInput, { passive: true, capture: true })
    doc.addEventListener('load', this.onLayoutShift, true)
    this.repair()
    // A fresh preview (e.g. live reload after saving) follows the editor.
    this.leader = 'editor'
    this.syncFrom('editor')
  }

  private detachPreview() {
    this.previewWin?.removeEventListener('scroll', this.onPreviewScroll)
    for (const type of INPUT_EVENTS) this.previewWin?.removeEventListener(type, this.onPreviewInput, { capture: true })
    this.previewDoc?.removeEventListener('load', this.onLayoutShift, true)
  }

  private onEditorInput = (e: Event) => this.noteInput('editor', e)
  private onPreviewInput = (e: Event) => this.noteInput('preview', e)

  private noteInput(side: 'editor' | 'preview', e: Event) {
    // Typing in the editor moves the caret, not the reader: only scrolling keys count.
    if (e.type === 'keydown' && !SCROLL_KEYS.has((e as KeyboardEvent).key)) return
    // A press can start a scrollbar drag that lasts until mouseup.
    this.lastInput[side] = e.type === 'mousedown' ? Infinity : performance.now()
    if (e.type === 'mouseup') this.lastInput[side] = performance.now()
  }

  private onLayoutShift = () => {
    if (!this.enabled) return
    cancelAnimationFrame(this.raf)
    this.raf = requestAnimationFrame(() => this.syncFrom(this.leader))
  }

  private scheduleRepair = () => {
    clearTimeout(this.repairTimer)
    this.repairTimer = window.setTimeout(() => this.repair(), 300)
  }

  private repair() {
    const doc = this.previewWin?.document
    this.pairs = doc?.body ? pairUp(this.editor, doc) : []
  }

  private onEditorScroll = () => this.schedule('editor')
  private onPreviewScroll = () => this.schedule('preview')

  private schedule(source: 'editor' | 'preview') {
    if (!this.enabled || performance.now() - this.lastInput[source] > INPUT_WINDOW_MS) return
    this.leader = source
    cancelAnimationFrame(this.raf)
    this.raf = requestAnimationFrame(() => this.syncFrom(source))
  }

  private syncFrom(source: 'editor' | 'preview') {
    const win = this.previewWin
    // Hidden preview (no boxes); offsetParent can't tell, as it's null when the preview is position: fixed.
    if (!this.enabled || !win || !this.iframe.getClientRects().length) return
    // Mid live-reload the window briefly holds a new, empty document; the
    // watcher re-attaches once it's parsed.
    if (win.document !== this.previewDoc || !win.document.documentElement) return
    // Anchor positions in each pane's document coordinates, measured now so
    // lazily-loaded images are accounted for.
    const edTop = (el: HTMLElement) => el.getBoundingClientRect().top + window.scrollY
    const pvTop = (el: HTMLElement) => el.getBoundingClientRect().top + win.scrollY
    const edMax = document.documentElement.scrollHeight
    const pvMax = win.document.documentElement.scrollHeight
    const points: [number, number][] = [[0, 0]]
    for (const p of this.pairs) {
      if (!p.editor.isConnected || !p.preview.isConnected) continue
      const pt: [number, number] = [edTop(p.editor), pvTop(p.preview)]
      const last = points[points.length - 1]
      if (pt[0] > last[0] && pt[1] > last[1]) points.push(pt)
    }
    points.push([edMax, pvMax])

    const [from, to] = source === 'editor' ? [0, 1] : [1, 0]
    const line = source === 'editor' ? window.scrollY + EDITOR_LINE : win.scrollY + PREVIEW_LINE
    let i = 0
    while (i < points.length - 2 && points[i + 1][from] <= line) i++
    const [a, b] = [points[i], points[i + 1]]
    const t = b[from] === a[from] ? 0 : Math.min(1, Math.max(0, (line - a[from]) / (b[from] - a[from])))
    const target = a[to] + t * (b[to] - a[to])

    if (source === 'editor') win.scrollTo({ top: Math.max(0, target - PREVIEW_LINE) })
    else window.scrollTo({ top: Math.max(0, target - EDITOR_LINE) })
  }
}
