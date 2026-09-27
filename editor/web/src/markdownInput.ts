// Markdown you type or paste becomes formatted content:
// - typing `[text](url)` turns into a link when the `)` is typed
// - pasting text that looks like markdown is parsed as markdown
// - ⌘K / the toolbar link button open a small inline URL field
import { Extension, InputRule } from '@tiptap/core'
import type { Editor } from '@tiptap/core'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Fragment, Slice } from '@tiptap/pm/model'

// `[text](url)` just typed, not preceded by `!` (that's an image).
const LINK_RE = /(?<!!)\[([^\[\]\n]+)\]\(([^()\s]+)\)$/

// Plain text that uses markdown syntax: block markers at a line start, or
// inline links/images/emphasis/code anywhere.
const LOOKS_LIKE_MARKDOWN =
  /^(?:#{1,6} |> |[-*+] |\d+[.)] |```|~~~)|!?\[[^\]\n]+\]\([^)\s]+\)|\*\*[^*\n]+\*\*|(?:^|\s)_[^_\n]+_(?:\s|$)|`[^`\n]+`/m

const RICH_HTML = /<(a|p|li|blockquote|h[1-6]|strong|b|em|i|img|table)[\s>]/i

export const MarkdownInput = Extension.create({
  name: 'markdownInput',

  addInputRules() {
    return [
      new InputRule({
        find: LINK_RE,
        handler: ({ state, range, match }) => {
          const link = state.schema.marks.link
          if (!link) return null
          const [, text, href] = match
          state.tr
            .replaceWith(range.from, range.to, state.schema.text(text, [link.create({ href })]))
            // Keep typing outside the link.
            .removeStoredMark(link)
        },
      }),
    ]
  },

  addKeyboardShortcuts() {
    return {
      'Mod-k': () => {
        openLinkEditor(this.editor)
        return true
      },
    }
  },

  addProseMirrorPlugins() {
    const editor = this.editor
    return [
      new Plugin({
        key: new PluginKey('markdownPaste'),
        props: {
          handlePaste(view, event) {
            const text = event.clipboardData?.getData('text/plain')
            if (!text || !LOOKS_LIKE_MARKDOWN.test(text)) return false
            // Rich HTML (a web page, or this editor itself) already carries the
            // formatting; parsing its plain-text twin would lose the links.
            // Code editors like VS Code only put styled <span>s there.
            const html = event.clipboardData?.getData('text/html') ?? ''
            if (RICH_HTML.test(html)) return false
            // Code is pasted verbatim.
            if (view.state.selection.$from.parent.type.spec.code) return false
            const doc = editor.markdown?.parse(text)
            const nodes = (doc?.content ?? []).map(json => view.state.schema.nodeFromJSON(json))
            if (!nodes.length) return false
            // Open the ends of the slice so a pasted paragraph merges into the
            // line you're on instead of splitting it.
            const openStart = nodes[0].isTextblock ? 1 : 0
            const openEnd = nodes[nodes.length - 1].isTextblock ? 1 : 0
            view.dispatch(view.state.tr.replaceSelection(new Slice(Fragment.from(nodes), openStart, openEnd)).scrollIntoView())
            return true
          },
        },
      }),
    ]
  },
})

// A small URL field under the selection: Enter applies, Escape cancels, and
// an empty URL removes the link.
export function openLinkEditor(editor: Editor) {
  document.querySelector('.link-editor')?.remove()
  const { state, view } = editor
  if (state.selection.empty && !editor.isActive('link')) {
    // Nothing to link: select the word under the cursor, if any.
    const $pos = state.selection.$from
    const text = $pos.parent.textContent
    const offset = $pos.parentOffset
    const start = offset - (text.slice(0, offset).match(/[^\s]*$/)?.[0].length ?? 0)
    const end = offset + (text.slice(offset).match(/^[^\s]*/)?.[0].length ?? 0)
    if (end > start) editor.commands.setTextSelection({ from: $pos.start() + start, to: $pos.start() + end })
  }
  if (editor.isActive('link')) editor.commands.extendMarkRange('link')

  const { from, to } = editor.state.selection
  const coords = view.coordsAtPos(to)
  const box = document.createElement('div')
  box.className = 'link-editor'
  box.style.left = `${Math.max(8, view.coordsAtPos(from).left)}px`
  box.style.top = `${coords.bottom + 6}px`
  const input = document.createElement('input')
  input.type = 'url'
  input.placeholder = 'Paste or type a link, Enter to apply'
  input.value = editor.getAttributes('link').href ?? ''
  const hint = document.createElement('span')
  hint.textContent = from === to ? 'Select some text first' : 'Enter ✓  Esc ✕'
  box.append(input, hint)
  document.body.append(box)
  input.focus()
  input.select()

  const close = (refocus: boolean) => {
    box.remove()
    document.removeEventListener('mousedown', outside, true)
    // Focus right away: Tiptap's focus() waits a frame, and the next
    // keystroke would be lost.
    if (refocus) editor.view.focus()
  }
  const outside = (e: MouseEvent) => {
    if (!box.contains(e.target as Node)) close(false)
  }
  document.addEventListener('mousedown', outside, true)
  input.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      e.preventDefault()
      close(true)
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const href = input.value.trim()
      const chain = editor.chain().extendMarkRange('link')
      if (!href) chain.unsetLink().run()
      else if (from !== to) chain.setLink({ href }).run()
      // Continue typing after the link, not inside it.
      editor.chain().setTextSelection(editor.state.selection.to).unsetMark('link').run()
      close(true)
    }
  })
}
