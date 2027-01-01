# pdf-audio

Turn a PDF or a web page into an MP3 you can listen to.

Free to run, no API key, no account, no sign-up. Speech comes from Microsoft
Edge's read-aloud voices through the `edge-tts` package, which needs nothing but
an internet connection.

Built for Indian English and Hindi: `en-IN-Prabhat`, `en-IN-Neerja`,
`hi-IN-Madhur` and `hi-IN-Swara`.

## What it does

- Reads a PDF page by page, in order, and speaks the whole thing.
- Or takes a URL, pulls the main article text out of the page, and speaks that.
- Splits long documents into chunks on paragraph and sentence boundaries, so a
  300-page book works the same as a two-page article.
- Switches voice automatically when the script changes: Devanagari text goes to
  the Hindi voice, Latin text to the English voice.
- Survives a bad network: a failed chunk is retried once, and if it still fails
  the run stops and names the failed chunk instead of quietly skipping it.
  Re-running the same command resumes from where it stopped. If you pass
  `--allow-partial`, it assembles only completed chunks and lists the omissions;
  that audio is incomplete.
- Checks its own work: the chunks are exact slices of the extracted text, so
  every character is spoken exactly once.

## Install (Windows with WSL2)

1. Open PowerShell and install WSL with Ubuntu, if you have not already:

   ```powershell
   wsl --install -d Ubuntu
   ```

   Reboot when it asks, then open "Ubuntu" from the Start menu and make a
   username and password.

2. Inside Ubuntu, install Python and ffmpeg (ffmpeg is only used to report the
   exact length of the finished MP3):

   ```bash
   sudo apt update
   sudo apt install -y python3 python3-venv python3-pip ffmpeg
   ```

3. Get the code and install the Python packages:

   ```bash
   git clone https://github.com/funnnkey/pdf-audio.git
   cd pdf-audio
   python3 -m venv .venv
   source .venv/bin/activate
   pip install -r requirements.txt
   ```

4. Run it on a PDF. In WSL2 your Windows files are under `/mnt/c/`, so a file on
   your Desktop is `/mnt/c/Users/<YourName>/Desktop/book.pdf`:

   ```bash
   python3 pdf_to_mp3.py /mnt/c/Users/YourName/Desktop/book.pdf
   ```

   That writes `book.mp3` next to the PDF. To keep the output in your Windows
   home instead, pass `-o`:

   ```bash
   python3 pdf_to_mp3.py book.pdf -o /mnt/c/Users/YourName/Desktop/book.mp3
   ```

5. Copy the MP3 to your phone and listen. In WSL2 you can also open it straight
   from Windows Explorer, or from PowerShell: `explorer.exe .`

### If you are not on Windows

Same steps minus WSL2: Python 3.9 or newer, then
`pip install -r requirements.txt`. On macOS, `brew install ffmpeg` for the
duration readout.

## Commands

```bash
# A PDF, English male voice (the default)
python3 pdf_to_mp3.py book.pdf

# Choose the output file
python3 pdf_to_mp3.py book.pdf -o chapter1.mp3

# A web page
python3 pdf_to_mp3.py https://example.com/some-article -o article.mp3

# Hindi
python3 pdf_to_mp3.py book.pdf --lang hindi

# Female voice
python3 pdf_to_mp3.py book.pdf --voice female

# Sanskrit (uses the Hindi voice, see the caveat below)
python3 pdf_to_mp3.py gita.pdf --lang sanskrit

# Only part of a PDF
python3 pdf_to_mp3.py book.pdf --start-page 20 --end-page 40

# Slow it down a little
python3 pdf_to_mp3.py book.pdf --rate "-10%"

# If some chunks keep failing, explicitly assemble only the completed chunks
python3 pdf_to_mp3.py book.pdf --allow-partial

# See what text the tool found, without making audio
python3 pdf_to_mp3.py book.pdf --dump-text book.txt
```

Useful flags:

| Flag | What it does |
| --- | --- |
| `-o, --output` | Output MP3 path. Default: the input name with `.mp3` |
| `--lang` | `english` (default), `hindi`, `sanskrit` |
| `--voice` | `male` (default) or `female` |
| `--no-auto-voice` | Keep one voice for the whole document instead of switching per chunk by script |
| `--rate` | Speaking rate, e.g. `"+10%"`, `"-10%"` |
| `--max-chars` | Characters per chunk, default 2400 |
| `--jobs` | Parallel speech requests, default 4. Higher is faster, up to a point |
| `--start-page` / `--end-page` | Read only part of a PDF |
| `--keep-parts` | Keep the per-chunk MP3s (useful when debugging) |
| `--fresh` | Ignore a cached partial run and start over |
| `--allow-partial` | Assemble completed chunks if some speech requests fail. Missing sections are omitted, and their chunk numbers are printed. Without this flag, the tool stops and keeps the completed chunks so you can retry. |

## Voices

| `--lang` | `--voice male` | `--voice female` |
| --- | --- | --- |
| `english` | `en-IN-PrabhatNeural` | `en-IN-NeerjaNeural` |
| `hindi` | `hi-IN-MadhurNeural` | `hi-IN-SwaraNeural` |
| `sanskrit` | `hi-IN-MadhurNeural` | `hi-IN-SwaraNeural` |

Every chunk is checked for its script: if a chunk is mostly Devanagari it is
spoken by the Hindi voice, if mostly Latin by the English voice, whatever
`--lang` says. So an English book with a Hindi quote reads both correctly. Use
`--no-auto-voice` to turn that off.

