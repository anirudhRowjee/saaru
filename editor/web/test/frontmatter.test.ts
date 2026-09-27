import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readFields, setField } from '../src/frontmatter'
import { splitFrontmatter } from '../src/markdownDoc'

const dubaiFm = splitFrontmatter(readFileSync(join(__dirname, 'fixtures', 'dubai22-part1.md'), 'utf8')).frontmatter

// Every line other than the ones listed must be unchanged.
function changedLines(before: string, after: string) {
  const a = before.split('\n'), b = after.split('\n')
  return { removed: a.filter(l => !b.includes(l)), added: b.filter(l => !a.includes(l)) }
}

describe('frontmatter fields', () => {
  it('reads the fields', () => {
    expect(readFields(dubaiFm)).toEqual({
      title: 'Dubai in Pictures - Part 1',
      date: '2022-06-27',
      description: 'Come with me to Dubai!',
      tags: ['travel', 'featured', 'photography'],
      collections: ['travel'],
      template: '',
      wip: false,
    })
  })

  it('changes only the edited line', () => {
    const out = setField(dubaiFm, 'title', 'Dubai: Part One')
    expect(changedLines(dubaiFm, out)).toEqual({ removed: ['title: Dubai in Pictures - Part 1'], added: ['title: "Dubai: Part One"'] })
    expect(readFields(out)!.title).toBe('Dubai: Part One')
  })

  it('edits a block list in place, keeping its indentation', () => {
    const out = setField(dubaiFm, 'tags', ['travel', 'photography', 'publish_to_rss'])
    expect(out).toContain('tags:\n  - travel\n  - photography\n  - publish_to_rss\n---')
    expect(out.replace(/tags:[\s\S]*---/, '')).toBe(dubaiFm.replace(/tags:[\s\S]*---/, ''))
  })

  it('keeps inline lists inline, with their quoting', () => {
    const fm = '---\ntitle: Saaru\ntags: ["rust", "tokio"]\nlink: x\n---\n'
    expect(setField(fm, 'tags', ['rust', 'tokio', 'ssg'])).toBe('---\ntitle: Saaru\ntags: ["rust", "tokio", "ssg"]\nlink: x\n---\n')
  })

  it('keeps quoting style of scalars', () => {
    expect(setField('---\ntitle: "Old"\n---\n', 'title', 'New')).toBe('---\ntitle: "New"\n---\n')
    expect(setField("---\ntitle: 'Old'\n---\n", 'title', "It's new")).toBe("---\ntitle: 'It''s new'\n---\n")
  })

  it('adds and removes keys', () => {
    const added = setField(dubaiFm, 'wip', true)
    expect(added.endsWith('  - photography\nwip: true\n---\n')).toBe(true)
    expect(readFields(added)!.wip).toBe(true)
    const removed = setField(dubaiFm, 'collections', [])
    expect(removed).not.toContain('collections')
    expect(removed).toContain('description: Come with me to Dubai!\ntags:')
  })

  it('leaves comments and unknown keys alone', () => {
    const fm = '---\n# my notes\ntitle: A # inline\nmeta:\n  og: x\ngithub: https://x\n---\n'
    expect(setField(fm, 'description', 'D')).toBe('---\n# my notes\ntitle: A # inline\nmeta:\n  og: x\ngithub: https://x\ndescription: D\n---\n')
    expect(setField(fm, 'title', 'B')).toBe('---\n# my notes\ntitle: B # inline\nmeta:\n  og: x\ngithub: https://x\n---\n')
  })

  it('refuses frontmatter the form cannot represent', () => {
    expect(readFields('---\ntitle: [unclosed\n---\n')).toBeNull()
    expect(readFields('no fences')).toBeNull()
    expect(setField('---\ntitle: [unclosed\n---\n', 'title', 'x')).toBe('---\ntitle: [unclosed\n---\n')
  })
})
