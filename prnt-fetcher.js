#!/usr/bin/env node
// prnt.sc random screenshot viewer
// Usage: node prnt-fetcher.js [port]   then open http://localhost:3000
// Images are cached in /tmp/prnt-fetcher (override with PRNT_DIR env var).

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.argv[2] || process.env.PORT || 9000);
// 127.0.0.1 = this PC only. Use HOST=0.0.0.0 to open it from your phone on the same Wi-Fi.
const HOST = process.env.HOST || '127.0.0.1';
const DIR = process.env.PRNT_DIR || '/tmp/prnt-fetcher';
const RATE = Number(process.env.RATE || 1); // max outgoing requests per second
const PREFETCH = 4;          // images kept ready ahead of the viewer
const MAX_ATTEMPTS = 25;     // random IDs tried per image before giving up
const UA =
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';

fs.mkdirSync(DIR, { recursive: true });

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
function randomId() {
    let id = '';
    const bytes = crypto.randomBytes(6);
    for (let i = 0; i < 6; i++) id += ALPHABET[bytes[i] % ALPHABET.length];
    return id;
}

const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const MIME = Object.fromEntries(Object.entries(EXT).map(([m, e]) => [e, m]));

function log(...a) {
    console.log(new Date().toISOString().slice(11, 19), ...a);
}

// --- rate limiting --------------------------------------------------------
// Every outgoing request takes a slot; slots are spaced 1/RATE seconds apart.
// On 429/403/503 we back off exponentially (honouring Retry-After when given).
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let nextSlot = 0;
let backoffUntil = 0;
let backoffMs = 0;

async function throttle() {
    const now = Date.now();
    const t = Math.max(now, nextSlot, backoffUntil);
    nextSlot = t + 1000 / RATE;
    if (t > now) await sleep(t - now);
}

function penalize(res) {
    const retry = Number(res.headers.get('retry-after'));
    backoffMs = retry > 0 ? retry * 1000 : Math.min(Math.max(backoffMs * 2, 5000), 5 * 60000);
    backoffUntil = Date.now() + backoffMs;
    log(`got HTTP ${res.status} from ${new URL(res.url).host}, backing off ${(backoffMs / 1000).toFixed(0)}s`);
}

async function limitedFetch(url, opts) {
    await throttle();
    const res = await fetch(url, opts);
    if (res.status === 429 || res.status === 403 || res.status === 503) penalize(res);
    else if (res.ok) backoffMs = 0;
    return res;
}

// Fetch one prnt.sc page and download its screenshot. Returns entry or null.
async function tryId(id) {
    const page = await limitedFetch(`https://prnt.sc/${id}`, {
        headers: { 'User-Agent': UA, Accept: 'text/html' },
        signal: AbortSignal.timeout(10000),
    });
    if (!page.ok) return null;
    const html = await page.text();
    const m =
        html.match(/<img[^>]+class="[^"]*screenshot-image[^"]*"[^>]+src="([^"]+)"/i) ||
        html.match(/<meta[^>]+property="og:image"[^>]+content="([^"]+)"/i);
    if (!m) return null;
    let src = m[1];
    if (src.startsWith('//')) src = 'https:' + src;
    // "screenshot removed" placeholder lives on st.prntscr.com
    if (!/^https?:/.test(src) || src.includes('st.prntscr.com')) return null;

    const img = await limitedFetch(src, {
        headers: { 'User-Agent': UA, Referer: 'https://prnt.sc/' },
        signal: AbortSignal.timeout(15000),
    });
    if (!img.ok) return null;
    if (/removed\.png/.test(img.url)) return null; // dead imgur link redirect
    const type = (img.headers.get('content-type') || '').split(';')[0].trim();
    const ext = EXT[type];
    if (!ext) return null;
    const buf = Buffer.from(await img.arrayBuffer());
    if (buf.length < 1000) return null; // placeholders / broken images

    const file = `${id}.${ext}`;
    fs.writeFileSync(path.join(DIR, file), buf);
    return { id, file, url: `https://prnt.sc/${id}`, size: buf.length, time: Date.now() };
}

