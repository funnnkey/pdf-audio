/* Listen — read a PDF aloud on the phone.
 * Everything runs in the page: pdf.js extracts text, window.speechSynthesis speaks it.
 * No network calls except the PDF link the user pastes in.
 */
(function () {
  'use strict';

  var pdfjsLib = window.pdfjsLib;
  var $ = function (id) { return document.getElementById(id); };

  if (!pdfjsLib) {
    document.getElementById('home').innerHTML =
      '<div class="fatal">pdf.js did not load, so this page cannot read PDFs. Re-download the app folder.</div>';
    return;
  }
  pdfjsLib.GlobalWorkerOptions.workerSrc = window.__PDF_AUDIO_WORKER_SRC__ || 'vendor/pdf.worker.min.js';

  var els = {
    home: $('home'), reader: $('reader'), toc: $('toc'), btnHome: $('btnHome'),
    tocTitle: $('tocTitle'), tocMeta: $('tocMeta'), tocList: $('tocList'),
    btnChapters: $('btnChapters'), btnTocStart: $('btnTocStart'), btnTocClose: $('btnTocClose'),
    btnPick: $('btnPick'), btnPickLabel: $('btnPickLabel'), fileInput: $('fileInput'),
    urlInput: $('urlInput'), btnOpenUrl: $('btnOpenUrl'),
    resumeCard: $('resumeCard'), resumeTitle: $('resumeTitle'), resumeMeta: $('resumeMeta'), btnResume: $('btnResume'),
    homeMsg: $('homeMsg'),
    docTitle: $('docTitle'), docMeta: $('docMeta'), bar: $('bar'),
    textPanel: $('textPanel'), readerMsg: $('readerMsg'),
    ocrHome: $('ocrHome'), ocrReader: $('ocrReader'),
    langNote: $('langNote'), status: $('status'),
    btnPlay: $('btnPlay'), btnPrev: $('btnPrev'), btnNext: $('btnNext'),
    btnSpeed: $('btnSpeed'), btnTextToggle: $('btnTextToggle')
  };

  var SPEEDS = [1, 1.25, 1.5, 0.8];
  var POS_KEY = 'listen.pos.v1';

  var S = {
    title: '', docKey: '', pages: 0,
    sentences: [], idx: 0, damaged: false, scanned: false, chapters: [], chapterNote: '',
    bytes: null, ocr: { running: false, stop: false, page: 0, total: 0, chars: 0 },
    playing: false, busy: false,
    lang: 'en', rate: 1,
    voices: [], voiceNote: '',
    wakeLock: null,
    retries: 0
  };

  /* ---------- small helpers ---------- */
  function tick(ms) { return new Promise(function (r) { setTimeout(r, ms || 0); }); }
  function setStatus(t) { els.status.textContent = t; }
  function fmtPct(i, n) { return n ? Math.round((i / n) * 100) : 0; }
  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]; }); }
  function homeMsg(html, kind) {
    els.homeMsg.innerHTML = html ? '<div class="' + (kind || 'warnbox') + '">' + html + '</div>' : '';
  }

  /* ---------- speech voices ---------- */
  function refreshVoices() {
    try { S.voices = window.speechSynthesis ? window.speechSynthesis.getVoices() : []; }
    catch (e) { S.voices = []; }
  }
  function pickVoice(lang) {
    var want = lang === 'en' ? ['en-in', 'en-gb', 'en-us', 'en'] : ['hi-in', 'hi'];
    var vs = S.voices.length ? S.voices : (window.speechSynthesis ? window.speechSynthesis.getVoices() : []);
    for (var w = 0; w < want.length; w++) {
      for (var i = 0; i < vs.length; i++) {
        var l = String(vs[i].lang || '').toLowerCase().replace('_', '-');
        if (l === want[w] || l.indexOf(want[w] + '-') === 0) return vs[i];
      }
    }
    return null;
  }
  function updateLangNote() {
    var v = pickVoice(S.lang);
    var all = S.voices.length || (window.speechSynthesis ? window.speechSynthesis.getVoices().length : 0);
    if (!all) {
      els.langNote.textContent = 'No speech voices on this device yet. If nothing speaks: Android Settings → Accessibility → Text-to-speech output.';
      return;
    }
    if (S.lang === 'sa') {
      els.langNote.textContent = v
        ? 'Sanskrit: read with the Hindi voice (' + v.name + '). There is no Sanskrit voice on Android, so pronunciation is approximate.'
        : 'Sanskrit: no Hindi voice found on this device yet, so it will use the default voice. Android has no Sanskrit voice.';
    } else if (!v) {
      els.langNote.textContent = (S.lang === 'hi' ? 'Hindi' : 'English') + ': no matching voice found on this device yet.';
    } else {
      els.langNote.textContent = 'Voice: ' + v.name + ' (' + v.lang + ')';
    }
  }
  if (window.speechSynthesis) {
    refreshVoices();
    window.speechSynthesis.addEventListener('voiceschanged', function () { refreshVoices(); updateLangNote(); });
    setTimeout(function () { refreshVoices(); updateLangNote(); }, 400);
  }

  /* ---------- PDF text extraction ----------
   * pdf.js hands back text items in content-stream order, which for textbooks and
   * two-column papers is column-interleaved and split mid-word at line ends. Everything
   * below rebuilds reading order from the item coordinates, then cleans the result for
   * speech: hyphenated line breaks rejoined, running heads/footers/page numbers dropped,
   * ligatures and web junk removed, sentences split without chopping at abbreviations.
   *
   * The functions between the "extraction core" markers are pure (no DOM, no pdf.js) so
   * the same code can be exercised against a test corpus in Node.
   */
  /* ==== extraction core ==== */
  var MAX_CHARS = 160;              // Chrome Android cuts long utterances (~15s); keep chunks short
  var SPACE_GAP = 0.18;             // gap (in ems) between two items that means a word space
  var EDGE_TOP = 0.91, EDGE_BOT = 0.09;   // page fractions treated as running-head/footer zones
  var REPEAT_SHARE = 0.35;          // an edge line repeating on this share of pages is furniture
  var REPEAT_MIN = 2;

  function isLatinLetter(c) {
    return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) ||
      (c >= 0x00c0 && c <= 0x024f) || (c >= 0x1e00 && c <= 0x1eff);
  }
  function isDev(c) { return c >= 0x0900 && c <= 0x097f; }

  /* Group text items into lines by baseline, then give each line its text and extent.
     Rotated items are margin stamps (the arXiv banner and friends), not body text. */
  function buildLines(items, pageW, pageH) {
    var raw = [], i;
    for (i = 0; i < items.length; i++) {
      var it = items[i];
      if (!it || typeof it.str !== 'string' || !it.str) continue;
      var tr = it.transform || [1, 0, 0, 1, 0, 0];
      var h = Math.abs(it.height || 0) || Math.abs(tr[3] || 0) || 10;
      var x = tr[4], y = tr[5], w = it.width || 0;
      raw.push({ s: it.str, x: x, x1: x + w, y: y, h: h, rot: Math.abs(tr[1]) > Math.abs(tr[0]) * 0.5 });
    }
    if (!raw.length) return [];

    // drop the rotated minority: a sideways stamp in the margin, not a reading line
    var upright = 0, sideways = 0;
    for (i = 0; i < raw.length; i++) { if (raw[i].rot) sideways++; else upright++; }
    if (sideways && upright >= sideways) raw = raw.filter(function (r) { return !r.rot; });
    if (!raw.length) return [];

    raw.sort(function (a, b) { return (b.y - a.y) || (a.x - b.x); });

    var groups = [], cur = null;
    for (i = 0; i < raw.length; i++) {
      var r = raw[i];
      if (!cur || Math.abs(r.y - cur.y) > Math.max(2.5, 0.5 * Math.max(r.h, cur.h))) {
        cur = { y: r.y, h: r.h, items: [r] };
        groups.push(cur);
      } else {
        cur.items.push(r);
        if (r.h > cur.h) cur.h = r.h;
      }
    }

    var out = [];
    for (i = 0; i < groups.length; i++) {
      var g = groups[i];
      g.items.sort(function (a, b) { return a.x - b.x; });
      var hs = g.items.map(function (t) { return t.h; }).sort(function (a, b) { return a - b; });
      var medH = hs[Math.floor(hs.length / 2)] || 10;

      // A wide horizontal gap on one baseline is two separate lines (body text next to a
      // footer, a table row, a marginal note), not one line. pdf.js often pads the gap with
      // a space item, so gaps are measured between the last real item and the next one.
      var segs = [], seg = null, lastEnd = null;
      for (var j = 0; j < g.items.length; j++) {
        var t = g.items[j];
        var blank = !t.s.trim();
        if (!blank && t.h < medH * 0.78 && t.s.replace(/\s/g, '').length <= 3 && !/[\p{L}]/u.test(t.s)) continue;
        if (!seg) { seg = { text: '', items: [], lastSpace: false }; segs.push(seg); lastEnd = null; }
        if (blank) { if (seg.text) { seg.text += ' '; seg.lastSpace = true; } continue; }
        var gap = lastEnd === null ? 0 : t.x - lastEnd;
        if (lastEnd !== null && gap > Math.max(12, medH * 1.5)) {
          seg = { text: '', items: [], lastSpace: false };
          segs.push(seg);
          gap = 0;
        }
        if (lastEnd !== null && !seg.lastSpace && gap > Math.max(1.2, medH * SPACE_GAP) && !/\s$/.test(seg.text)) seg.text += ' ';
        seg.text += t.s;
        seg.items.push(t);
        lastEnd = t.x1;
        seg.lastSpace = false;
      }

      for (var si = 0; si < segs.length; si++) {
        var sg = segs[si];
        var text = sg.text.replace(/\s+/g, ' ').trim();
        if (!text || !sg.items.length) continue;
        out.push({
          text: text,
          x0: sg.items[0].x,
          x1: sg.items[sg.items.length - 1].x1,
          y: g.y,
          h: medH,
          edge: (g.y >= pageH * EDGE_TOP) || (g.y <= pageH * EDGE_BOT)
        });
      }
    }
    return out;
  }

  /* A two-column page has a vertical channel that almost no line crosses. Counting
     crossings per x (rather than asking for empty space) keeps titles and full-width
     headings, which do span the channel, from hiding it. */
  function findGutter(lines, pageW) {
    var n = lines.length, i;
    if (n < 8) return null;
    var minX = Infinity, maxX = -Infinity;
    for (i = 0; i < n; i++) {
      if (lines[i].x0 < minX) minX = lines[i].x0;
      if (lines[i].x1 > maxX) maxX = lines[i].x1;
    }
    var span = maxX - minX;
    if (!(span > pageW * 0.45)) return null;

    var maxCross = Math.max(1, Math.floor(n * 0.15));
    var bestLen = 0, bestStart = -1, runStart = -1;
    for (var x = Math.ceil(minX); x <= Math.floor(maxX); x++) {
      var cross = 0;
      for (i = 0; i < n; i++) if (lines[i].x0 < x - 0.5 && lines[i].x1 > x + 0.5) cross++;
      if (cross <= maxCross) { if (runStart < 0) runStart = x; }
      else if (runStart >= 0) {
        if (x - runStart > bestLen) { bestLen = x - runStart; bestStart = runStart; }
        runStart = -1;
      }
    }
    if (runStart >= 0 && Math.floor(maxX) - runStart > bestLen) { bestLen = Math.floor(maxX) - runStart; bestStart = runStart; }
    if (bestLen < Math.max(9, pageW * 0.012)) return null;

    var gutter = bestStart + bestLen / 2;
    if (gutter < minX + span * 0.25 || gutter > maxX - span * 0.25) return null;

    var left = 0, right = 0, cross2 = 0;
    for (i = 0; i < n; i++) {
      if (lines[i].x1 <= gutter + 2) left++;
      else if (lines[i].x0 >= gutter - 2) right++;
      else cross2++;
    }
    if (left < n * 0.2 || right < n * 0.2) return null;
    if (cross2 > n * 0.2) return null;
    return { gutter: gutter, left: left, right: right, cross: cross2 };
  }

  /* Read a band of the page at a time: left column top-to-bottom, then right column.
     A line that spans the gutter (title, section rule, full-width figure) closes the
     band and is read in its own place. */
  function orderPageLines(lines, gutter) {
    if (!gutter) return lines.map(function (l, i) { l.newBlock = i === 0; return l; });
    var bands = [], band = { span: [], left: [], right: [] }, i;
    for (i = 0; i < lines.length; i++) {
      var l = lines[i];
      if (l.x0 < gutter.gutter - 2 && l.x1 > gutter.gutter + 2) {
        bands.push(band);
        bands.push({ span: [l], left: [], right: [] });
        band = { span: [], left: [], right: [] };
      } else if (l.x1 <= gutter.gutter + 2) band.left.push(l);
      else band.right.push(l);
    }
    bands.push(band);
    var out = [];
    for (i = 0; i < bands.length; i++) {
      var bd = bands[i], k;
      for (k = 0; k < bd.span.length; k++) { bd.span[k].newBlock = true; out.push(bd.span[k]); }
      for (k = 0; k < bd.left.length; k++) { bd.left[k].newBlock = k === 0; out.push(bd.left[k]); }
      for (k = 0; k < bd.right.length; k++) { bd.right[k].newBlock = k === 0; out.push(bd.right[k]); }
    }
    return out;
  }

  /* Words that really do carry a hyphen at a line break. Anything else that ends a line
     with "-" is a word broken by justification and is rejoined. */
  var HYPHEN_KEEP = /^(?:self|well|ill|non|cross|multi|semi|anti|pre|post|co|ex|all|half|full|long|short|high|low|mid|over|under|out|up|down|off|on|one|two|three|four|five|six|seven|eight|nine|ten|twenty|thirty|forty|fifty|hundred|thousand|part|vice|pro|quasi|pseudo|meta|micro|macro|mini|ultra|extra|infra|inter|intra|sub|super|trans|hyper|hypo|electro|neuro|socio|techno|state|cost|user|case|real|open|closed|end|top|bottom|left|right|front|back|north|south|east|west|father|mother|brother|sister|son|daughter|grand|great|step|foster|eco|bio|geo|photo|audio|video|tele|auto|nano|pico|mega|giga|kilo|milli|centi|deci|deca|hemi|demi|proto|neo|paleo|arch|the|and|of|to|in|by|for|with|from|per|first|second|third|world|india|indian|english|hindi|machine|deep|data|open|source|hard|soft|time|life|day|night|year|month|week|two|three|four|five|ten)$/i;

  /* Join the ordered lines of one page into running text. Paragraph breaks are what let
     sentences end where the author ended them instead of at every printed line. */
  function joinPageLines(lines, pageH) {
    var out = '', prev = null, i, rightEdge = 0, bodyH = 0, hs = [];
    for (i = 0; i < lines.length; i++) {
      if (lines[i].x1 > rightEdge) rightEdge = lines[i].x1;
      hs.push(lines[i].h);
    }
    hs.sort(function (a, b) { return a - b; });
    bodyH = hs[Math.floor(hs.length / 2)] || 10;
    for (i = 0; i < lines.length; i++) {
      var l = lines[i];
      if (!l.text) continue;
      if (!prev) { out = l.text; prev = l; continue; }
      var gap = prev.y - l.y;
      var para = !!l.newBlock ||
        gap > Math.max(prev.h, l.h) * 1.45 || gap < 0 ||
        l.h > bodyH * 1.15 || prev.h > bodyH * 1.15 ||          // a heading line stands alone
        (prev.x1 < rightEdge - prev.h * 2.5 && l.x0 > prev.x0 + prev.h * 0.8);
      out += (para ? '\n\n' : '\n') + l.text;
      prev = l;
    }
    return out;
  }

  function rejoinHyphens(text) {
    return String(text).replace(/([\p{L}][\u00ad\u002d\u2010\u2011])[ \t]*\n{1,2}[ \t]*([\p{L}][^\s]*)/gu,
      function (m, end, next) {
        var soft = end.charCodeAt(end.length - 1) === 0x00ad;
        var stem = end.slice(0, -1);
        if (soft) return stem + next;
        // a real compound keeps its hyphen: known prefix, or the rest is hyphenated too
        if (HYPHEN_KEEP.test(stem) || /[\u002d\u2010\u2011]/.test(stem) || /[\u002d\u2010\u2011]/.test(next)) return end + next;
        return stem + next;
      });
  }

  /* Everything that makes the speech engine read noise instead of words. */
  function cleanForSpeech(text) {
    var s = String(text || '');
    try { if (s.normalize) s = s.normalize('NFKC'); } catch (e) {}   // ligatures, full-width forms
    s = s
      .replace(/[\u00ad\u200b\ufeff\u180e]/g, '')
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ')
      .replace(/[|¦]+/g, ' ')
      .replace(/(?:https?:\/\/|www\.)\S+/gi, ' ')
      .replace(/[A-Za-z0-9._%+{}(),-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g, ' ')
      .replace(/\b10\.\d{4,9}\/\S+/g, ' ')
      .replace(/\[\s*\d+(?:\s*[,\u2013\u2014;-]\s*\d+)*\s*\]/g, ' ')
      .replace(/[\u2022\u00b7\u2023\u25aa\u25ab\u25e6\u25cf\u25cb\u25c6\u25c7\u25a0\u25a1\u25b8\u25ba\u25c4\u2605\u2606\u2713\u2714\u203b\u2020\u2021\u00a7\u00b6]/g, ' ');
    var lines = s.split('\n'), keep = [];
    for (var i = 0; i < lines.length; i++) {
      var ln = lines[i].replace(/[ \t\u00a0\u2000-\u200a]+/g, ' ').trim();
      if (!ln) continue;
      if (ln.length < 40 && !/[\p{L}]/u.test(ln)) continue;   // rules, numbers, stray symbols
      keep.push(ln);
    }
    s = keep.join('\n')
      .replace(/\s+([,.;:!?])/g, '$1')
      .replace(/([,;:])\1+/g, '$1')
      .replace(/([.!?])\1{2,}/g, '$1')
      .replace(/\.{4,}/g, '\u2026')
      .replace(/[ \t]{2,}/g, ' ')
      .trim();
    return s;
  }

  var ABBREV_RE = /^(?:mr|mrs|ms|dr|prof|sr|jr|st|smt|shri|sri|vs|etc|e\.g|i\.e|viz|cf|al|no|nos|fig|figs|eq|eqs|ref|refs|ch|sec|vol|vols|pp|p|ed|eds|approx|min|max|inc|ltd|co|corp|dept|univ|gov|rs|cm|mm|km|kg|mg|ml|hr|hrs|ft|lb|oz|dist|est|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec|mon|tue|wed|thu|fri|sat|sun|ak|up|mp|usa|uk|ie|resp|viz|ca|op|edn)$/i;

  function needsMerge(prev, next) {
    var p = prev.replace(/["'\u201d\u2019)\]]+$/, '');
    var last = (p.match(/\S+$/) || [''])[0];
    if (!/[.!?]$/.test(last)) return true;
    if (ABBREV_RE.test(last.replace(/\.$/, ''))) return true;               // Dr. / e.g. / Rs.
    if (/^[A-Z\u00c0-\u00dd]\.$/.test(last)) return true;                   // an initial: A. P. J.
    if (/^\d+\.$/.test(last) && /^\d/.test(next)) return true;              // 3.2.1 numbering
    if (/^[a-z\u00df-\u00ff]/.test(next)) return true;                      // sentence cannot start lowercase
    return false;
  }

  function chunkSentence(s) {
    if (s.length <= MAX_CHARS) return [s];
    var pieces = s.split(/(?<=[,;:\u2014\u2013)])\s+/), out = [], cur = '';
    for (var i = 0; i < pieces.length; i++) {
      var nx = cur ? cur + ' ' + pieces[i] : pieces[i];
      if (nx.length > MAX_CHARS && cur) { out.push(cur); cur = pieces[i]; }
      else cur = nx;
    }
    if (cur) out.push(cur);
    var final = [];
    for (i = 0; i < out.length; i++) {
      var p = out[i];
      while (p.length > MAX_CHARS) {
        var cut = p.lastIndexOf(' ', MAX_CHARS);
        if (cut < 40) cut = MAX_CHARS;
        final.push(p.slice(0, cut).trim());
        p = p.slice(cut).trim();
      }
      if (p) final.push(p);
    }
    return final;
  }

  function splitSentences(text) {
    var paras = String(text).split(/\n{2,}/), out = [];
    for (var pi = 0; pi < paras.length; pi++) {
      var toks = paras[pi].split(/\s+/), cur = '';
      for (var i = 0; i < toks.length; i++) {
        var t = toks[i];
        if (!t) continue;
        if (!cur) { cur = t; continue; }
        var ends = /[.!?\u0964\u0965]["'\u201d\u2019)\]]*$/.test(cur) && !/\.\.\.$/.test(cur);
        if (ends && !needsMerge(cur, t)) { out.push(cur); cur = t; }
        else cur += ' ' + t;
      }
      if (cur) out.push(cur);
    }
    var chunked = [];
    for (var j = 0; j < out.length; j++) {
      var parts = chunkSentence(out[j]);
      for (var k = 0; k < parts.length; k++) if (parts[k]) chunked.push(parts[k]);
    }
    // glue stray fragments ("2010).", "paragraph,") onto their neighbour: a one-word
    // utterance makes the voice stop and start again
    var res = [];
    for (var g = 0; g < chunked.length; g++) {
      var piece = chunked[g];
      if (piece.length < 18 && res.length) res[res.length - 1] += ' ' + piece;
      else res.push(piece);
    }
    return res;
  }

  /* Running heads, footers and page numbers: learned from repetition across pages. */
  function edgeKey(text) {
    return String(text).toLowerCase()
      .replace(/[0-9]+/g, '#')
      .replace(/[^\p{L}\p{N}#]+/gu, ' ')
      .trim();
  }
  var PAGE_NO_RE = /^[\s\-–—·.()\[\]]*(?:page|pg\.?|p\.)?[\s\-–—·.()\[\]]*\d{1,4}[\s\-–—·.()\[\]]*(?:(?:of|\/)\s*\d{1,4})?[\s\-–—·.()\[\]]*$/i;
  var ROMAN_RE = /^[\s\-–—·.()\[\]]*[ivxlcdm]{1,7}[\s\-–—·.()\[\]]*$/i;

  function isFurniture(line) {
    if (!line.edge) return false;
    if (PAGE_NO_RE.test(line.text) || ROMAN_RE.test(line.text)) return true;
    return false;
  }

  function learnEdgeKeys(pages) {
    var counts = Object.create(null), i, j;
    for (i = 0; i < pages.length; i++) {
      var seen = Object.create(null);
      for (j = 0; j < pages[i].lines.length; j++) {
        var l = pages[i].lines[j];
        if (!l.edge) continue;
        var k = edgeKey(l.text);
        if (!k || k.length < 2) continue;
        if (seen[k]) continue;
        seen[k] = 1;
        counts[k] = (counts[k] || 0) + 1;
      }
    }
    var need = Math.max(REPEAT_MIN, Math.ceil(pages.length * REPEAT_SHARE));
    var keep = Object.create(null);
    for (var key in counts) if (counts[key] >= need) keep[key] = 1;
    return keep;
  }

  /* ---------- chapter detection ----------
   * Headings are scored, not pattern-matched one by one: a candidate needs size,
   * a numbering or a chapter word, and the accepted list must be an increasing
   * sequence. Anything that does not clear that bar is reported as "no chapters"
   * rather than shown as a wrong list.
   */
  var NUM_WORD = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20 };
  var ROMAN = { i: 1, v: 5, x: 10, l: 50, c: 100, d: 500, m: 1000 };
  var CHAP_WORD = /^(chapter|chap\.?|\u0905\u0927\u094d\u092f\u093e\u092f|\u0938\u0942\u0915\u094d\u0924|\u092e\u0923\u094d\u0921\u0932|\u0905\u0937\u094d\u091f\u0915|\u0916\u0923\u094d\u0921|\u092a\u0930\u094d\u0935|\u092d\u093e\u0917|\u092a\u094d\u0930\u0915\u0930\u0923|unit|part)\s*([0-9\u0966-\u096f]{1,3}|[ivxlcdm]{1,7}|[a-z]{3,10})(?![0-9\u0966-\u096f])/i;
  var NUM_HEAD = /^([0-9\u0966-\u096f]{1,2}(?:\.[0-9\u0966-\u096f]{1,2}){0,2})[.)]?\s+\S/;

  function digitVal(ch) {
    var c = ch.charCodeAt(0);
    return (c >= 0x0966 && c <= 0x096f) ? c - 0x0966 : c - 48;
  }
  function parseNum(s) {
    if (s === null || s === undefined) return null;
    var str = String(s), i, m = /^([0-9\u0966-\u096f]+)/.exec(str);
    if (m) {
      var n = 0;
      for (i = 0; i < m[1].length; i++) n = n * 10 + digitVal(m[1][i]);
      return n;
    }
    var w = NUM_WORD[str.toLowerCase()];
    if (w) return w;
    if (/^[ivxlcdm]{1,7}$/i.test(str)) {
      var total = 0, prev = 0;
      for (i = str.length - 1; i >= 0; i--) {
        var v = ROMAN[str[i].toLowerCase()];
        if (!v) return null;
        total += v < prev ? -v : v;
        prev = Math.max(prev, v);
      }
      return total || null;
    }
    return null;
  }
  function normHead(s) {
    return String(s).toLowerCase().replace(/[^a-z0-9\u0900-\u097f]+/g, ' ').trim();
  }
  /* Books like the Rigved restart their section numbers (सूक्त १ in every मण्डल). Treat a
     sequence as sectioned when it climbs inside runs and only drops at a restart. */
  function runsWithRestarts(nums) {
    var runs = 0, up = 0, pairs = 0, i;
    for (i = 1; i < nums.length; i++) {
      if (nums[i] === null || nums[i - 1] === null) continue;
      pairs++;
      if (nums[i] > nums[i - 1]) up++;
      else if (nums[i] < nums[i - 1]) { runs++; }
    }
    return pairs >= 3 && runs >= 1 && up / pairs >= 0.75;
  }
  function isIncreasing(nums) {
    var up = 0, pairs = 0;
    for (var i = 1; i < nums.length; i++) {
      if (nums[i] === null || nums[i - 1] === null) continue;
      pairs++;
      if (nums[i] > nums[i - 1]) up++;
    }
    return pairs >= 2 && up / pairs >= 0.8;
  }

  function detectChapters(sentences, heads, tocPages) {
    var cands = [], seen = {}, i;
    // a page that carries several chapter labels in a row is a contents page
    var labelsPerPage = {}, tocPages2 = {}, labelNums = {};
    for (i = 0; i < heads.length; i++) {
      var lm = CHAP_WORD.exec(heads[i].text || '');
      var ln = lm ? parseNum(lm[2]) : null;
      if (ln !== null) {
        labelsPerPage[heads[i].p] = (labelsPerPage[heads[i].p] || 0) + 1;
        labelNums[ln] = 1;                 // the book's own chapter numbers, contents page included
      }
    }
    var bookLabels = Object.keys(labelNums).length;
    var labelCount = bookLabels;
    for (var lp in labelsPerPage) if (labelsPerPage[lp] >= 3) tocPages2[lp] = 1;
    // A book whose section numbers restart (सूक्त १ in every मण्डल) has no single climbing
    // sequence, so take its worded headings in page order, keep every one, and say so.
    var wHeads = [], wNums = [], wi;
    for (wi = 0; wi < heads.length; wi++) {
      var wh = heads[wi];
      if ((tocPages && tocPages[wh.p]) || tocPages2[wh.p]) continue;
      var wt = String(wh.text || '').trim();
      if (wt.length < 2 || wt.length > 90) continue;
      var wm0 = CHAP_WORD.exec(wt);
      var wn0 = wm0 ? parseNum(wm0[2]) : null;
      if (wn0 === null) continue;
      wHeads.push({ text: wt, p: wh.p, num: wn0, big: !!wh.big, top: !!wh.top, caps: isCapsHeading(wt) });
      wNums.push(wn0);
    }
    if (wHeads.length >= 6 && runsWithRestarts(wNums)) {
      var wm1 = CHAP_WORD.exec(wHeads[0].text);
      var wname0 = wm1 ? wm1[1].toLowerCase() : 'chapter';
      var uniq = {}, ucount = 0, ui;
      for (ui = 0; ui < wNums.length; ui++) if (!uniq[wNums[ui]]) { uniq[wNums[ui]] = 1; ucount++; }
      return finishChapters(sentences, wHeads, wname0 + ' headings', 3, 0,
        'its numbering restarts, so ' + ucount + ' numbers cover ' + wHeads.length + ' ' + wname0 +
        (/[^\x00-\x7f]/.test(wname0) ? '' : 's'));
    }
    for (i = 0; i < heads.length; i++) {
      var h = heads[i];
      if ((tocPages && tocPages[h.p]) || tocPages2[h.p]) continue;   // a contents page is not a chapter
      var t = String(h.text || '').trim();
      if (t.length < 2 || t.length > 90) continue;
      var score = 0, num = null, worded = false;
      var m = CHAP_WORD.exec(t);
      if (m && parseNum(m[2]) !== null) { worded = true; num = parseNum(m[2]); score += 5; }
      else {
        var m2 = NUM_HEAD.exec(t);
        if (m2) { num = parseNum(m2[1]); score += 2; }
      }
      if (h.big) score += 3;
      if (h.short) score += 1;
      if (h.top) score += 1;
      var caps = isCapsHeading(t);
      if (caps) score += 2;
      if (score < 4) continue;
      var key = normHead(t).slice(0, 40);
      if (!key) continue;
      var cand = { text: t, p: h.p, num: num, worded: worded, big: !!h.big, top: !!h.top, caps: caps, score: score };
      if (seen[key]) {
        if (seen[key].score >= score) continue;      // the contents-page copy loses to the heading
        cands.splice(cands.indexOf(seen[key]), 1);
      }
      seen[key] = cand;
      cands.push(cand);
    }
    // A book whose chapters are titled in capitals ("PROCESS", "ORGANIZATIONAL CHECKUP")
    // has no number to sequence: accept them when there are enough of them, spread across
    // the document, each standing alone at the top of a page.
    var caps = cands.filter(function (c) { return c.caps && c.big && c.top; });
    var pagesSeen = {};
    for (i = 0; i < caps.length; i++) pagesSeen[caps[i].p] = 1;
    var capsPages = Object.keys(pagesSeen).length;
    if (caps.length >= 6 && capsPages >= 4) {
      return finishChapters(sentences, caps, 'capitalised headings', 6, labelCount);
    }
    var worded = cands.filter(function (c) { return c.worded; });
    var wnums = worded.map(function (c) { return c.num; });
    if (worded.length >= 3 && isIncreasing(wnums)) {
      return finishChapters(sentences, worded, 'chapter headings', 3, labelCount);
    }
    if (worded.length >= 6 && runsWithRestarts(wnums)) {
      var wm = CHAP_WORD.exec(worded[0].text);
      var wname = wm ? wm[1].toLowerCase() : 'chapter';
      var distinct = {}, dcount = 0, di;
      for (di = 0; di < wnums.length; di++) if (!distinct[wnums[di]]) { distinct[wnums[di]] = 1; dcount++; }
      return finishChapters(sentences, worded, wname + ' headings', 3, 0,
        'its numbering restarts, so ' + dcount + ' numbers cover ' + worded.length + ' ' + wname +
        (/[^\x00-\x7f]/.test(wname) ? '' : 's'));
    }
    // Numbered headings only count as chapters when the document is built that way:
    // sub-numbered (4.1, 4.2 ...) like a textbook, or single-level with a contents page.
    // A paper's "1 Introduction, 2 Background" is a section list, not chapters.
    var numbered = cands.filter(function (c) { return c.num !== null && c.big; });
    var subNumbered = numbered.filter(function (c) { return /^[0-9\u0966-\u096f]+\.[0-9]/.test(c.text); });
    var hasToc = false;
    for (var tp in (tocPages || {})) { hasToc = true; break; }
    if (subNumbered.length >= 4 && isIncreasing(subNumbered.map(function (c) { return c.num; }))) {
      return finishChapters(sentences, subNumbered, 'numbered headings', 3, labelCount);
    }
    if (hasToc && numbered.length >= 6 && isIncreasing(numbered.map(function (c) { return c.num; }))) {
      return finishChapters(sentences, numbered, 'numbered headings', 3, labelCount);
    }
    return { chapters: [], note: 'no chapters found' };
  }

  function hasNumberedChapters(cands) {
    var worded = cands.filter(function (c) { return c.worded; });
    if (worded.length >= 3 && isIncreasing(worded.map(function (c) { return c.num; }))) return true;
    var sub = cands.filter(function (c) { return c.num !== null && c.big && /^[0-9\u0966-\u096f]+\.[0-9]/.test(c.text); });
    return sub.length >= 4 && isIncreasing(sub.map(function (c) { return c.num; }));
  }

  function isCapsHeading(t) {
    var letters = t.replace(/[^A-Za-z]/g, '');
    if (letters.length < 3 || letters.length > 60) return false;
    var upper = t.replace(/[^A-Z]/g, '').length;
    if (upper / letters.length < 0.9) return false;
    if (/[.!?,;:]$/.test(t)) return false;
    return t.split(/\s+/).length <= 8;
  }

  function finishChapters(sentences, list, how, minCount, labelCount, extra) {
    var firstOnPage = {}, i;
    for (i = 0; i < sentences.length; i++) {
      if (firstOnPage[sentences[i].p] === undefined) firstOnPage[sentences[i].p] = i;
    }
    var chapters = [];
    for (i = 0; i < list.length; i++) {
      var c = list[i], idx = firstOnPage[c.p];
      if (idx === undefined) continue;
      var key = normHead(c.text).slice(0, 20), k;
      for (k = idx; k < sentences.length && sentences[k].p === c.p; k++) {
        if (normHead(sentences[k].t).indexOf(key) === 0) { idx = k; break; }
      }
      if (chapters.length && idx <= chapters[chapters.length - 1].idx) continue;
      chapters.push({ title: c.text, idx: idx, page: c.p });
    }
    // drop front matter (praise, introduction, preface ...) so reading starts at chapter 1
    var FRONT = /^(praise|introduction|preface|foreword|contents|dedication|acknowledg|copyright|title page|about the author|cover|half title|epigraph|prologue)/i;
    while (chapters.length > 3 && FRONT.test(chapters[0].title)) chapters.shift();
    if (chapters.length < (minCount || 3)) return { chapters: [], note: 'no chapters found' };
    var totalChars = 0;
    for (i = 0; i < sentences.length; i++) totalChars += sentences[i].t.length;
    for (i = 0; i < chapters.length; i++) {
      var end = i + 1 < chapters.length ? chapters[i + 1].idx : sentences.length;
      var chars = 0, left = 0;
      for (var q = chapters[i].idx; q < end; q++) chars += sentences[q].t.length;
      for (var q2 = chapters[i].idx; q2 < sentences.length; q2++) left += sentences[q2].t.length;
      chapters[i].len = end - chapters[i].idx;
      // ~14 characters a second at 1x; never longer than what is left in the book
      chapters[i].mins = Math.max(1, Math.min(Math.round(chars / 840), Math.round(left / 840)));
    }
    var note = chapters.length + ' found from ' + how;
    if (labelCount >= 3 && labelCount !== chapters.length) {
      note += ' · the book numbers ' + labelCount + ' chapters';
    }
    if (extra) note += ' · ' + extra;
    return { chapters: chapters, note: note };
  }

  function chapterAt(chapters, idx) {
    if (!chapters || !chapters.length) return -1;
    for (var i = chapters.length - 1; i >= 0; i--) if (idx >= chapters[i].idx) return i;
    return -1;
  }

  /* A bad OCR text layer reads as nonsense Latin: mixed internal capitals, no vowels,
     impossible vowel runs. Measured over the first few thousand words. */
  function latinGarbageShare(text) {
    var toks = String(text || '').split(/\s+/), n = 0, bad = 0;
    for (var i = 0; i < toks.length; i++) {
      var w = toks[i].replace(/[^A-Za-z]/g, '');
      if (w.length < 3) continue;
      n++;
      var vowels = (w.match(/[aeiouyAEIOUY]/g) || []).length;
      var innerCaps = /[A-Z]/.test(w.slice(1));
      var mixedCase = /[a-z]/.test(w) && /[A-Z]/.test(w) && /[A-Z][a-z]+[A-Z]/.test(w);
      if (innerCaps || mixedCase || vowels === 0 || vowels / w.length > 0.8) bad++;
    }
    return n >= 40 ? bad / n : 0;
  }

  /* Share of letters that are Devanagari, used to pick the starting voice. */
  function devanagariShare(text) {
    var dev = 0, latin = 0;
    for (var i = 0; i < text.length; i++) {
      var c = text.charCodeAt(i);
      if (isDev(c)) dev++;
      else if (isLatinLetter(c)) latin++;
    }
    var letters = dev + latin;
    return letters ? dev / letters : 0;
  }

  /* Broken Devanagari: calibre/legacy-font conversions store Hindi as scrambled Latin
     codepoints or strip the matras, so the words that come out are not the words printed.
     Reading those aloud is worse than saying nothing, so the app detects it and says so. */
  function devanagariHealth(text) {
    var s = String(text || '');
    var n = Math.min(s.length, 30000);
    var dev = 0, latin = 0, latinInDevToken = 0, marks = 0, orphan = 0, token = '';
    var flush = function () {
      if (!token) return;
      var hasDev = false, devC = 0, foreign = 0;
      for (var k = 0; k < token.length; k++) {
        var c = token.charCodeAt(k);
        if (isDev(c)) { hasDev = true; devC++; }
        else if (isLatinLetter(c)) foreign++;
      }
      if (hasDev) latinInDevToken += foreign;
      token = '';
    };
    for (var i = 0; i < n; i++) {
      var code = s.charCodeAt(i);
      if (code <= 32 || /\s/.test(s[i])) flush(); else token += s[i];
      if (isDev(code)) {
        dev++;
        if ((code >= 0x093e && code <= 0x094f) || code === 0x0962 || code === 0x0963) {
          marks++;
          var p = s.charCodeAt(i - 1);
          var ok = (p >= 0x0915 && p <= 0x0939) || (p >= 0x0958 && p <= 0x095f) ||
            p === 0x093c || p === 0x0902 || p === 0x0903 || p === 0x0950;
          if (!ok) orphan++;
        }
      } else if (isLatinLetter(code)) latin++;
    }
    flush();
    var foreignRate = dev ? latinInDevToken / dev : 0;
    var orphanRate = marks ? orphan / marks : 0;
    var share = (dev + latin) ? dev / (dev + latin) : 0;
    var broken = dev >= 60 && (foreignRate > 0.06 || orphanRate > 0.12);
    return { broken: broken, share: share, foreignRate: foreignRate, orphanRate: orphanRate, devChars: dev };
  }


  /* One page of PDF -> ordered, de-furnished running text. */
  function stripFurniture(lines, learned) {
    var out = [];
    for (var i = 0; i < lines.length; i++) {
      var l = lines[i];
      if (l.edge) {
        if (isFurniture(l)) continue;
        var k = edgeKey(l.text);
        if (k && learned[k]) continue;
      }
      out.push(l);
    }
    return out;
  }

  function extractPageText(lines, pageW, pageH, learned) {
    var kept = stripFurniture(lines, learned || {});
    if (!kept.length) return { text: '', heads: [], toc: 0 };
    var gutter = findGutter(kept, pageW);
    var ordered = orderPageLines(kept, gutter);
    var text = joinPageLines(ordered, pageH);

    // heading candidates and a contents-page guess, from the same line geometry
    var hs = [], hh = [], i;
    for (i = 0; i < ordered.length; i++) hh.push(ordered[i].h);
    hh.sort(function (a, b) { return a - b; });
    var bodyH = hh[Math.floor(hh.length / 2)] || 10;
    var tocLines = 0, contentLines = 0;
    for (i = 0; i < ordered.length; i++) {
      var l = ordered[i], t = l.text;
      if (!t) continue;
      contentLines++;
      if (t.length <= 80 && /[\s.\u2026\u00b7]{3,}\s*[0-9\u0966-\u096f]{1,4}$/.test(t)) tocLines++;
      else if (/^[0-9\u0966-\u096f]{1,4}$/.test(t)) tocLines++;      // right-aligned folio, own line
      var big = l.h >= bodyH * 1.12;
      var numbered = NUM_HEAD.test(t) || CHAP_WORD.test(t);
      if ((big || numbered) && t.length <= 90) {
        hs.push({ text: t, big: big, short: t.length <= 70, top: l.y > pageH * 0.72 });
      }
    }
    return {
      text: text,
      heads: hs,
      toc: (contentLines >= 8 && tocLines >= 5 && tocLines >= contentLines * 0.4) ? 1 : 0
    };
  }
  /* ==== end extraction core ==== */

  async function extractPdf(data, title) {
    var pdf = await pdfjsLib.getDocument({ data: data, isEvalSupported: false }).promise;
    var total = pdf.numPages;
    var bufferAll = total <= 800;         // learn page furniture from the whole document
    var sample = bufferAll ? total : 80;  // ...or from its first pages when it is a big book
    var pages = [], learned = null, carry = '', allHeads = [], tocPages = {};
    var sentences = [], emptyPages = 0, chars = 0, done = 0;

    function emitPage(pd) {
      var page = extractPageText(pd.lines, pd.W, pd.H, learned || {});
      var raw = page.text;
      for (var hi = 0; hi < page.heads.length && allHeads.length < 6000; hi++) {
        page.heads[hi].p = pd.p;
        allHeads.push(page.heads[hi]);
      }
      if (page.toc) tocPages[pd.p] = 1;
      var full = carry ? carry + '\n' + raw : raw;
      carry = '';
      var m = /(?:^|\s)([\p{L}][\u00ad\u002d\u2010\u2011])$/u.exec(full);
      if (m) { carry = m[1]; full = full.slice(0, full.length - m[1].length); }
      var text = cleanForSpeech(rejoinHyphens(full));
      chars += text.length;
      var sents = splitSentences(text);
      if (!sents.length) emptyPages++;
      for (var i = 0; i < sents.length; i++) sentences.push({ t: sents[i], p: pd.p });
      done++;
      els.bar.style.width = Math.round((done / total) * 100) + '%';
    }

    for (var p = 1; p <= total; p++) {
      var page = await pdf.getPage(p);
      var vp = page.getViewport({ scale: 1 });
      var tc = await page.getTextContent();
      var lines = buildLines(tc.items, vp.width, vp.height);
      if (page.cleanup) page.cleanup();
      var pd = { p: p, lines: lines, W: vp.width, H: vp.height };
      if (bufferAll) {
        pages.push(pd);
      } else if (!learned) {
        pages.push(pd);
        if (pages.length >= sample) {
          learned = learnEdgeKeys(pages);
          for (var b = 0; b < pages.length; b++) emitPage(pages[b]);
          pages = [];
        }
      } else {
        emitPage(pd);
      }
      setStatus('Reading page ' + p + ' of ' + total);
      await tick(0);              // keep the tab responsive on long books
    }
    if (pages.length) {
      learned = learned || learnEdgeKeys(pages);
      for (var q = 0; q < pages.length; q++) emitPage(pages[q]);
    }
    if (carry) {
      var rest = carry.replace(/[\u00ad\u002d\u2010\u2011]$/, '');
      if (rest.length > 2) sentences.push({ t: rest, p: total });
    }
    if (pdf.destroy) { try { pdf.destroy(); } catch (e) {} }

    // A PDF whose text layer holds a watermark and nothing else is a scan, not a book.
    if (total >= 3 && (sentences.length === 0 || chars < total * 30)) {
      sentences = [];
      emptyPages = total;
    }
    var det = sentences.length ? detectChapters(sentences, allHeads, tocPages) : { chapters: [], note: 'no chapters found' };
    return {
      sentences: sentences, pages: total, emptyPages: emptyPages, chars: chars,
      chapters: det.chapters, chapterNote: det.note
    };
  }

  /* ---------- plain text (.txt) ---------- */
  var TEXT_MAX = 40 * 1024 * 1024;                       // 40 MB; bigger files are cut and we say so
  var PAGE_MARK = /^[ \t]*\[\[[ \t]*page[ \t]+([0-9]+)[ \t]*\]\][ \t]*$/i;

  function decodeText(buf) {
    var s = new TextDecoder('utf-8').decode(new Uint8Array(buf));
    return s.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/\u0000/g, '');
  }

  /* Break text that has no page markers into readable pages, preferring a sentence end.
     This is also what keeps a file that is one enormous line from becoming one utterance. */
  function chunkText(text, target) {
    var out = [], i = 0, len = text.length;
    target = target || 2400;
    if (!len) return [{ n: 1, text: '' }];
    while (i < len) {
      var end = Math.min(len, i + target);
      if (end < len) {
        var slice = text.slice(i, end);
        var br = Math.max(slice.lastIndexOf('\n\n'), slice.lastIndexOf('. '), slice.lastIndexOf('\u0964 '),
          slice.lastIndexOf('? '), slice.lastIndexOf('! '), slice.lastIndexOf('\n'));
        if (br > target * 0.35) end = i + br + 1;
      }
      out.push({ n: out.length + 1, text: text.slice(i, end) });
      i = end;
    }
    return out;
  }

  function textPages(text) {
    var lines = text.split('\n'), pages = [], cur = null, buf = [], marked = false;
    for (var i = 0; i < lines.length; i++) {
      var m = PAGE_MARK.exec(lines[i]);
      if (m) {
        marked = true;
        if (cur !== null) pages.push({ n: cur, text: buf.join('\n') });
        cur = parseInt(m[1], 10) || (pages.length + 1);
        buf = [];
      } else buf.push(lines[i]);
    }
    if (cur !== null) pages.push({ n: cur, text: buf.join('\n') });
    if (marked && pages.length) return { pages: pages, marked: true };
    return { pages: chunkText(text, 2400), marked: false };
  }

  /* Headings in plain text carry no geometry, so a short line that names a chapter or
     section is taken at face value, and a page of "title ... 42" lines is a contents page. */
  function textHeads(pageText, pageNo, heads, toc) {
    var lines = pageText.split('\n'), content = 0, tocish = 0;
    for (var i = 0; i < lines.length; i++) {
      var t = lines[i].replace(/[ \t\u00a0]+/g, ' ').trim();
      if (!t) continue;
      content++;
      if (t.length <= 80 && /[\s.\u2026\u00b7]{3,}\s*[0-9\u0966-\u096f]{1,4}$/.test(t)) tocish++;
      else if (/^[0-9\u0966-\u096f]{1,4}$/.test(t)) tocish++;
      if (t.length < 2 || t.length > 90) continue;
      if (CHAP_WORD.test(t) || NUM_HEAD.test(t) || isCapsHeading(t)) {
        heads.push({ text: t, big: true, short: t.length <= 70, top: true, p: pageNo });
      }
    }
    if (content >= 8 && tocish >= 5 && tocish >= content * 0.4) toc[pageNo] = 1;
  }

  async function extractText(buf, title) {
    var totalBytes = buf.byteLength || buf.length || 0;
    var body = buf, truncated = false;
    if (totalBytes > TEXT_MAX) {
      body = buf.slice ? buf.slice(0, TEXT_MAX) : buf;
      truncated = true;
    }
    var text = decodeText(body);
    var tp = textPages(text);
    var pages = tp.pages, sentences = [], heads = [], toc = {}, chars = 0, empty = 0, maxP = 0;
    for (var i = 0; i < pages.length; i++) {
      var pn = pages[i].n || (i + 1);
      if (pn > maxP) maxP = pn;
      var clean = cleanForSpeech(rejoinHyphens(pages[i].text));
      chars += clean.length;
      var sents = splitSentences(clean);
      if (!sents.length) empty++;
      for (var j = 0; j < sents.length; j++) sentences.push({ t: sents[j], p: pn });
      if (heads.length < 6000) textHeads(pages[i].text, pn, heads, toc);
      if (i % 40 === 0) {
        setStatus('Reading page ' + (i + 1) + ' of ' + pages.length);
        els.bar.style.width = Math.round(((i + 1) / pages.length) * 100) + '%';
        await tick(0);                        // keeps the tab answering taps on a long book
      }
    }
    els.bar.style.width = '100%';
    var det = sentences.length ? detectChapters(sentences, heads, toc) : { chapters: [], note: 'no chapters found' };
    var note = '';
    if (truncated) {
      note = '<b>That file is ' + (totalBytes / 1048576).toFixed(1) + ' MB and the app reads the first ' +
        (TEXT_MAX / 1048576) + ' MB.</b> It stopped at page ' + maxP + '; everything after that was not loaded. ' +
        'Split the file and open the parts one at a time.';
    }
    return {
      sentences: sentences, pages: maxP, emptyPages: empty, chars: chars,
      chapters: det.chapters, chapterNote: det.note, truncNote: note,
      pageMarkers: tp.marked
    };
  }

  /* ---------- persistence ---------- */
  function loadPositions() {
    try { return JSON.parse(localStorage.getItem(POS_KEY) || '{}') || {}; } catch (e) { return {}; }
  }
  function savePos() {
    if (!S.docKey) return;
    try {
      var all = loadPositions();
      all[S.docKey] = { idx: S.idx, n: S.sentences.length, title: S.title, pages: S.pages, lang: S.lang, rate: S.rate,
        ch: chapterAt(S.chapters, S.idx), chapters: S.chapters, chapterNote: S.chapterNote, ts: Date.now() };
      localStorage.setItem(POS_KEY, JSON.stringify(all));
    } catch (e) {}
  }

  var idb = (function () {
    var dbp = null;
    function open() {
      if (dbp) return dbp;
      dbp = new Promise(function (res, rej) {
        if (!window.indexedDB) return rej(new Error('no idb'));
        var r = indexedDB.open('listen-docs', 1);
        r.onupgradeneeded = function () { r.result.createObjectStore('docs'); };
        r.onsuccess = function () { res(r.result); };
        r.onerror = function () { rej(r.error); };
      });
      return dbp;
    }
    return {
      put: function (k, v) { return open().then(function (db) { return new Promise(function (res, rej) { var tx = db.transaction('docs', 'readwrite'); tx.objectStore('docs').put(v, k); tx.oncomplete = res; tx.onerror = function () { rej(tx.error); }; }); }); },
      get: function (k) { return open().then(function (db) { return new Promise(function (res, rej) { var tx = db.transaction('docs', 'readonly'); var q = tx.objectStore('docs').get(k); q.onsuccess = function () { res(q.result); }; q.onerror = function () { rej(q.error); }; }); }); },
      del: function (k) { return open().then(function (db) { return new Promise(function (res) { var tx = db.transaction('docs', 'readwrite'); tx.objectStore('docs').delete(k); tx.oncomplete = res; tx.onerror = res; }); }); }
    };
  })();

  function docKeyFor(name, size) { return 'doc:' + name + ':' + size; }

  /* ---------- rendering ---------- */
  function renderText() {
    var html = [];
    var lastPage = 0;
    var n = S.sentences.length;
    var from = Math.max(0, S.idx - 40), to = Math.min(n, S.idx + 260);
    if (from > 0) html.push('<span class="pg">…</span>');
    for (var i = from; i < to; i++) {
      var s = S.sentences[i];
      if (s.p !== lastPage) { html.push('<span class="pg">Page ' + s.p + '</span>'); lastPage = s.p; }
      html.push('<span class="s' + (i === S.idx ? ' cur' : '') + '" data-i="' + i + '">' + esc(s.t) + ' </span>');
    }
    if (to < n) html.push('<span class="pg">…</span>');
    els.textPanel.innerHTML = html.join('');
    var cur = els.textPanel.querySelector('.s.cur');
    if (cur) cur.scrollIntoView({ block: 'center' });
  }

  function render() {
    var s = S.sentences[S.idx] || null;
    els.btnPlay.textContent = S.playing ? '❚❚' : '▶';
    els.btnPlay.setAttribute('aria-label', S.playing ? 'Pause' : 'Play');
    els.btnPlay.disabled = !!S.damaged;
    els.docTitle.textContent = S.title || 'Document';
    els.docMeta.textContent = s
      ? 'Page ' + s.p + ' of ' + S.pages + ' · sentence ' + (S.idx + 1) + ' of ' + S.sentences.length + ' · ' + fmtPct(S.idx, S.sentences.length) + '%'
      : 'Page 0 of ' + S.pages;
    els.bar.style.width = fmtPct(S.idx, S.sentences.length) + '%';
    els.btnSpeed.textContent = S.rate + '×';
    Array.prototype.forEach.call(document.querySelectorAll('.chip'), function (c) {
      c.setAttribute('aria-pressed', String(c.dataset.lang === S.lang));
    });
    updateLangNote();
    renderText();
  }

  function showReader() {
    els.home.hidden = true;
    els.toc.hidden = true;
    els.reader.hidden = false;
    els.btnHome.hidden = false;
  }
  function showHome() {
    els.reader.hidden = true;
    els.toc.hidden = true;
    els.home.hidden = false;
    els.btnHome.hidden = true;
    if (S.bytes) showOcr('home');      // any loaded PDF can be OCR'd by hand
  }

  /* ---------- contents ---------- */
  function showToc() {
    if (!S.chapters.length) return;
    renderToc();
    els.home.hidden = true;
    els.reader.hidden = true;
    els.toc.hidden = false;
    els.btnHome.hidden = false;
  }

  function lenLabel(mins) {
    if (!mins || mins < 1) return 'under a minute';
    if (mins < 60) return 'about ' + Math.max(1, Math.round(mins / 5) * 5) + ' min';
    var h = Math.round(mins / 30) / 2;      // to the half hour, not a false precision
    return 'about ' + (h % 1 === 0 ? h : h.toFixed(1)) + ' h';
  }

  function renderToc() {
    var cur = chapterAt(S.chapters, S.idx);
    els.tocTitle.textContent = S.title || 'Document';
    els.tocMeta.textContent = 'Chapters found: ' + S.chapters.length +
      ' · ' + S.sentences.length + ' sentences · ' + (S.chapterNote || '');
    var html = '';
    for (var i = 0; i < S.chapters.length; i++) {
      var c = S.chapters[i];
      html += '<button class="tocitem' + (i === cur ? ' cur' : '') + '" data-ch="' + i + '">' +
        '<span class="n">' + (i + 1) + '</span>' +
        '<span class="t"><b>' + esc(c.title) + '</b>' +
        '<em>page ' + c.page + ' · ' + fmtPct(c.idx, S.sentences.length) + '% · ' + lenLabel(c.mins) + '</em></span></button>';
    }
    html += '<button class="tocitem flat" data-ch="-1"><span class="n">·</span>' +
      '<span class="t"><b>Front matter and everything before the first chapter</b>' +
      '<em>cover, contents, preface · starts at 0%</em></span></button>';
    els.tocList.innerHTML = html;
  }

  function goToSentence(idx) {
    if (S.playing) { try { window.speechSynthesis.cancel(); } catch (e) {} S.playing = false; }
    S.idx = Math.max(0, Math.min(S.sentences.length - 1, idx || 0));
    savePos();
    showReader();
    render();
    setStatus('Tap ▶ to listen from here');
  }

  /* ---------- playback ---------- */
  var watchdog = null, lastTickAt = 0, expectedMs = 4000, stalls = 0;

  function estimateMs(text, rate) {
    return Math.min(60000, Math.max(3000, text.length * 70 / Math.max(0.5, rate)));
  }

  function armWatchdog() {
    clearInterval(watchdog);
    watchdog = setInterval(function () {
      if (!S.playing) return;
      var synth = window.speechSynthesis;
      if (!synth) return;
      var idle = Date.now() - lastTickAt;
      if (!synth.speaking && !synth.pending && idle > 5000) {
        S.retries++;
        if (S.retries > 3) { S.playing = false; render(); setStatus('Speech engine stopped responding. Tap play to continue.'); return; }
        lastTickAt = Date.now();
        speakCurrent();
        return;
      }
      // A voice that never fires start/end leaves the queue "speaking" forever.
      if (idle > Math.max(12000, expectedMs * 2 + 6000)) {
        stalls++;
        if (stalls === 1) {
          lastTickAt = Date.now();
          speakCurrent();
          setStatus('Speech did not start — retrying…');
        } else {
          S.playing = false;
          try { synth.cancel(); } catch (e) {}
          render();
          setStatus('Speech engine is not responding. Tap ▶ to try again, or check Android text-to-speech settings.');
        }
      }
    }, 3000);
  }

  async function requestWakeLock() {
    try {
      if ('wakeLock' in navigator && !S.wakeLock) {
        S.wakeLock = await navigator.wakeLock.request('screen');
        S.wakeLock.addEventListener('release', function () { S.wakeLock = null; });
      }
    } catch (e) {}
  }
  function releaseWakeLock() {
    try { if (S.wakeLock) { S.wakeLock.release(); S.wakeLock = null; } } catch (e) {}
  }

  var speakToken = 0;

  function speakCurrent() {
    var synth = window.speechSynthesis;
    if (S.damaged) { S.playing = false; render(); setStatus('Not read aloud: this PDF\'s text layer is damaged.'); return; }
    if (!synth) { S.playing = false; render(); setStatus('This browser has no speech engine.'); return; }
    if (S.idx >= S.sentences.length) { finishDoc(); return; }
    var token = ++speakToken;
    var busy = synth.speaking || synth.pending;
    if (busy) { try { synth.cancel(); } catch (e) {} }
    if (busy) { setTimeout(function () { if (token === speakToken) speakNow(token); }, 90); }
    else speakNow(token);
  }

  function speakNow(token) {
    var synth = window.speechSynthesis;
    if (!synth || token !== speakToken) return;
    if (S.idx >= S.sentences.length) { finishDoc(); return; }
    var s = S.sentences[S.idx];
    var u = new SpeechSynthesisUtterance(s.t);
    var v = pickVoice(S.lang);
    if (v) u.voice = v;
    u.lang = v ? v.lang : (S.lang === 'en' ? 'en-IN' : 'hi-IN');
    u.rate = S.rate;
    u.pitch = 1;
    u.volume = 1;

    u.onstart = function () {
      lastTickAt = Date.now();
      S.retries = 0;
      stalls = 0;
      if (!S.playing) { S.playing = true; render(); }
      setStatus('Playing · ' + (S.lang === 'sa' ? 'Sanskrit via Hindi voice' : S.lang === 'hi' ? 'Hindi' : 'English'));
    };
    u.onend = function () {
      lastTickAt = Date.now();
      stalls = 0;
      if (!S.playing) return;
      S.idx = Math.min(S.idx + 1, S.sentences.length);
      savePos();
      if (S.idx >= S.sentences.length) { finishDoc(); return; }
      render();
      speakCurrent();
    };
    u.onerror = function (e) {
      lastTickAt = Date.now();
      var err = (e && e.error) || 'error';
      if (err === 'canceled' || err === 'interrupted') return;
      if (err === 'not-allowed') {
        S.playing = false; render();
        setStatus('Tap ▶ to start — Chrome needs a tap before it will speak.');
        return;
      }
      if (err === 'language-unavailable' || err === 'voice-unavailable' || err === 'synthesis-failed') {
        S.playing = false; render();
        var none = !(S.voices.length || window.speechSynthesis.getVoices().length);
        setStatus(none
          ? 'No speech voice on this device — install one in Android settings.'
          : 'No voice for that language. Try English, or install a Hindi voice in Android settings.');
        return;
      }
      S.playing = false; render();
      setStatus('Speech error: ' + err);
    };

    expectedMs = estimateMs(s.t, S.rate);
    synth.speak(u);
    lastTickAt = Date.now();
    armWatchdog();
  }

  function finishDoc() {
    S.playing = false;
    releaseWakeLock();
    render();
    setStatus('Finished · tap ▶ to start again');
  }

  function togglePlay() {
    if (S.damaged) { setStatus('Not read aloud: this PDF\'s text layer is damaged.'); return; }
    if (!window.speechSynthesis) { setStatus('This browser has no speech engine.'); return; }
    if (S.playing) {
      try { window.speechSynthesis.cancel(); } catch (e) {}
      S.playing = false;
      savePos();
      render();
      setStatus('Paused');
      releaseWakeLock();
      return;
    }
    if (S.idx >= S.sentences.length) S.idx = 0;
    S.playing = true;
    stalls = 0;
    requestWakeLock();
    render();
    speakCurrent();
  }

  function step(delta) {
    var wasPlaying = S.playing;
    if (wasPlaying) { try { window.speechSynthesis.cancel(); } catch (e) {} }
    S.idx = Math.max(0, Math.min(S.sentences.length - 1, S.idx + delta));
    savePos();
    render();
    if (wasPlaying) speakCurrent();
    else setStatus('Paused at sentence ' + (S.idx + 1));
  }

  /* ---------- OCR for scanned pages and damaged text layers ----------
   * tesseract.js runs the page pictures through a wasm OCR engine on the phone. It is
   * offered only when there is nothing to read (a scan) or when the text layer is
   * scrambled, and it is capped so a phone is never asked to chew through a whole book.
   */
  var OCR_MAX_PAGES = 50;
  var OCR_DPI = 200;

  function ocrAvailable() {
    return !!window.Tesseract && !window.__LISTEN_NO_OCR && !!S.bytes;
  }
  function ocrLang() { return S.lang === 'sa' ? 'san' : (S.lang === 'hi' ? 'hin' : 'eng'); }
  function ocrLangName() { return S.lang === 'sa' ? 'Sanskrit' : (S.lang === 'hi' ? 'Hindi' : 'English'); }

  function ocrCard() {
    var el = document.getElementById('ocrCard');
    if (el) return el;
    var d = document.createElement('div');
    d.id = 'ocrCard';
    d.className = 'card ocr';
    d.innerHTML =
      '<div class="t">OCR this PDF</div>' +
      '<div class="m" style="margin-top:4px">Reads the page pictures with tesseract.js on this phone. Up to ' +
        OCR_MAX_PAGES + ' pages at a time, a few minutes for a chapter: keep the screen on and the app in front ' +
        'while it runs.</div>' +
      '<div class="langrow" style="margin-top:12px">' +
        '<button class="chip" data-lang="en">English</button>' +
        '<button class="chip" data-lang="hi">\u0939\u093f\u0902\u0926\u0940</button>' +
        '<button class="chip" data-lang="sa">\u0938\u0902\u0938\u094d\u0915\u0943\u0924</button>' +
      '</div>' +
      '<div class="row" style="margin-top:10px"><button class="go" id="ocrStart">Start OCR</button></div>' +
      '<div id="ocrRun" hidden style="margin-top:14px">' +
        '<div class="progress"><div id="ocrBar"></div></div>' +
        '<div class="m" id="ocrStatus" style="margin-top:8px">Starting…</div>' +
        '<div class="row" style="margin-top:10px"><button class="secondary" id="ocrStop">Stop</button></div>' +
      '</div>';
    Array.prototype.forEach.call(d.querySelectorAll('.chip'), function (c) {
      c.addEventListener('click', function () { setLang(c.dataset.lang); });
    });
    d.querySelector('#ocrStart').addEventListener('click', runOcr);
    d.querySelector('#ocrStop').addEventListener('click', function () {
      if (S.ocr.running) { S.ocr.stop = true; setStatus('Stopping after this page…'); }
    });
    return d;
  }

  function showOcr(where) {
    var slot = where === 'reader' ? els.ocrReader : els.ocrHome;
    var other = where === 'reader' ? els.ocrHome : els.ocrReader;
    other.hidden = true;
    other.innerHTML = '';
    if (!ocrAvailable()) {
      slot.innerHTML = window.Tesseract
        ? '<div class="warnbox">Open the PDF first, then OCR it here.</div>'
        : '<div class="warnbox">OCR is not built into the offline single-file copy. Open the hosted app to OCR this PDF.</div>';
      slot.hidden = false;
      return;
    }
    var card = ocrCard();
    slot.innerHTML = '';
    slot.appendChild(card);
    slot.hidden = false;
    var b = card.querySelector('#ocrStart');
    b.textContent = 'OCR ' + ocrLangName() + ' · up to ' + Math.min(OCR_MAX_PAGES, S.pages || OCR_MAX_PAGES) + ' pages';
    Array.prototype.forEach.call(card.querySelectorAll('.chip'), function (c) {
      c.setAttribute('aria-pressed', String(c.dataset.lang === S.lang));
    });
    b.disabled = false;
    card.querySelector('#ocrRun').hidden = true;
  }

  function hideOcr() {
    els.ocrHome.hidden = true;
    els.ocrReader.hidden = true;
    els.ocrHome.innerHTML = '';
    els.ocrReader.innerHTML = '';
  }

  function ocrProgress() {
    var o = S.ocr;
    var pct = o.total ? Math.round((o.page / o.total) * 100) : 0;
    var bar = document.getElementById('ocrBar');
    var st = document.getElementById('ocrStatus');
    if (bar) bar.style.width = pct + '%';
    if (st) st.textContent = 'Page ' + Math.max(1, o.page) + ' of ' + o.total + ' · ' +
      o.chars + ' characters · ' + pct + '%';
  }

  async function runOcr() {
    if (S.ocr.running || !ocrAvailable()) return;
    var bytes = S.bytes;
    var lang = ocrLang();
    var total = Math.min(OCR_MAX_PAGES, S.pages || OCR_MAX_PAGES);
    S.ocr = { running: true, stop: false, page: 0, total: total, chars: 0 };
    var startBtn = document.getElementById('ocrStart');
    var runBox = document.getElementById('ocrRun');
    if (startBtn) startBtn.disabled = true;
    if (runBox) runBox.hidden = false;
    ocrProgress();
    setStatus('Loading the OCR engine (' + ocrLangName() + ')…');
    var worker = null, sentences = [], pagesDone = 0, failure = '';
    try {
      // absolute: the worker resolves these against its own location, not the page
      var base = new URL('vendor/ocr/', location.href).href;
      worker = await Tesseract.createWorker(lang, 1, {
        workerPath: base + 'worker.min.js',
        corePath: base + 'core',
        langPath: base + 'lang',
        gzip: false,
        logger: function (m) {
          if (!m || m.status !== 'recognizing text' || !S.ocr.running) return;
          var bar = document.getElementById('ocrBar');
          if (bar) bar.style.width = Math.round(((S.ocr.page - 1 + (m.progress || 0)) / S.ocr.total) * 100) + '%';
        }
      });
      var pdf = await pdfjsLib.getDocument({ data: bytes.slice(), isEvalSupported: false }).promise;
      total = Math.min(total, pdf.numPages);
      S.ocr.total = total;
      for (var p = 1; p <= total; p++) {
        if (S.ocr.stop) break;
        var page = await pdf.getPage(p);
        var vp = page.getViewport({ scale: OCR_DPI / 72 });
        var canvas = document.createElement('canvas');
        canvas.width = Math.floor(vp.width);
        canvas.height = Math.floor(vp.height);
        await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
        if (page.cleanup) page.cleanup();
        var res = await worker.recognize(canvas);
        canvas.width = 0;
        canvas.height = 0;                    // free the page bitmap before the next one
        var text = cleanForSpeech(rejoinHyphens(res && res.data ? res.data.text : ''));
        var sents = splitSentences(text);
        for (var i = 0; i < sents.length; i++) sentences.push({ t: sents[i], p: p });
        S.ocr.page = p;
        S.ocr.chars += text.length;
        pagesDone = p;
        ocrProgress();
        setStatus('OCR page ' + p + ' of ' + total + ' · keep the screen on');
        await tick(0);
      }
      if (pdf.destroy) { try { pdf.destroy(); } catch (e) {} }
    } catch (e) {
      failure = (e && e.message) || String(e);
    } finally {
      if (worker) { try { await worker.terminate(); } catch (e) {} }
      S.ocr.running = false;
      if (startBtn) startBtn.disabled = false;
    }
    if (!sentences.length) {
      if (runBox) runBox.hidden = true;
      setStatus(failure ? 'OCR failed: ' + failure
        : (S.ocr.stop ? 'OCR stopped · nothing read yet' : 'OCR found no text on these pages'));
      return;
    }
    var key = (S.docKey || 'ocr') + ':ocr:' + lang + ':' + pagesDone;
    hideOcr();
    await startDoc({ sentences: sentences, pages: S.pages, emptyPages: 0 },
      (S.title || 'Document') + ' · OCR', key, 0, { ocr: true });
    setStatus('OCR text · ' + pagesDone + ' page' + (pagesDone === 1 ? '' : 's') + ' · tap ▶');
  }

  /* ---------- loading a document ---------- */
  function setLang(lang) {
    S.lang = lang;
    savePos();
    render();
    var b = document.getElementById('ocrStart');
    if (b && !S.ocr.running) {
      b.textContent = 'OCR ' + ocrLangName() + ' · up to ' + Math.min(OCR_MAX_PAGES, S.pages || OCR_MAX_PAGES) + ' pages';
    }
    if (S.playing) speakCurrent();
  }

  async function startDoc(result, title, docKey, startIdx, opts) {
    S.sentences = result.sentences;
    S.pages = result.pages;
    S.title = title;
    S.docKey = docKey;
    S.idx = Math.min(startIdx || 0, Math.max(0, S.sentences.length - 1));
    S.playing = false;
    if (!S.sentences.length) {
      showHome();
      homeMsg(opts && opts.text
        ? '<b>No text found.</b> That file has no readable text in it.'
        : '<b>No text found.</b> This PDF looks like scanned images — there is no text layer to read. ' +
          'You can run OCR on the first pages here, on this phone.', 'errbox');
      S.scanned = !(opts && opts.text);
      if (!(opts && opts.text)) showOcr('home');
      setStatus('Empty');
      return;
    }
    var sample = '', si;
    for (si = 0; si < S.sentences.length && sample.length < 20000; si += 3) sample += S.sentences[si].t + ' ';
    var health = devanagariHealth(sample);
    S.damaged = !(opts && (opts.ocr || opts.text)) && !!health.broken;
    els.readerMsg.innerHTML = S.damaged
      ? '<div class="errbox"><b>Not read aloud: this PDF\'s text layer is damaged.</b> ' +
        'The file stores its Devanagari as broken characters (matras and half letters are missing), so the ' +
        'words below are not the words printed on the page. Reading them would say the wrong thing, so the app ' +
        'stops here instead. The text has to be rebuilt from the page images with OCR first. ' +
        'Nothing is wrong with your phone or with the app.</div>'
      : '';
    var share = devanagariShare(S.sentences.map(function (s) { return s.t; }).join(' ').slice(0, 4000));
    if (share > 0.3) S.lang = 'hi';
    else if (share < 0.05) S.lang = 'en';
    S.scanned = false;
    hideOcr();
    S.chapters = result.chapters || [];
    S.chapterNote = result.chapterNote || '';
    els.btnChapters.hidden = !S.chapters.length;
    if (S.chapters.length && !(opts && opts.resume)) {
      showToc();
      setStatus('Chapters found: ' + S.chapters.length);
    } else {
      showReader();
      render();
      setStatus(S.chapters.length ? 'Ready · tap ▶ to listen' : 'No chapters found · reading from the start');
    }
    homeMsg('');
    if (result.emptyPages && result.emptyPages === result.pages) {
      homeMsg('Every page had no text layer.', 'errbox');
    }
    if (result.truncNote) homeMsg(result.truncNote, 'warnbox');
    try { await idb.put(docKey, { sentences: S.sentences, pages: S.pages, title: title, chapters: S.chapters, chapterNote: S.chapterNote, ts: Date.now() }); } catch (e) {}
    savePos();
    if (S.damaged) {
      showOcr('reader');
      setStatus('Not read aloud: damaged text layer');
    } else if (share > 0.3) {
      setStatus('Devanagari text · Hindi voice');
    }
    return true;
  }

  function isTextName(name, type) {
    return /\.(txt|text)$/i.test(String(name || '')) || /^text\/plain/i.test(String(type || ''));
  }

  async function openFile(file) {
    if (!file) return;
    homeMsg('');
    els.btnPick.disabled = true;
    els.btnPickLabel.textContent = 'Opening…';
    setStatus('Opening ' + file.name);
    try {
      var buf = await file.arrayBuffer();
      var asText = isTextName(file.name, file.type);
      S.bytes = asText ? null : new Uint8Array(buf).slice();   // pdf.js detaches what it is handed
      var result = asText ? await extractText(buf, file.name) : await extractPdf(new Uint8Array(buf), file.name);
      var key = docKeyFor(file.name, file.size);
      var saved = loadPositions()[key];
      var start = 0;
      if (saved && saved.idx > 2) {
        var at = window.confirm('You stopped at sentence ' + (saved.idx + 1) + ' of ' + saved.n + ' (' + fmtPct(saved.idx, saved.n) + '%). Continue from there?\n\nOK = continue · Cancel = start over');
        if (at) start = saved.idx;
      }
      await startDoc(result, file.name, key, start, { resume: start > 2, text: asText });
    } catch (e) {
      showHome();
      homeMsg('<b>Could not open that file.</b> ' + esc((e && e.message) || String(e)), 'errbox');
      setStatus('Failed');
    } finally {
      els.btnPick.disabled = false;
      els.btnPickLabel.textContent = 'Choose a PDF or .txt';
    }
  }

  async function openUrl(url) {
    if (!url) return;
    homeMsg('');
    els.btnOpenUrl.disabled = true;
    els.btnOpenUrl.textContent = '…';
    try {
      var res = await fetch(url, { mode: 'cors' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      var buf = await res.arrayBuffer();
      var name = decodeURIComponent((url.split('?')[0].split('/').pop() || 'link.pdf'));
      var asText = isTextName(name, res.headers.get('content-type'));
      S.bytes = asText ? null : new Uint8Array(buf).slice();
      var result = asText ? await extractText(buf, name) : await extractPdf(new Uint8Array(buf), name);
      await startDoc(result, name, docKeyFor(name, buf.byteLength), 0, { text: asText });
    } catch (e) {
      homeMsg('<b>That link did not load.</b> Most sites block a web page from fetching their files directly ' +
        '(cross-origin), so this only works for links that allow it. Open the file in Chrome, download it, then use ' +
        '“Choose a PDF or .txt”.', 'warnbox');
      setStatus('Link failed');
    } finally {
      els.btnOpenUrl.disabled = false;
      els.btnOpenUrl.textContent = 'Open';
    }
  }

  async function refreshResume() {
    var positions = loadPositions();
    var keys = Object.keys(positions);
    if (!keys.length) { els.resumeCard.hidden = true; return; }
    keys.sort(function (a, b) { return (positions[b].ts || 0) - (positions[a].ts || 0); });
    var k = keys[0], p = positions[k];
    var doc = null;
    try { doc = await idb.get(k); } catch (e) {}
    els.resumeTitle.textContent = p.title || 'Last document';
    var chName = (p.chapters && p.ch >= 0 && p.chapters[p.ch]) ? ('Chapter ' + (p.ch + 1) + ': ' + p.chapters[p.ch].title + ' · ') : '';
    els.resumeMeta.textContent = chName + 'stopped at ' + fmtPct(p.idx, p.n) + '% · sentence ' + (p.idx + 1) + ' of ' + p.n + (p.pages ? ' · ' + p.pages + ' pages' : '');
    els.resumeCard.hidden = false;
    els.btnResume.onclick = async function () {
      if (!doc) { homeMsg('Open the same PDF again to continue where you stopped.', 'warnbox'); return; }
      await startDoc({ sentences: doc.sentences, pages: doc.pages, chapters: doc.chapters, chapterNote: doc.chapterNote }, doc.title, k, p.idx, { resume: true });
      S.lang = p.lang || S.lang; S.rate = p.rate || S.rate;
      render();
    };
  }

  /* ---------- events ---------- */
  els.btnPick.addEventListener('click', function () { els.fileInput.click(); });
  els.fileInput.addEventListener('change', function (e) {
    var f = e.target.files && e.target.files[0];
    openFile(f);
    e.target.value = '';
  });
  els.btnOpenUrl.addEventListener('click', function () { openUrl(els.urlInput.value.trim()); });
  els.urlInput.addEventListener('keydown', function (e) { if (e.key === 'Enter') openUrl(els.urlInput.value.trim()); });
  els.tocList.addEventListener('click', function (e) {
    var b = e.target.closest('.tocitem');
    if (!b) return;
    var ch = parseInt(b.getAttribute('data-ch'), 10);
    goToSentence(ch < 0 ? 0 : S.chapters[ch].idx);
  });
  els.btnChapters.addEventListener('click', function () { showToc(); });
  els.btnTocStart.addEventListener('click', function () { goToSentence(0); });
  els.btnTocClose.addEventListener('click', function () { showReader(); render(); });
  els.textPanel.addEventListener('click', function (e) {
    var s = e.target.closest('.s');
    if (!s) return;
    var i = parseInt(s.getAttribute('data-i'), 10);
    if (!isNaN(i)) goToSentence(i);
  });
  els.btnPlay.addEventListener('click', togglePlay);
  els.btnPrev.addEventListener('click', function () { step(-1); });
  els.btnNext.addEventListener('click', function () { step(1); });
  els.btnSpeed.addEventListener('click', function () {
    var i = SPEEDS.indexOf(S.rate);
    S.rate = SPEEDS[(i + 1) % SPEEDS.length];
    savePos(); render();
    if (S.playing) speakCurrent();
    setStatus('Speed ' + S.rate + '×');
  });
  els.btnTextToggle.addEventListener('click', function () {
    els.textPanel.classList.toggle('hidden');
  });
  Array.prototype.forEach.call(document.querySelectorAll('.chip'), function (c) {
    c.addEventListener('click', function () { setLang(c.dataset.lang); });
  });
  els.btnHome.addEventListener('click', function () {
    if (S.playing) { try { window.speechSynthesis.cancel(); } catch (e) {} S.playing = false; releaseWakeLock(); }
    savePos();
    showHome();
    if (S.scanned) showOcr('home');
    refreshResume();
  });
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible' && S.playing) requestWakeLock();
  });
  window.addEventListener('pagehide', function () { savePos(); });

  /* ---------- test hook ---------- */
  window.__listen = {
    state: S,
    openFile: openFile,
    openUrl: openUrl,
    togglePlay: togglePlay,
    step: step,
    setLang: setLang,
    pickVoice: pickVoice,
    splitSentences: splitSentences,
    cleanForSpeech: cleanForSpeech,
    rejoinHyphens: rejoinHyphens,
    buildLines: buildLines,
    findGutter: findGutter,
    orderPageLines: orderPageLines,
    extractPageText: extractPageText,
    devanagariHealth: devanagariHealth,
    edgeKey: edgeKey
  };

  if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('sw.js').catch(function () {});
    });
  }

  refreshVoices();
  updateLangNote();
  setStatus('Ready');
  refreshResume();
})();
