# Listen — read a PDF aloud on your phone

A single-page web app for Chrome on Android. Pick a PDF from the phone (or paste a link), and the
phone's own speech engine reads it out. Nothing is uploaded, there is no server, no API key and no
account. Add it to the home screen and it opens like an app, offline.

This is the phone version. The desktop tool in this repo (`pdf_to_mp3.py`) still makes real MP3
files with Edge TTS; the phone app cannot, see "What it does not do".

## What it does

- Extracts text in the browser with pdf.js, page by page, so a long book does not freeze the tab.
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
- **No OCR.** A scanned PDF (pages that are pictures of text) has no text layer and comes out empty.
  The app says so plainly instead of reading nothing.
- **Sanskrit has no Android voice.** The संस्कृत option reads Devanagari with the Hindi voice and
  says so in the app. Pronunciation is approximate.
- **Pasted links often fail.** Most sites block a page from fetching their PDFs (cross-origin).
  Downloading the PDF and picking it from the phone always works.
- Playback can pause when the phone locks or Chrome goes to the background. That is Chrome's
  behaviour, not the app's.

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
| `manifest.webmanifest`, `sw.js`, `icons/` | Install-to-home-screen and offline cache |
| `build_standalone.py` | Builds `listen-standalone.html` from the files above |
| `listen-standalone.html` | The same app as one 1.7 MB file, for opening from the phone's storage |

## How it was tested

Chrome 159 at a 390×844 phone viewport: a real 15-page PDF (arXiv 1706.03762) extracted to 496
sentences in 0.8 s; a 120-page book to 3968 sentences in 2.3 s with no frame longer than 17 ms;
playback start, auto-advance, pause, resume, sentence skip, language switch, speed, saved position
across a reload, a Devanagari PDF, and a scanned PDF (correctly reported as having no text layer).

Not tested on a physical Android phone, and real audio output could not be heard in the build
environment (the Linux Chrome used for testing has no TTS voices). On a phone, the voices come from
the Android speech engine: English (`en-IN`) and Hindi (`hi-IN`) are normally installed.
