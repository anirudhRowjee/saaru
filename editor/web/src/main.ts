import { Editor } from '@tiptap/core'
import FileHandler from '@tiptap/extension-file-handler'
import { api, type EditorConfig, type UnusedImage } from './api'
import { CODE_LANGUAGES_LIST_ID, fillLanguageList } from './codeBlock'
import { editorExtensions } from './extensions'
import { mountFrontmatterForm } from './frontmatterForm'
import { openLinkEditor } from './markdownInput'
import { blocksToCheck, loadMarkdown, saveAndRebaseline, type LoadedPost } from './fidelity'
import { setAssetBase, type PhotoAttr } from './photoGroup'
import { byCaptureTime, captureTime, dayKey, dayTitle } from './photoDates'
import { ScrollSync } from './scrollSync'
import { enqueueUpload, isSupportedImage, onUploadChange, unfinished } from './upload'
import './style.css'

const app = document.getElementById('app')!
let config: EditorConfig

// ---------- routing ----------

// Bumped on every navigation, so a page that finishes loading after you've
// moved on doesn't draw over the new one.
let navigation = 0

async function route() {
  navigation++
  teardownEditor()
  document.querySelectorAll('.toast').forEach(t => t.remove())
  const hash = decodeURIComponent(location.hash.slice(1))
  if (hash.startsWith('edit/')) await showEditor(hash.slice('edit/'.length))
  else if (hash === 'unused') await showUnused()
  else await showList()
}

window.addEventListener('hashchange', () => {
  if (session?.dirty && !confirm('You have unsaved changes. Leave anyway?')) {
    history.replaceState(null, '', `#edit/${encodeURIComponent(session.path)}`)
    return
  }
  route()
})

window.addEventListener('beforeunload', e => {
  if (session?.dirty) e.preventDefault()
})

// ---------- post list ----------

const TRAVEL_PRESET = () => ({ dir: config.new_post_dir, tags: 'travel, photography', collections: 'travel' })

