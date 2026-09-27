// The photoGroup node: a paragraph of (optionally captioned) images, edited as
// a stack of images with a caption field under each one.
import { Node } from '@tiptap/core'
import type { Editor } from '@tiptap/core'
import type { Node as PMNode } from '@tiptap/pm/model'
import { matchPhotoGroupParagraph, serializePhotoGroup, type Photo } from './markdownDoc'
import Sortable from 'sortablejs'
import { getUpload, onUploadChange, retryUpload } from './upload'

// Site-relative image paths (/static/...) are served by saaru, not the editor.
let assetBase = ''
export function setAssetBase(base: string) {
  assetBase = base.replace(/\/$/, '')
}
const resolveUrl = (url: string) => (url.startsWith('/') && !url.startsWith('//') ? assetBase + url : url)

export interface PhotoAttr extends Photo {
  uploadId?: string | null
  takenAt?: number | null // capture time from EXIF (editor-only, not written to markdown)
}

export const PhotoGroup = Node.create({
  name: 'photoGroup',
  group: 'block',
  atom: true,
  draggable: true,
  selectable: true,

  addAttributes() {
    return {
      photos: {
        default: [] as PhotoAttr[],
        parseHTML: el => JSON.parse(el.getAttribute('data-photos') || '[]'),
        renderHTML: attrs => ({ 'data-photos': JSON.stringify(attrs.photos) }),
      },
    }
  },

  parseHTML() {
    return [{ tag: 'div[data-photo-group]' }]
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', { 'data-photo-group': '', ...HTMLAttributes }]
  },

  markdownTokenName: 'photoGroup',
  markdownTokenizer: {
    name: 'photoGroup',
    level: 'block',
    // Photo groups always start a new paragraph, so they never need to
    // interrupt one.
    start: () => -1,
    tokenize(src) {
      const m = matchPhotoGroupParagraph(src)
      if (!m) return undefined
      return { type: 'photoGroup', raw: m.raw, photos: m.data.photos }
    },
  },
  parseMarkdown(token) {
    return { type: 'photoGroup', attrs: { photos: token.photos } }
  },
  renderMarkdown(node) {
    const photos = (node.attrs?.photos ?? []) as PhotoAttr[]
    return serializePhotoGroup({ photos })
  },

  addNodeView() {
    return ({ node, getPos, editor }) => new PhotoGroupView(node, getPos as () => number | undefined, editor)
  },
})

// Photos keep their DOM across updates (keyed by upload id, else URL), so
// upload progress and caption edits never replace the caption you're typing in.
function photoKeys(photos: PhotoAttr[]): string[] {
  const seen = new Map<string, number>()
  return photos.map(p => {
    const base = p.uploadId ?? p.url
    const n = seen.get(base) ?? 0
    seen.set(base, n + 1)
    return n ? `${base}#${n}` : base
  })
}

// Lets a drag that ends in another group find that group's view.
const viewByList = new WeakMap<HTMLElement, PhotoGroupView>()

class PhotoGroupView {
  dom: HTMLElement
  private node: PMNode
  private unsubscribe: () => void
  private list!: HTMLElement
  private countEl!: HTMLElement
  private mergeBtn!: HTMLButtonElement
  private figures = new Map<string, HTMLElement>()
  private sortable: Sortable | null = null

  constructor(
    node: PMNode,
    private getPos: () => number | undefined,
    private editor: Editor,
  ) {
    this.node = node
    this.dom = document.createElement('div')
    this.dom.className = 'photo-group'
    // The whole group is draggable for the editor, but only its ⠿ handle should
    // start that drag; drags on a photo are for reordering photos (SortableJS).
    this.dom.addEventListener('dragstart', e => {
      if (!(e.target as HTMLElement).closest?.('[data-drag-handle]')) e.preventDefault()
    })
    this.render()
    this.unsubscribe = onUploadChange(u => {
      const key = photoKeys(this.photos)[this.photos.findIndex(p => p.uploadId === u.id)]
      const fig = key && this.figures.get(key)
      if (fig) this.patchFigure(fig, this.photos[this.photos.findIndex(p => p.uploadId === u.id)])
    })
  }

