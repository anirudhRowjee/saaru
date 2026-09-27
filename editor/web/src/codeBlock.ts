// Code blocks with an editable language (the ```lang fence), highlighted with
// highlight.js (via lowlight) like the site itself. Blocks without a language
// are auto-detected, as the site's highlighter does.
import CodeBlockLowlight from '@tiptap/extension-code-block-lowlight'
import type { Node as PMNode } from '@tiptap/pm/model'
import { common, createLowlight } from 'lowlight'

export const CODE_LANGUAGES_LIST_ID = 'code-languages'

export const CodeBlockWithLanguage = CodeBlockLowlight.configure({ lowlight: createLowlight(common) }).extend({
  addNodeView() {
    return ({ node, getPos, editor }) => {
      let current: PMNode = node
      const dom = document.createElement('div')
      dom.className = 'code-block'

      const bar = document.createElement('div')
      bar.className = 'code-lang'
      bar.contentEditable = 'false'
      const input = document.createElement('input')
      input.setAttribute('list', CODE_LANGUAGES_LIST_ID)
      input.placeholder = 'language'
      input.spellcheck = false
      input.value = node.attrs.language ?? ''
      input.title = 'Language for syntax highlighting (the ```language fence)'
      const setLanguage = () => {
        const pos = (getPos as () => number | undefined)()
        const language = input.value.trim().toLowerCase() || null
        if (pos === undefined || language === (current.attrs.language ?? null)) return
        editor.view.dispatch(editor.state.tr.setNodeMarkup(pos, undefined, { ...current.attrs, language }))
      }
      input.addEventListener('input', setLanguage)
      input.addEventListener('keydown', e => {
        if (e.key !== 'Enter' && e.key !== 'Escape') return
        // Back into the code, at its end.
        e.preventDefault()
        const pos = (getPos as () => number | undefined)()
        if (pos === undefined) return
        editor.chain().setTextSelection(pos + current.nodeSize - 1).run()
        input.blur()
        editor.view.focus()
      })
      bar.append(input)

      const pre = document.createElement('pre')
      const code = document.createElement('code')
      pre.append(code)
      dom.append(bar, pre)

      return {
        dom,
        contentDOM: code,
        update(next) {
          if (next.type !== current.type) return false
          current = next
          if (document.activeElement !== input) input.value = next.attrs.language ?? ''
          return true
        },
        stopEvent: event => bar.contains(event.target as globalThis.Node),
        ignoreMutation: m => m.type !== 'selection' && bar.contains(m.target),
      }
    }
  },
})

// Suggestions: languages the site already uses first, then common ones.
const COMMON = ['bash', 'c', 'cpp', 'css', 'diff', 'go', 'html', 'java', 'javascript', 'json', 'markdown', 'python', 'rust', 'shell', 'sql', 'text', 'toml', 'typescript', 'yaml']

export function fillLanguageList(list: HTMLDataListElement, used: string[]) {
  const all = [...new Set([...used, ...COMMON])]
  list.innerHTML = all.map(l => `<option value="${l.replace(/[^a-z0-9+#._-]/gi, '')}"></option>`).join('')
}