async function showList() {
  app.innerHTML = `
    <header class="topbar">
      <span class="brand">saaru editor</span>
      <div class="actions"><a class="btn" href="#unused">Unused images</a></div>
    </header>
    <main class="list">
      <section class="card new-post">
        <h2>New post</h2>
        <div class="presets">
          <button type="button" class="btn" data-preset="travel">Travel post</button>
          <button type="button" class="btn" data-preset="blank">Blank</button>
        </div>
        <form>
          <input name="title" placeholder="Title" required />
          <input name="slug" placeholder="file-name" pattern="[a-z0-9][a-z0-9-]*" required />
          <input name="dir" placeholder="Folder under src/, e.g. blog" list="dirs" />
          <input name="description" placeholder="One-line description" />
          <input name="tags" placeholder="Tags, comma-separated" />
          <input name="collections" placeholder="Collections, comma-separated" />
          <button type="submit" class="primary">Create</button>
        </form>
        <datalist id="dirs"></datalist>
        <p class="hint new-path"></p>
      </section>
      <div class="list-controls">
        <input class="filter" placeholder="Filter posts…" />
        <div class="chips"></div>
      </div>
      <section class="posts"></section>
    </main>`

  const form = app.querySelector('form')!
  const field = (name: string) => form.elements.namedItem(name) as HTMLInputElement
  const [title, slug, dir] = [field('title'), field('slug'), field('dir')]
  const newPath = app.querySelector<HTMLElement>('.new-path')!
  const showPath = () => {
    const folder = dir.value.trim().replace(/^\/+|\/+$/g, '')
    newPath.innerHTML = `Creates <code>src/${escapeHtml(folder ? folder + '/' : '')}${escapeHtml(slug.value || 'file-name')}.md</code>`
  }
  const applyPreset = (preset: { dir: string; tags: string; collections: string }) => {
    dir.value = preset.dir
    field('tags').value = preset.tags
    field('collections').value = preset.collections
    showPath()
  }
  app.querySelectorAll<HTMLButtonElement>('[data-preset]').forEach(b =>
    b.addEventListener('click', () =>
      applyPreset(b.dataset.preset === 'travel' ? TRAVEL_PRESET() : { dir: 'blog', tags: '', collections: '' }),
    ),
  )
  applyPreset(TRAVEL_PRESET())
  let slugTouched = false
  slug.addEventListener('input', () => {
    slugTouched = true
    showPath()
  })
  dir.addEventListener('input', showPath)
  title.addEventListener('input', () => {
    if (!slugTouched) slug.value = slugify(title.value)
    showPath()
  })
  const splitList = (v: string) => v.split(',').map(t => t.trim()).filter(Boolean)
  form.addEventListener('submit', async e => {
    e.preventDefault()
    try {
      const { path } = await api.newPost({
        title: title.value,
        slug: slug.value,
        description: field('description').value,
        dir: dir.value.trim().replace(/^\/+|\/+$/g, ''),
        tags: splitList(field('tags').value),
        collections: splitList(field('collections').value),
      })
      location.hash = `edit/${encodeURIComponent(path)}`
    } catch (err) {
      toast(String(err), 'error')
    }
  })

  const [posts, dirs] = await Promise.all([api.posts(), api.dirs()])
  app.querySelector('#dirs')!.innerHTML = dirs.filter(Boolean).map(d => `<option value="${escapeHtml(d)}">`).join('')

  // Newest first; undated pages (index, about...) at the end.
  const sorted = [...posts].sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''))
  const collections = [...new Set(posts.flatMap(p => p.collections))].sort()
  let activeCollection = readPref('collection', '')
  if (activeCollection && !collections.includes(activeCollection)) activeCollection = ''
  const chips = app.querySelector<HTMLElement>('.chips')!
  const list = app.querySelector<HTMLElement>('.posts')!
  const filter = app.querySelector<HTMLInputElement>('.filter')!
  const render = () => {
    chips.innerHTML = ['', ...collections]
      .map(c => `<button type="button" class="chip ${c === activeCollection ? 'active' : ''}" data-c="${escapeHtml(c)}">${escapeHtml(c || 'All')}</button>`)
      .join('')
    const q = filter.value.toLowerCase()
    list.innerHTML = sorted
      .filter(p => !activeCollection || p.collections.includes(activeCollection))
      .filter(p => !q || `${p.title} ${p.path}`.toLowerCase().includes(q))
      .map(
        p => `<a class="post-row" href="#edit/${encodeURIComponent(p.path)}">
          <span class="post-title">${escapeHtml(p.title ?? p.path)}</span>
          <span class="post-meta">${p.collections.map(c => `<span class="pill">${escapeHtml(c)}</span>`).join('')}${escapeHtml(p.date ?? '')}${p.date ? ' · ' : ''}${escapeHtml(p.path)}</span>
        </a>`,
      )
      .join('')
  }
  chips.addEventListener('click', e => {
    const c = (e.target as HTMLElement).closest<HTMLElement>('[data-c]')
    if (!c) return
    activeCollection = c.dataset.c ?? ''
    writePref('collection', activeCollection)
    render()
  })
  filter.addEventListener('input', render)
  render()
}

// ---------- unused images ----------

