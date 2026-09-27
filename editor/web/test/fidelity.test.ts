import { afterEach, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Editor } from '@tiptap/core'
import { editorExtensions } from '../src/extensions'
import { loadMarkdown, saveAndRebaseline, saveMarkdown } from '../src/fidelity'
import type { PhotoAttr } from '../src/photoGroup'

const fixture = (name: string) => readFileSync(join(__dirname, 'fixtures', name), 'utf8')
let editor: Editor

const makeEditor = () => (editor = new Editor({ element: document.createElement('div'), extensions: editorExtensions() }))
afterEach(() => editor?.destroy())

function groups(ed: Editor) {
  const out: { pos: number; photos: PhotoAttr[] }[] = []
  ed.state.doc.forEach((node, pos) => {
    if (node.type.name === 'photoGroup') out.push({ pos, photos: node.attrs.photos })
  })
  return out
}

describe('load/save fidelity', () => {
  for (const name of ['dubai22-part1.md', 'dubai22-part2.md']) {
    it(`saves ${name} unchanged when nothing was edited`, () => {
      const src = fixture(name)
      const post = loadMarkdown(makeEditor(), src)
      expect(saveMarkdown(editor, post)).toBe(src)
    })
  }

  it('parses every photo group in the post into a photoGroup node', () => {
    const src = fixture('dubai22-part2.md')
    loadMarkdown(makeEditor(), src)
    const photos = groups(editor).flatMap(g => g.photos)
    expect(photos.length).toBe((src.match(/!\[/g) ?? []).length)
    expect(photos.find(p => p.url.endsWith('14KU2L3.jpg'))?.caption).toBe('Africa')
  })

  it('only rewrites the edited photo group', () => {
    const src = fixture('dubai22-part2.md')
    const post = loadMarkdown(makeEditor(), src)
    const target = groups(editor).find(g => g.photos.some(p => p.url.endsWith('KT5XPJQ.jpg')))!
    const photos = target.photos.map(p => (p.caption === 'Iran' ? { ...p, caption: 'Iran pavilion' } : p))
    editor.view.dispatch(
      editor.state.tr.setNodeMarkup(target.pos, undefined, { ...editor.state.doc.nodeAt(target.pos)!.attrs, photos }),
    )
    const out = saveMarkdown(editor, post)
    expect(out).toBe(src.replace('_Iran_', '_Iran pavilion_'))
  })

  it('only rewrites the edited paragraph', () => {
    const src = fixture('dubai22-part1.md')
    const post = loadMarkdown(makeEditor(), src)
    let pos = -1
    editor.state.doc.forEach((node, p) => {
      if (pos < 0 && node.textContent.startsWith('Checking in was surprisingly fast')) pos = p
    })
    editor.chain().setTextSelection(pos + 1).insertContent('Honestly, ').run()
    expect(saveMarkdown(editor, post)).toBe(src.replace('Checking in was', 'Honestly, Checking in was'))
  })

  it('inserts new photo groups in the post style', () => {
    const src = '---\ntitle: t\n---\n\nHello there.\n'
    const post = loadMarkdown(makeEditor(), src)
    editor.commands.insertContentAt(editor.state.doc.content.size, {
      type: 'photoGroup',
      attrs: {
        photos: [
          { url: 'https://img.example/a.jpg', alt: 'photo', caption: 'First', captionDelim: '_' },
          { url: 'https://img.example/b.jpg', alt: 'photo', caption: '', captionDelim: '_' },
        ],
      },
    })
    expect(saveMarkdown(editor, post)).toBe(
      '---\ntitle: t\n---\n\nHello there.\n\n![photo](https://img.example/a.jpg) _First_\n![photo](https://img.example/b.jpg)\n',
    )
  })

  it('keeps raw HTML blocks and tables verbatim', () => {
    const src = '# T\n\n<div class="sidenote">\n  hi\n</div>\n\n| a | b |\n|---|---|\n| 1 | 2 |\n'
    const post = loadMarkdown(makeEditor(), src)
    const types: string[] = []
    editor.state.doc.forEach(n => n.content.size || n.isAtom ? types.push(n.type.name) : null)
    expect(types).toEqual(['heading', 'rawBlock', 'rawBlock'])
    expect(saveMarkdown(editor, post)).toBe(src)
  })

  it('diffs the second save against the first', () => {
    const src = fixture('dubai22-part1.md')
    let post = loadMarkdown(makeEditor(), src)
    const edit = (from: string, to: string) => {
      let pos = -1
      editor.state.doc.forEach((node, p) => {
        if (pos < 0 && node.textContent.includes(from)) pos = p + 1 + node.textContent.indexOf(from)
      })
      editor.chain().setTextSelection({ from: pos, to: pos + from.length }).insertContent(to).run()
    }
    edit('Checking in', 'Check-in')
    const first = saveAndRebaseline(editor, post)
    post = first.post
    expect(first.markdown).toBe(src.replace('Checking in', 'Check-in'))
    edit('No comment.', 'No comment!')
    const second = saveMarkdown(editor, post)
    expect(second).toBe(first.markdown.replace('No comment.', 'No comment!'))
    // An edited paragraph that was hard-wrapped is saved as one line.
    edit('Boarding went', 'Boarding was')
    expect(saveMarkdown(editor, post)).toContain(
      'Boarding was on very peacefully. The flight was for around four hours or so, and I was intent',
    )
  })

  it('shows wrapped lines as one flowing paragraph without touching untouched source', () => {
    const src = 'A long line that was\nwrapped by prettier.\n\n> 12:22 IST\\\n> Takeoff went as usual.\n\n```\ncode\nlines\n```\n'
    const post = loadMarkdown(makeEditor(), src)
    expect(editor.state.doc.child(0).textContent).toBe('A long line that was wrapped by prettier.')
    expect(editor.state.doc.child(2).textContent).toBe('code\nlines')
    expect(saveMarkdown(editor, post)).toBe(src)
  })

  it('changing a code block language only rewrites its fence', () => {
    const src = 'Intro text\nwrapped here.\n\n```\nfn main() {}\n```\n\nOutro.\n'
    const post = loadMarkdown(makeEditor(), src)
    let pos = -1
    editor.state.doc.forEach((node, p) => {
      if (node.type.name === 'codeBlock') pos = p
    })
    editor.view.dispatch(editor.state.tr.setNodeMarkup(pos, undefined, { ...editor.state.doc.nodeAt(pos)!.attrs, language: 'rust' }))
    expect(saveMarkdown(editor, post)).toBe(src.replace('```\nfn', '```rust\nfn'))
  })
})
