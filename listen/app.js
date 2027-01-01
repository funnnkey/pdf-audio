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
    home: $('home'), reader: $('reader'), btnHome: $('btnHome'),
    btnPick: $('btnPick'), btnPickLabel: $('btnPickLabel'), fileInput: $('fileInput'),
    urlInput: $('urlInput'), btnOpenUrl: $('btnOpenUrl'),
    resumeCard: $('resumeCard'), resumeTitle: $('resumeTitle'), resumeMeta: $('resumeMeta'), btnResume: $('btnResume'),
    homeMsg: $('homeMsg'),
    docTitle: $('docTitle'), docMeta: $('docMeta'), bar: $('bar'),
    textPanel: $('textPanel'),
    langNote: $('langNote'), status: $('status'),
    btnPlay: $('btnPlay'), btnPrev: $('btnPrev'), btnNext: $('btnNext'),
    btnSpeed: $('btnSpeed'), btnTextToggle: $('btnTextToggle')
  };

  var SPEEDS = [1, 1.25, 1.5, 0.8];
  var MAX_CHARS = 160;          // Chrome Android cuts long utterances (~15s); keep chunks short
  var POS_KEY = 'listen.pos.v1';

  var S = {
    title: '', docKey: '', pages: 0,
    sentences: [], idx: 0,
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

  /* ---------- PDF text extraction ---------- */
  function itemsToText(items) {
    var out = '';
    var lastY = null, lastEnd = null;
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (typeof it.str !== 'string' || it.str.length === 0) {
        if (it.hasEOL) { out += '\n'; lastY = null; lastEnd = null; }
        continue;
      }
      var tr = it.transform || [1, 0, 0, 1, 0, 0];
      var x = tr[4], y = Math.round(tr[5]);
      var h = it.height || 10;
      if (out && lastY !== null && Math.abs(y - lastY) > Math.max(2, h * 0.4)) {
        out += '\n';
      } else if (out && lastEnd !== null && (x - lastEnd) > Math.max(1, h * 0.22)) {
        out += ' ';
      }
      out += it.str;
      lastY = y;
      lastEnd = x + (it.width || 0);
      if (it.hasEOL) { out += '\n'; lastY = null; lastEnd = null; }
    }
    return out;
  }

  function normalize(text) {
    return String(text)
      .replace(/\u00ad/g, '')
      .replace(/\r/g, '')
      .replace(/[ \t\f\v]+/g, ' ')
      .replace(/ ?\n ?/g, '\n')
      .replace(/\n{2,}/g, '\n')
      .trim();
  }

  var ABBR = /\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|vs|etc|e\.g|i\.e|No|Fig|Eq|cf|Ch|pp|Vol|p)\.$/i;

  function splitSentences(text) {
    var parts = text.split(/(?<=[.!?।॥])\s+|\n+/);
    var merged = [];
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i].trim();
      if (!p) continue;
      var prev = merged.length ? merged[merged.length - 1] : null;
      if (prev && (prev.length < 45 || ABBR.test(prev))) merged[merged.length - 1] = prev + ' ' + p;
      else merged.push(p);
    }
    var out = [];
    for (var j = 0; j < merged.length; j++) {
      var s = merged[j];
      if (s.length <= MAX_CHARS) { out.push(s); continue; }
      var pieces = s.split(/(?<=[,;:—])\s+/);
      var cur = '';
      for (var k = 0; k < pieces.length; k++) {
        var nx = cur ? cur + ' ' + pieces[k] : pieces[k];
        if (nx.length > MAX_CHARS && cur) { out.push(cur); cur = pieces[k]; }
        else cur = nx;
      }
      if (cur) out.push(cur);
    }
    return out;
  }

  function devanagariShare(text) {
    var dev = 0, latin = 0;
    for (var i = 0; i < text.length; i++) {
      var c = text.charCodeAt(i);
      if (c >= 0x0900 && c <= 0x097f) dev++;
      else if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) latin++;
    }
    var letters = dev + latin;
    return letters ? dev / letters : 0;
  }

  async function extractPdf(data, title) {
    var pdf = await pdfjsLib.getDocument({ data: data, isEvalSupported: false }).promise;
    var sentences = [];
    var total = pdf.numPages;
    var emptyPages = 0;
    for (var p = 1; p <= total; p++) {
      var page = await pdf.getPage(p);
      var tc = await page.getTextContent();
      var text = normalize(itemsToText(tc.items));
      if (!text) emptyPages++;
      var sents = splitSentences(text);
      for (var i = 0; i < sents.length; i++) sentences.push({ t: sents[i], p: p });
      setStatus('Reading page ' + p + ' of ' + total);
      els.bar.style.width = Math.round((p / total) * 100) + '%';
      if (page.cleanup) page.cleanup();
      await tick(0);            // keep the tab responsive on long books
    }
    if (pdf.destroy) { try { pdf.destroy(); } catch (e) {} }
    return { sentences: sentences, pages: total, emptyPages: emptyPages };
  }

  /* ---------- persistence ---------- */
  function loadPositions() {
    try { return JSON.parse(localStorage.getItem(POS_KEY) || '{}') || {}; } catch (e) { return {}; }
  }
  function savePos() {
    if (!S.docKey) return;
    try {
      var all = loadPositions();
      all[S.docKey] = { idx: S.idx, n: S.sentences.length, title: S.title, pages: S.pages, lang: S.lang, rate: S.rate, ts: Date.now() };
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
    els.reader.hidden = false;
    els.btnHome.hidden = false;
  }
  function showHome() {
    els.reader.hidden = true;
    els.home.hidden = false;
    els.btnHome.hidden = true;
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

  /* ---------- loading a document ---------- */
  function setLang(lang) {
    S.lang = lang;
    savePos();
    render();
    if (S.playing) speakCurrent();
  }

  async function startDoc(result, title, docKey, startIdx) {
    S.sentences = result.sentences;
    S.pages = result.pages;
    S.title = title;
    S.docKey = docKey;
    S.idx = Math.min(startIdx || 0, Math.max(0, S.sentences.length - 1));
    S.playing = false;
    if (!S.sentences.length) {
      showHome();
      homeMsg('<b>No text found.</b> This PDF looks like scanned images — there is no text layer to read. ' +
        'OCR is not built in. Try a PDF that has selectable text.', 'errbox');
      setStatus('Empty');
      return;
    }
    var share = devanagariShare(S.sentences.map(function (s) { return s.t; }).join(' ').slice(0, 4000));
    if (share > 0.3) S.lang = 'hi';
    else if (share < 0.05) S.lang = 'en';
    showReader();
    render();
    setStatus('Ready · tap ▶ to listen');
    homeMsg('');
    if (result.emptyPages && result.emptyPages === result.pages) {
      homeMsg('Every page had no text layer.', 'errbox');
    }
    try { await idb.put(docKey, { sentences: S.sentences, pages: S.pages, title: title, ts: Date.now() }); } catch (e) {}
    savePos();
    if (share > 0.3) {
      setStatus('Devanagari text · Hindi voice');
    }
    return true;
  }

  async function openFile(file) {
    if (!file) return;
    homeMsg('');
    els.btnPick.disabled = true;
    els.btnPickLabel.textContent = 'Opening…';
    setStatus('Opening ' + file.name);
    try {
      var buf = await file.arrayBuffer();
      var result = await extractPdf(new Uint8Array(buf), file.name);
      var key = docKeyFor(file.name, file.size);
      var saved = loadPositions()[key];
      var start = 0;
      if (saved && saved.idx > 2) {
        var at = window.confirm('You stopped at sentence ' + (saved.idx + 1) + ' of ' + saved.n + ' (' + fmtPct(saved.idx, saved.n) + '%). Continue from there?\n\nOK = continue · Cancel = start over');
        if (at) start = saved.idx;
      }
      await startDoc(result, file.name, key, start);
    } catch (e) {
      showHome();
      homeMsg('<b>Could not open that PDF.</b> ' + esc((e && e.message) || String(e)), 'errbox');
      setStatus('Failed');
    } finally {
      els.btnPick.disabled = false;
      els.btnPickLabel.textContent = 'Choose a PDF';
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
      var result = await extractPdf(new Uint8Array(buf), name);
      await startDoc(result, name, docKeyFor(name, buf.byteLength), 0);
    } catch (e) {
      homeMsg('<b>That link did not load.</b> Most sites block a web page from fetching their PDFs directly ' +
        '(cross-origin), so this only works for links that allow it. Open the PDF in Chrome, download it, then use ' +
        '“Choose a PDF”.', 'warnbox');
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
    els.resumeMeta.textContent = 'Stopped at ' + fmtPct(p.idx, p.n) + '% · sentence ' + (p.idx + 1) + ' of ' + p.n + (p.pages ? ' · ' + p.pages + ' pages' : '');
    els.resumeCard.hidden = false;
    els.btnResume.onclick = async function () {
      if (!doc) { homeMsg('Open the same PDF again to continue where you stopped.', 'warnbox'); return; }
      await startDoc({ sentences: doc.sentences, pages: doc.pages }, doc.title, k, p.idx);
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
    itemsToText: itemsToText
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