## Limits and caveats

- **Sanskrit**: Edge's read-aloud service has no Sanskrit voice. `--lang
  sanskrit` maps to the Hindi voice and prints a warning. Pronunciation is
  approximate, not correct Sanskrit.
- **Scanned PDFs do not work.** If a PDF is page images with no text layer, the
  tool says so and stops. OCR is not included. Run `ocrmypdf` first and convert
  the OCR'd file. (OCR of Devanagari is unreliable in the free tools, so a
  scanned Sanskrit or Hindi book is a poor fit.)
- **Text inside images, charts and tables is not read.** Only the PDF's text
  layer is spoken. Tables come out as a stream of numbers and words, which does
  not sound good.
- **Long books take a while.** Speech is generated faster than real time, but a
  full book is hours of audio. See the timings below. Use `--jobs 6` or `8` to
  speed it up.
- **It needs an internet connection** for every chunk; nothing is generated
  offline.
- **This uses an unofficial endpoint.** `edge-tts` talks to the same service the
  Edge browser's read-aloud uses. It is free and needs no key, but Microsoft
  could change or restrict it at any time, and long automated use may be rate
  limited. It is meant for personal listening, not for mass-producing audio.
- **No PDF password support.** Remove the password first.

## URL input: what works, what does not

Fetching a URL runs the page through `trafilatura`, which finds the article body
and drops navigation, footers, cookie banners, sidebars and comment sections.

Works well:

- Blog posts and personal sites (tested on paulgraham.com, danluu.com)
- News articles on sites that serve their text in the HTML
- Documentation pages (tested on the Python docs)
- arXiv abstract pages, and URLs that point straight at a PDF (those are read as
  PDFs)
- Long-form essays, plain HTML books (tested on the Gutenberg HTML of *Moby
  Dick*, 1.2 million characters, cleanly extracted)

Messy or broken:

- **JavaScript-rendered pages.** If the text only appears after scripts run, the
  fetched HTML has nothing to read. The tool says it could not find article text.
- **Paywalled pages** (news subscriptions, Medium member stories): you get the
  teaser, not the article.
- **Sites that block automated requests** (some return 403 or 429 to anything
  that is not a browser). Wikipedia rate-limited the test machine, for example.
  From a normal home connection it usually works.
- **Homepages, index pages, forums and comment threads.** A news homepage gives
  you a pile of headlines; a Hacker News thread gives you almost nothing,
  because the interesting part is in the comments. Point the tool at one article,
  not a front page.
- **Cookie walls and consent interstitials** that replace the article until you
  click.
- **Tables, code blocks, math and multi-column layouts** come out as jumbled
  text.

If a URL comes out badly, `--dump-text out.txt` shows exactly what was extracted,
which makes it obvious whether the problem is the page or the tool.

## How the chunking works

1. The text layer is extracted page by page and normalised: line breaks inside a
   paragraph become spaces, hyphenated line breaks are rejoined, repeated spaces
   are collapsed.
2. The text is cut into chunks of at most `--max-chars`, always at a paragraph
   break if one is available, otherwise at a sentence end, otherwise at a word
   boundary.
3. Every chunk is an exact slice of the text, so joining the chunks reproduces
   the document byte for byte. The script checks this before it starts, which is
   what makes "nothing is dropped, nothing is repeated, the last chunk is not
   truncated" a property of the design rather than a hope.
4. Each chunk becomes one MP3, generated in parallel, then the MP3s are joined in
   order into the final file.
5. Progress is cached in `.pdf_to_mp3_cache/`. Interrupt it, run the same command
   again, and only the missing chunks are generated. Parts are written to a
   temporary name and renamed when complete, so a killed run never leaves a
   half-written chunk that looks finished.

## Measured runs

| Document | Pages | Text | Audio | Wall clock |
| --- | --- | --- | --- | --- |
| *Think Python 2e* (244-page born-digital PDF) | 244 | 445,133 chars, 192 chunks | Partial: 37,915 s (10.53 h), 189/192 chunks | Not measured |

The Edge speech service began throttling the test machine's IP during the long run. Chunks 6, 10 and 191 were not generated, so the audio omits those sections; chunk 191 is the book's final index tail (about 3 minutes). The earlier test artifact was assembled from the cached completed chunks. The tool now offers `--allow-partial` to make that choice explicit: it assembles only completed chunks, prints the missing chunk numbers, and returns a partial result. Without the flag, it refuses to assemble and keeps the parts for a retry. Partial audio is not a complete reading of the source.

The URL-to-MP3 smoke test used [*Writing, Briefly*](https://paulgraham.com/writing44.html): 2,757 extracted characters (479 whitespace-separated words) in 2 chunks. The MP3 lasted 206.88 seconds, decoded fully with ffmpeg, and had a mean volume of -16.6 dB (peak -1.6 dB), so it was audible rather than silent. That is about 139 words per minute.


## Requirements

- Python 3.9+
- `pypdf`, `edge-tts`, `trafilatura`, `requests`, `readability-lxml`
  (`pip install -r requirements.txt`)
- `ffmpeg`/`ffprobe` optional, for the exact audio length in the summary

## Cost

Nothing. No API key, no subscription, no usage limit to pay for. It uses free
public voices over an internet connection.

## License

MIT. See `LICENSE`.
