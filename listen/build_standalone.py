#!/usr/bin/env python3
"""Build listen-standalone.html: one file with pdf.js and the app inlined.

The single file is for opening straight from the phone (Chrome, file:// URL)
when there is nowhere to host the app. It has no service worker, so it is not
installable as a real app icon; use the folder version for that.

    python3 build_standalone.py
"""
import base64
import pathlib
import re

HERE = pathlib.Path(__file__).parent
OUT = HERE / "listen-standalone.html"

html = (HERE / "index.html").read_text(encoding="utf-8")
pdfjs = (HERE / "vendor" / "pdf.min.js").read_text(encoding="utf-8")
worker = (HERE / "vendor" / "pdf.worker.min.js").read_text(encoding="utf-8")
app = (HERE / "app.js").read_text(encoding="utf-8")

if "</script" in pdfjs.lower() or "</script" in app.lower():
    raise SystemExit("inline script contains </script; escape it before inlining")

worker_b64 = base64.b64encode(worker.encode("utf-8")).decode("ascii")

# no manifest / icons when opened from the filesystem
html = re.sub(r'\s*<link rel="manifest"[^>]*>', "", html)
# OCR needs the tesseract worker, wasm core and trained data, which cannot live inside
# one file: the single-file build leaves OCR out and the app says so.
html = re.sub(r'\s*<script src="vendor/ocr/tesseract.min.js"></script>', "", html)
html = re.sub(r'\s*<link rel="icon"[^>]*>', "", html)
html = re.sub(r'\s*<link rel="apple-touch-icon"[^>]*>', "", html)
html = html.replace("<title>Listen — PDF to speech</title>",
                    "<title>Listen — PDF to speech (offline file)</title>")

boot = """
<script id="pdfjs-worker-b64" type="text/plain">%s</script>
<script>
/* single-file build: the pdf.js worker is a blob made from the inlined source.
   If Chrome refuses to start a worker from a file:// page, pdf.js falls back to
   running it on the main thread. */
(function () {
  var el = document.getElementById('pdfjs-worker-b64');
  var b64 = el.textContent.trim();
  el.parentNode.removeChild(el);
  window.__LISTEN_NO_OCR = true;
  try {
    var bin = atob(b64), bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    window.__PDF_AUDIO_WORKER_SRC__ = URL.createObjectURL(new Blob([bytes], { type: 'text/javascript' }));
  } catch (e) {
    window.__PDF_AUDIO_WORKER_SRC__ = '';
  }
})();
</script>
<script>%s</script>
""" % (worker_b64, app)

html = html.replace('<script src="vendor/pdf.min.js"></script>', "<script>%s</script>" % pdfjs)
html = html.replace('<script src="app.js"></script>', boot)

OUT.write_text(html, encoding="utf-8")
print("wrote %s (%.2f MB)" % (OUT, OUT.stat().st_size / 1048576))