async function showUnused() {
  app.innerHTML = `
    <header class="topbar">
      <a class="brand" href="#">← posts</a>
      <span class="doc-path">Unused images</span>
      <div class="actions">
        <button class="btn select-all" disabled>Select all</button>
        <button class="btn primary danger delete" disabled>Delete selected</button>
      </div>
    </header>
    <main class="list unused">
      <p class="hint">Images in R2 that no post in <code>src/</code> refers to any more: images you removed from a post, or dropped in and discarded before saving.
      If you removed an image from a post that's already published, redeploy the site before deleting it, or the live page will show a broken image.</p>
      <div class="unused-body"><p class="hint">Scanning the bucket and your posts…</p></div>
    </main>`
  const body = app.querySelector<HTMLElement>('.unused-body')!
  const deleteBtn = app.querySelector<HTMLButtonElement>('.delete')!
  const selectAll = app.querySelector<HTMLButtonElement>('.select-all')!
  let images: UnusedImage[]
  try {
    images = (await api.unused()).images
  } catch (err) {
    body.innerHTML = `<p class="fatal">${escapeHtml(String(err))}</p>`
    return
  }
  if (!images.length) {
    body.innerHTML = '<p class="hint">Nothing to clean up: every uploaded image is used by a post.</p>'
    return
  }
  const folderOf = (key: string) => key.split('/').slice(0, -1).join('/')
  const folders = [...new Set(images.map(i => folderOf(i.key)))].sort()
  body.innerHTML = folders
    .map(
      f => `<section class="unused-folder"><h3><code>${escapeHtml(f || '/')}</code></h3><div class="thumbs">${images
        .filter(i => folderOf(i.key) === f)
        .map(
          i => `<label class="thumb" title="${escapeHtml(i.key)}">
            <input type="checkbox" value="${escapeHtml(i.key)}" />
            <img src="${escapeHtml(i.url)}" loading="lazy" alt="" />
            <span>${escapeHtml(i.key.split('/').pop()!)} · ${formatBytes(i.size)}${i.last_modified ? ` · ${escapeHtml(i.last_modified.slice(0, 10))}` : ''}</span>
          </label>`,
        )
        .join('')}</div></section>`,
    )
    .join('')
  const boxes = [...body.querySelectorAll<HTMLInputElement>('input[type=checkbox]')]
  const update = () => {
    const chosen = boxes.filter(b => b.checked)
    const bytes = images.filter(i => chosen.some(b => b.value === i.key)).reduce((n, i) => n + i.size, 0)
    deleteBtn.disabled = chosen.length === 0
    deleteBtn.textContent = chosen.length ? `Delete ${chosen.length} (${formatBytes(bytes)})` : 'Delete selected'
    selectAll.textContent = chosen.length === boxes.length ? 'Select none' : 'Select all'
  }
  selectAll.disabled = false
  selectAll.addEventListener('click', () => {
    const all = boxes.every(b => b.checked)
    boxes.forEach(b => (b.checked = !all))
    update()
  })
  body.addEventListener('change', update)
  deleteBtn.addEventListener('click', async () => {
    const keys = boxes.filter(b => b.checked).map(b => b.value)
    if (!confirm(`Permanently delete ${keys.length} image${keys.length === 1 ? '' : 's'} from R2? This can't be undone.`)) return
    deleteBtn.disabled = true
    try {
      const { deleted } = await api.deleteUnused(keys)
      toast(`Deleted ${deleted} image${deleted === 1 ? '' : 's'} from R2.`)
      showUnused()
    } catch (err) {
      toast(String(err), 'error')
      update()
    }
  })
  update()
}

