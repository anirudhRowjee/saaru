# The live editor (`saaru --live-editor`)

A local WYSIWYG editor for saaru posts, built for image-heavy ones like travel logs. Drop images in, write captions and text around them, and it saves plain markdown into your site's `src/`. Images are converted, stripped of EXIF (including GPS), resized, and uploaded to an R2 bucket for you.

It runs inside saaru, on a background thread, when you pass `--live-editor`. It never touches saaru's rendering: saaru's live reload re-renders each post when it's saved, and the result shows in the preview pane.

## Setup

```bash
cd editor/web && npm install && npm run build   # builds the UI that gets embedded in saaru
cd ../.. && cargo build --release                 # saaru, with the editor built in
```

`editor/` is a library crate in saaru's workspace. If `editor/web/dist` hasn't been built, saaru still builds (with a warning), and the editor serves a page explaining how to build the UI.

### R2

Add an `editor` block to your site's `.saaru.json` (saaru ignores it):

```json
"editor": {
  "r2_bucket": "my-photos",
  "public_base_url": "https://img.example.com",
  "key_prefix": "images",
  "max_edge_px": 2400,
  "jpeg_quality": 85,
  "new_post_dir": "blog/experiences"
}
```

`public_base_url` is wherever the bucket is publicly served: a custom domain or its `r2.dev` URL. `new_post_dir` is the folder the "Travel post" preset uses.

Credentials come from the environment, or a `.env` in the site directory or the current directory. They use the same names as r2fs:

```
ACCOUNT_ID=...
ACCESS_KEY_ID=...
ACCESS_KEY_SECRET=...
```

Keep that `.env` out of git. Without R2 configured the editor still works; it just shows a banner and refuses uploads.

## Running

```bash
saaru --base-path ~/internethome --live-editor
```

This runs saaru with live reload on :3000 and the editor at `http://localhost:3001`, which opens in your browser. Both stop when saaru does.

The preview pane shows saaru's rendered page, loaded through the editor's own server. Everything other than the editor's own pages (`/`, `/assets/…`, `/api/…`) is passed through to saaru unchanged, including `/static/…` and the live-reload channel. Because the preview is then on the same origin as the editor, the editor can scroll it. The editor is always on `localhost` (opening `127.0.0.1:3001` redirects there) because Imgur refuses images on `127.0.0.1` pages.

**Sync scroll** (on by default, toggle in the top bar) keeps both panes at the same place, whichever one you scroll. It pairs up blocks (headings and paragraphs by text, images by URL, code by its first line) and interpolates between them, so images and code that render at different heights don't make the panes drift. It only follows scrolling you do, not the browser's own adjustments as images load. When the preview reloads after a save, it comes back to where you are.

## Posts

**Post details** (above the text) is a form for the frontmatter: title, date, description, tags and collections (with suggestions from your other posts), template, and toggles for **Featured** (the `featured` tag, which puts the post on the homepage), **In the RSS feed** (`publish_to_rss`), and **WIP**. WIP is only a note: saaru doesn't hide WIP posts. Edits change only the lines of the field you touch, keeping its style (quotes, inline or one-per-line lists); everything else in the frontmatter stays as it was. **Raw YAML** under the form edits the text directly.

The post list shows every post, newest first, filterable by collection. "New post" creates one in any folder with any tags and collections; the "Travel post" preset fills in the travel defaults.

## What it writes

Images are written the way the existing posts do it: one paragraph per group, one image per line, each with an optional italic caption, on the same line or the next:

```md
![Boulders at sunrise](https://img.example.com/images/blog/experiences/hampi/510787356d-img-0042.jpg) _Boulders at sunrise_
![image](https://img.example.com/images/blog/experiences/hampi/823e276182-img-0043.jpg)
```

