// Blocks the editor doesn't model (raw HTML such as sidenotes, tables) are kept
// as their exact markdown source and edited as plain text.
import { Extension, Node } from '@tiptap/core'
import type { MarkdownToken } from '@tiptap/core'

const rawFromToken = (token: MarkdownToken) => ({
  type: 'rawBlock',
  attrs: { source: String(token.raw ?? '').replace(/\s+$/, '') },
})

export const RawBlock = Node.create({
  name: 'rawBlock',
  group: 'block',
  atom: true,
  draggable: true,

  addAttributes() {
    return {
      source: {
        default: '',
        parseHTML: el => el.getAttribute('data-source') ?? '',
        renderHTML: attrs => ({ 'data-source': attrs.source }),
      },
    }
  },

  parseHTML() {
    return [{ tag: 'div[data-raw-block]' }]
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', { 'data-raw-block': '', ...HTMLAttributes }]
  },

  markdownTokenName: 'html',
  parseMarkdown(token) {
    // Inline HTML stays with its paragraph; only whole HTML blocks become raw blocks.
    if (!token.block) return []
    return rawFromToken(token)
  },
  renderMarkdown(node) {
    return node.attrs?.source ?? ''
  },

  addNodeView() {
    return ({ node, getPos, editor }) => {
      let current = node
      const dom = document.createElement('div')
      dom.className = 'raw-block'
      const label = document.createElement('div')
      label.className = 'raw-label'
      label.textContent = 'Raw markdown / HTML'
      const area = document.createElement('textarea')
      area.spellcheck = false
      area.value = node.attrs.source
      const grow = () => {
        area.style.height = 'auto'
        area.style.height = `${area.scrollHeight}px`
      }
      area.addEventListener('input', () => {
        grow()
        const pos = (getPos as () => number | undefined)()
        if (pos === undefined) return
        editor.view.dispatch(editor.state.tr.setNodeMarkup(pos, undefined, { ...current.attrs, source: area.value }))
      })
      requestAnimationFrame(grow)
      dom.append(label, area)
      return {
        dom,
        update(next) {
          if (next.type !== current.type) return false
          current = next
          if (document.activeElement !== area && area.value !== next.attrs.source) {
            area.value = next.attrs.source
            grow()
          }
          return true
        },
        stopEvent: event => !event.type.startsWith('drag') && (event.target as HTMLElement)?.tagName === 'TEXTAREA',
        ignoreMutation: () => true,
      }
    }
  },
})

// Tables have no editor node; route them into raw blocks too.
export const RawTable = Extension.create({
  name: 'rawTable',
  markdownTokenName: 'table',
  parseMarkdown: rawFromToken,
})

// Stable ids on top-level blocks, used to write untouched blocks back verbatim.
export const BlockIds = Extension.create({
  name: 'blockIds',
  addGlobalAttributes() {
    return [
      {
        types: [
          'paragraph',
          'heading',
          'blockquote',
          'bulletList',
          'orderedList',
          'codeBlock',
          'horizontalRule',
          'photoGroup',
          'rawBlock',
        ],
        attributes: {
          blockId: { default: null, keepOnSplit: false, rendered: false },
        },
      },
    ]
  },
})
