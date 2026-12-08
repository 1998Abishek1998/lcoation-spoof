#!/usr/bin/env node
// iPhone Location Changer: move your iPhone's GPS (or the iOS Simulator's) from a map,
// so apps on the phone, like your driver app, see the fake location.
//
//   One-time:  brew install pipx && pipx install pymobiledevice3   (iPhone: Developer Mode on, cable, Trust)
//   Run:       node iphone-location.mjs                      (opens http://127.0.0.1:4646)
//
//   Phone app: cd phone-app && npm install && npm run build, then: node iphone-location.mjs --phone
//              (scan the QR code with the iPhone; both on the same Wi-Fi)
//
// No npm install needed without --phone (Node 18+). Options: PORT=5000, PMD_PYTHON=/path/to/python, IPHONE_UDID=<udid>

import http from 'node:http';
import { spawn, execFile } from 'node:child_process';
import readline from 'node:readline';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const PORT = Number(process.env.PORT || 4646);
const PHONE = process.argv.includes('--phone');
const HOST = PHONE ? '0.0.0.0' : '127.0.0.1';
const PHONE_DIR = fileURLToPath(new URL('phone-app', import.meta.url));
const KEY_PATH = path.join(os.homedir(), '.iphone-location-key');
const HELPER_PATH = path.join(os.tmpdir(), 'iphone-location-helper.py');
const ORIGINS = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`]);
const HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);

// ---------- shared state, events, log ----------
const state = { target: 'iphone', current: null, applied: null };
const clients = new Set();
const logs = [];

function emit(type, data) {
  const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(msg);
}
function log(level, msg) {
  const e = { t: Date.now(), level, msg };
  logs.push(e);
  if (logs.length > 150) logs.shift();
  emit('log', e);
  const tag = { ok: '✓', err: '✗', warn: '!', info: '·' }[level] || '·';
  console.log(`${new Date().toLocaleTimeString()} ${tag} ${msg}`);
}
function snapshot() {
  return {
    target: state.target,
    platform: process.platform,
    current: state.current,
    applied: state.applied,
    iphone: { state: iphone.state, device: iphone.device, error: iphone.error, lastStatus: iphone.lastStatus, pmd: iphone.pmd },
    sim: { booted: sim.booted, udid: sim.udid, error: sim.error },
    drive: drive ? driveInfo() : null,
  };
}
const emitStatus = () => emit('status', snapshot());

function applied(lat, lng, src) {
  const where = state.target === 'iphone' ? (iphone.device?.name || 'iPhone') : 'Simulator';
  state.applied = { lat, lng, t: Date.now(), where };
  emit('applied', state.applied);
  if (src !== 'drive') log('ok', `${where} is now at ${lat.toFixed(6)}, ${lng.toFixed(6)}`);
}
function cleared() {
  state.applied = null;
  emit('applied', { cleared: true, t: Date.now() });
  log('ok', 'Back to the real GPS');
}

// ---------- pymobiledevice3 discovery ----------
function findPython() {
  if (process.env.PMD_PYTHON) return process.env.PMD_PYTHON;
  const home = os.homedir();
  const dirs = (process.env.PATH || '').split(path.delimiter).concat([
    path.join(home, '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin',
  ]);
  try {
    for (const v of fs.readdirSync(path.join(home, 'Library/Python'))) dirs.push(path.join(home, 'Library/Python', v, 'bin'));
  } catch {}
  for (const d of dirs) {
    const f = path.join(d, 'pymobiledevice3');
    try {
      // The pip/pipx entry script's shebang names the Python that has the package installed.
      const head = fs.readFileSync(f, 'utf8').slice(0, 800);
      let m = head.match(/exec'\s+"([^"]+)"/);
      if (m) return m[1];
      m = head.match(/^#!\s*(\S+)(?:[ \t]+(\S+))?/);
      if (m) return /\/env$/.test(m[1]) && m[2] ? m[2] : m[1];
    } catch {}
  }
  return 'python3';
}
function checkPmd() {
  const python = findPython();
  return new Promise((resolve) => {
    execFile(python, ['-c', 'import importlib.metadata as m; print(m.version("pymobiledevice3"))'], { timeout: 30000 }, (err, stdout, stderr) => {
      if (!err) return resolve({ ok: true, version: stdout.trim(), python });
      const why = err.code === 'ENOENT' ? `${python} not found` : (stderr || err.message).trim().split('\n').pop();
      resolve({ ok: false, python, error: why });
    });
  });
}

// ---------- iPhone (real device) via a persistent pymobiledevice3 session ----------
const iphone = {
  state: 'idle', device: null, error: null, lastStatus: '', pmd: null,
  proc: null, pending: null, inflight: null, seq: 0, lastAttempt: 0, stderrTail: [],

  async connect() {
    if (this.proc || this.state === 'starting') return;
    this.lastAttempt = Date.now();
    this.error = null; this.lastStatus = 'Checking pymobiledevice3...';
    this.setState('starting');
    this.pmd = await checkPmd();
    if (!this.pmd.ok) {
      this.setState('error', `pymobiledevice3 isn't installed (${this.pmd.error}).\nInstall it in Terminal:  brew install pipx && pipx install pymobiledevice3\n(or: python3 -m pip install -U pymobiledevice3)\nThen click Try again.`);
      log('err', 'pymobiledevice3 not found');
      return;
    }
    log('info', `Using pymobiledevice3 ${this.pmd.version}`);
    const p = spawn(this.pmd.python, ['-u', HELPER_PATH], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, PYTHONUNBUFFERED: '1' } });
    this.proc = p; this.stderrTail = [];
    readline.createInterface({ input: p.stdout }).on('line', (line) => {
      let m; try { m = JSON.parse(line); } catch { return; }
      this.handle(m);
    });
    readline.createInterface({ input: p.stderr }).on('line', (line) => {
      this.stderrTail.push(line);
      if (this.stderrTail.length > 20) this.stderrTail.shift();
    });
    p.stdin.on('error', () => {});
    p.on('error', (e) => { this.proc = null; this.setState('error', `Could not start Python: ${e.message}`); });
    p.on('exit', (code) => {
      this.proc = null; this.inflight = null; this.device = null;
      if (this.state !== 'error') {
        if (code) {
          const tail = this.stderrTail.filter((l) => l.trim()).slice(-3).join('\n');
          this.setState('error', `The connection to the iPhone stopped (exit ${code}).${tail ? '\n' + tail : ''}`);
        } else this.setState('idle');
      } else emitStatus();
      if (shuttingDown) process.exit(0);
    });
  },
  handle(m) {
    if (m.ev === 'status') { this.lastStatus = m.msg; log('info', m.msg); emitStatus(); }
    else if (m.ev === 'ready') {
      this.device = { name: m.name, version: m.version, udid: m.udid };
      this.setState('ready');
      log('ok', `Connected to ${m.name} (iOS ${m.version})`);
      this.pump();
    } else if (m.ev === 'ok') {
      const c = this.inflight; this.inflight = null;
      if (m.cmd === 'set') applied(m.lat, m.lng, c?.src); else cleared();
      this.pump();
    } else if (m.ev === 'error') {
      this.inflight = null;
      this.setState('error', m.msg);
      log('err', m.msg);
    }
  },
  send(cmd) {
    if (cmd.cmd === 'clear' && !this.proc) { log('info', 'Not connected, so the iPhone is already on its real GPS'); return; }
    this.pending = cmd;
    if (!this.proc && this.state !== 'starting' && Date.now() - this.lastAttempt > 8000) this.connect();
    this.pump();
  },
  pump() {
    if (this.state !== 'ready' || this.inflight || !this.pending || !this.proc) return;
    const c = { ...this.pending, id: ++this.seq };
    this.pending = null; this.inflight = c;
    this.proc.stdin.write(JSON.stringify({ cmd: c.cmd, lat: c.lat, lng: c.lng, id: c.id }) + '\n');
  },
  disconnect() {
    const p = this.proc;
    if (!p) { this.setState('idle', null); return; }
    log('info', 'Disconnecting and restoring the real GPS...');
    try { p.stdin.write('{"cmd":"quit"}\n'); } catch {}
    setTimeout(() => { if (this.proc === p) p.kill(); }, 4000);
  },
  setState(s, err) { this.state = s; if (err !== undefined) this.error = err; emitStatus(); },
};