- **Existing posts:** blocks you didn't touch are written back byte for byte, so a caption fix is a one-line diff. A paragraph you edit is re-serialized, and hard-wrapped lines in it get unwrapped.
- **Raw HTML and tables:** blocks the editor doesn't model (the `<section id="photos">` photo wall, sidenotes, tables) show as editable raw source and are kept verbatim.
- **Anything the editor can't rewrite faithfully also opens as raw source.** When a post is opened, every block is rendered with saaru's own renderer twice: once as written, once as the editor would rewrite it. If the HTML differs, the block is edited as raw source instead. Across the current site that's 56 of 2,295 blocks: footnotes, task lists, lists numbered from 0, some nested lists.
- **Saves saaru would crash on are refused:** broken frontmatter, a missing template, or a non-`YYYY-MM-DD` date on an RSS post.

## What happens to images

1. HEIC is converted to JPEG with macOS's built-in `sips`, so it only works on macOS.
2. The EXIF rotation is applied, and the image is shrunk to fit `max_edge_px`.
3. The image is re-encoded. PNG stays PNG; everything else becomes JPEG. This drops all EXIF/GPS metadata but keeps the colour profile, which matters for iPhone P3 photos.
4. GIFs (which may be animated) and SVGs (diagrams) skip steps 1–3 and are uploaded unchanged.
5. It's uploaded as `{key_prefix}/{post path}/{content-hash}-{name}.{ext}`, e.g. `images/blog/experiences/hampi/510787356d-img-0042.jpg`, with a one-year immutable cache header. Dropping the same image again reuses the existing object.

Site-relative images already in posts (`/static/...`) are shown from saaru's server, as on the site.

Images dropped together form one group, **in the order they were taken**: capture times are read from the photos' EXIF in your browser before upload (JPEG and HEIC; images without a date go last). If a drop spans several days, a **Split into days** button puts each day in its own group under a date heading, which you can rename (for example to "Day 3"). Undo with ⌘Z.

Drag a photo to reorder it, or drag it into another group; this works with mouse and touch. The **Grid** toggle in the top bar shows photos as compact thumbnails, which is handy for captioning and ordering big batches. Enter or Tab in a caption moves to the next caption, and Enter on a group's last caption continues writing below it. Uploads show their progress (percentage, then "Processing…" while the server converts the image and pushes it to R2). You can keep captioning while they run, and you can't save until they finish; failed uploads get a Retry button.

## Writing

Markdown you type or paste turns into formatting: `> ` starts a quote, `# ` a heading, `- ` a list, and `[text](url)` becomes a link as you type the closing `)`. A bare URL becomes a link when you type a space after it. Pasted markdown is parsed too (from a text or code editor, or a terminal), but pasting from a web page keeps the page's own formatting, and pasting into a code block stays literal. Press Enter on an empty line to leave a quote or list. **⌘K** (or the 🔗 button) opens a link field for the selection or the word under the cursor; leave it empty to remove a link.

## Code blocks

Code is syntax-highlighted as you type, with highlight.js in the same "Gruvbox light, hard" theme the site uses; blocks without a language are auto-detected, as on the site. Each code block has a language field in its top-right corner, which sets the ```` ```language ```` fence the site's highlighter uses. It suggests the languages your posts already use, most-used first, then common ones; any other name works too. Enter or Escape returns to the end of the code. The `</>` toolbar button turns the current line into a code block.

## Cleaning up unused images

Removing an image from a post never deletes it from R2: undo would break, the live site keeps showing it until you redeploy, and another post might use it. Instead, **Unused images** (top of the post list) lists every object under `key_prefix` that no post in `src/` mentions, as thumbnails grouped by post. Tick the ones to delete and confirm. Before deleting, the server re-checks each key against the posts and refuses if any is in use. If you removed an image from a published post, redeploy first.

## Developing

```bash
cd editor/web && npm run dev      # UI with hot reload on :5173, proxying /api to saaru --live-editor on :3001
npm test                          # markdown round-trip and editor tests
cd ../.. && cargo test -p saaru-edit   # paths, validation, image pipeline, R2 keys
```

`R2_ENDPOINT=http://127.0.0.1:9000` points uploads at any S3-compatible server, such as MinIO, for testing.
