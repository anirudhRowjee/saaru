// The post-details form above the editor. The raw frontmatter text stays the
// source of truth: each field edit is applied to it surgically (see
// frontmatter.ts), and editing the raw YAML updates the form.
import { presentKeys, readFields, setField, type Fields } from './frontmatter'

export interface FormOptions {
  tags: string[] // suggestions, most used first
  collections: string[]
  templates: string[]
  defaultTemplate: string | null
}

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
const FEATURED = 'featured'
const RSS = 'publish_to_rss'

export function mountFrontmatterForm(root: HTMLElement, raw: HTMLTextAreaElement, summary: HTMLElement, opts: FormOptions) {
  root.innerHTML = `
    <p class="fm-error" hidden>This frontmatter can't be shown as a form; edit the raw YAML below.</p>
    <div class="fm-grid">
      <label class="wide">Title <input data-f="title" /></label>
      <label>Date <input data-f="date" type="date" /></label>
      <label>Template
        <select data-f="template">
          <option value="">Default${opts.defaultTemplate ? ` (${esc(opts.defaultTemplate)})` : ''}</option>
          ${opts.templates.map(t => `<option value="${esc(t)}">${esc(t)}</option>`).join('')}
        </select>
      </label>
      <label class="wide">Description <input data-f="description" /></label>
      <div class="wide">Tags <div class="chips-input" data-f="tags"></div></div>
      <div class="wide">Collections <div class="chips-input" data-f="collections"></div></div>
      <div class="wide fm-toggles">
        <label title="Adds the 'featured' tag: the post appears on the homepage"><input type="checkbox" data-t="featured" /> Featured on the homepage</label>
        <label title="Adds the 'publish_to_rss' tag: the post goes into feed.xml (needs a YYYY-MM-DD date)"><input type="checkbox" data-t="rss" /> In the RSS feed</label>
        <label title="Sets wip: true. Saaru doesn't hide WIP posts; it's a note to yourself"><input type="checkbox" data-t="wip" /> WIP <span class="hint">(a note only, still published)</span></label>
      </div>
    </div>
    <datalist id="fm-tags">${opts.tags.map(t => `<option value="${esc(t)}">`).join('')}</datalist>
    <datalist id="fm-collections">${opts.collections.map(t => `<option value="${esc(t)}">`).join('')}</datalist>`

  const q = <T extends Element>(sel: string) => root.querySelector<T>(sel)!
  const grid = q<HTMLElement>('.fm-grid')
  const error = q<HTMLElement>('.fm-error')
  const text = (f: 'title' | 'date' | 'description') => q<HTMLInputElement>(`[data-f="${f}"]`)
  const template = q<HTMLSelectElement>('[data-f="template"]')
  const toggle = (t: string) => q<HTMLInputElement>(`[data-t="${t}"]`)

  const apply = (key: keyof Fields, value: string | boolean | string[] | null) => {
    raw.value = setField(raw.value, key, value)
    raw.dispatchEvent(new Event('input'))
  }
  const current = () => readFields(raw.value)

  for (const f of ['title', 'date', 'description'] as const) {
    text(f).addEventListener('input', () => {
      // Clearing a field keeps the key (as ""); an absent key stays absent.
      if (text(f).value === '' && !presentKeys(raw.value).has(f)) return
      apply(f, text(f).value)
    })
  }
  template.addEventListener('change', () => apply('template', template.value || null))

  const setTags = (tags: string[]) => apply('tags', tags.length ? tags : null)
  const toggleTag = (tag: string, on: boolean) => {
    const tags = current()?.tags ?? []
    setTags(on ? [...new Set([...tags, tag])] : tags.filter(t => t !== tag))
  }
  toggle('featured').addEventListener('change', () => toggleTag(FEATURED, toggle('featured').checked))
  toggle('rss').addEventListener('change', () => toggleTag(RSS, toggle('rss').checked))
  toggle('wip').addEventListener('change', () => {
    if (!toggle('wip').checked && !presentKeys(raw.value).has('wip')) return
    apply('wip', toggle('wip').checked)
  })

  const tags = chipInput(q('[data-f="tags"]'), 'fm-tags', values => setTags(values))
  const collections = chipInput(q('[data-f="collections"]'), 'fm-collections', values => apply('collections', values.length ? values : null))

  const refresh = () => {
    const f = current()
    grid.hidden = !f
    error.hidden = !!f
    if (!f) {
      summary.textContent = 'Post details'
      return
    }
    const set = (el: HTMLInputElement | HTMLSelectElement, v: string) => {
      if (document.activeElement !== el && el.value !== v) el.value = v
    }
    set(text('title'), f.title)
    set(text('description'), f.description)
    // Dates in other formats can't go in a date picker; edit those as text.
    text('date').type = f.date === '' || /^\d{4}-\d{2}-\d{2}$/.test(f.date) ? 'date' : 'text'
    set(text('date'), f.date)
    if (f.template && !opts.templates.includes(f.template) && !template.querySelector(`option[value="${CSS.escape(f.template)}"]`)) {
      template.insertAdjacentHTML('beforeend', `<option value="${esc(f.template)}">${esc(f.template)} (missing)</option>`)
    }
    set(template, f.template)
    tags.set(f.tags)
    collections.set(f.collections)
    toggle('featured').checked = f.tags.includes(FEATURED)
    toggle('rss').checked = f.tags.includes(RSS)
    toggle('wip').checked = f.wip
    const bits = [f.title || 'Untitled', f.date, f.tags.filter(t => t !== FEATURED && t !== RSS).join(', ')].filter(Boolean)
    summary.textContent = bits.join(' · ')
  }
  raw.addEventListener('input', refresh)
  refresh()
}

// A list of removable chips plus an input with suggestions: Enter or comma
// adds, Backspace on an empty input removes the last chip.
function chipInput(root: HTMLElement, listId: string, onChange: (values: string[]) => void) {
  let values: string[] = []
  const chips = document.createElement('span')
  chips.className = 'chips'
  const input = document.createElement('input')
  input.setAttribute('list', listId)
  input.placeholder = 'Add…'
  root.append(chips, input)

  const draw = () => {
    chips.innerHTML = values
      .map((v, i) => `<span class="chip-item">${esc(v)}<button type="button" data-i="${i}" title="Remove">×</button></span>`)
      .join('')
  }
  const commit = (next: string[]) => {
    values = next
    draw()
    onChange(values)
  }
  const add = () => {
    const v = input.value.replace(/,/g, '').trim()
    input.value = ''
    if (v && !values.includes(v)) commit([...values, v])
  }
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault()
      add()
    } else if (e.key === 'Backspace' && input.value === '' && values.length) {
      commit(values.slice(0, -1))
    }
  })
  // Picking a suggestion from the list.
  input.addEventListener('change', add)
  chips.addEventListener('click', e => {
    const i = (e.target as HTMLElement).closest<HTMLElement>('[data-i]')?.dataset.i
    if (i !== undefined) commit(values.filter((_, j) => j !== Number(i)))
  })
  return {
    set(next: string[]) {
      if (next.join('\n') === values.join('\n')) return
      values = next
      draw()
    },
  }
}