// ---------- iOS Simulator via xcrun simctl ----------
const sim = {
  booted: [], udid: 'booted', error: null, inflight: false, pending: null,
  refresh() {
    if (process.platform !== 'darwin') { this.error = 'The iOS Simulator needs macOS with Xcode.'; emitStatus(); return; }
    execFile('xcrun', ['simctl', 'list', '-j', 'devices'], { timeout: 20000, maxBuffer: 8e6 }, (err, stdout, stderr) => {
      if (err) {
        this.booted = [];
        this.error = err.code === 'ENOENT' ? 'xcrun not found. Install Xcode from the App Store.' : `xcrun simctl failed: ${(stderr || err.message).trim()}`;
      } else {
        try {
          const j = JSON.parse(stdout);
          this.booted = [];
          for (const [rt, list] of Object.entries(j.devices || {})) {
            const runtime = rt.replace(/^com\.apple\.CoreSimulator\.SimRuntime\./, '').replace(/-/g, ' ').replace(/^iOS (\d+) (\d+)/, 'iOS $1.$2');
            for (const d of list) if (d.state === 'Booted') this.booted.push({ name: d.name, udid: d.udid, runtime });
          }
          if (!this.booted.some((b) => b.udid === this.udid)) this.udid = this.booted[0]?.udid || 'booted';
          this.error = this.booted.length ? null : 'No simulator is running. Open it with Xcode > Open Developer Tool > Simulator (or run: open -a Simulator), then click Refresh.';
        } catch (e) { this.error = `Could not read the simulator list: ${e.message}`; }
      }
      emitStatus();
    });
  },
  send(cmd) { this.pending = cmd; this.pump(); },
  pump() {
    if (this.inflight || !this.pending) return;
    const c = this.pending; this.pending = null; this.inflight = true;
    const args = c.cmd === 'set'
      ? ['simctl', 'location', this.udid, 'set', `${c.lat.toFixed(6)},${c.lng.toFixed(6)}`]
      : ['simctl', 'location', this.udid, 'clear'];
    execFile('xcrun', args, { timeout: 15000 }, (err, _so, se) => {
      this.inflight = false;
      if (err) log('err', `Simulator: ${(se || err.message).trim()}`);
      else if (c.cmd === 'set') applied(c.lat, c.lng, c.src);
      else cleared();
      this.pump();
    });
  },
};

const active = () => (state.target === 'iphone' ? iphone : sim);
function setLocation(lat, lng, src) {
  state.current = { lat, lng };
  active().send({ cmd: 'set', lat, lng, src });
}

// ---------- drive along a route ----------
let drive = null;
const R = 6371000, RAD = Math.PI / 180;
function hav(a, b) {
  const dLat = (b[0] - a[0]) * RAD, dLng = (b[1] - a[1]) * RAD;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * RAD) * Math.cos(b[0] * RAD) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function bearing(a, b) {
  const y = Math.sin((b[1] - a[1]) * RAD) * Math.cos(b[0] * RAD);
  const x = Math.cos(a[0] * RAD) * Math.sin(b[0] * RAD) - Math.sin(a[0] * RAD) * Math.cos(b[0] * RAD) * Math.cos((b[1] - a[1]) * RAD);
  return (Math.atan2(y, x) / RAD + 360) % 360;
}
function measure(d) {
  d.cum = [0];
  for (let i = 1; i < d.pts.length; i++) d.cum.push(d.cum[i - 1] + hav(d.pts[i - 1], d.pts[i]));
  d.total = d.cum[d.cum.length - 1];
}
function posAt(d, dist) {
  let i = 1;
  while (i < d.cum.length - 1 && d.cum[i] < dist) i++;
  const a = d.pts[i - 1], b = d.pts[i], seg = d.cum[i] - d.cum[i - 1];
  const f = seg > 0 ? Math.min(1, (dist - d.cum[i - 1]) / seg) : 1;
  return { lat: a[0] + (b[0] - a[0]) * f, lng: a[1] + (b[1] - a[1]) * f, heading: bearing(a, b) };
}
function driveInfo() {
  const p = posAt(drive, drive.dist);
  return { ...p, dist: drive.dist, total: drive.total, paused: drive.paused, speedKmh: drive.speedKmh, interval: drive.interval, loop: drive.loop };
}
function startDrive({ path: pts, speedKmh, interval, loop }) {
  stopDrive(true);
  const clean = [];
  for (const p of pts) {
    if (!Array.isArray(p) || !valid(p[0], p[1])) throw httpErr(400, 'route has an invalid point');
    if (!clean.length || hav(clean[clean.length - 1], p) > 0.3) clean.push([p[0], p[1]]);
  }
  if (clean.length < 2) throw httpErr(400, 'route needs at least two different points');
  drive = { pts: clean, dist: 0, speedKmh: clampSpeed(speedKmh), interval: clampInterval(interval), loop: !!loop, paused: false, last: Date.now(), timer: null };
  measure(drive);
  log('info', `Driving ${(drive.total / 1000).toFixed(2)} km at ${drive.speedKmh} km/h, updating every ${drive.interval} s`);
  tick();
  drive.timer = setInterval(tick, drive.interval * 1000);
}
function tick() {
  if (!drive) return;
  const now = Date.now(), dt = (now - drive.last) / 1000;
  drive.last = now;
  if (!drive.paused) drive.dist = Math.min(drive.total, drive.dist + (drive.speedKmh / 3.6) * dt);
  const p = posAt(drive, drive.dist);
  if (!drive.paused || !state.current) setLocation(p.lat, p.lng, 'drive');
  emit('drive', driveInfo());
  if (drive.dist >= drive.total) {
    if (drive.loop) {
      drive.pts.reverse(); measure(drive); drive.dist = 0;
      log('info', 'End of route, driving back');
    } else {
      log('ok', 'Arrived at the end of the route');
      stopDrive(true);
    }
  }
}
function stopDrive(silent) {
  if (!drive) return;
  clearInterval(drive.timer);
  drive = null;
  emit('driveEnd', {});
  if (!silent) log('info', 'Stopped driving');
}
const clampSpeed = (v) => Math.max(1, Math.min(250, Number(v) || 30));
const clampInterval = (v) => Math.max(0.5, Math.min(30, Number(v) || 1));

// ---------- road routing (OSRM public demo server) ----------
async function roadRoute(q) {
  const pts = String(q.get('pts') || '').split(';').map((s) => s.split(',').map(Number)).filter((p) => p.length === 2 && valid(p[0], p[1]));
  if (pts.length < 2) throw httpErr(400, 'need at least two points');
  if (pts.length > 40) throw httpErr(400, 'too many points (max 40)');
  const url = 'https://router.project-osrm.org/route/v1/driving/' + pts.map((p) => `${p[1].toFixed(6)},${p[0].toFixed(6)}`).join(';') + '?overview=full&geometries=geojson';
  let r;
  try { r = await fetch(url, { signal: AbortSignal.timeout(15000), headers: { 'User-Agent': 'iphone-location-changer/1.0' } }); }
  catch (e) { throw httpErr(502, `routing service unreachable (${e.cause?.code || e.name})`); }
  if (!r.ok) throw httpErr(502, `routing service HTTP ${r.status}`);
  const j = await r.json();
  if (j.code !== 'Ok' || !j.routes?.length) throw httpErr(502, j.message || j.code || 'no road route found');
  return { path: j.routes[0].geometry.coordinates.map((c) => [c[1], c[0]]), distance: j.routes[0].distance, duration: j.routes[0].duration };
}

