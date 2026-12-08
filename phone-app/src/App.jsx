import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import './app.css';

const KEY = new URLSearchParams(location.search).get('k') || '';
const PLACES = [['Thamel', 27.7154, 85.3123], ['New Baneshwor', 27.6915, 85.342], ['Patan', 27.6727, 85.3253], ['Koteshwor', 27.6789, 85.3494], ['Kalanki', 27.6933, 85.2817], ['Chabahil', 27.7172, 85.3466], ['Boudha', 27.7215, 85.362], ['Maharajgunj', 27.7369, 85.3304], ['Kirtipur', 27.6788, 85.2775], ['Bhaktapur', 27.6722, 85.428]];
const HINTS = { move: 'Tap the map to move the phone', route: 'Tap points along the route', order: 'Tap where the order is' };

async function api(path, body) {
  const r = await fetch(`/api/${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', 'X-Key': KEY },
    body: body && JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}

function useSaved(name, initial) {
  const [v, set] = useState(() => {
    try { return JSON.parse(localStorage.getItem(name)) ?? initial; } catch { return initial; }
  });
  useEffect(() => { localStorage.setItem(name, JSON.stringify(v)); }, [name, v]);
  return [v, set];
}

const dist = (a, b) => L.CRS.EPSG4326.distance(L.latLng(a), L.latLng(b));
const km = (m) => (m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);
const dot = (cls) => L.divIcon({ className: '', iconSize: [0, 0], html: `<div class="${cls}"></div>` });

function Map({ pos, wps, path, order, center, mode, onTap }) {
  const el = useRef(null), m = useRef(null), tap = useRef(onTap);
  useEffect(() => { tap.current = onTap; });

  useEffect(() => {
    const map = L.map(el.current, { zoomControl: false }).setView([27.7172, 85.324], 14);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' }).addTo(map);
    map.on('click', (e) => tap.current(e.latlng.wrap()));
    const ro = new ResizeObserver(() => map.invalidateSize());
    ro.observe(el.current);
    m.current = { map, layer: L.layerGroup().addTo(map), me: L.marker([0, 0], { icon: dot('me'), interactive: false, zIndexOffset: 1000 }) };
    return () => { ro.disconnect(); map.remove(); };
  }, []);

  useEffect(() => {
    if (pos) m.current.me.setLatLng(pos).addTo(m.current.map);
  }, [pos]);

  useEffect(() => { if (center) m.current.map.panTo(center); }, [center]);

  useEffect(() => {
    const g = m.current.layer.clearLayers();
    L.polyline(path, { color: '#1240e0', weight: 5, opacity: 0.7, interactive: false }).addTo(g);
    wps.forEach((p) => L.circleMarker(p, { radius: 6, color: '#fff', weight: 2, fillColor: '#1240e0', fillOpacity: 1, interactive: false }).addTo(g));
    if (order.at) {
      L.marker(order.at, { icon: dot('pin'), interactive: false }).addTo(g);
      L.circle(order.at, { radius: order.km * 1000, color: '#e5332a', weight: 1.5, fillOpacity: 0.07, interactive: false }).addTo(g);
    }
  }, [path, wps, order]);

  return <div className="mapwrap"><div ref={el} className="map" /><div className="hint">{HINTS[mode]}</div></div>;
}

function App() {
  const [st, setSt] = useState(null);
  const [online, setOnline] = useState(false);
  const [pos, setPos] = useState(null);
  const [drive, setDrive] = useState(null);
  const [applied, setApplied] = useState(null);
  const [logs, setLogs] = useState([]);
  const [error, setError] = useState('');
  const [mode, setMode] = useState('move');
  const [center, setCenter] = useState(null);
  const [coords, setCoords] = useState('');
  const [path, setPath] = useState([]);
  const [wps, setWps] = useSaved('wps', []);
  const [opt, setOpt] = useSaved('opt', { speed: 30, interval: 1, roads: true, loop: false });
  const [order, setOrder] = useSaved('order', { at: null, km: 3 });
  const driving = !!drive;

  const run = (p, body) => { setError(''); return api(p, body).catch((e) => setError(e.message)); };

  // Live updates. iOS kills the stream while the app is in the background, so reopen it on return.
  useEffect(() => {
    let es, first = true;
    const open = () => {
      es?.close();
      es = new EventSource(`/api/events?k=${encodeURIComponent(KEY)}`);
      const on = (t, f) => es.addEventListener(t, (e) => f(JSON.parse(e.data)));
      es.onopen = () => { setOnline(true); setLogs([]); };
      es.onerror = () => setOnline(false);
      on('status', (s) => {
        setSt(s); setDrive(s.drive); setApplied(s.applied);
        if (s.current) {
          const p = [s.current.lat, s.current.lng];
          setPos(p);
          if (first) setCenter(p);
        }
        first = false;
      });
      on('drive', (d) => { setDrive(d); setPos([d.lat, d.lng]); });
      on('driveEnd', () => setDrive(null));
      on('applied', (a) => { setApplied(a.cleared ? null : a); if (!a.cleared) setPos([a.lat, a.lng]); });
      on('log', (e) => setLogs((l) => [e, ...l].slice(0, 40)));
    };
    const back = () => { if (!document.hidden) open(); };
    open();
    document.addEventListener('visibilitychange', back);
    return () => { es.close(); document.removeEventListener('visibilitychange', back); };
  }, []);

  // Route line: along roads, or straight if routing is off or fails.
  useEffect(() => {
    setPath(opt.roads ? [] : wps);
    if (!opt.roads || wps.length < 2) return;
    let stale = false;
    api(`route?pts=${encodeURIComponent(wps.map((p) => p.join(',')).join(';'))}`)
      .then((r) => { if (!stale) setPath([wps[0], ...r.path]); })
      .catch((e) => { if (!stale) { setPath(wps); setError(`Road routing failed (${e.message}), using straight lines`); } });
    return () => { stale = true; };
  }, [wps, opt.roads]);

  // Option changes apply to a drive in progress.
  useEffect(() => {
    if (!driving) return;
    const t = setTimeout(() => run('drive/update', { speedKmh: opt.speed, interval: opt.interval, loop: opt.loop }), 300);
    return () => clearTimeout(t);
  }, [opt.speed, opt.interval, opt.loop]);

  const move = (lat, lng, pan) => {
    if (pan) setCenter([lat, lng]);
    run('set', { lat, lng });
  };
  const onTap = ({ lat, lng }) => {
    if (mode === 'move') move(lat, lng);
    else if (mode === 'order') setOrder({ ...order, at: [lat, lng] });
    else if (!driving) setWps([...(wps.length || !pos ? wps : [pos]), [lat, lng]]);
  };
  const go = (e) => {
    e.preventDefault();
    const n = coords.match(/^\s*(-?\d+(?:\.\d+)?)\s*[,\s]\s*(-?\d+(?:\.\d+)?)\s*$/);
    if (!n || Math.abs(n[1]) > 90 || Math.abs(n[2]) > 180) return setError('Write coordinates like 27.7172, 85.3240');
    move(+n[1], +n[2], true);
  };
  const connect = async () => {
    if (st.target !== 'iphone') await run('target', { target: 'iphone' });
    run('connect', {});
  };

  const phone = st?.target === 'iphone' ? st.iphone : null;
  const ready = phone?.state === 'ready', busy = phone?.state === 'starting';
  const label = !online ? 'Mac not reachable' : ready ? phone.device.name : busy ? 'Connecting...' : st?.target === 'simulator' ? 'Mac is using the Simulator' : 'iPhone not connected';
  const away = order.at && pos ? dist(order.at, pos) : null;

  return (
    <>
      <header>
        <span className={`led ${!online ? 'err' : ready ? 'ok' : busy ? 'busy' : 'err'}`} />
        <b>{label}</b>
        <button disabled={!online || busy || !st} onClick={ready ? () => run('disconnect', {}) : connect}>{ready ? 'Disconnect' : 'Connect'}</button>
      </header>
      <Map {...{ pos, wps, path, order, center, mode, onTap }} />
      <div className="panel">
        <div className="seg">
          {[['move', 'Move'], ['route', 'Route'], ['order', 'Order']].map(([m, t]) => <button key={m} aria-pressed={mode === m} onClick={() => setMode(m)}>{t}</button>)}
        </div>
        {!online && <p className="msg">Can't reach the Mac. Keep the script running there with --phone, with both devices on the same Wi-Fi.</p>}
        {online && phone?.state === 'error' && <p className="msg">{phone.error}</p>}
        {busy && <p className="sub">{phone.lastStatus}</p>}
        {error && <p className="msg" role="alert">{error}</p>}

        {mode === 'move' && <>
          <p className="sub">{applied ? `Set on ${applied.where}: ${applied.lat.toFixed(5)}, ${applied.lng.toFixed(5)}` : 'No fake location set'}</p>
          <form className="row" onSubmit={go}>
            <input aria-label="Coordinates" placeholder="27.7172, 85.3240" value={coords} onChange={(e) => setCoords(e.target.value)} />
            <button className="pri fit">Go</button>
          </form>
          <div className="chips">{PLACES.map(([n, a, b]) => <button key={n} onClick={() => move(a, b, true)}>{n}</button>)}</div>
        </>}

        {mode === 'route' && <>
          <label>Speed: {opt.speed} km/h<input type="range" min="5" max="120" step="5" value={opt.speed} onChange={(e) => setOpt({ ...opt, speed: +e.target.value })} /></label>
          <label>Update every
            <select value={opt.interval} onChange={(e) => setOpt({ ...opt, interval: +e.target.value })}>{[1, 2, 3, 5, 10].map((s) => <option key={s} value={s}>{s} s</option>)}</select>
          </label>
          <div className="row">
            <label className="chk"><input type="checkbox" checked={opt.roads} disabled={driving} onChange={(e) => setOpt({ ...opt, roads: e.target.checked })} />Follow roads</label>
            <label className="chk"><input type="checkbox" checked={opt.loop} onChange={(e) => setOpt({ ...opt, loop: e.target.checked })} />Loop</label>
          </div>
          {!driving && <div className="row">
            <button disabled={!wps.length} onClick={() => setWps(wps.slice(0, -1))}>Undo</button>
            <button disabled={!wps.length} onClick={() => setWps([])}>Clear</button>
            <button className="pri" disabled={path.length < 2} onClick={() => run('drive', { path, speedKmh: opt.speed, interval: opt.interval, loop: opt.loop })}>Start</button>
          </div>}
        </>}

        {mode === 'order' && <>
          <label>Matching radius (km)<input type="number" inputMode="decimal" min="0.1" max="100" step="0.1" defaultValue={order.km} onChange={(e) => { const v = +e.target.value; if (v > 0) setOrder({ ...order, km: Math.min(100, v) }); }} /></label>
          <p className="sub">{!order.at ? 'No order pin yet' : away == null ? 'Move the phone to see its distance' : `${km(away)} away, ${away <= order.km * 1000 ? 'inside' : 'outside'} the radius`}</p>
          <button disabled={!order.at} onClick={() => setOrder({ ...order, at: null })}>Remove pin</button>
        </>}

        {driving && <>
          <progress max={drive.total} value={drive.dist} />
          <p className="sub">{km(drive.dist)} of {km(drive.total)}{drive.paused && ', paused'}</p>
          <div className="row">
            <button onClick={() => run('drive/update', { paused: !drive.paused })}>{drive.paused ? 'Resume' : 'Pause'}</button>
            <button onClick={() => run('drive/stop', {})}>Stop driving</button>
          </div>
        </>}
        <button className="danger" onClick={() => run('clear', {})}>Back to real GPS</button>
        <details><summary>Activity</summary>{logs.map((e, i) => <p className="sub" key={i}>{new Date(e.t).toLocaleTimeString()} {e.msg}</p>)}</details>
      </div>
    </>
  );
}

createRoot(document.getElementById('root')).render(<App />);