  private get photos(): PhotoAttr[] {
    return this.node.attrs.photos as PhotoAttr[]
  }

  update(node: PMNode): boolean {
    if (node.type !== this.node.type) return false
    const sameOrder = photoKeys(node.attrs.photos).join('\n') === photoKeys(this.photos).join('\n')
    this.node = node
    if (sameOrder) {
      const keys = photoKeys(this.photos)
      this.photos.forEach((p, i) => this.patchFigure(this.figures.get(keys[i])!, p))
      this.patchBar()
    } else {
      this.render()
    }
    return true
  }

  selectNode() {
    this.dom.classList.add('selected')
  }

  deselectNode() {
    this.dom.classList.remove('selected')
  }

  stopEvent(event: Event): boolean {
    const t = event.target as HTMLElement | null
    // Pointer and touch events on the photos belong to drag-to-reorder.
    if (/^(mouse|pointer|touch)/.test(event.type) && t?.closest('.pg-imgwrap')) return true
    if (event.type.startsWith('drag') || event.type === 'drop') return false
    return !!t?.closest('input, textarea, button')
  }

  ignoreMutation(): boolean {
    return true
  }

  destroy() {
    this.unsubscribe()
    this.sortable?.destroy()
  }

  private setPhotos(photos: PhotoAttr[]) {
    const pos = this.getPos()
    if (pos === undefined) return
    const { tr } = this.editor.state
    if (photos.length === 0) tr.delete(pos, pos + this.node.nodeSize)
    else tr.setNodeMarkup(pos, undefined, { ...this.node.attrs, photos })
    this.editor.view.dispatch(tr)
  }

  private replaceWith(nodes: PMNode[], from?: number) {
    const pos = this.getPos()
    if (pos === undefined) return
    const tr = this.editor.state.tr.replaceWith(from ?? pos, pos + this.node.nodeSize, nodes)
    this.editor.view.dispatch(tr)
  }

  private indexOfKey(key: string): number {
    return photoKeys(this.photos).indexOf(key)
  }

  private splitAfter(key: string) {
    const i = this.indexOfKey(key)
    if (i < 0) return
    const type = this.node.type
    this.replaceWith([
      type.create({ ...this.node.attrs, photos: this.photos.slice(0, i + 1) }),
      type.create({ ...this.node.attrs, blockId: null, photos: this.photos.slice(i + 1) }),
    ])
  }

  private previousGroup(): { node: PMNode; pos: number } | null {
    const pos = this.getPos()
    if (pos === undefined) return null
    const $pos = this.editor.state.doc.resolve(pos)
    const before = $pos.nodeBefore
    if (!before || before.type !== this.node.type) return null
    return { node: before, pos: pos - before.nodeSize }
  }

  private mergeUp() {
    const prev = this.previousGroup()
    if (!prev) return
    const merged = prev.node.type.create({
      ...prev.node.attrs,
      photos: [...(prev.node.attrs.photos as PhotoAttr[]), ...this.photos],
    })
    this.replaceWith([merged], prev.pos)
  }

  // Drag-and-drop ended (within this group, or from this group into another).
  private onSortEnd(evt: Sortable.SortableEvent) {
    const target = viewByList.get(evt.to)
    const from = evt.oldIndex ?? -1
    const to = evt.newIndex ?? -1
    if (!target || from < 0 || to < 0) return this.render()
    const moved = this.photos[from]
    if (target === this) {
      if (from === to) return
      const photos = this.photos.slice()
      photos.splice(from, 1)
      photos.splice(to, 0, moved)
      return this.setPhotos(photos)
    }
    // Into another group: one transaction, so undo restores both groups.
    const [srcPos, dstPos] = [this.getPos(), target.getPos()]
    if (srcPos === undefined || dstPos === undefined) return
    const tr = this.editor.state.tr
    const dst = target.photos.slice()
    dst.splice(to, 0, moved)
    tr.setNodeMarkup(dstPos, undefined, { ...target.node.attrs, photos: dst })
    const rest = this.photos.filter((_, i) => i !== from)
    if (rest.length) tr.setNodeMarkup(srcPos, undefined, { ...this.node.attrs, photos: rest })
    else tr.delete(srcPos, srcPos + this.node.nodeSize)
    this.editor.view.dispatch(tr)
  }