// ---------- HTTP server ----------
const valid = (lat, lng) => typeof lat === 'number' && typeof lng === 'number' && Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
function httpErr(status, message) { const e = new Error(message); e.status = status; return e; }
function readJson(req) {
  return new Promise((resolve, reject) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 2e6) { reject(httpErr(413, 'body too large')); req.destroy(); } });
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch { reject(httpErr(400, 'invalid JSON')); } });
    req.on('error', reject);
  });
}
function sendJson(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

const routes = {
  'GET /api/status': () => snapshot(),
  'GET /api/route': (_b, q) => roadRoute(q),
  'POST /api/target': (b) => {
    if (!['iphone', 'simulator'].includes(b.target)) throw httpErr(400, 'target must be iphone or simulator');
    if (b.target === 'simulator' && b.simUdid) sim.udid = String(b.simUdid);
    if (b.target !== state.target) {
      if (state.target === 'iphone' && iphone.proc) iphone.disconnect();
      state.target = b.target;
      log('info', `Target: ${b.target === 'iphone' ? 'iPhone' : 'iOS Simulator'}`);
      if (b.target === 'simulator') sim.refresh();
    }
    emitStatus();
    return { ok: true };
  },
  'POST /api/connect': () => { if (state.target === 'iphone') iphone.connect(); else sim.refresh(); return { ok: true }; },
  'POST /api/disconnect': () => { stopDrive(); iphone.disconnect(); return { ok: true }; },
  'POST /api/set': (b) => {
    if (!valid(b.lat, b.lng)) throw httpErr(400, 'lat/lng missing or out of range');
    stopDrive(true);
    setLocation(b.lat, b.lng, 'manual');
    return { ok: true };
  },
  'POST /api/clear': () => { stopDrive(true); active().send({ cmd: 'clear' }); return { ok: true }; },
  'POST /api/drive': (b) => { startDrive(b); return { ok: true }; },
  'POST /api/drive/update': (b) => {
    if (!drive) throw httpErr(409, 'not driving');
    if (b.speedKmh != null) drive.speedKmh = clampSpeed(b.speedKmh);
    if (b.loop != null) drive.loop = !!b.loop;
    if (b.paused != null) { drive.paused = !!b.paused; log('info', drive.paused ? 'Paused' : 'Resumed'); }
    if (b.interval != null) { drive.interval = clampInterval(b.interval); clearInterval(drive.timer); drive.timer = setInterval(tick, drive.interval * 1000); }
    emit('drive', driveInfo());
    return { ok: true };
  },
  'POST /api/drive/stop': () => { stopDrive(); return { ok: true }; },
};

// ---------- phone app (--phone): the built React app, plus a secret key for API calls from the Wi-Fi ----------
let phoneKey = '';
function loadPhoneKey() {
  // Kept between runs so the home-screen icon keeps working. Delete the file to revoke old links.
  try { phoneKey = fs.readFileSync(KEY_PATH, 'utf8').trim(); } catch {}
  if (phoneKey.length < 32) {
    phoneKey = crypto.randomBytes(16).toString('hex');
    fs.writeFileSync(KEY_PATH, phoneKey, { mode: 0o600 });
  }
}
function keyOk(k) {
  const a = Buffer.from(String(k || '')), b = Buffer.from(phoneKey);
  return PHONE && b.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml' };
function sendPhoneFile(pathname, res) {
  const name = pathname.slice('/phone/'.length) || 'index.html';
  // Only plain names, at most one folder deep (what Vite emits), so no path can leave dist/.
  if (!/^(assets\/)?[\w-][\w.-]*$/.test(name)) { res.writeHead(404); return res.end(); }
  fs.readFile(path.join(PHONE_DIR, 'dist', name), (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'content-type': MIME[path.extname(name)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(data);
  });
}
function showPhoneLink() {
  execFile('scutil', ['--get', 'LocalHostName'], async (err, out) => {
    const ip = Object.values(os.networkInterfaces()).flat().find((i) => i.family === 'IPv4' && !i.internal)?.address;
    const host = err ? ip : `${out.trim()}.local`; // the .local name survives IP changes
    if (!host) return console.log('  No network found. Join the Wi-Fi and start again.');
    const link = (h) => `http://${h}:${PORT}/phone/?k=${phoneKey}`;
    console.log(`  Phone app: scan with the iPhone camera, then Share > Add to Home Screen.\n  Keep this link private: it controls your phone's location.\n\n  ${link(host)}`);
    if (ip && ip !== host) console.log(`  If that doesn't open: ${link(ip)}`);
    try {
      const qr = await import(path.join(PHONE_DIR, 'node_modules/qrcode-terminal/lib/main.js'));
      qr.default.generate(link(host), { small: true });
    } catch { console.log('  (No QR code: run npm install in phone-app)'); }
  });
}

const server = http.createServer(async (req, res) => {
  // Anyone on the network can fake a Host header, so "local" also needs a loopback connection.
  const local = req.socket.remoteAddress === '127.0.0.1' && HOSTS.has(req.headers.host || '');
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch { res.writeHead(400); return res.end(); }
  if (PHONE && req.method === 'GET' && url.pathname.startsWith('/phone/')) return sendPhoneFile(url.pathname, res);
  const keyed = keyOk(req.headers['x-key'] || url.searchParams.get('k'));
  if (!local && !keyed) return sendJson(res, 403, { error: 'Wrong or missing key. Scan the QR code on the Mac again.' });
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(PAGE);
  }
  if (req.method === 'GET' && url.pathname === '/api/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write(`retry: 2000\nevent: status\ndata: ${JSON.stringify(snapshot())}\n\n`);
    for (const e of logs.slice(-40)) res.write(`event: log\ndata: ${JSON.stringify(e)}\n\n`);
    if (state.applied) res.write(`event: applied\ndata: ${JSON.stringify(state.applied)}\n\n`);
    clients.add(res);
    const ka = setInterval(() => res.write(': ping\n\n'), 20000);
    req.on('close', () => { clearInterval(ka); clients.delete(res); });
    return;
  }
  const handler = routes[`${req.method} ${url.pathname}`];
  if (!handler) return sendJson(res, 404, { error: 'not found' });
  if (req.method === 'POST') {
    // Only this page may drive the phone: blocks other websites from posting to localhost.
    if ((!keyed && !ORIGINS.has(req.headers.origin || '')) || !/application\/json/.test(req.headers['content-type'] || '')) {
      return sendJson(res, 403, { error: 'forbidden' });
    }
  }
  try {
    const body = req.method === 'POST' ? await readJson(req) : {};
    sendJson(res, 200, await handler(body, url.searchParams));
  } catch (e) {
    sendJson(res, e.status || 500, { error: e.message });
  }
});

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) process.exit(0);
  shuttingDown = true;
  console.log('\nRestoring the real GPS and exiting...');
  stopDrive(true);
  if (iphone.proc) { iphone.disconnect(); setTimeout(() => process.exit(0), 5000); }
  else process.exit(0);
}

function main() {
  if (PHONE) {
    if (!fs.existsSync(path.join(PHONE_DIR, 'dist/index.html'))) {
      console.error('The phone app is not built yet. Run:  cd phone-app && npm install && npm run build');
      process.exit(1);
    }
    loadPhoneKey();
  }
  fs.writeFileSync(HELPER_PATH, HELPER);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  server.on('error', (e) => {
    console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is busy. Is it already running? Or start with PORT=4747 node iphone-location.mjs` : e.message);
    process.exit(1);
  });
  server.listen(PORT, HOST, () => {
    const url = `http://127.0.0.1:${PORT}`;
    console.log(`\n  iPhone Location Changer is running at ${url}\n  Press Ctrl+C to stop (the phone goes back to its real GPS).\n`);
    if (PHONE) showPhoneLink();
    checkPmd().then((p) => { iphone.pmd = p; emitStatus(); if (!p.ok) console.log('  Note: pymobiledevice3 not found. Install it with: brew install pipx && pipx install pymobiledevice3\n'); });
    if (process.platform === 'darwin' && !process.argv.includes('--no-open')) spawn('open', [url], { stdio: 'ignore', detached: true }).unref();
  });
}