function formatBytes(n: number) {
  return n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`
}

// ---------- editor ----------

interface Session {
  path: string
  editor: Editor
  post: LoadedPost
  frontmatter: HTMLTextAreaElement
  dirty: boolean
  cleanups: (() => void)[]
}

let session: Session | null = null

function teardownEditor() {
  if (!session) return
  session.cleanups.forEach(fn => fn())
  session.editor.destroy()
  session = null
}

async function showEditor(path: string) {
  const nav = navigation
  const { source, preview_url } = await api.post(path)
  // Blocks the editor can't rewrite without changing the rendered page
  // (e.g. comrak footnotes) are edited as raw source instead. Checked before
  // the editor appears, so it never shows (and accepts typing into) an empty doc.
  const probe = new Editor({ extensions: editorExtensions() })
  const [safe, posts, templates] = await Promise.all([
    api.checkBlocks(blocksToCheck(probe, source)).catch(() => null),
    api.posts().catch(() => []),
    api.templates().catch(() => []),
  ])
  probe.destroy()
  if (nav !== navigation) return
  const rawBlocks = new Set(safe ? safe.flatMap((ok, i) => (ok ? [] : [i])) : [])
  const showPreview = readPref('preview', 'on') === 'on'

  app.innerHTML = `
    <header class="topbar">
      <a class="brand" href="#">← posts</a>
      <span class="doc-path">${escapeHtml(path)}</span>
      <span class="status"></span>
      <div class="actions">
        <label class="btn">+ Images<input type="file" accept="image/*,.heic,.heif,.svg" multiple hidden /></label>
        <label class="btn grid-toggle" title="Show images as a compact grid, for captioning and reordering big batches"><input type="checkbox" ${readPref('grid', 'off') === 'on' ? 'checked' : ''} /> Grid</label>
        <label class="btn sync-toggle" title="Keep the editor and preview scrolled to the same place"><input type="checkbox" ${readPref('sync', 'on') === 'on' ? 'checked' : ''} /> Sync scroll</label>
        <button class="btn toggle-preview">${showPreview ? 'Hide' : 'Show'} preview</button>
        <button class="btn primary save">Save</button>
      </div>
    </header>
    ${config.r2_ready ? '' : `<div class="banner">R2 isn't set up, so image uploads will fail: ${escapeHtml(config.r2_error ?? '')}</div>`}
    <div class="workspace ${showPreview ? 'with-preview' : ''}">
      <div class="doc-col">
        <details class="frontmatter" ${readPref('fm-open', 'off') === 'on' ? 'open' : ''}>
          <summary><span class="fm-summary">Post details</span></summary>
          <div class="fm-form"></div>
          <details class="fm-raw"><summary>Raw YAML</summary><textarea spellcheck="false"></textarea></details>
        </details>
        <div class="format-bar"></div>
        <div class="editor-host"></div>
        <p class="hint">Drop or paste images anywhere to add them. Images dropped together form one group; press Enter in a caption to move to the next one.</p>
      </div>
      <iframe class="preview" src="${escapeHtml(config.preview_base + preview_url)}" title="Rendered preview"></iframe>
    </div>
    <div class="drop-overlay">Drop images to add them</div>
    <datalist id="${CODE_LANGUAGES_LIST_ID}"></datalist>`
  api
    .codeLanguages()
    .catch(() => [])
    .then(used => fillLanguageList(app.querySelector(`#${CODE_LANGUAGES_LIST_ID}`)!, used))

  const host = app.querySelector<HTMLElement>('.editor-host')!
  const editor = new Editor({
    element: host,
    extensions: editorExtensions([
      FileHandler.configure({
        onDrop: (_ed, files, pos) => insertPhotos(files, pos),
        onPaste: (_ed, files) => insertPhotos(files),
      }),
    ]),
    editorProps: { attributes: { class: 'prose' } },
  })
  const post = loadMarkdown(editor, source, rawBlocks)
  const fm = app.querySelector<HTMLTextAreaElement>('.frontmatter textarea')!
  fm.value = post.frontmatter
  autoGrow(fm)
  // Suggestions: every tag and collection the site already uses, most used first.
  const byUse = (lists: string[][]) => {
    const counts = new Map<string, number>()
    for (const t of lists.flat()) counts.set(t, (counts.get(t) ?? 0) + 1)
    return [...counts.keys()].sort((a, b) => counts.get(b)! - counts.get(a)! || a.localeCompare(b))
  }
  mountFrontmatterForm(app.querySelector('.fm-form')!, fm, app.querySelector('.fm-summary')!, {
    tags: byUse(posts.map(p => p.tags)),
    collections: byUse(posts.map(p => p.collections)),
    templates: templates.filter(t => !/^(base|footer|menubar)\./.test(t)),
    defaultTemplate: config.default_template,
  })
  const details = app.querySelector<HTMLDetailsElement>('details.frontmatter')!
  details.addEventListener('toggle', () => writePref('fm-open', details.open ? 'on' : 'off'))
  app.querySelector<HTMLDetailsElement>('.fm-raw')!.addEventListener('toggle', () => autoGrow(fm))

  session = { path, editor, post, frontmatter: fm, dirty: false, cleanups: [] }
  const s = session

  editor.on('update', () => markDirty())
  fm.addEventListener('input', () => {
    autoGrow(fm)
    markDirty()
  })

  // Swap finished uploads' URLs into the document.
  s.cleanups.push(
    onUploadChange(u => {
      if (u.status === 'done' && u.url) replaceUpload(u.id, u.url)
      updateStatus()
    }),
  )

  buildFormatBar(app.querySelector('.format-bar')!, editor)

  const gridToggle = app.querySelector<HTMLInputElement>('.grid-toggle input')!
  const applyGrid = () => host.classList.toggle('images-grid', gridToggle.checked)
  applyGrid()
  gridToggle.addEventListener('change', () => {
    applyGrid()
    writePref('grid', gridToggle.checked ? 'on' : 'off')
  })

  const sync = new ScrollSync(editor, app.querySelector<HTMLIFrameElement>('iframe.preview')!)
  const syncToggle = app.querySelector<HTMLInputElement>('.sync-toggle input')!
  sync.setEnabled(syncToggle.checked)
  syncToggle.addEventListener('change', () => {
    sync.setEnabled(syncToggle.checked)
    writePref('sync', syncToggle.checked ? 'on' : 'off')
  })
  s.cleanups.push(() => sync.destroy())

  app.querySelector<HTMLInputElement>('input[type=file]')!.addEventListener('change', e => {
    const input = e.target as HTMLInputElement
    insertPhotos([...(input.files ?? [])])
    input.value = ''
  })
  app.querySelector('.save')!.addEventListener('click', () => save())
  // Wide windows show the preview beside the editor, toggled and remembered.
  // Narrow ones (see the 900px rule in style.css) switch between the two
  // full-screen instead, starting on the editor each time.
  const ws = app.querySelector('.workspace')!
  const previewBtn = app.querySelector<HTMLButtonElement>('.toggle-preview')!
  const narrow = window.matchMedia('(max-width: 900px)')
  const updatePreviewBtn = () => {
    previewBtn.textContent = narrow.matches
      ? ws.classList.contains('showing-preview') ? 'Edit' : 'Preview'
      : `${ws.classList.contains('with-preview') ? 'Hide' : 'Show'} preview`
  }
  updatePreviewBtn()
  previewBtn.addEventListener('click', () => {
    if (narrow.matches) {
      ws.classList.toggle('showing-preview')
      // Land on the part of the preview you were editing.
      sync.setEnabled(syncToggle.checked)
    } else {
      writePref('preview', ws.classList.toggle('with-preview') ? 'on' : 'off')
    }
    updatePreviewBtn()
  })
  const onWidthChange = () => {
    ws.classList.remove('showing-preview')
    updatePreviewBtn()
  }
  narrow.addEventListener('change', onWidthChange)
  s.cleanups.push(() => narrow.removeEventListener('change', onWidthChange))

  // The top bar wraps onto more lines on narrow screens; things pinned below
  // it need its real height.
  const topbar = app.querySelector<HTMLElement>('.topbar')!
  const topbarSize = new ResizeObserver(() =>
    document.documentElement.style.setProperty('--topbar-height', `${topbar.offsetHeight}px`),
  )
  topbarSize.observe(topbar)
  s.cleanups.push(() => topbarSize.disconnect())

  const onKey = (e: KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 's') {
      e.preventDefault()
      save()
    }
  }
  window.addEventListener('keydown', onKey)
  s.cleanups.push(() => window.removeEventListener('keydown', onKey))
  s.cleanups.push(installWindowDrop())
  updateStatus()
}