  private patchBar() {
    const n = this.photos.length
    this.countEl.textContent = n === 1 ? '1 image' : `${n} images`
    this.mergeBtn.hidden = !this.previousGroup()
  }

  private patchFigure(fig: HTMLElement, photo: PhotoAttr) {
    const wrap = fig.querySelector<HTMLElement>('.pg-imgwrap')!
    const upload = photo.uploadId ? getUpload(photo.uploadId) : undefined
    // Keep showing the local copy once uploaded: no flash, no re-download.
    const src = upload?.preview ?? upload?.url ?? (photo.url.startsWith('blob:') || !photo.url ? null : resolveUrl(photo.url))
    let img = wrap.querySelector('img')
    const placeholder = wrap.querySelector('.pg-noimg')
    if (src) {
      placeholder?.remove()
      if (!img) {
        img = document.createElement('img')
        img.loading = 'lazy'
        img.draggable = false
        wrap.prepend(img)
      }
      if (img.getAttribute('src') !== src) img.src = src
      img.alt = photo.alt
    } else if (!placeholder) {
      img?.remove()
      wrap.prepend(el('div', 'pg-noimg', upload ? `${upload.file.name}\n(preview after upload)` : 'missing image'))
    }

    wrap.querySelector('.pg-badge')?.remove()
    if (upload && upload.status !== 'done') {
      const badge = el('div', `pg-badge ${upload.status}`)
      const size = formatSize(upload.file.size)
      badge.textContent =
        upload.status === 'error'
          ? `Upload failed: ${upload.error}`
          : upload.status === 'queued'
            ? `Waiting… · ${size}`
            : upload.status === 'processing'
              ? 'Processing…'
              : `Uploading ${Math.floor(upload.progress * 100)}% · ${size}`
      if (upload.status === 'uploading') {
        const bar = el('span', 'pg-progress')
        bar.style.setProperty('--p', String(upload.progress))
        badge.append(bar)
      }
      if (upload.status === 'error') badge.append(button('Retry', () => retryUpload(upload.id)))
      wrap.append(badge)
    }

    const caption = fig.querySelector<HTMLInputElement>('input.pg-caption')!
    if (document.activeElement !== caption && caption.value !== photo.caption) caption.value = photo.caption
  }

  private buildFigure(key: string): HTMLElement {
    const fig = el('figure', 'pg-photo')
    fig.dataset.key = key
    const wrap = el('div', 'pg-imgwrap')
    wrap.title = 'Drag to reorder, or into another group'
    fig.append(wrap)

    const caption = document.createElement('input')
    caption.className = 'pg-caption'
    caption.placeholder = 'Caption (optional)'
    caption.addEventListener('input', () => {
      const i = this.indexOfKey(key)
      if (i < 0) return
      this.setPhotos(this.photos.map((p, j) => (j === i ? { ...p, caption: caption.value } : p)))
    })
    caption.addEventListener('keydown', e => onCaptionKey(e, caption, this.editor, this.getPos, this.node))
    fig.append(caption)

    const actions = el('div', 'pg-actions')
    const move = (delta: number) => {
      const i = this.indexOfKey(key)
      const j = i + delta
      if (i < 0 || j < 0 || j >= this.photos.length) return
      this.setPhotos(swap(this.photos, i, j))
    }
    actions.append(
      button('↑', () => move(-1), 'pg-up', 'Move up'),
      button('↓', () => move(1), 'pg-down', 'Move down'),
      button('Split here', () => this.splitAfter(key), 'pg-split', 'Start a new paragraph after this image'),
      button('Remove', () => this.setPhotos(this.photos.filter((_, j) => j !== this.indexOfKey(key))), 'danger'),
    )
    fig.append(actions)
    return fig
  }

