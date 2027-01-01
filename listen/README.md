# Listen — read a PDF aloud on your phone

A single-page web app for Chrome on Android. Pick a PDF or a .txt from the phone (or paste a link), and the
phone's own speech engine reads it out. Nothing is uploaded, there is no server, no API key and no
account. Add it to the home screen and it opens like an app, offline.

This is the phone version. The desktop tool in this repo (`pdf_to_mp3.py`) still makes real MP3
files with Edge TTS; the phone app cannot, see "What it does not do".

## What it does

- Extracts text in the browser with pdf.js, page by page, so a long book does not freeze the tab.
- Rebuilds the reading order from the page geometry, so a two-column textbook is read down one
  column and then the other, not across the gutter (see "Getting the words right").
- **OCR** for a scanned PDF or a damaged text layer, run on the phone with tesseract.js: up to 50
  pages at a time, with a page-by-page progress bar and a stop button (see "OCR").
- Reads it aloud with the phone's built-in speech engine (`speechSynthesis`).
- Language switch: **English**, **हिंदी**, **संस्कृत**.
- Big one-handed controls: play/pause in the middle of the bottom bar, previous/next sentence,
  speed (1×, 1.25×, 1.5×, 0.8×).
- Follows along: the sentence being spoken is highlighted and the text scrolls to it.
- Remembers where you stopped, per document. Reopen the app and it offers "Resume" with the page and
  percentage, even without opening the file again (the text is kept in IndexedDB on the phone).
- Keeps the screen awake while it reads (Screen Wake Lock).

## What it does not do

- **It does not save an MP3.** Chrome's speech engine will not hand over its audio: there is no
  stream to record, so on-device MP3 would need a server or a native app. Reading aloud is the
  feature.
- **OCR is capped at 50 pages.** It runs on the phone and takes minutes per chapter; a 1 853-page
  book would take hours and would be killed by the browser long before it finished. OCR a chapter at
  a time, or OCR the whole book once on a computer.
- **OCR is not in the single-file build.** `listen-standalone.html` cannot carry the OCR worker, the
  wasm engine and the language data, so it says OCR is unavailable and reads text-layer PDFs only.
- **It will not read a damaged text layer.** Some Hindi PDFs (calibre conversions, old fonts) store
  Devanagari as scrambled Latin characters or lose the matras. The words in the file are then not the
  words on the page, so the app detects that and stops instead of reading nonsense aloud.
- **Sanskrit has no Android voice.** The संस्कृत option reads Devanagari with the Hindi voice and
  says so in the app. Pronunciation is approximate.
- **Pasted links often fail.** Most sites block a page from fetching their PDFs (cross-origin).
  Downloading the PDF and picking it from the phone always works.
- Playback can pause when the phone locks or Chrome goes to the background. That is Chrome's
  behaviour, not the app's.

## Getting the words right

pdf.js hands back text in content-stream order, which for a real textbook is not the order a person
reads. Everything after that is done here, in `app.js`:

- **Lines and columns.** Items are grouped into lines by baseline, and lines are split where a wide
  gap separates two blocks on the same baseline. A two-column page is found from its vertical
  channel (counted per x, so a full-width title does not hide it), and each band of the page is read
  down the left column and then down the right. A line that spans the channel — a title, a section
  rule, a full-width figure — is read in its own place.
- **Hyphenated line breaks.** A line ending in `-` is joined to the next one, across a page break
  too. Real compounds keep their hyphen (`self-`, `non-`, `state-of-the-`, anything already
  hyphenated before the break).
- **Running heads, footers, page numbers.** Lines near the top and bottom of the page are compared
  across pages; anything that repeats (with numbers normalised) is furniture and is dropped, as are
  standalone page numbers and roman folios. Learned per document, never hardcoded.
- **Junk that hurts speech.** Ligatures (`ﬁ` → `fi`), soft hyphens, zero-width characters, bullets,
  superscript footnote markers, bracket citation numbers, URLs, e-mail runs, DOI strings, rules and
  lines with no letters at all.