function markDirty() {
  if (!session) return
  session.dirty = true
  updateStatus()
}

function uploadIdsInDoc(editor: Editor): string[] {
  const ids: string[] = []
  editor.state.doc.forEach(node => {
    if (node.type.name !== 'photoGroup') return
    for (const p of node.attrs.photos as PhotoAttr[]) if (p.uploadId) ids.push(p.uploadId)
  })
  return ids
}

function updateStatus() {
  if (!session) return
  const el = app.querySelector<HTMLElement>('.status')!
  const saveBtn = app.querySelector<HTMLButtonElement>('.save')!
  const { pending, failed } = unfinished(uploadIdsInDoc(session.editor))
  const bits: string[] = []
  if (pending) bits.push(`${pending} uploading`)
  if (failed) bits.push(`${failed} failed`)
  bits.push(session.dirty ? 'unsaved changes' : 'saved')
  el.textContent = bits.join(' · ')
  el.className = `status ${failed ? 'error' : session.dirty ? 'dirty' : 'clean'}`
  saveBtn.disabled = pending + failed > 0
  saveBtn.title = saveBtn.disabled ? 'Wait for uploads to finish (or remove failed photos) before saving' : '⌘S'
}

async function save() {
  const s = session
  if (!s) return
  const { pending, failed } = unfinished(uploadIdsInDoc(s.editor))
  if (pending || failed) {
    toast(pending ? 'Still uploading images. Save again once they finish.' : 'Some uploads failed. Retry or remove them first.', 'error')
    return
  }
  try {
    const { markdown, post } = saveAndRebaseline(s.editor, s.post, s.frontmatter.value)
    await api.save(s.path, markdown)
    s.post = post
    s.dirty = false
    updateStatus()
    toast('Saved. Saaru will re-render the preview.')
  } catch (err) {
    toast(`Save failed: ${err}`, 'error')
  }
}

// ---------- photos ----------