  private render() {
    // Rebuilding (reorder, add, remove) shouldn't lose the caption you're in.
    const active = document.activeElement as HTMLInputElement | null
    const activeKey = active && this.dom.contains(active) ? active.closest<HTMLElement>('figure')?.dataset.key : undefined
    const selection = activeKey ? [active!.selectionStart, active!.selectionEnd] : null

    this.sortable?.destroy()
    this.dom.replaceChildren()
    this.figures.clear()

    const bar = el('div', 'pg-bar')
    const handle = el('span', 'pg-handle', '⠿')
    handle.setAttribute('data-drag-handle', '')
    handle.title = 'Drag to move these images'
    this.countEl = el('span', 'pg-count')
    this.mergeBtn = button('Merge with group above', () => this.mergeUp())
    bar.append(handle, this.countEl, this.mergeBtn, button('Delete group', () => this.setPhotos([]), 'danger'))
    this.dom.append(bar)

    this.list = el('div', 'pg-photos')
    viewByList.set(this.list, this)
    const keys = photoKeys(this.photos)
    this.photos.forEach((photo, i) => {
      const fig = this.buildFigure(keys[i])
      this.figures.set(keys[i], fig)
      this.patchFigure(fig, photo)
      this.list.append(fig)
    })
    this.dom.append(this.list)
    this.patchBar()

    // Pointer-based dragging (forceFallback) works with touch too, and stays
    // clear of ProseMirror's own drag-and-drop.
    this.sortable = Sortable.create(this.list, {
      group: 'photos',
      handle: '.pg-imgwrap',
      animation: 150,
      forceFallback: true,
      fallbackTolerance: 5,
      ghostClass: 'pg-ghost',
      onEnd: evt => this.onSortEnd(evt),
    })

    if (activeKey) {
      const input = this.figures.get(activeKey)?.querySelector<HTMLInputElement>('input.pg-caption')
      if (input) {
        input.focus()
        if (selection && selection[0] !== null) input.setSelectionRange(selection[0], selection[1])
      }
    }
  }
}

function formatSize(bytes: number): string {
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

// Enter / Tab moves to the next caption; from the last caption of a group,
// Enter drops the cursor into a paragraph after the group so you can keep writing.
function onCaptionKey(e: KeyboardEvent, input: HTMLInputElement, editor: Editor, getPos: () => number | undefined, node: PMNode) {
  if (e.key !== 'Enter' && !(e.key === 'Tab' && !e.shiftKey)) return
  const all = [...editor.view.dom.querySelectorAll<HTMLInputElement>('input.pg-caption')]
  const groupInputs = [...(input.closest('.photo-group')?.querySelectorAll('input.pg-caption') ?? [])]
  const isLastInGroup = groupInputs[groupInputs.length - 1] === input
  e.preventDefault()
  if (e.key === 'Enter' && isLastInGroup) {
    const pos = getPos()
    if (pos === undefined) return
    const after = pos + node.nodeSize
    const next = editor.state.doc.nodeAt(after)
    const chain = editor.chain()
    if (!next || next.type.name !== 'paragraph' || next.content.size > 0) {
      chain.insertContentAt(after, { type: 'paragraph' })
    }
    chain.setTextSelection(after + 1).run()
    // Move focus now: Tiptap's focus() waits a frame, and keystrokes typed
    // before then would still land in the caption.
    input.blur()
    editor.view.focus()
    return
  }
  const nextInput = all[all.indexOf(input) + 1]
  if (nextInput) nextInput.focus()
}

function swap<T>(arr: T[], a: number, b: number): T[] {
  const out = arr.slice()
  ;[out[a], out[b]] = [out[b], out[a]]
  return out
}

function el(tag: string, className: string, text?: string): HTMLElement {
  const e = document.createElement(tag)
  e.className = className
  if (text) e.textContent = text
  return e
}

function button(label: string, onClick: () => void, variant = '', title = ''): HTMLButtonElement {
  const b = document.createElement('button')
  b.type = 'button'
  b.className = `pg-btn ${variant}`
  b.textContent = label
  if (title) b.title = title
  b.addEventListener('mousedown', e => e.preventDefault())
  b.addEventListener('click', e => {
    e.preventDefault()
    onClick()
  })
  return b
}
