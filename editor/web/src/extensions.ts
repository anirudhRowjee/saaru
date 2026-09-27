import type { Extensions } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import Image from '@tiptap/extension-image'
import { Markdown } from '@tiptap/markdown'
import { CodeBlockWithLanguage } from './codeBlock'
import { MarkdownInput } from './markdownInput'
import { PhotoGroup } from './photoGroup'
import { BlockIds, RawBlock, RawTable } from './rawBlock'

// The editor schema, shared by the app and the tests.
export function editorExtensions(extra: Extensions = []): Extensions {
  return [
    StarterKit.configure({ link: { openOnClick: false }, codeBlock: false }),
    CodeBlockWithLanguage,
    Image.configure({ inline: true }),
    PhotoGroup,
    RawBlock,
    RawTable,
    BlockIds,
    Markdown,
    MarkdownInput,
    ...extra,
  ]
}