async function fetchOne() {
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
        const id = randomId();
        try {
            const e = await tryId(id);
            if (e) {
                log(`saved ${e.file} (${(e.size / 1024).toFixed(0)} KB)`);
                return e;
            }
        } catch (err) {
            log(`error on ${id}: ${err.message}`);
        }
    }
    return null;
}

// --- prefetch queue -------------------------------------------------------
const ready = [];     // fetched, not yet shown
let inFlight = 0;
let lastError = null;
let waiters = [];

function fill() {
    while (ready.length + inFlight < PREFETCH) {
        inFlight++;
        fetchOne()
            .then((e) => {
                if (e) {
                    lastError = null;
                    const w = waiters.shift();
                    if (w) w(e);
                    else ready.push(e);
                } else {
                    lastError = `No image found after ${MAX_ATTEMPTS} attempts (prnt.sc may be blocking requests).`;
                    // fail any waiters so the UI doesn't hang forever
                    waiters.splice(0).forEach((w) => w(null));
                }
            })
            .finally(() => {
                inFlight--;
                if (!lastError) fill();
            });
    }
}

function nextImage() {
    lastError = null;
    const e = ready.shift();
    fill();
    if (e) return Promise.resolve(e);
    return new Promise((resolve) => waiters.push(resolve));
}

// Already-downloaded images in /tmp, newest first (so history survives restarts)
function listSaved() {
    return fs
        .readdirSync(DIR)
        .filter((f) => /^[a-z0-9]+\.(png|jpg|gif|webp)$/.test(f))
        .map((f) => {
            const st = fs.statSync(path.join(DIR, f));
            const id = f.split('.')[0];
            return { id, file: f, url: `https://prnt.sc/${id}`, size: st.size, time: st.mtimeMs };
        })
        .sort((a, b) => a.time - b.time);
}

// --- HTTP server ----------------------------------------------------------
function json(res, code, obj) {
    res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://localhost');
    try {
        if (u.pathname === '/') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            return res.end(PAGE);
        }
        if (u.pathname === '/api/next') {
            const e = await nextImage();
            return e ? json(res, 200, e) : json(res, 502, { error: lastError || 'fetch failed' });
        }
        if (u.pathname === '/api/history') return json(res, 200, listSaved());
        if (u.pathname === '/api/status')
            return json(res, 200, {
                ready: ready.length,
                inFlight,
                dir: DIR,
                rate: RATE,
                backoffSec: Math.max(0, Math.ceil((backoffUntil - Date.now()) / 1000)),
                lastError,
            });
        if (u.pathname.startsWith('/img/')) {
            const file = path.basename(decodeURIComponent(u.pathname.slice(5)));
            const p = path.join(DIR, file);
            if (!fs.existsSync(p)) return json(res, 404, { error: 'not found' });
            const headers = {
                'Content-Type': MIME[file.split('.').pop()] || 'application/octet-stream',
                'Cache-Control': 'max-age=86400',
            };
            // ?download=1 makes the browser save the file instead of showing it
            if (u.searchParams.has('download')) headers['Content-Disposition'] = `attachment; filename="prnt-${file}"`;
            res.writeHead(200, headers);
            return fs.createReadStream(p).pipe(res);
        }
        if (u.pathname.startsWith('/api/delete/') && req.method === 'POST') {
            const file = path.basename(decodeURIComponent(u.pathname.slice(12)));
            fs.rmSync(path.join(DIR, file), { force: true });
            return json(res, 200, { ok: true });
        }
        json(res, 404, { error: 'not found' });
    } catch (err) {
        log('server error:', err);
        json(res, 500, { error: err.message });
    }
});