- **Sentences.** Split on `.`, `?`, `!`, `।`, `॥`, but not after `Dr.`, `e.g.`, `Fig.`, `Rs.`, an
  initial (`A. P. J.`), a section number (`3.2.1`), or before a lowercase word. Decimals and Indian
  numbering (`1,50,000.50`) stay in one piece. Stray fragments are glued to their neighbour so the
  voice does not stop and start on one word.

## Chapters

After extraction the app looks for chapter headings and, when it finds them, opens a contents screen
before playback: tap a chapter and the reading starts there.

- Headings are scored, not matched one by one: a candidate earns points for a chapter word
  (`Chapter 1`, `CHAPTER ONE`, `अध्याय 1`), a number (`1.`, `2.4`, Devanagari `१४६.`), a larger font
  than the page's body text, a short line and a position near the top of a page.
- An accepted list has to be an increasing sequence, so a page of stray numbers cannot become a
  chapter list. Worded chapters need 3 or more; numbered headings need 4 or more sub-numbered
  (`4.1`) entries, or 6 or more single-level entries in a document that also has a contents page.
  Anything else reports **no chapters found** and the app reads from the start as before.
- A contents page is recognised (dot leaders, or right-aligned folios on their own line) and is not
  taken as chapters.
- Front matter is skipped by default: with chapters found, playback starts at chapter 1, and the
  contents screen keeps a row for the front matter if you want it.
- The contents screen shows the count ("Chapters found: 6"), each chapter's page, percentage and a
  rough length in minutes. A chapter's length never runs past the time left in the book, and the
  minutes are rounded the honest way (about 12, not 11.6). The reader has a **Chapters** button to jump anywhere, and tapping any
  sentence in the text panel moves the reading there, so a wrong list never traps you.
- The saved position now records the chapter as well, so the resume card says which chapter you
  stopped in.

## Text files

A cleaned-up book is usually a `.txt`, so the app takes those too: pick one from the phone or paste a
link, and it reads it with the same cleanup, sentence splitting, chapter detection, contents screen,
saved position and language chips as a PDF.

- Read as UTF-8. A byte-order mark is dropped and CRLF or lone CR line endings are treated as newlines.
- Lines that are exactly `[[page 155]]` become page breaks, so a book that was OCR'd page by page
  keeps its page structure, and the reader, the progress and the chapter list all use those numbers.
- A file with no page markers is split into pages of about 2,400 characters at a sentence end, so a
  file that is one enormous line with no line breaks still reads in order and never becomes one
  utterance.
- 40 MB is the limit. A bigger file is cut at 40 MB, and the app says so on the home screen and names
  the page it stopped at; nothing is dropped silently.
- A book whose section numbers restart (सूक्त १ in every मण्डल of the Rigved) gets every heading in
  page order, and the contents line says so in plain words: how many sections were found, and that
  the numbering restarts.

## OCR

When a PDF has no text layer (a scan) or a text layer that is scrambled (some calibre-converted
Hindi books), the app offers **OCR this PDF** automatically. Press **Home** with any document loaded
and the same card is there anyway, so OCR is one tap away for any PDF that reads badly but not badly
enough to trigger the automatic offer.

- Runs `tesseract.js` in the page: the page is drawn to a canvas at 200 dpi, recognised, and the
  result goes through the same cleanup as text-layer PDFs (ligatures, hyphen breaks, sentence
  splitting), so the reader, the saved position and the voice all work the same way.
- Language follows the chip: English → `eng`, हिंदी → `hin`, संस्कृत → `san`. The trained data is
  fetched only when OCR is switched on (1.1 MB for Hindi, 4.1 MB for English, 12.4 MB for Sanskrit),
  so the normal path stays a 1.7 MB app.
- Up to 50 pages per run, with a progress bar that moves page by page, the page count on screen, and
  a Stop button. The warning that it takes minutes and needs the screen on is in the card before you
  start.
- Measured on a server CPU with the same wasm engine: 2.0 s per page for `san`, 3.1 s for `hin` on a
  300-dpi page, 240–280 MB of memory. Expect roughly 3–5× that on a phone, so about 10 s a page.

## Run it

### On a phone, from a hosted folder (real home-screen app)

1. Put this folder on a static host. With GitHub Pages: repo → Settings → Pages → deploy from
   branch `main`, folder `/listen` (or move these files to `docs/`).