// ---------- Python helper: holds one location-simulation session open, reads JSON lines ----------
const HELPER = String.raw`
import asyncio, json, os, sys
from contextlib import AsyncExitStack, suppress

def out(**kw):
    sys.stdout.write(json.dumps(kw) + "\n")
    sys.stdout.flush()

def status(msg):
    out(ev="status", msg=msg)

DEV_MODE = ("Developer Mode is off. On the iPhone open Settings > Privacy & Security > Developer Mode, turn it on "
            "and let the phone restart. If you can't see that option, run in Terminal:  pymobiledevice3 amfi reveal-developer-mode")
TUNNELD = ("Couldn't open the developer tunnel. On Wi-Fi, plug in the cable and try again. On iOS 17.0 to 17.3 in another Terminal window run:  "
           "sudo pymobiledevice3 remote tunneld  , keep it open, then click Try again. (iOS 17.4+ doesn't need this.)")
HINTS = {
    "NoDeviceConnectedError": "No iPhone found. Unlock it and connect it with a cable, or for Wi-Fi: plug in once, run  pymobiledevice3 lockdown wifi-connections on  , and keep both on the same Wi-Fi.",
    "DeviceNotFoundError": "That iPhone isn't connected. Check the cable and unlock the phone.",
    "ConnectionFailedToUsbmuxdError": "Couldn't reach the Mac's USB device service. Reconnect the cable and try again.",
    "PairingDialogResponsePendingError": "Tap Trust on the iPhone and enter its passcode, then click Try again.",
    "PasswordRequiredError": "Unlock the iPhone and tap Trust, then click Try again.",
    "NotTrustedError": "This Mac isn't trusted yet. Unlock the iPhone and tap Trust.",
    "UserDeniedPairingError": "The iPhone answered Don't Trust. Unplug it, plug it back in and tap Trust.",
    "NotPairedError": "The iPhone isn't paired with this Mac. Unlock it and tap Trust.",
    "DeveloperModeIsNotEnabledError": DEV_MODE,
    "DeveloperModeError": DEV_MODE,
    "UserspaceTunnelUnavailableError": TUNNELD,
    "TunneldConnectionError": TUNNELD,
    "DeviceAlreadyInUseError": "Another tool (Xcode, another location app) is using the iPhone. Close it and try again.",
    "ConnectionTerminatedError": "The iPhone disconnected. Check the cable.",
    "ConnectionAbortedError": "The iPhone disconnected. Check the cable.",
    "TimeoutError": "The iPhone stopped responding. Unlock it, check the cable and try again.",
    "ModuleNotFoundError": "pymobiledevice3 is missing for this Python. Run:  pipx install pymobiledevice3",
    "ImportError": "This pymobiledevice3 is too old. Run:  pipx upgrade pymobiledevice3  (or pip install -U pymobiledevice3)",
}

def friendly(e):
    name = type(e).__name__
    detail = str(e).strip()
    if detail == "TUNNELD_NEEDED":
        return name, TUNNELD
    hint = HINTS.get(name)
    if hint:
        return name, hint
    return name, (name + ": " + detail) if detail else name

async def open_tunnel(stack, udid):
    try:
        from pymobiledevice3.remote.userspace_tunnel import UserspaceRsdTunnel
    except ImportError:
        UserspaceRsdTunnel = None
    if UserspaceRsdTunnel is not None:
        status("Opening the developer tunnel (no sudo needed)...")
        try:
            return await stack.enter_async_context(UserspaceRsdTunnel(serial=udid, remotepairing_fallback=True))
        except Exception as e:
            if type(e).__name__ != "UserspaceTunnelUnavailableError":
                raise
            status("Trying the tunneld service instead...")
    try:
        from pymobiledevice3.tunneld.api import get_tunneld_device_by_udid
    except ImportError:
        from pymobiledevice3.tunneld import get_tunneld_device_by_udid
    rsd = await get_tunneld_device_by_udid(udid)
    if rsd is None:
        raise RuntimeError("TUNNELD_NEEDED")
    stack.push_async_callback(rsd.close)
    return rsd

async def open_session(stack):
    from pymobiledevice3.lockdown import create_using_usbmux
    from pymobiledevice3.services.dvt.instruments.dvt_provider import DvtProvider
    from pymobiledevice3.services.dvt.instruments.location_simulation import LocationSimulation
    from pymobiledevice3.services.mobile_image_mounter import auto_mount
    from pymobiledevice3.exceptions import AlreadyMountedError

    status("Looking for an iPhone (cable or Wi-Fi)...")
    lockdown = await create_using_usbmux(serial=os.environ.get("IPHONE_UDID") or None)
    name = lockdown.all_values.get("DeviceName") or "iPhone"
    version = lockdown.product_version
    udid = lockdown.udid
    status("Found " + name + " (iOS " + version + ")")
    try:
        major = int(version.split(".")[0])
    except ValueError:
        major = 0
    if major >= 17:
        with suppress(Exception):
            await lockdown.close()
        provider = await open_tunnel(stack, udid)
    else:
        stack.push_async_callback(lockdown.close)
        provider = lockdown
    status("Checking the developer disk image (the first time it downloads, about a minute)...")
    try:
        await auto_mount(provider)
        status("Developer disk image mounted")
    except AlreadyMountedError:
        pass
    status("Starting location simulation...")
    dvt = await stack.enter_async_context(DvtProvider(provider))
    loc = await stack.enter_async_context(LocationSimulation(dvt))
    out(ev="ready", name=name, version=version, udid=udid)
    return loc

async def main():
    loop = asyncio.get_running_loop()
    reader = asyncio.StreamReader()
    await loop.connect_read_pipe(lambda: asyncio.StreamReaderProtocol(reader), sys.stdin)
    async with AsyncExitStack() as stack:
        try:
            loc = await open_session(stack)
        except Exception as e:
            kind, msg = friendly(e)
            out(ev="error", fatal=True, kind=kind, msg=msg)
            return 2
        try:
            while True:
                line = await reader.readline()
                if not line:
                    break
                try:
                    cmd = json.loads(line)
                except ValueError:
                    continue
                c = cmd.get("cmd")
                if c == "set":
                    lat, lng = float(cmd["lat"]), float(cmd["lng"])
                    await asyncio.wait_for(loc.set(lat, lng), timeout=15)
                    out(ev="ok", id=cmd.get("id"), cmd="set", lat=lat, lng=lng)
                elif c == "clear":
                    await asyncio.wait_for(loc.clear(), timeout=15)
                    out(ev="ok", id=cmd.get("id"), cmd="clear")
                elif c == "quit":
                    break
        except Exception as e:
            kind, msg = friendly(e)
            out(ev="error", fatal=True, kind=kind, msg=msg)
            return 3
        # Leaving normally (quit, or the app closed): give the phone its real GPS back.
        with suppress(Exception):
            await asyncio.wait_for(loc.clear(), timeout=5)
    return 0

if __name__ == "__main__":
    try:
        sys.exit(asyncio.run(main()))
    except KeyboardInterrupt:
        pass
`;