const PAGE = /* html */ `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>prnt.sc viewer</title>
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; background: #111; color: #ddd; font: 14px system-ui, sans-serif; }
  body { display: flex; flex-direction: column; }
  header { display: flex; gap: 8px; align-items: center; padding: 8px 12px; background: #1b1b1b; border-bottom: 1px solid #333; flex-wrap: wrap; }
  header .info { flex: 1; min-width: 200px; }
  header a { color: #7ab7ff; }
  button { background: #2a2a2a; color: #ddd; border: 1px solid #444; border-radius: 6px; padding: 6px 12px; cursor: pointer; font: inherit; }
  button:hover { background: #363636; }
  button.on { background: #2d5a2d; border-color: #4a8a4a; }
  main { flex: 1; display: flex; align-items: center; justify-content: center; overflow: auto; position: relative; }
  main img { max-width: 100%; max-height: 100%; object-fit: contain; cursor: zoom-in; }
  main.zoom { align-items: flex-start; justify-content: flex-start; }
  main.zoom img { max-width: none; max-height: none; cursor: zoom-out; }
  #msg { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; color: #888; pointer-events: none; }
  #strip { display: flex; gap: 4px; padding: 6px; overflow-x: auto; background: #1b1b1b; border-top: 1px solid #333; height: 76px; }
  #strip img { height: 62px; border: 2px solid transparent; border-radius: 3px; cursor: pointer; opacity: .6; }
  #strip img.cur { border-color: #7ab7ff; opacity: 1; }
  kbd { background: #333; border-radius: 3px; padding: 1px 5px; font-size: 12px; }
  .keys { color: #888; font-size: 12px; }
  #status { color: #c9a227; font-size: 12px; }
  main { touch-action: pan-y pinch-zoom; }
  /* phones: big buttons pinned to the bottom, no keyboard hints */
  @media (max-width: 700px), (pointer: coarse) {
    .keys { display: none; }
    header { order: 3; padding: 6px; gap: 6px; border-top: 1px solid #333; border-bottom: 0; }
    header .info { order: -1; flex-basis: 100%; text-align: center; font-size: 13px; }
    header button { flex: 1; padding: 12px 0; font-size: 16px; }
    #strip { height: 58px; } #strip img { height: 46px; }
  }
</style></head>
<body>
<header>
  <button id="prev" title="Previous (←)">◀ Prev</button>
  <button id="next" title="Next (→ / Space)">Next ▶</button>
  <button id="auto" title="Slideshow (A)">▶ Auto</button>
  <button id="dl" title="Download to this device (S)">⬇ Save</button>
  <button id="del" title="Delete from /tmp (Del)">🗑</button>
  <span class="info" id="info"></span>
  <span id="status"></span>
  <span class="keys"><kbd>←</kbd><kbd>→</kbd> browse · <kbd>Space</kbd> next · <kbd>A</kbd> auto · <kbd>S</kbd> save · <kbd>Z</kbd> zoom · <kbd>O</kbd> open on prnt.sc · <kbd>Del</kbd> delete</span>
</header>
<main id="main"><img id="img" alt=""><div id="msg">Loading…</div></main>
<div id="strip"></div>
<script>
const $ = (id) => document.getElementById(id);
let hist = [], idx = -1, loading = false, autoTimer = null;

function show(i) {
  if (i < 0 || i >= hist.length) return;
  idx = i;
  const e = hist[i];
  $('img').src = '/img/' + e.file;
  $('msg').textContent = '';
  $('info').innerHTML = (i + 1) + ' / ' + hist.length + ' · <a href="' + e.url + '" target="_blank">' + e.id +
    '</a> · ' + (e.size / 1024).toFixed(0) + ' KB';
  history.replaceState(null, '', '#' + e.id);
  [...$('strip').children].forEach((t, j) => t.classList.toggle('cur', j === i));
  const cur = $('strip').children[i];
  if (cur) cur.scrollIntoView({ inline: 'center', block: 'nearest' });
}

function addThumb(e) {
  const t = document.createElement('img');
  t.src = '/img/' + e.file; t.loading = 'lazy'; t.title = e.id;
  t.onclick = () => show(hist.indexOf(e));
  $('strip').appendChild(t);
}

async function next() {
  if (idx < hist.length - 1) return show(idx + 1);
  if (loading) return;
  loading = true;
  $('msg').textContent = 'Fetching a new screenshot…';
  try {
    const r = await fetch('/api/next');
    const e = await r.json();
    if (!r.ok) throw new Error(e.error);
    hist.push(e); addThumb(e); show(hist.length - 1);
  } catch (err) {
    $('msg').textContent = 'Error: ' + err.message;
    stopAuto();
  } finally { loading = false; }
}
function prev() { show(idx - 1); }

function stopAuto() { clearInterval(autoTimer); autoTimer = null; $('auto').classList.remove('on'); }
function toggleAuto() {
  if (autoTimer) return stopAuto();
  autoTimer = setInterval(next, 3000); $('auto').classList.add('on'); next();
}

async function del() {
  const e = hist[idx]; if (!e) return;
  await fetch('/api/delete/' + e.file, { method: 'POST' });
  hist.splice(idx, 1); $('strip').children[idx].remove();
  if (hist.length === 0) { idx = -1; $('img').removeAttribute('src'); return next(); }
  show(Math.min(idx, hist.length - 1));
}

function download() {
  const e = hist[idx]; if (!e) return;
  const a = document.createElement('a');
  a.href = '/img/' + e.file + '?download=1'; a.download = 'prnt-' + e.file;
  document.body.appendChild(a); a.click(); a.remove();
}

$('next').onclick = next; $('prev').onclick = prev; $('auto').onclick = toggleAuto;
$('del').onclick = del; $('dl').onclick = download;
$('img').onclick = () => $('main').classList.toggle('zoom');

// swipe left/right on touch screens (ignored while zoomed, so you can pan)
let tx = null, ty = null;
$('main').addEventListener('touchstart', (ev) => {
  if (ev.touches.length !== 1) { tx = null; return; }
  tx = ev.touches[0].clientX; ty = ev.touches[0].clientY;
}, { passive: true });
$('main').addEventListener('touchend', (ev) => {
  if (tx === null || $('main').classList.contains('zoom')) return;
  const dx = ev.changedTouches[0].clientX - tx, dy = ev.changedTouches[0].clientY - ty;
  tx = null;
  if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) dx < 0 ? next() : prev();
});

// show prefetch / rate-limit state
setInterval(async () => {
  try {
    const s = await (await fetch('/api/status')).json();
    $('status').textContent = s.backoffSec ? 'rate-limited, waiting ' + s.backoffSec + 's'
      : (loading ? 'fetching…' : s.ready + ' ready');
  } catch { $('status').textContent = 'server offline'; }
}, 2000);
document.addEventListener('keydown', (ev) => {
  if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
  switch (ev.key) {
    case 'ArrowRight': case ' ': case 'l': ev.preventDefault(); next(); break;
    case 'ArrowLeft': case 'h': ev.preventDefault(); prev(); break;
    case 'a': case 'A': toggleAuto(); break;
    case 'z': case 'Z': $('main').classList.toggle('zoom'); break;
    case 's': case 'S': download(); break;
    case 'o': case 'O': if (hist[idx]) window.open(hist[idx].url, '_blank'); break;
    case 'Delete': case 'x': del(); break;
    case 'Home': show(0); break;
    case 'End': show(hist.length - 1); break;
  }
});

(async () => {
  hist = await (await fetch('/api/history')).json();
  hist.forEach(addThumb);
  const want = location.hash.slice(1);
  const i = hist.findIndex((e) => e.id === want);
  if (i >= 0) show(i); else next();
})();
</script>
</body></html>`;

server.listen(PORT, HOST, () => {
    log(`viewer: http://${HOST === '0.0.0.0' ? '<this-pc-ip>' : 'localhost'}:${PORT}   images: ${DIR}   rate: ${RATE} req/s`);
    fill(); // start prefetching right away
});