2. Open `https://<user>.github.io/<repo>/listen/` in Chrome on the phone.
3. Chrome menu → **Add to Home screen** / **Install app**. It then opens full screen, and the
   service worker keeps it working offline.

`file://` does not allow a service worker, so a home-screen icon only becomes a real installed app
over https.

### On a phone, with no hosting at all

Copy `listen-standalone.html` to the phone and open it in Chrome (address bar:
`file:///sdcard/Download/listen-standalone.html`). One file, everything inlined, works offline. It
cannot register a service worker, so "Add to Home screen" makes a shortcut rather than an installed
app, and Chrome may not keep its stored reading position on `file://`.

### On a computer, to try it

```
python3 -m http.server 8000     # in this folder
# open http://localhost:8000
```

## Files

| File | What it is |
| --- | --- |
| `index.html` | The app screen and styles |
| `app.js` | Extraction, sentence splitting, playback, saved position |
| `vendor/pdf.min.js`, `vendor/pdf.worker.min.js` | pdf.js 3.11.174 (Apache-2.0), bundled so nothing loads from a CDN |
| `vendor/ocr/` | tesseract.js 5.1.1 (Apache-2.0): `tesseract.min.js`, `worker.min.js`, the wasm core, and `lang/{eng,hin,san}.traineddata` from tessdata_fast |
| `manifest.webmanifest`, `sw.js`, `icons/` | Install-to-home-screen and offline cache |
| `build_standalone.py` | Builds `listen-standalone.html` from the files above |
| `listen-standalone.html` | The same app as one 1.7 MB file, for opening from the phone's storage |

## How it was tested

Chrome at a 390×844 phone viewport, against a small corpus of real PDFs with the failure shapes a
textbook hits, comparing the old extraction with this one sentence for sentence:

| PDF | Shape | Old | New |
| --- | --- | --- | --- |
| Attention Is All You Need (arXiv 1706.03762, 15 pp) | two columns, LaTeX hyphenation, ligatures | 496 sentences, 13 broken hyphen fragments, 8 page numbers, 8 e-mail/URL runs read aloud | 400 sentences, 0 of each |
| BERT (arXiv 1810.04805, 16 pp) | two columns, column-interleaved stream | 1128 sentences, 293 broken hyphen fragments, 11 e-mail runs | 645 sentences, 2, 0 |
| GPT-3 (arXiv 2005.14165, 75 pp) | two columns, long tables | 2772 sentences, 50 page numbers, 15 hyphen fragments | 2234 sentences, 0, 1 |
| Two-column test page (built) | deliberately interleaved stream, hyphenated breaks, running head, folio | reads across the gutter: "Reading order matters when a page is The right column follows the left in set in two…" | reads down the left column, then the right; "information" rejoined |
| Textbook page (built) | figure + caption, running head, page numbers, `ﬁ` ligature, soft hyphen, URL, e-mail, footnote marker | keeps the running head and both page numbers, reads the URL and the e-mail out loud | drops all of them, `ﬁrst` → `first`, `cooperate` spelled out |
| Rigved Hindi (1853 pp, calibre) | text layer with scrambled Devanagari | 43 052 sentences of mixed Latin-Extended and Devanagari characters, 1 852 watermark lines | 45 693, watermark stripped, and the damaged-text check stops playback |
| RUDRAM scan (24 pp) | no text layer, watermark only | 24 sentences of "3VESBN" | nothing: reported as scanned images |

Also checked: a 1853-page book extracts in 7.6 s in Node with the same code; the Devanagari check
stays quiet on a clean Hindi PDF and fires on the scrambled one.

OCR, run in Chrome on the same 390×844 viewport: the scanned RUDRAM (English, Latin script) gave
11 sentences for 2 pages; three pages of the Rigved OCR'd with `san` gave clean Devanagari
("ऋग्वेद", "गंगा सहाय शर्मा", "व्याकरणाचार्य") where the text layer held "Ēशासक", "शमाμ".

Not tested on a physical Android phone, and real audio output could not be heard in the build
environment (the Linux Chrome used for testing has no TTS voices). On a phone, the voices come from
the Android speech engine: English (`en-IN`) and Hindi (`hi-IN`) are normally installed.
