#!/usr/bin/env python3
"""
pdf_to_mp3.py - turn a PDF (or a web page) into an MP3 audiobook.

Free and keyless: speech comes from Microsoft Edge's read-aloud service via the
edge-tts package. No API key, no account, no cost.

Usage:
    python3 pdf_to_mp3.py book.pdf
    python3 pdf_to_mp3.py book.pdf -o book.mp3 --lang english
    python3 pdf_to_mp3.py https://example.com/article -o article.mp3
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import math
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

# ---------------------------------------------------------------------------
# Voices
# ---------------------------------------------------------------------------

VOICES = {
    "english": {"male": "en-IN-PrabhatNeural", "female": "en-IN-NeerjaNeural"},
    "hindi": {"male": "hi-IN-MadhurNeural", "female": "hi-IN-SwaraNeural"},
    # Edge's read-aloud service has no Sanskrit voice. Hindi is the closest
    # available match; pronunciation of Sanskrit will be approximate.
    "sanskrit": {"male": "hi-IN-MadhurNeural", "female": "hi-IN-SwaraNeural"},
}

DEVANAGARI = re.compile(r"[\u0900-\u097F]")
LATIN = re.compile(r"[A-Za-z]")


def pick_voice(lang: str, gender: str) -> str:
    return VOICES[lang][gender]


def voice_for_chunk(chunk: str, lang: str, gender: str, auto: bool) -> tuple[str, str]:
    """Return (voice, language-used-for-this-chunk)."""
    if not auto or lang == "sanskrit":
        return pick_voice(lang, gender), lang
    deva = len(DEVANAGARI.findall(chunk))
    latin = len(LATIN.findall(chunk))
    if deva + latin == 0:
        return pick_voice(lang, gender), lang
    # Majority script wins, so a stray English term inside Hindi (or a stray
    # Devanagari word inside English) does not flip the whole chunk.
    if deva >= latin and lang == "english":
        return pick_voice("hindi", gender), "hindi"
    if latin > deva and lang == "hindi":
        return pick_voice("english", gender), "english"
    return pick_voice(lang, gender), lang


# ---------------------------------------------------------------------------
# Text extraction
# ---------------------------------------------------------------------------

class ExtractionError(RuntimeError):
    pass


def extract_pdf_text(path: Path, start_page: int | None, end_page: int | None) -> str:
    try:
        from pypdf import PdfReader
    except ImportError:
        raise ExtractionError("pypdf is not installed. Run: pip install -r requirements.txt")

    try:
        reader = PdfReader(str(path))
    except Exception as exc:  # unreadable / encrypted / not really a PDF
        raise ExtractionError(f"Could not open PDF {path.name}: {exc}")

    if reader.is_encrypted:
        try:
            reader.decrypt("")
        except Exception:
            raise ExtractionError(
                f"{path.name} is password-protected. Remove the password first."
            )

    total = len(reader.pages)
    if total == 0:
        raise ExtractionError(f"{path.name} has no pages.")

    first = 1 if start_page is None else max(1, start_page)
    last = total if end_page is None else min(total, end_page)
    if first > last:
        raise ExtractionError(f"--start-page {first} is after --end-page {last}.")

    pieces = []
    for page_no in range(first, last + 1):
        try:
            text = reader.pages[page_no - 1].extract_text() or ""
        except Exception:
            text = ""
        pieces.append(text)
        if page_no % 50 == 0:
            print(f"  extracted {page_no}/{last} pages", flush=True)

    raw = "\n\n".join(pieces)
    if len(raw.strip()) < 100 and (last - first + 1) > 3:
        raise ExtractionError(
            "No text layer found: this PDF looks like a scan (page images only). "
            "This tool does not do OCR, so it cannot read scanned books. "
            "Run OCR first (e.g. ocrmypdf book.pdf book-ocr.pdf) and try again."
        )
    if not raw.strip():
        raise ExtractionError("No text could be extracted from this PDF.")
    return raw


def fetch_url_text(url: str) -> str:
    """Fetch a page and pull out its main readable text."""
    try:
        import requests
        import trafilatura
    except ImportError:
        raise ExtractionError(
            "URL input needs requests and trafilatura. Run: pip install -r requirements.txt"
        )

    headers = {
        "User-Agent": (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
            "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
        ),
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
    }
    try:
        resp = requests.get(url, headers=headers, timeout=30, allow_redirects=True)
        resp.raise_for_status()
    except Exception as exc:
        raise ExtractionError(
            f"Could not fetch {url}: {exc}\n"
            "       Some sites block automated requests (403/429). Open the page in a "
            "browser, save it, or paste the text into a .txt file and convert that."
        )

    ctype = resp.headers.get("content-type", "").lower()
    if "application/pdf" in ctype or url.lower().endswith(".pdf"):
        tmp = Path("/tmp/_pdf_to_mp3_url.pdf")
        tmp.write_bytes(resp.content)
        print(f"  URL is a PDF, extracting text from {len(resp.content) // 1024} KB", flush=True)
        return extract_pdf_text(tmp, None, None)

    text = None
    for opts in (
        dict(include_comments=False, include_tables=False, include_formatting=False),
        dict(include_comments=False, include_tables=False, include_formatting=False,
             favor_recall=True),
    ):
        text = trafilatura.extract(resp.text, url=url, **opts)
        if text and len(text.strip()) >= 200:
            break

    if not text or len(text.strip()) < 200:
        # Some old-school pages (no <p> tags, just <br>) defeat trafilatura.
        try:
            from readability import Document
            from bs4 import BeautifulSoup

            summary_html = Document(resp.text).summary()
            fallback = BeautifulSoup(summary_html, "html.parser").get_text("\n")
            if len(fallback.strip()) > (len(text.strip()) if text else 0):
                text = fallback
        except Exception:
            pass

    if not text or len(text.strip()) < 200:
        raise ExtractionError(
            "Could not find readable article text on that page. Pages that render "
            "their text with JavaScript, paywalled pages, and pages that are mostly "
            "navigation or images usually fail here. Try a plain article or blog post."
        )
    return text


# ---------------------------------------------------------------------------
# Cleaning and chunking
# ---------------------------------------------------------------------------

def normalize(text: str) -> str:
    """Tidy extraction noise without losing or reordering any words."""
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    text = text.replace("\u00ad", "")           # soft hyphens
    text = text.replace("\ufb01", "fi").replace("\ufb02", "fl")
    # Re-join words broken across lines: "exam-\nple" -> "example"
    text = re.sub(r"(\w)-\n(\w)", r"\1\2", text)
    # Single newlines inside a paragraph become spaces; blank lines stay.
    text = re.sub(r"[ \t]*\n[ \t]*(?!\n)", " ", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    text = re.sub(r"[ \t]{2,}", " ", text)
    text = text.strip()
    return text


SENTENCE_END = re.compile(r"[.!?\u0964][\"'\u2019\u201d)\]]?\s")


def chunk_text(text: str, max_chars: int) -> list[str]:
    """Split into chunks that are exact slices of `text`.

    Because every chunk is text[i:j] with no rewriting, "".join(chunks) == text
    by construction: nothing can be dropped, duplicated or reordered.
    """
    chunks: list[str] = []
    n = len(text)
    i = 0
    floor = max(1, max_chars // 2)  # never cut earlier than halfway
    while i < n:
        end = min(i + max_chars, n)
        if end < n:
            window_start = i + floor
            # 1) paragraph break
            para = text.rfind("\n\n", window_start, end)
            if para != -1:
                end = para + 2
            else:
                # 2) sentence end
                last = None
                for last in SENTENCE_END.finditer(text, window_start, end):
                    pass
                if last is not None:
                    end = last.end()
                else:
                    # 3) word boundary
                    space = text.rfind(" ", window_start, end)
                    if space != -1:
                        end = space + 1
        if end <= i:  # pathological input, never loop forever
            end = min(i + max_chars, n)
        chunks.append(text[i:end])
        i = end
    return chunks


# ---------------------------------------------------------------------------
# Speech
# ---------------------------------------------------------------------------

async def synth_chunk(text: str, voice: str, rate: str, out_path: Path) -> None:
    import edge_tts

    # Write to a temp name and rename, so a killed run can never leave a
    # half-written part that a later resume would treat as finished.
    tmp = out_path.with_suffix(".tmp")
    communicate = edge_tts.Communicate(text, voice, rate=rate)
    await communicate.save(str(tmp))
    os.replace(tmp, out_path)


async def run_tts(
    chunks: list[str],
    voices: list[str],
    rate: str,
    workdir: Path,
    jobs: int,
) -> tuple[list[int], list[int]]:
    """Synthesize every chunk. Returns (done_count, failed_chunk_numbers)."""
    sem = asyncio.Semaphore(jobs)
    done = 0
    failed: list[int] = []
    total = len(chunks)
    started = time.time()
    lock = asyncio.Lock()

    async def worker(number: int, text: str, voice: str) -> None:
        nonlocal done
        part = workdir / f"part_{number:05d}.mp3"
        if part.exists() and part.stat().st_size > 0:
            async with lock:
                done += 1
            return
        async with sem:
            for attempt in (1, 2):
                try:
                    await synth_chunk(text, voice, rate, part)
                    if part.stat().st_size == 0:
                        raise RuntimeError("empty audio returned")
                    async with lock:
                        done += 1
                        if done % 10 == 0 or done == total:
                            elapsed = time.time() - started
                            rate_now = done / elapsed if elapsed else 0
                            eta = (total - done) / rate_now if rate_now else 0
                            print(
                                f"  {done}/{total} chunks "
                                f"({elapsed:.0f}s elapsed, ~{eta:.0f}s left)",
                                flush=True,
                            )
                    return
                except Exception as exc:  # noqa: BLE001 - retry once, then report
                    if part.exists():
                        part.unlink(missing_ok=True)
                    if attempt == 1:
                        await asyncio.sleep(2)
                        continue
                    async with lock:
                        failed.append(number)
                        preview = text.strip().replace("\n", " ")[:60]
                        print(
                            f"  chunk {number} failed twice: {type(exc).__name__}: {exc}\n"
                            f"    text starts: {preview!r}",
                            file=sys.stderr,
                            flush=True,
                        )

    await asyncio.gather(*(worker(i + 1, c, v) for i, (c, v) in enumerate(zip(chunks, voices))))
    return done, sorted(failed)


# ---------------------------------------------------------------------------
# Audio assembly
# ---------------------------------------------------------------------------

def probe_duration(path: Path) -> float | None:
    ffprobe = shutil.which("ffprobe")
    if not ffprobe:
        return None
    try:
        out = subprocess.run(
            [ffprobe, "-v", "error", "-show_entries", "format=duration",
             "-of", "csv=p=0", str(path)],
            capture_output=True, text=True, timeout=120,
        )
        return float(out.stdout.strip())
    except Exception:
        return None


def assemble(workdir: Path, parts: list[int], out_path: Path) -> None:
    """Concatenate MP3 parts in order. All parts share one codec, so raw
    concatenation of the frames is valid and keeps the timing exact."""
    tmp_out = out_path.with_suffix(out_path.suffix + ".tmp")
    with tmp_out.open("wb") as fh:
        for number in parts:
            part = workdir / f"part_{number:05d}.mp3"
            with part.open("rb") as src:
                shutil.copyfileobj(src, fh, 1024 * 256)
    tmp_out.replace(out_path)


def estimate_duration_from_size(path: Path) -> float:
    # edge-tts default output is 24 kHz mono MP3 at 48 kbit/s = 6000 bytes/s.
    return path.stat().st_size / 6000.0


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

def cache_dir_for(source_id: str, lang: str, gender: str, rate: str, max_chars: int) -> Path:
    key = json.dumps(
        {"src": source_id, "lang": lang, "gender": gender, "rate": rate,
         "max_chars": max_chars},
        sort_keys=True,
    )
    digest = hashlib.sha1(key.encode()).hexdigest()[:16]
    return Path(".pdf_to_mp3_cache") / digest


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Turn a PDF or a web page into an MP3 audiobook (free, no API key).",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=(
            "examples:\n"
            "  python3 pdf_to_mp3.py book.pdf\n"
            "  python3 pdf_to_mp3.py book.pdf -o book.mp3 --lang hindi --voice female\n"
            "  python3 pdf_to_mp3.py https://example.com/post -o post.mp3\n"
        ),
    )
    parser.add_argument("input", help="Path to a PDF, or an http(s) URL")
    parser.add_argument("-o", "--output", help="Output MP3 path (default: <name>.mp3)")
    parser.add_argument(
        "--lang", default="english",
        choices=["english", "hindi", "sanskrit"],
        help="Language of the document (default: english)",
    )
    parser.add_argument(
        "--voice", default="male", choices=["male", "female"],
        help="Voice gender for the chosen language (default: male)",
    )
    parser.add_argument(
        "--no-auto-voice", action="store_true",
        help="Do not switch voice per chunk by script; use --lang everywhere",
    )
    parser.add_argument("--rate", default="+0%", help='Speech rate, e.g. "+10%%" or "-10%%"')
    parser.add_argument("--max-chars", type=int, default=2400, help="Max characters per chunk")
    parser.add_argument("--jobs", type=int, default=4, help="Parallel speech requests (default: 4)")
    parser.add_argument("--start-page", type=int, help="First page of the PDF to read")
    parser.add_argument("--end-page", type=int, help="Last page of the PDF to read")
    parser.add_argument("--keep-parts", action="store_true", help="Keep per-chunk MP3 parts")
    parser.add_argument("--dump-text", metavar="FILE",
                        help="Save the extracted, cleaned text to FILE and stop (no audio)")
    parser.add_argument("--fresh", action="store_true", help="Ignore any cached partial run")
    parser.add_argument(
        "--allow-partial", action="store_true",
        help="Assemble available chunks when speech chunks are missing; omitted sections stay missing",
    )
    args = parser.parse_args()

    t_start = time.time()

    is_url = args.input.lower().startswith(("http://", "https://"))
    source_path = None if is_url else Path(args.input).expanduser()

    if is_url:
        out_path = Path(args.output) if args.output else Path(
            re.sub(r"[^A-Za-z0-9]+", "-", args.input.split("//", 1)[1])[:60].strip("-") + ".mp3"
        )
        source_id = args.input
    else:
        if not source_path.exists():
            print(f"error: no such file: {source_path}", file=sys.stderr)
            return 1
        out_path = Path(args.output) if args.output else source_path.with_suffix(".mp3")
        source_id = f"{source_path.resolve()}:{source_path.stat().st_size}"
        if args.start_page or args.end_page:
            source_id += f":{args.start_page}-{args.end_page}"

    print(f"Input:  {args.input}")
    print(f"Output: {out_path}")

    # --- cache / resume -----------------------------------------------------
    workdir = cache_dir_for(source_id, args.lang, args.voice, args.rate, args.max_chars)
    if args.fresh and workdir.exists():
        shutil.rmtree(workdir)
    workdir.mkdir(parents=True, exist_ok=True)
    manifest = workdir / "manifest.json"

    chunks: list[str] | None = None
    text_len = 0
    cached: dict | None = None
    if manifest.exists() and not args.dump_text:
        try:
            cached = json.loads(manifest.read_text())
            if (cached.get("chunks") and cached.get("text_sha1")
                    and len(cached["chunks"]) == cached.get("chunk_count")):
                chunks = list(cached["chunks"])
        except Exception:
            chunks = None

    if chunks is None:
        # --- text -----------------------------------------------------------
        print("Reading text...", flush=True)
        try:
            if is_url:
                raw = fetch_url_text(args.input)
            elif source_path.suffix.lower() == ".pdf":
                raw = extract_pdf_text(source_path, args.start_page, args.end_page)
            elif source_path.suffix.lower() in (".txt", ".md"):
                raw = source_path.read_text(encoding="utf-8", errors="replace")
            else:
                print(f"error: unsupported file type {source_path.suffix!r} "
                      f"(use .pdf, .txt or a URL)", file=sys.stderr)
                return 1
        except ExtractionError as exc:
            print(f"error: {exc}", file=sys.stderr)
            return 1

        text = normalize(raw)
        if len(text) < 50:
            print("error: almost no text found in this document.", file=sys.stderr)
            return 1
        text_len = len(text)

        if args.dump_text:
            Path(args.dump_text).write_text(text, encoding="utf-8")
            print(f"Text saved to {args.dump_text} ({len(text):,} characters). No audio made.")
            return 0

        chunks = chunk_text(text, args.max_chars)
        if "".join(chunks) != text:
            print("error: internal chunking check failed (text would be lost).", file=sys.stderr)
            return 1

        manifest.write_text(json.dumps({
            "source": source_id, "lang": args.lang, "voice": args.voice,
            "rate": args.rate, "max_chars": args.max_chars,
            "chunk_count": len(chunks), "text_len": text_len,
            "text_sha1": hashlib.sha1(text.encode()).hexdigest(),
            "chunks": chunks,
        }, indent=2))
    else:
        joined = "".join(chunks)
        if hashlib.sha1(joined.encode()).hexdigest() != cached.get("text_sha1"):
            print("error: the saved chunks do not match their checksum; "
                  "re-run with --fresh", file=sys.stderr)
            return 1
        text_len = cached.get("text_len", len(joined))
        print(f"Reusing the text from an earlier run ({len(chunks):,} chunks, "
              f"checksum ok) in {workdir}")

    if args.lang == "sanskrit":
        print("warning: there is no Sanskrit voice available, so the Hindi voice is used.\n"
              "         Pronunciation of Sanskrit will be approximate.", flush=True)

    auto = not args.no_auto_voice
    voices: list[str] = []
    for chunk in chunks:
        voice, _lang_used = voice_for_chunk(chunk, args.lang, args.voice, auto)
        voices.append(voice)

    print(f"Text:   {text_len:,} characters, {len(chunks):,} chunks "
          f"(max {args.max_chars} chars each)")
    print("Voices: " + ", ".join(f"{v} x{voices.count(v)}" for v in sorted(set(voices))))

    already = sum(1 for i in range(1, len(chunks) + 1)
                  if (workdir / f"part_{i:05d}.mp3").exists())
    if already:
        print(f"Resuming: {already}/{len(chunks)} chunks already done in {workdir}")

    # --- speech -------------------------------------------------------------
    print(f"Generating speech ({args.jobs} parallel requests)...", flush=True)
    t_tts = time.time()
    asyncio.run(run_tts(chunks, voices, args.rate, workdir, args.jobs))
    tts_seconds = time.time() - t_tts

    completed = [
        i for i in range(1, len(chunks) + 1)
        if (workdir / f"part_{i:05d}.mp3").is_file()
        and (workdir / f"part_{i:05d}.mp3").stat().st_size > 0
    ]
    completed_set = set(completed)
    missing = [i for i in range(1, len(chunks) + 1) if i not in completed_set]
    if missing and not args.allow_partial:
        print(
            f"error: {len(missing)} of {len(chunks)} chunks are missing: {missing[:20]}"
            f"{'...' if len(missing) > 20 else ''}\n"
            f"       Finished parts are kept in {workdir}. Run the same command again "
            f"to resume; only the missing chunks are regenerated. To assemble the "
            f"available chunks and omit the missing sections, pass --allow-partial.",
            file=sys.stderr,
        )
        return 2
    if not completed:
        print("error: no completed speech chunks are available to assemble.", file=sys.stderr)
        return 2
    if missing:
        print(
            f"warning: partial audio will omit {len(missing)} of {len(chunks)} chunks; "
            f"missing chunk numbers: {missing}",
            file=sys.stderr,
            flush=True,
        )

    # --- assemble -----------------------------------------------------------
    print("Assembling MP3...", flush=True)
    assemble(workdir, completed, out_path)

    duration = probe_duration(out_path) or estimate_duration_from_size(out_path)
    elapsed = time.time() - t_start
    size_mb = out_path.stat().st_size / (1024 * 1024)

    print("\nDone.")
    print(f"  audio length : {duration/3600:.2f} h ({duration/60:.1f} min, {duration:.0f} s)")
    print(f"  file         : {out_path} ({size_mb:.1f} MB)")
    print(f"  text         : {text_len:,} characters in {len(chunks):,} chunks")
    if missing:
        print(f"  omitted      : chunks {missing}")
    print(f"  conversion   : {elapsed/60:.1f} min wall clock "
          f"({elapsed/max(duration,1):.2f}x realtime, speech {tts_seconds/60:.1f} min)")

    if not args.keep_parts:
        shutil.rmtree(workdir, ignore_errors=True)
    else:
        print(f"  parts kept in: {workdir}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