async function insertPhotos(files: File[], pos?: number) {
  const s = session
  if (!s) return
  const images = files.filter(isSupportedImage)
  if (images.length < files.length) toast(`Skipped ${files.length - images.length} file(s) that aren't JPEG, PNG, WebP, HEIC, GIF or SVG`, 'error')
  if (!images.length) return

  // Put a camera-roll drop in the order the photos were taken.
  const dated = await Promise.all(images.map(async (file, index) => ({ file, index, taken: await captureTime(file) })))
  if (session !== s) return
  dated.sort(byCaptureTime)

  const photos: PhotoAttr[] = dated.map(({ file, taken }) => ({
    url: '',
    alt: 'image',
    autoAlt: true,
    caption: '',
    captionDelim: '_',
    uploadId: enqueueUpload(file, s.path).id,
    takenAt: taken,
  }))

  const { state } = s.editor
  const at = state.doc.resolve(Math.min(pos ?? state.selection.to, state.doc.content.size))
  const node = { type: 'photoGroup', attrs: { photos } }
  // Insert between top-level blocks; an empty paragraph is replaced outright.
  if (at.depth >= 1 && at.node(1).type.name === 'paragraph' && at.node(1).content.size === 0) {
    s.editor.chain().insertContentAt({ from: at.before(1), to: at.after(1) }, node).run()
  } else {
    s.editor.chain().insertContentAt(at.depth === 0 ? at.pos : at.after(1), node).run()
  }
  updateStatus()

  const days = new Set(dated.flatMap(d => (d.taken === null ? [] : [dayKey(d.taken)])))
  if (days.size > 1) {
    const ids = photos.map(p => p.uploadId!)
    toast(`These ${photos.length} photos were taken over ${days.size} days.`, 'info', {
      label: 'Split into days',
      run: () => splitIntoDays(ids),
    })
  }
}

// Replace the group holding these uploads with one heading + group per day.
function splitIntoDays(uploadIds: string[]) {
  const s = session
  if (!s) return
  const { state } = s.editor
  let found: { pos: number; node: import('@tiptap/pm/model').Node } | null = null
  state.doc.forEach((node, pos) => {
    if (!found && node.type.name === 'photoGroup' && (node.attrs.photos as PhotoAttr[]).some(p => p.uploadId && uploadIds.includes(p.uploadId))) {
      found = { pos, node }
    }
  })
  if (!found) return
  const { pos, node } = found as { pos: number; node: import('@tiptap/pm/model').Node }
  const days: { taken: number; photos: PhotoAttr[] }[] = []
  for (const photo of node.attrs.photos as PhotoAttr[]) {
    const last = days[days.length - 1]
    // Undated photos stay with the day before them.
    if (photo.takenAt != null && (!last || dayKey(last.taken) !== dayKey(photo.takenAt))) days.push({ taken: photo.takenAt, photos: [photo] })
    else if (last) last.photos.push(photo)
    else days.push({ taken: photo.takenAt ?? Date.now(), photos: [photo] })
  }
  const content = days.flatMap(d => [
    { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: dayTitle(d.taken) }] },
    { type: 'photoGroup', attrs: { ...node.attrs, blockId: null, photos: d.photos } },
  ])
  s.editor.chain().insertContentAt({ from: pos, to: pos + node.nodeSize }, content).run()
  toast(`Split into ${days.length} days. Rename the headings to whatever suits the post, or undo with ⌘Z.`)
}

function replaceUpload(uploadId: string, url: string) {
  const s = session
  if (!s) return
  const { tr, doc } = s.editor.state
  let changed = false
  doc.forEach((node, pos) => {
    if (node.type.name !== 'photoGroup') return
    const photos = node.attrs.photos as PhotoAttr[]
    if (!photos.some(p => p.uploadId === uploadId)) return
    tr.setNodeMarkup(pos, undefined, {
      ...node.attrs,
      // uploadId stays: it keys the photo's element, and the upload is done.
      photos: photos.map(p => (p.uploadId === uploadId ? { ...p, url } : p)),
    })
    changed = true
  })
  if (changed) s.editor.view.dispatch(tr)
}

