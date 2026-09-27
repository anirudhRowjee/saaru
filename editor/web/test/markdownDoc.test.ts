import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  joinBody,
  matchPhotoGroupParagraph,
  parsePhotoGroup,
  serializePhotoGroup,
  splitBody,
  splitFrontmatter,
} from '../src/markdownDoc'

const fixture = (name: string) => readFileSync(join(__dirname, 'fixtures', name), 'utf8')
const FIXTURES = ['dubai22-part1.md', 'dubai22-part2.md']

describe('splitBody', () => {
  for (const name of FIXTURES) {
    it(`round-trips ${name} byte for byte`, () => {
      const src = fixture(name)
      const { frontmatter, body } = splitFrontmatter(src)
      expect(frontmatter.startsWith('---\n')).toBe(true)
      expect(frontmatter + joinBody(splitBody(body))).toBe(src)
    })
  }

  it('keeps odd spacing and trailing whitespace', () => {
    const body = '\n\n# Hi\n\n\n\npara one\nline two\n\n- a\n- b\n\n\n'
    expect(joinBody(splitBody(body))).toBe(body)
  })
})

describe('parsePhotoGroup', () => {
  const photo = (url: string, caption = '') => ({ url, alt: 'Imgur', caption, captionDelim: '_' as const })

  it('parses a single image with a wrapped caption', () => {
    expect(parsePhotoGroup('![Imgur](https://x/a.jpg) _look at how narrow\nthese streets can be_')).toEqual({
      photos: [photo('https://x/a.jpg', 'look at how narrow these streets can be')],
    })
  })

  it('parses multi-image groups with a caption on the last image', () => {
    expect(parsePhotoGroup('![Imgur](https://x/1.jpg)\n![Imgur](https://x/2.jpg) _two_')).toEqual({
      photos: [photo('https://x/1.jpg'), photo('https://x/2.jpg', 'two')],
    })
  })

  it('parses a caption per image', () => {
    const g = parsePhotoGroup(
      '![Imgur](https://x/1.jpg) _India_\n![Imgur](https://x/2.jpg) _Africa_\n![Imgur](https://x/3.jpg)',
    )
    expect(g?.photos.map(p => p.caption)).toEqual(['India', 'Africa', ''])
  })

  it('accepts a caption on the line after its image', () => {
    const g = parsePhotoGroup('![](/static/images/mr.png)\n_An example of [a cluster](https://x.org)_')
    expect(g?.photos).toEqual([{ url: '/static/images/mr.png', alt: '', caption: 'An example of [a cluster](https://x.org)', captionDelim: '_' }])
    expect(parsePhotoGroup('![a](u)\n\n_not a caption_')).toBeNull()
  })

  it('keeps intra-word underscores in captions', () => {
    expect(parsePhotoGroup('![a](u) _my snake_case caption_')?.photos[0].caption).toBe('my snake_case caption')
  })

  it('rejects paragraphs with other text', () => {
    expect(parsePhotoGroup('Look ![a](u) here')).toBeNull()
    expect(parsePhotoGroup('![a](u) some trailing text')).toBeNull()
    expect(parsePhotoGroup('![a](u) __bold__')).toBeNull()
    expect(parsePhotoGroup('![a](u)![b](v)')).toBeNull()
  })

  it('serializes in the post style', () => {
    const g = { photos: [photo('https://img/1.jpg'), photo('https://img/2.jpg', 'Dune buggies')] }
    expect(serializePhotoGroup(g)).toBe('![Imgur](https://img/1.jpg)\n![Imgur](https://img/2.jpg) _Dune buggies_')
  })

  for (const name of FIXTURES) {
    it(`recognises every image in ${name} as part of a photo group`, () => {
      const src = fixture(name)
      const blocks = splitBody(splitFrontmatter(src).body).blocks
      const groups = blocks.map(b => matchPhotoGroupParagraph(b.raw)).filter(g => g !== null)
      const inGroups = groups.reduce((n, g) => n + g!.data.photos.length, 0)
      expect(inGroups).toBe((src.match(/!\[/g) ?? []).length)
      // Unedited groups serialize back to their exact source when captions don't wrap.
      for (const b of blocks) {
        const g = parsePhotoGroup(b.raw)
        if (g && !b.raw.includes('_\n') && !/[^_\n]\n[^!]/.test(b.raw)) expect(serializePhotoGroup(g)).toBe(b.raw)
      }
    })
  }
})