// ---------- the map page ----------
const PAGE = String.raw`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Location Changer</title>
<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css">
<style>
:root{color-scheme:light dark;--bg:#f3f5fa;--panel:#fff;--ink:#0f1728;--mute:#5b6880;--line:#e2e6ef;--soft:#eef2ff;--acc:#1240e0;--ok:#06844e;--err:#c4312a;--warn:#9a5a00}
@media (prefers-color-scheme:dark){:root{--bg:#0a0d18;--panel:#10152a;--ink:#e7ebf5;--mute:#94a0b8;--line:#232a44;--soft:#18214a;--acc:#5f86ff;--ok:#33c482;--err:#ff6a60;--warn:#e3a443}}
*{box-sizing:border-box;min-width:0}
html,body{height:100%;margin:0}
body{font:14px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:var(--ink);background:var(--bg);display:grid;grid-template-columns:minmax(320px,380px) 1fr;overflow:hidden}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}
aside{height:100vh;overflow-y:auto;background:var(--panel);border-right:1px solid var(--line)}
main{position:relative;height:100vh}
#map{position:absolute;inset:0;background:var(--bg)}
header{display:flex;align-items:center;gap:10px;padding:16px 18px 14px;border-bottom:1px solid var(--line)}
header h1{flex:1;margin:0;font-size:18px;letter-spacing:-.01em}
.pill{font-size:12px;font-weight:650;padding:3px 10px;border-radius:99px;background:var(--soft);color:var(--mute);white-space:nowrap}
.pill.ok{background:color-mix(in srgb,var(--ok) 14%,transparent);color:var(--ok)}
.pill.err{background:color-mix(in srgb,var(--err) 14%,transparent);color:var(--err)}
.pill.busy{background:color-mix(in srgb,var(--warn) 16%,transparent);color:var(--warn)}
section{padding:14px 18px 16px;border-bottom:1px solid var(--line)}
h2{margin:0 0 10px;font-size:13px;font-weight:650;color:var(--mute)}
.sub{color:var(--mute);font-size:13px;margin:6px 0 0}
.row{display:flex;gap:8px;margin-top:10px;flex-wrap:wrap}
.row>*{flex:1}
.btn{height:38px;padding:0 12px;border-radius:9px;border:1px solid var(--line);background:var(--panel);color:var(--ink);font:inherit;font-weight:600;cursor:pointer;white-space:nowrap}
.btn:hover:not(:disabled){border-color:var(--acc)}
.btn:disabled{opacity:.45;cursor:default}
.btn.pri{background:var(--acc);border-color:var(--acc);color:#fff}
.btn.danger{color:var(--err)}
button:focus-visible,input:focus-visible,select:focus-visible,summary:focus-visible{outline:2px solid var(--acc);outline-offset:2px}
input,select{height:38px;width:100%;padding:0 10px;border:1px solid var(--line);border-radius:9px;background:var(--panel);color:var(--ink);font:inherit;font-size:16px}
input[type=checkbox]{width:18px;height:18px;margin:0;accent-color:var(--acc)}
input[type=range]{padding:0;border:0;accent-color:var(--acc);height:28px}
label{display:block;font-size:13px;color:var(--mute)}
label.chk{display:flex;gap:9px;align-items:center;color:var(--ink);font-size:14px;margin-top:10px;cursor:pointer}
.seg{display:grid;grid-auto-flow:column;grid-auto-columns:1fr;gap:3px;padding:3px;border:1px solid var(--line);border-radius:11px;background:var(--bg)}
.seg button{height:34px;border:0;border-radius:8px;background:none;color:var(--mute);font:inherit;font-weight:650;cursor:pointer;padding:0 12px;white-space:nowrap}
.seg button.on{background:var(--panel);color:var(--ink);box-shadow:0 1px 3px rgba(0,0,0,.14)}
.dev{display:flex;align-items:center;gap:10px;margin-top:12px}
.dev .txt{flex:1}
.dev b{display:block}
.dev small{display:block;color:var(--mute);font-size:12.5px}
.led{width:10px;height:10px;border-radius:50%;background:var(--line);flex:none}
.led.ok{background:var(--ok);box-shadow:0 0 0 4px color-mix(in srgb,var(--ok) 20%,transparent)}
.led.err{background:var(--err)}
.led.busy{background:var(--warn);animation:pulse 1s infinite alternate}
@keyframes pulse{to{opacity:.3}}
.msg{margin-top:10px;padding:10px 12px;border-radius:9px;font-size:13px;white-space:pre-wrap;overflow-wrap:anywhere}
.msg.err{background:color-mix(in srgb,var(--err) 10%,transparent);color:var(--ink);border:1px solid color-mix(in srgb,var(--err) 35%,transparent)}
#simSel{margin-top:10px}
.coords{font:650 21px/1.2 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:-.02em;white-space:nowrap}
.okc{color:var(--ok);font-weight:650}
.mutec{color:var(--mute);font-weight:650}
.chips{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px}
.chips button{height:32px;padding:0 10px;border-radius:99px;border:1px solid var(--line);background:var(--panel);color:var(--ink);font:inherit;font-size:13px;cursor:pointer}
.chips button:hover{border-color:var(--acc);color:var(--acc)}
.grid2{display:grid;grid-template-columns:minmax(0,1.4fr) minmax(0,1fr);gap:12px;margin-top:10px;align-items:end}
output{float:right;color:var(--ink);font-weight:650}
.prog{margin-top:12px}
.bar{height:6px;border-radius:9px;background:var(--line);overflow:hidden}
.bar i{display:block;height:100%;width:0;background:var(--acc);transition:width .4s linear}
.prog small{display:block;margin-top:6px;color:var(--mute)}
.log{max-height:220px;overflow-y:auto;font-size:12.5px}
.le{display:flex;gap:8px;padding:4px 0;border-bottom:1px dashed var(--line)}
.le time{color:var(--mute);flex:none;font-variant-numeric:tabular-nums}
.le.ok span{color:var(--ok)}.le.err span{color:var(--err)}.le.warn span{color:var(--warn)}
.empty{color:var(--mute);font-size:13px;margin:0}
details summary{cursor:pointer;font-weight:650}
.steps{padding-left:20px;margin:10px 0 0}
.steps li{margin:0 0 8px}
code{font:12.5px ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--soft);padding:1px 5px;border-radius:5px;overflow-wrap:anywhere}
.tools{position:absolute;z-index:500;top:12px;left:50%;transform:translateX(-50%);box-shadow:0 4px 14px rgba(0,0,0,.18);background:var(--panel)}
.hint{position:absolute;z-index:500;left:12px;bottom:24px;max-width:min(560px,calc(100% - 24px));background:var(--panel);color:var(--ink);padding:8px 12px;border-radius:9px;font-size:13px;box-shadow:0 2px 10px rgba(0,0,0,.15)}
#map.route,#map.order{cursor:crosshair}
.me{position:relative;width:22px;height:22px;margin:-11px 0 0 -11px;border-radius:50%;background:var(--acc);border:3px solid #fff;box-shadow:0 0 0 7px color-mix(in srgb,var(--acc) 22%,transparent),0 2px 6px rgba(0,0,0,.35)}
.me i{display:none;position:absolute;left:50%;top:-14px;margin-left:-6px;border:6px solid transparent;border-top:0;border-bottom:9px solid var(--acc);transform-origin:6px 22px}
.me.mv i{display:block}
.ordw{position:relative}
.ordw .pin{position:absolute;left:-9px;top:-24px;width:18px;height:18px;border-radius:50% 50% 50% 0;transform:rotate(-45deg);background:#e5332a;border:3px solid #fff;box-shadow:0 2px 6px rgba(0,0,0,.35)}
.ordw span{position:absolute;left:12px;top:-26px;background:#fff;color:#111;font:650 12px/1 -apple-system,sans-serif;padding:4px 7px;border-radius:6px;box-shadow:0 1px 4px rgba(0,0,0,.25);white-space:nowrap}
@media (max-width:760px){body{display:flex;flex-direction:column;overflow:auto}main{order:-1;flex:none;height:58vh}aside{height:auto;border:0;overflow:visible}.tools{top:10px;left:54px;right:10px;transform:none}.seg button{padding:0 6px;font-size:13px;overflow:hidden;text-overflow:ellipsis}}
</style>
</head>
<body>
<aside>
<header><h1>Location Changer</h1><span class="pill busy" id="pill">Starting</span></header>

<section>
  <h2>Device</h2>
  <div class="seg" id="tgt"><button data-t="iphone">iPhone</button><button data-t="simulator">iOS Simulator</button></div>
  <div class="dev"><span class="led" id="led"></span><div class="txt"><b id="devName">Not connected</b><small id="devSub"></small></div><button class="btn" id="connBtn">Connect</button></div>
  <select id="simSel" hidden aria-label="Simulator"></select>
  <div class="msg err" id="devErr" hidden></div>
</section>

<section>
  <h2>Location</h2>
  <div class="coords" id="coords">No location set</div>
  <p class="sub" id="appliedTxt">Click the map to move the phone there.</p>
  <form id="llForm" class="row"><input id="llIn" placeholder="27.7172, 85.3240" autocomplete="off" aria-label="Coordinates"><button class="btn pri" style="flex:none">Go</button></form>
  <p class="sub">Jump to (Kathmandu valley)</p>
  <div class="chips" id="chips"></div>
  <div class="row"><button class="btn" id="copyBtn">Copy coordinates</button><button class="btn danger" id="realBtn">Back to real GPS</button></div>
</section>

<section>
  <h2>Drive a route</h2>
  <p class="sub" id="routeTxt" style="margin-top:0"></p>
  <div class="grid2">
    <label>Speed <output id="spdOut"></output><input type="range" id="spd" min="5" max="120" step="5"></label>
    <label>Update every<select id="ivl"><option value="1">1 second</option><option value="2">2 seconds</option><option value="3">3 seconds</option><option value="5">5 seconds</option><option value="10">10 seconds</option></select></label>
  </div>
  <label class="chk"><input type="checkbox" id="roads"> Follow roads</label>
  <label class="chk"><input type="checkbox" id="loop"> Loop back and forth</label>
  <div class="row"><button class="btn" id="undoBtn">Undo point</button><button class="btn" id="clrBtn">Clear route</button></div>
  <div class="row"><button class="btn pri" id="goBtn">Start driving</button><button class="btn" id="pauseBtn">Pause</button><button class="btn" id="stopBtn">Stop</button></div>
  <div class="prog" id="prog" hidden><div class="bar"><i id="progBar"></i></div><small id="progTxt"></small></div>
</section>

<section>
  <h2>Order area</h2>
  <label class="chk" style="margin-top:0"><input type="checkbox" id="ordOn"> Show an order pin and matching radius</label>
  <div class="grid2"><label>Radius (km)<input type="number" id="ordKm" min="0.1" max="100" step="0.1" inputmode="decimal"></label><p class="sub" id="ordTxt" style="margin:0 0 4px"></p></div>
  <p class="sub">Place it with “Order pin” above the map, and set the radius your engine uses, to see whether the phone should match.</p>
</section>

<section>
  <h2>Activity</h2>
  <div id="log" class="log"><p class="empty">Nothing yet.</p></div>
</section>

<section>
  <details id="setup"><summary>First-time iPhone setup</summary>
    <ol class="steps">
      <li>Install the tool once, in Terminal: <code>brew install pipx &amp;&amp; pipx install pymobiledevice3</code> (without Homebrew: <code>python3 -m pip install -U pymobiledevice3</code>)</li>
      <li>Connect the iPhone to this Mac with a cable, unlock it and tap <b>Trust</b>.</li>
      <li>Turn on Developer Mode: Settings → Privacy &amp; Security → Developer Mode (the phone restarts). If it isn't there, run <code>pymobiledevice3 amfi reveal-developer-mode</code>.</li>
      <li>Click <b>Connect</b>. The first time, it downloads Apple's developer disk image, which takes about a minute.</li>
      <li>On the iPhone, set your driver app's location permission to <b>Always</b> or <b>While Using</b>, as you normally would.</li>
    </ol>
    <p class="sub" id="pmdTxt"></p>
  </details>
</section>
</aside>

<main>
  <div id="map"></div>
  <div class="tools seg" id="modes"><button data-m="move">Move phone</button><button data-m="route">Plan route</button><button data-m="order">Order pin</button></div>
  <div class="hint" id="hint"></div>
</main>

<script src="https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js"></script>
<script>
{
'use strict';
const $ = (s) => document.querySelector(s);
const LS = 'locChanger.v1';
const PLACES = [['Thamel',27.7154,85.3123],['New Baneshwor',27.6915,85.3420],['Patan',27.6727,85.3253],['Koteshwor',27.6789,85.3494],['Kalanki',27.6933,85.2817],['Chabahil',27.7172,85.3466],['Boudha',27.7215,85.3620],['Maharajgunj',27.7369,85.3304],['Kirtipur',27.6788,85.2775],['Bhaktapur',27.6722,85.4280]];
const HINTS = {
  move: 'Click the map or drag the blue dot to move the phone. Arrow keys nudge it 25 m (with Shift, 250 m).',
  route: 'Click points along the way. The route starts where the phone is now.',
  order: 'Click where the order is waiting. Drag the red pin to adjust it.'
};

function load() {
  let p = {};
  try { p = JSON.parse(localStorage.getItem(LS)) || {}; } catch (e) {}
  if (!p.view) p.view = { lat: 27.7172, lng: 85.324, z: 14 };
  if (p.speed == null) p.speed = 30;
  if (p.interval == null) p.interval = 1;
  if (p.roads == null) p.roads = true;
  if (p.loop == null) p.loop = false;
  if (!Array.isArray(p.wps)) p.wps = [];
  if (!Array.isArray(p.path)) p.path = [];
  if (!p.order) p.order = { show: false, lat: 27.7105, lng: 85.318, km: 3 };
  return p;
}
const P = load();
const save = () => { try { localStorage.setItem(LS, JSON.stringify(P)); } catch (e) {} };

const R = 6371000, RAD = Math.PI / 180;
function hav(a, b) {
  const dl = (b[0] - a[0]) * RAD, dg = (b[1] - a[1]) * RAD;
  const h = Math.sin(dl / 2) ** 2 + Math.cos(a[0] * RAD) * Math.cos(b[0] * RAD) * Math.sin(dg / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
const plen = (p) => { let s = 0; for (let i = 1; i < p.length; i++) s += hav(p[i - 1], p[i]); return s; };
const fd = (m) => m < 1000 ? Math.round(m) + ' m' : (m / 1000).toFixed(m < 10000 ? 2 : 1) + ' km';
const fmin = (s) => s < 90 ? Math.max(1, Math.round(s)) + ' s' : Math.round(s / 60) + ' min';

function api(url, body) {
  const o = { headers: { 'Content-Type': 'application/json' } };
  if (body !== undefined) { o.method = 'POST'; o.body = JSON.stringify(body); }
  return fetch(url, o).then((r) => r.json().catch(() => ({})).then((j) => {
    if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
    return j;
  }));
}
const fail = (e) => addLog({ level: 'err', msg: e.message, t: Date.now() });

let ST = null, cur = null, mode = 'move', driving = null;

// ----- map -----
const map = L.map('map', { keyboard: false, zoomControl: true }).setView([P.view.lat, P.view.lng], P.view.z);
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors' }).addTo(map);
map.on('moveend', () => { const c = map.getCenter(); P.view = { lat: c.lat, lng: c.lng, z: map.getZoom() }; save(); });

const me = L.marker([P.view.lat, P.view.lng], { draggable: true, zIndexOffset: 1000, icon: L.divIcon({ className: '', iconSize: [0, 0], html: '<div class="me"><i></i></div>' }) });
me.on('dragstart', () => { if (driving) api('/api/drive/stop', {}).catch(fail); });
me.on('dragend', () => { const ll = me.getLatLng(); teleport(ll.lat, ll.lng); });

const routeLine = L.polyline([], { color: '#1240e0', weight: 5, opacity: 0.7 }).addTo(map);
const wpLayer = L.layerGroup().addTo(map);
const ordM = L.marker([P.order.lat, P.order.lng], { draggable: true, icon: L.divIcon({ className: '', iconSize: [0, 0], html: '<div class="ordw"><div class="pin"></div><span>Order</span></div>' }) });
const ordC = L.circle([P.order.lat, P.order.lng], { radius: P.order.km * 1000, color: '#e5332a', weight: 1.5, fillOpacity: 0.07, dashArray: '5 6', interactive: false });
ordM.on('drag', () => { const ll = ordM.getLatLng(); P.order.lat = ll.lat; P.order.lng = ll.lng; ordC.setLatLng(ll); renderOrder(); });
ordM.on('dragend', save);

function setMe(lat, lng, heading, moving) {
  cur = { lat, lng };
  me.setLatLng([lat, lng]);
  if (!map.hasLayer(me)) me.addTo(map);
  const el = me.getElement() && me.getElement().querySelector('.me');
  if (el) {
    el.classList.toggle('mv', !!moving);
    if (heading != null) el.querySelector('i').style.transform = 'rotate(' + Math.round(heading) + 'deg)';
  }
  $('#coords').textContent = lat.toFixed(6) + ', ' + lng.toFixed(6);
  renderOrder();
}
function teleport(lat, lng) {
  setMe(lat, lng, null, false);
  P.last = { lat, lng }; save();
  api('/api/set', { lat, lng }).catch(fail);
}

map.on('click', (e) => {
  const lat = e.latlng.lat, lng = e.latlng.lng;
  if (mode === 'move') {
    teleport(lat, lng);
  } else if (mode === 'route') {
    if (driving) return;
    if (!P.wps.length && cur) P.wps.push([cur.lat, cur.lng]);
    P.wps.push([lat, lng]);
    routeChanged();
  } else if (mode === 'order') {
    P.order.show = true; P.order.lat = lat; P.order.lng = lng; save(); syncOrder();
  }
});

function setMode(m) {
  mode = m;
  document.querySelectorAll('#modes button').forEach((b) => b.classList.toggle('on', b.dataset.m === m));
  $('#map').className = m;
  $('#hint').textContent = HINTS[m];
}
document.querySelectorAll('#modes button').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.m)));

// ----- route planning -----
let rseq = 0;
function routeChanged() {
  save(); drawWps();
  if (P.wps.length < 2 || !P.roads) { P.path = P.wps.slice(); save(); drawRoute(); return; }
  const my = ++rseq;
  $('#routeTxt').textContent = 'Finding the road route...';
  const pts = P.wps.map((p) => p[0].toFixed(6) + ',' + p[1].toFixed(6)).join(';');
  api('/api/route?pts=' + encodeURIComponent(pts)).then((r) => {
    if (my !== rseq) return;
    P.path = [P.wps[0]].concat(r.path);
    save(); drawRoute();
  }).catch((e) => {
    if (my !== rseq) return;
    addLog({ level: 'warn', msg: 'Road routing failed (' + e.message + '), using straight lines', t: Date.now() });
    P.path = P.wps.slice(); save(); drawRoute();
  });
}
function drawWps() {
  wpLayer.clearLayers();
  P.wps.forEach((p, i) => L.circleMarker(p, { radius: i ? 5 : 6, color: '#fff', weight: 2, fillColor: '#1240e0', fillOpacity: 1, interactive: false }).addTo(wpLayer));
}
function drawRoute() { routeLine.setLatLngs(P.path); renderRoute(); }
function renderRoute() {
  const n = P.wps.length;
  let t;
  if (driving) t = 'Driving at ' + driving.speedKmh + ' km/h. Change the speed any time.';
  else if (n === 0) t = 'Choose “Plan route” above the map, then click points along the way.';
  else if (n === 1) t = 'Click the next point on the map.';
  else { const m = plen(P.path); t = fd(m) + ' through ' + (n - 1) + ' point' + (n > 2 ? 's' : '') + ', about ' + fmin(m / (P.speed / 3.6)) + ' at ' + P.speed + ' km/h.'; }
  $('#routeTxt').textContent = t;
  $('#goBtn').disabled = !!driving || P.path.length < 2;
  $('#undoBtn').disabled = !!driving || !n;
  $('#clrBtn').disabled = !!driving || !n;
  $('#pauseBtn').disabled = !driving;
  $('#stopBtn').disabled = !driving;
  $('#pauseBtn').textContent = driving && driving.paused ? 'Resume' : 'Pause';
}
$('#undoBtn').addEventListener('click', () => { P.wps.pop(); if (P.wps.length === 1) P.wps = []; routeChanged(); });
$('#clrBtn').addEventListener('click', () => { P.wps = []; P.path = []; rseq++; save(); drawWps(); drawRoute(); });
$('#goBtn').addEventListener('click', () => {
  api('/api/drive', { path: P.path, speedKmh: P.speed, interval: P.interval, loop: P.loop }).then(() => setMode('move')).catch(fail);
});
$('#pauseBtn').addEventListener('click', () => { if (driving) api('/api/drive/update', { paused: !driving.paused }).catch(fail); });
$('#stopBtn').addEventListener('click', () => api('/api/drive/stop', {}).catch(fail));

let spdT = null;
$('#spd').addEventListener('input', (e) => {
  P.speed = +e.target.value; save();
  $('#spdOut').textContent = P.speed + ' km/h';
  renderRoute();
  if (driving) { clearTimeout(spdT); spdT = setTimeout(() => api('/api/drive/update', { speedKmh: P.speed }).catch(fail), 250); }
});
$('#ivl').addEventListener('change', (e) => { P.interval = +e.target.value; save(); if (driving) api('/api/drive/update', { interval: P.interval }).catch(fail); });
$('#roads').addEventListener('change', (e) => { P.roads = e.target.checked; routeChanged(); });
$('#loop').addEventListener('change', (e) => { P.loop = e.target.checked; save(); if (driving) api('/api/drive/update', { loop: P.loop }).catch(fail); });

// ----- order area -----
function syncOrder() {
  $('#ordOn').checked = P.order.show;
  $('#ordKm').value = P.order.km;
  if (P.order.show) {
    ordM.setLatLng([P.order.lat, P.order.lng]).addTo(map);
    ordC.setLatLng([P.order.lat, P.order.lng]).setRadius(P.order.km * 1000).addTo(map);
  } else { map.removeLayer(ordM); map.removeLayer(ordC); }
  renderOrder();
}
function renderOrder() {
  const el = $('#ordTxt');
  el.textContent = '';
  if (!P.order.show) return;
  if (!cur) { el.textContent = 'Move the phone to see its distance.'; return; }
  const m = hav([cur.lat, cur.lng], [P.order.lat, P.order.lng]);
  const inside = m <= P.order.km * 1000;
  el.append(fd(m) + ' away, ');
  const b = document.createElement('b');
  b.className = inside ? 'okc' : 'mutec';
  b.textContent = inside ? 'inside' : 'outside';
  el.append(b, ' the radius');
}
$('#ordOn').addEventListener('change', (e) => { P.order.show = e.target.checked; save(); syncOrder(); if (P.order.show && !map.getBounds().contains([P.order.lat, P.order.lng])) map.panTo([P.order.lat, P.order.lng]); });
$('#ordKm').addEventListener('input', (e) => { const v = parseFloat(e.target.value); if (v > 0) { P.order.km = Math.min(100, v); save(); ordC.setRadius(P.order.km * 1000); renderOrder(); } });

// ----- location controls -----
PLACES.forEach((p) => {
  const b = document.createElement('button');
  b.type = 'button'; b.textContent = p[0];
  b.addEventListener('click', () => { teleport(p[1], p[2]); map.panTo([p[1], p[2]]); });
  $('#chips').appendChild(b);
});
$('#llForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const m = $('#llIn').value.match(/(-?\d+(?:\.\d+)?)\s*[,\s]\s*(-?\d+(?:\.\d+)?)/);
  if (!m) { addLog({ level: 'warn', msg: 'Write coordinates like 27.7172, 85.3240', t: Date.now() }); return; }
  const lat = +m[1], lng = +m[2];
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) { addLog({ level: 'warn', msg: 'Those coordinates are out of range', t: Date.now() }); return; }
  teleport(lat, lng); map.panTo([lat, lng]);
});
$('#copyBtn').addEventListener('click', (e) => {
  if (!cur) return;
  const btn = e.currentTarget;
  navigator.clipboard.writeText(cur.lat.toFixed(6) + ', ' + cur.lng.toFixed(6)).then(() => {
    btn.textContent = 'Copied'; setTimeout(() => { btn.textContent = 'Copy coordinates'; }, 1200);
  }).catch(fail);
});
$('#realBtn').addEventListener('click', () => api('/api/clear', {}).catch(fail));

let nudgeT = null;
document.addEventListener('keydown', (e) => {
  if (/INPUT|SELECT|TEXTAREA/.test(e.target.tagName) || !cur) return;
  const k = { ArrowUp: [1, 0], ArrowDown: [-1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] }[e.key];
  if (!k) return;
  e.preventDefault();
  const m = e.shiftKey ? 250 : 25;
  const lat = cur.lat + k[0] * m / 111320, lng = cur.lng + k[1] * m / (111320 * Math.cos(cur.lat * RAD));
  setMe(lat, lng, null, false);
  clearTimeout(nudgeT);
  nudgeT = setTimeout(() => teleport(cur.lat, cur.lng), 300);
});

// ----- device -----
document.querySelectorAll('#tgt button').forEach((b) => b.addEventListener('click', () => api('/api/target', { target: b.dataset.t }).catch(fail)));
$('#connBtn').addEventListener('click', () => {
  if (!ST) return;
  if (ST.target === 'iphone' && ST.iphone.state === 'ready') api('/api/disconnect', {}).catch(fail);
  else api('/api/connect', {}).catch(fail);
});
$('#simSel').addEventListener('change', (e) => api('/api/target', { target: 'simulator', simUdid: e.target.value }).catch(fail));

function pill(cls, txt) { const p = $('#pill'); p.className = 'pill ' + cls; p.textContent = txt; }
function renderStatus(s) {
  ST = s;
  document.querySelectorAll('#tgt button').forEach((b) => b.classList.toggle('on', b.dataset.t === s.target));
  let led = '', name = '', sub = '', btn = 'Connect', err = '', pc = '', pt = '';
  const sel = $('#simSel');
  if (s.target === 'iphone') {
    const i = s.iphone;
    sel.hidden = true;
    if (i.state === 'ready') { led = 'ok'; name = i.device.name; sub = 'iOS ' + i.device.version + ', location control on'; btn = 'Disconnect'; pc = 'ok'; pt = 'Connected'; }
    else if (i.state === 'starting') { led = 'busy'; name = 'Connecting...'; sub = i.lastStatus || ''; btn = 'Connecting'; pc = 'busy'; pt = 'Connecting'; }
    else if (i.state === 'error') { led = 'err'; name = 'Not connected'; err = i.error || 'Something went wrong.'; btn = 'Try again'; pc = 'err'; pt = 'Needs attention'; }
    else { name = 'Not connected'; sub = 'Plug in your iPhone, then click Connect.'; pt = 'Not connected'; }
    if (i.pmd) $('#pmdTxt').textContent = i.pmd.ok ? 'Found pymobiledevice3 ' + i.pmd.version + '.' : 'pymobiledevice3 was not found (' + (i.pmd.error || 'unknown error') + ').';
    if (i.state === 'error' || (i.pmd && !i.pmd.ok)) $('#setup').open = true;
  } else {
    const m = s.sim;
    btn = 'Refresh';
    if (m.booted.length) {
      led = 'ok'; pc = 'ok'; pt = 'Simulator ready';
      const one = m.booted.find((b) => b.udid === m.udid) || m.booted[0];
      name = one.name; sub = one.runtime;
      sel.hidden = m.booted.length < 2;
      sel.textContent = '';
      m.booted.forEach((b) => { const o = document.createElement('option'); o.value = b.udid; o.textContent = b.name + ' (' + b.runtime + ')'; sel.appendChild(o); });
      sel.value = m.udid;
    } else {
      sel.hidden = true; led = 'err'; pc = 'err'; pt = 'No simulator';
      name = s.platform === 'darwin' ? 'No simulator running' : 'Unavailable';
      err = m.error || 'Open Simulator, then click Refresh.';
    }
  }
  $('#led').className = 'led ' + led;
  $('#devName').textContent = name;
  $('#devSub').textContent = sub;
  $('#connBtn').textContent = btn;
  $('#connBtn').disabled = s.target === 'iphone' && s.iphone.state === 'starting';
  const e = $('#devErr'); e.hidden = !err; e.textContent = err;
  pill(pc, pt);
  if (s.current && !cur) setMe(s.current.lat, s.current.lng, null, false);
  if (s.drive) onDrive(s.drive); else if (driving) onDriveEnd();
}

// ----- activity log -----
function addLog(e) {
  const box = $('#log');
  const empty = box.querySelector('.empty'); if (empty) empty.remove();
  const d = document.createElement('div'); d.className = 'le ' + (e.level || 'info');
  const t = document.createElement('time'); t.textContent = new Date(e.t || Date.now()).toLocaleTimeString();
  const s = document.createElement('span'); s.textContent = e.msg;
  d.append(t, s);
  box.insertBefore(d, box.firstChild);
  while (box.children.length > 150) box.removeChild(box.lastChild);
}

// ----- live updates from the app -----
function onDrive(d) {
  driving = d;
  setMe(d.lat, d.lng, d.heading, !d.paused);
  $('#prog').hidden = false;
  $('#progBar').style.width = (d.total ? 100 * d.dist / d.total : 0) + '%';
  $('#progTxt').textContent = fd(d.dist) + ' of ' + fd(d.total) + (d.paused ? ', paused' : ', ' + fmin((d.total - d.dist) / (d.speedKmh / 3.6)) + ' left') + (d.loop ? ', looping' : '');
  renderRoute();
}
function onDriveEnd() {
  driving = null;
  $('#prog').hidden = true;
  if (cur) setMe(cur.lat, cur.lng, null, false);
  renderRoute();
}
function connectEvents() {
  const es = new EventSource('/api/events');
  es.addEventListener('status', (e) => renderStatus(JSON.parse(e.data)));
  es.addEventListener('log', (e) => addLog(JSON.parse(e.data)));
  es.addEventListener('drive', (e) => onDrive(JSON.parse(e.data)));
  es.addEventListener('driveEnd', onDriveEnd);
  es.addEventListener('applied', (e) => {
    const a = JSON.parse(e.data), el = $('#appliedTxt');
    el.textContent = '';
    if (a.cleared) { el.textContent = 'Using the real GPS again.'; return; }
    const b = document.createElement('span'); b.className = 'okc'; b.textContent = 'Set on ' + a.where;
    el.append(b, ' at ' + new Date(a.t).toLocaleTimeString());
  });
  es.onerror = () => pill('err', 'App stopped');
}

// ----- start -----
$('#spd').value = P.speed; $('#spdOut').textContent = P.speed + ' km/h';
$('#ivl').value = String(P.interval);
$('#roads').checked = P.roads; $('#loop').checked = P.loop;
syncOrder(); drawWps(); drawRoute(); setMode('move');
connectEvents();
}
</script>
</body>
</html>`;

main();