// Drops that miss the editor surface (margins, preview pane) still add photos, at the end.
function installWindowDrop(): () => void {
  const overlay = app.querySelector<HTMLElement>('.drop-overlay')!
  let depth = 0
  const hasFiles = (e: DragEvent) => [...(e.dataTransfer?.types ?? [])].includes('Files')
  const hide = () => {
    depth = 0
    overlay.classList.remove('visible')
  }
  const enter = (e: DragEvent) => {
    if (!hasFiles(e)) return
    depth++
    overlay.classList.add('visible')
  }
  const leave = (e: DragEvent) => {
    // relatedTarget is null when the drag leaves the window (or enters the preview iframe).
    depth = Math.max(0, depth - 1)
    if (!depth || e.relatedTarget === null) hide()
  }
  const over = (e: DragEvent) => {
    if (hasFiles(e)) e.preventDefault()
  }
  // Drops onto the editor are handled (and stopped) by the editor itself, so
  // the overlay is cleared in the capture phase, before anything can stop it.
  const dropCapture = () => hide()
  // Drops that miss the editor surface land here and are added at the end.
  const drop = (e: DragEvent) => {
    if (!hasFiles(e) || e.defaultPrevented) return
    e.preventDefault()
    insertPhotos([...(e.dataTransfer?.files ?? [])], session?.editor.state.doc.content.size)
  }
  window.addEventListener('dragenter', enter)
  window.addEventListener('dragleave', leave)
  window.addEventListener('dragover', over)
  window.addEventListener('drop', dropCapture, true)
  window.addEventListener('dragend', hide, true)
  window.addEventListener('drop', drop)
  return () => {
    hide()
    window.removeEventListener('dragenter', enter)
    window.removeEventListener('dragleave', leave)
    window.removeEventListener('dragover', over)
    window.removeEventListener('drop', dropCapture, true)
    window.removeEventListener('dragend', hide, true)
    window.removeEventListener('drop', drop)
  }
}

// ---------- formatting toolbar ----------

function buildFormatBar(bar: HTMLElement, editor: Editor) {
  const items: [string, string, () => void, () => boolean][] = [
    ['B', 'Bold (⌘B)', () => editor.chain().focus().toggleBold().run(), () => editor.isActive('bold')],
    ['I', 'Italic (⌘I)', () => editor.chain().focus().toggleItalic().run(), () => editor.isActive('italic')],
    ['H2', 'Heading', () => editor.chain().focus().toggleHeading({ level: 2 }).run(), () => editor.isActive('heading', { level: 2 })],
    ['H3', 'Subheading', () => editor.chain().focus().toggleHeading({ level: 3 }).run(), () => editor.isActive('heading', { level: 3 })],
    ['❝', 'Quote (journal entry)', () => editor.chain().focus().toggleBlockquote().run(), () => editor.isActive('blockquote')],
    ['•', 'Bullet list', () => editor.chain().focus().toggleBulletList().run(), () => editor.isActive('bulletList')],
    ['</>', 'Code block', () => editor.chain().focus().toggleCodeBlock().run(), () => editor.isActive('codeBlock')],
    ['🔗', 'Link (⌘K)', () => openLinkEditor(editor), () => editor.isActive('link')],
  ]
  const buttons = items.map(([label, title, run, active]) => {
    const b = document.createElement('button')
    b.type = 'button'
    b.textContent = label
    b.title = title
    b.addEventListener('mousedown', e => e.preventDefault())
    b.addEventListener('click', run)
    bar.append(b)
    return () => b.classList.toggle('active', active())
  })
  const refresh = () => buttons.forEach(fn => fn())
  editor.on('selectionUpdate', refresh)
  editor.on('transaction', refresh)
}

// ---------- utilities ----------

function toast(message: string, kind: 'info' | 'error' = 'info', action?: { label: string; run: () => void }) {
  const t = document.createElement('div')
  t.className = `toast ${kind}`
  t.textContent = message
  if (action) {
    const b = document.createElement('button')
    b.className = 'toast-action'
    b.textContent = action.label
    b.addEventListener('click', () => {
      t.remove()
      action.run()
    })
    t.append(b)
  }
  let stack = document.querySelector('.toasts')
  if (!stack) {
    stack = document.createElement('div')
    stack.className = 'toasts'
    document.body.append(stack)
  }
  stack.append(t)
  setTimeout(() => t.remove(), action ? 15000 : kind === 'error' ? 6000 : 2500)
}

function autoGrow(t: HTMLTextAreaElement) {
  t.style.height = 'auto'
  t.style.height = `${t.scrollHeight + 2}px`
}

function slugify(s: string) {
  return s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
}

function readPref(key: string, fallback: string): string {
  try {
    return localStorage.getItem(`saaru-edit:${key}`) ?? fallback
  } catch {
    return fallback
  }
}

function writePref(key: string, value: string) {
  try {
    localStorage.setItem(`saaru-edit:${key}`, value)
  } catch {
    /* preferences are optional */
  }
}

api
  .config()
  .then(c => {
    config = c
    setAssetBase(c.preview_base)
    return route()
  })
  .catch(err => {
    app.innerHTML = `<p class="fatal">Couldn't reach the editor server (is saaru running with --live-editor?): ${escapeHtml(String(err))}</p>`
  })
