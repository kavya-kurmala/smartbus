// SmartBus – live bus tracking backend. Zero npm dependencies (Node 18+).
// Works anywhere: places come from OpenStreetMap (Nominatim), bus stops from Overpass, road routes from OSRM.
// Live buses = drivers sharing GPS. REST + Server-Sent Events (SSE) for live updates.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ROUTES_SEED, BUSES_SEED, DRIVERS: DRIVERS_SEED, TIMETABLES_SEED } = require('./data');

const VERSION = 'v2.5';
const TZ = process.env.TIMETABLE_TZ || 'Asia/Kolkata'; // timetable times are local time in this zone
const PORT = process.env.PORT || 3000;
const GTFS_FILE = process.env.GTFS_FILE || path.join(__dirname, 'gtfs.json'); // made by tools/import-gtfs.js
const REPLAY = process.env.REPLAY !== '0';          // replay imported schedules as simulated live buses
const SECRET = process.env.JWT_SECRET || 'dev-secret-change-me';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';
const SIMULATE = process.env.SIMULATE !== '0';
const NOMINATIM = process.env.NOMINATIM_URL || 'https://nominatim.openstreetmap.org';
const OVERPASS_LIST = process.env.OVERPASS_URL ? [process.env.OVERPASS_URL] : ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter', 'https://overpass.private.coffee/api/interpreter'];
const PHOTON = process.env.PHOTON_URL || 'https://photon.komoot.io';
const OSRM = process.env.OSRM_URL || 'https://router.project-osrm.org';
const NOMINATIM_GAP_MS = process.env.NOMINATIM_URL ? 0 : 1100; // public Nominatim allows ~1 request/second
const UA = 'SmartBus-MVP/2.2 (+https://github.com/kavya-kurmala/smartbus)' + (process.env.CONTACT_EMAIL ? ` ${process.env.CONTACT_EMAIL}` : '');
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const SCHEDULE_KMH = 35;
const STALE_MS = 60000;
const TICK_MS = 2000;
const WALK_KM = 1.0;           // how far from a route a passenger can be and still board it

// ---------- helpers ----------
const toRad = d => d * Math.PI / 180;
const sleep = ms => new Promise(r => setTimeout(r, ms));
function haversineKm(a, b) {
  const R = 6371, dLat = toRad(b.lat - a.lat), dLng = toRad(b.lng - a.lng);
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}
function sign(payload, ttlSec = 12 * 3600) {
  const body = Buffer.from(JSON.stringify({ ...payload, exp: Date.now() + ttlSec * 1000 })).toString('base64url');
  return `${body}.${crypto.createHmac('sha256', SECRET).update(body).digest('base64url')}`;
}
function verify(token) {
  if (!token) return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const good = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
  try { const p = JSON.parse(Buffer.from(body, 'base64url').toString()); return p.exp > Date.now() ? p : null; } catch { return null; }
}
const hashPin = (pin, salt) => crypto.scryptSync(String(pin), salt, 32).toString('hex');
const num = v => (typeof v === 'number' && isFinite(v)) ? v : (typeof v === 'string' && v.trim() !== '' && isFinite(+v)) ? +v : null;
const validPt = p => p && num(p.lat) != null && num(p.lng) != null && Math.abs(+p.lat) <= 90 && Math.abs(+p.lng) <= 180;
const hits = new Map();
function rateLimited(key, max, windowMs) {
  const now = Date.now(), arr = (hits.get(key) || []).filter(t => now - t < windowMs);
  arr.push(now); hits.set(key, arr); return arr.length > max;
}

// ---------- external map services (cached) ----------
const cache = new Map();
async function cached(key, ttlMs, fn) {
  const c = cache.get(key);
  if (c && c.exp > Date.now()) return c.v;
  const v = await fn();
  cache.set(key, { v, exp: Date.now() + ttlMs });
  if (cache.size > 500) cache.delete(cache.keys().next().value);
  return v;
}
async function fetchJSON(url, opts = {}) {
  const r = await fetch(url, { ...opts, headers: { 'User-Agent': UA, Accept: 'application/json', ...(opts.headers || {}) }, signal: AbortSignal.timeout(opts.timeout || 15000) });
  if (!r.ok) throw new Error(`${new URL(url).host} responded ${r.status}`);
  return r.json();
}
let nomChain = Promise.resolve();
function nominatim(pathAndQuery) {
  const run = nomChain.then(() => fetchJSON(NOMINATIM + pathAndQuery));
  nomChain = run.catch(() => {}).then(() => sleep(NOMINATIM_GAP_MS));
  return run;
}
async function overpass(query) {
  let last;
  for (const url of OVERPASS_LIST) {
    try { return await fetchJSON(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'data=' + encodeURIComponent(query), timeout: 25000 }); }
    catch (e) { last = e; }
  }
  throw last;
}
const shortName = (r) => r.name || (r.display_name || '').split(',')[0] || 'Unnamed place';
async function photonSearch(q, near) {
  const j = await fetchJSON(`${PHOTON}/api/?q=${encodeURIComponent(q)}&limit=6${near ? `&lat=${near.lat}&lon=${near.lng}` : ''}`);
  return (j.features || []).map(f => {
    const p = f.properties || {}, [lng, lat] = f.geometry.coordinates;
    const label = [p.name, p.street, p.district, p.city, p.state, p.country].filter(Boolean).join(', ');
    return { name: p.name || p.street || p.city || label, label, lat, lng };
  });
}
async function geocode(q, near) {
  let qs = `/search?format=jsonv2&limit=6&q=${encodeURIComponent(q)}`;
  if (near) { const d = 0.5; qs += `&viewbox=${near.lng - d},${near.lat + d},${near.lng + d},${near.lat - d}`; } // bias, not bounded
  return cached('g:' + qs, 10 * 60000, async () => {
    let res = [], errs = [];
    try { res = (await nominatim(qs)).map(r => ({ name: shortName(r), label: r.display_name, lat: +r.lat, lng: +r.lon })); } catch (e) { errs.push('nominatim: ' + e.message); }
    if (!res.length) { try { res = await photonSearch(q, near); } catch (e) { errs.push('photon: ' + e.message); } }
    if (!res.length && errs.length >= 2) throw new Error(errs.join('; '));
    return res;
  });
}
async function reverseGeocode(lat, lng) {
  return cached(`r:${lat.toFixed(4)},${lng.toFixed(4)}`, 30 * 60000, async () => {
    try {
      const r = await nominatim(`/reverse?format=jsonv2&zoom=17&lat=${lat}&lon=${lng}`), a = r.address || {};
      return { name: r.name || a.road || a.neighbourhood || a.suburb || a.village || a.town || a.city || shortName(r), label: r.display_name || '' };
    } catch (e1) {
      const j = await fetchJSON(`${PHOTON}/reverse?lat=${lat}&lon=${lng}`), p = (j.features && j.features[0] && j.features[0].properties) || {};
      const name = p.name || p.street || p.district || p.city || 'Your location';
      return { name, label: [p.name, p.city, p.state].filter(Boolean).join(', ') };
    }
  });
}
async function nearbyStops(lat, lng, radiusM) {
  const key = `s:${lat.toFixed(3)},${lng.toFixed(3)},${radiusM}`;
  return cached(key, 5 * 60000, async () => {
    const j = await overpass(`[out:json][timeout:20];node["highway"="bus_stop"](around:${radiusM},${lat},${lng});out 60;`);
    return (j.elements || []).filter(e => e.type === 'node').map(e => ({
      id: 'osm' + e.id, name: (e.tags && (e.tags.name || e.tags['name:en'])) || 'Bus stop', lat: e.lat, lng: e.lon,
      distanceKm: +haversineKm({ lat, lng }, { lat: e.lat, lng: e.lon }).toFixed(2),
    })).sort((a, b) => a.distanceKm - b.distanceKm).slice(0, 20);
  });
}

// ---------- routes ----------
const routes = new Map();
const seedStops = new Map();

function withKm(pts) {
  const out = []; let km = 0;
  pts.forEach((p, i) => { if (i) km += haversineKm(pts[i - 1], p); out.push({ lat: p.lat, lng: p.lng, km }); });
  return out;
}
function sample(arr, max) { if (arr.length <= max) return arr; const step = (arr.length - 1) / (max - 1); return Array.from({ length: max }, (_, i) => arr[Math.round(i * step)]); }

function buildSeedRoute(r) {
  const pts = withKm(r.stops.map(id => seedStops.get(id)));
  const stops = pts.map((p, i) => ({ ...seedStops.get(r.stops[i]), km: +p.km.toFixed(3) }));
  return { id: r.id, number: r.number, name: r.name, points: pts, stops, totalKm: pts[pts.length - 1].km, poly: pts.map(p => [p.lat, p.lng]), snapped: false };
}
for (const r of ROUTES_SEED) for (const s of r.stopData) seedStops.set(s.id, s);
for (const r of ROUTES_SEED) routes.set(r.id, buildSeedRoute(r));
for (const r of ROUTES_SEED) { // return direction
  routes.set(r.id + 'R', buildSeedRoute({ id: r.id + 'R', number: r.number, name: r.name.split(' → ').reverse().join(' → '), stops: [...r.stops].reverse() }));
}

function project(route, p) {
  let best = { km: 0, offKm: Infinity };
  const P = route.points;
  for (let i = 0; i < P.length - 1; i++) {
    const a = P[i], b = P[i + 1];
    const kx = Math.cos(toRad((a.lat + b.lat) / 2));
    const ax = a.lng * kx, ay = a.lat, bx = b.lng * kx, by = b.lat, px = p.lng * kx, py = p.lat;
    const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy || 1e-12;
    const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
    const q = { lat: a.lat + (b.lat - a.lat) * t, lng: a.lng + (b.lng - a.lng) * t };
    const off = haversineKm(p, q);
    if (off < best.offKm) best = { km: a.km + (b.km - a.km) * t, offKm: off };
  }
  return best;
}
function pointAt(route, km) {
  const P = route.points;
  km = Math.max(0, Math.min(route.totalKm, km));
  let lo = 0, hi = P.length - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (P[mid].km <= km) lo = mid; else hi = mid; }
  const a = P[lo], b = P[hi], t = (km - a.km) / ((b.km - a.km) || 1);
  return { lat: a.lat + (b.lat - a.lat) * t, lng: a.lng + (b.lng - a.lng) * t };
}

// Build a route between ANY two places: road geometry from OSRM + real bus stops from OSM along it.
async function createRoute(from, to, number) {
  let pts, snapped = true;
  try {
    const j = await fetchJSON(`${OSRM}/route/v1/driving/${from.lng},${from.lat};${to.lng},${to.lat}?overview=full&geometries=geojson`);
    pts = j.routes[0].geometry.coordinates.map(([lng, lat]) => ({ lat, lng }));
    if (pts.length < 2) throw new Error('empty geometry');
  } catch (e) {
    console.warn('OSRM unavailable, using straight line:', e.message);
    pts = [{ lat: from.lat, lng: from.lng }, { lat: to.lat, lng: to.lng }]; snapped = false;
  }
  const points = withKm(pts);
  const total = points[points.length - 1].km;
  if (total < 0.2) throw Object.assign(new Error('Start and destination are too close together'), { status: 400 });
  const route = { id: 'X' + crypto.randomBytes(4).toString('hex'), number, name: `${from.name} → ${to.name}`, points, totalKm: total, dynamic: true, snapped, poly: sample(points, 300).map(p => [p.lat, p.lng]), stops: [] };

  let osm = [];
  try {
    const line = sample(points, Math.min(400, Math.max(2, Math.ceil(total / 0.3)))).map(p => `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`).join(',');
    const j = await overpass(`[out:json][timeout:25];node["highway"="bus_stop"](around:60,${line});out 400;`);
    osm = (j.elements || []).filter(e => e.type === 'node').map(e => {
      const pr = project(route, { lat: e.lat, lng: e.lon });
      return { name: (e.tags && (e.tags.name || e.tags['name:en'])) || 'Bus stop', lat: e.lat, lng: e.lon, km: pr.km, off: pr.offKm };
    }).filter(s => s.off <= 0.08 && s.km > 0.15 && s.km < total - 0.15).sort((a, b) => a.km - b.km);
  } catch (e) { console.warn('Overpass unavailable, no intermediate stops:', e.message); }
  const thin = []; // keep stops >= 400 m apart, at most 14
  for (const s of osm) if (!thin.length || s.km - thin[thin.length - 1].km >= 0.4) thin.push(s);
  const mids = sample(thin, 14);
  const all = [{ name: from.name, lat: points[0].lat, lng: points[0].lng, km: 0 }, ...mids, { name: to.name, lat: points[points.length - 1].lat, lng: points[points.length - 1].lng, km: total }];
  route.stops = all.map((s, i) => ({ id: 's' + i, name: s.name, lat: s.lat, lng: s.lng, km: +s.km.toFixed(3) }));
  routes.set(route.id, route);
  return route;
}

// ---------- timetables (scheduled services, not live) ----------
const timetables = [];          // {id, routeId, number, type, times:[minutes after midnight], custom?, from?, to?}
const storedTimetables = [];    // custom ones read from store.json, rebuilt after startup
function hhmm(s) { const m = /^(\d{1,2}):(\d{2})$/.exec(String(s).trim()); return m && +m[1] < 24 && +m[2] < 60 ? +m[1] * 60 + +m[2] : null; }
const fmtHM = min => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
function localMinutes(ms) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(ms);
  return (+parts.find(p => p.type === 'hour').value % 24) * 60 + +parts.find(p => p.type === 'minute').value;
}
function departures(tt) { // upcoming departure timestamps from the origin (today + tomorrow)
  const now = Date.now(), nowMin = localMinutes(now), base = now - (now % 60000), out = []; // base = start of this minute, so a departure keeps the same timestamp all minute long
  for (const m of tt.times) for (const day of [-1, 0, 1]) out.push(base + (m - nowMin) * 60000 + day * 86400000);
  return out.sort((a, b) => a - b);
}
TIMETABLES_SEED.forEach(t => timetables.push({ ...t, times: t.times.map(hhmm) }));

// ---------- drivers & buses ----------
let drivers = [];   // {id,name,salt,hash,busId}
const buses = new Map();

function addBusRecord(b) {
  const now = Date.now();
  buses.set(b.id, { type: 'Ordinary', routeId: null, number: null, ...b, status: 'not_started', source: 'driver', sim: false,
    lat: null, lng: null, progressKm: 0, speedKmh: 0, avgKmh: SCHEDULE_KMH, tripStart: now, lastUpdate: now, alert: null, offRoute: false, driverOnline: false });
}

// ---------- imported GTFS schedules (real routes/stops/times) ----------
function routeFromStops(id, number, name, stopObjs) {
  const points = withKm(stopObjs);
  const stops = stopObjs.map((s, i) => ({ id: 's' + i, name: s.name, lat: s.lat, lng: s.lng, km: +points[i].km.toFixed(3) }));
  return { id, number, name, points, stops, totalKm: points[points.length - 1].km, poly: points.map(p => [p.lat, p.lng]), snapped: false };
}
let gtfsCount = 0;
try {
  const g = JSON.parse(fs.readFileSync(GTFS_FILE, 'utf8'));
  for (const p of g.patterns || []) {
    const rid = 'G' + p.id;
    if (!Array.isArray(p.stops) || p.stops.length < 2) continue;
    const route = routeFromStops(rid, String(p.number), p.name, p.stops.map(s => ({ name: s.name, lat: +s.lat, lng: +s.lng })));
    if (!(route.totalKm > 0.3)) continue;
    routes.set(rid, route);
    timetables.push({ id: 'g' + p.id, routeId: rid, number: String(p.number), type: p.type || 'City bus', times: p.times, gtfs: true });
    gtfsCount++;
  }
  if (gtfsCount) console.log(`Loaded ${gtfsCount} imported services from ${path.basename(GTFS_FILE)} (${g.source || 'GTFS'})`);
} catch (e) { if (e.code !== 'ENOENT') console.warn('Could not read GTFS file:', e.message); }

// Schedule replay: every trip that should be on the road right now becomes a simulated live bus.
const replayBuses = new Map(); // key -> bus
const hashStr = s => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; };
function replayTick() {
  const now = Date.now(), seen = new Set();
  for (const tt of timetables) {
    if (!tt.gtfs) continue;
    const route = routes.get(tt.routeId); if (!route) continue;
    for (const dep of departures(tt)) {
      const hh = hashStr(tt.id + ':' + dep), delayMin = (hh % 11) - 2;               // each trip runs between 2 min early and 8 min late
      if (dep > now + 3600000) continue;
      const progress = ((now - dep) / 3600000) * SCHEDULE_KMH - (delayMin / 60) * SCHEDULE_KMH;
      if (progress < 0 || progress > route.totalKm) continue;
      const key = tt.id + ':' + dep; seen.add(key);
      let bus = replayBuses.get(key);
      if (!bus) {
        const id = 'g' + hh.toString(16);
        addBusRecord({ id, plate: 'Replay ' + tt.number, type: tt.type, number: tt.number, routeId: route.id });
        bus = buses.get(id); Object.assign(bus, { replay: true, sim: false, source: 'sim', tripStart: dep, avgKmh: SCHEDULE_KMH });
        replayBuses.set(key, bus);
      }
      Object.assign(bus, { ...pointAt(route, progress), status: 'running', progressKm: progress, speedKmh: 26 + (hh % 17), lastUpdate: now });
    }
  }
  for (const [key, bus] of replayBuses) if (!seen.has(key)) { replayBuses.delete(key); buses.delete(bus.id); }
}
function loadStore() {
  for (const d of DRIVERS_SEED) { const salt = crypto.randomBytes(8).toString('hex'); drivers.push({ id: d.id, name: d.name, salt, hash: hashPin(d.pin, salt), busId: d.busId }); }
  BUSES_SEED.forEach(b => {
    const route = routes.get(b.routeId);
    const startKm = SIMULATE ? route.totalKm * b.startFraction : 0; // negative => still approaching origin from depot
    addBusRecord({ id: b.id, plate: b.plate, type: b.type, routeId: b.routeId });
    const bus = buses.get(b.id);
    Object.assign(bus, { sim: SIMULATE, source: 'sim', status: SIMULATE ? 'running' : 'not_started', ...pointAt(route, startKm), progressKm: startKm,
      tripStart: Date.now() - (startKm / SCHEDULE_KMH) * 3600000 - (b.initialDelayMin || 0) * 60000 });
  });
  try {
    const s = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'store.json'), 'utf8'));
    (s.buses || []).forEach(addBusRecord);
    drivers.push(...(s.drivers || []));
    storedTimetables.push(...(s.timetables || []));
  } catch {}
}
function saveStore() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const seedBus = new Set(BUSES_SEED.map(b => b.id)), seedDrv = new Set(DRIVERS_SEED.map(d => d.id));
    fs.writeFileSync(path.join(DATA_DIR, 'store.json'), JSON.stringify({
      drivers: drivers.filter(d => !seedDrv.has(d.id)),
      buses: [...buses.values()].filter(b => !seedBus.has(b.id) && !b.rider && !b.replay).map(b => ({ id: b.id, plate: b.plate, type: b.type, number: b.number })),
      timetables: timetables.filter(t => t.custom).map(t => ({ id: t.id, number: t.number, type: t.type, times: t.times, from: t.from, to: t.to })),
    }, null, 1));
  } catch (e) { console.warn('Could not save store:', e.message); }
}
loadStore();

function stopTimes(bus) {
  const route = routes.get(bus.routeId);
  const now = Date.now();
  const speed = Math.max(15, bus.avgKmh || SCHEDULE_KMH);
  return route.stops.map(s => {
    const scheduled = bus.tripStart + (s.km / SCHEDULE_KMH) * 3600000;
    const passed = bus.status === 'completed' || bus.progressKm > s.km + 0.05;
    const eta = passed ? null : now + ((s.km - bus.progressKm) / speed) * 3600000;
    return { id: s.id, name: s.name, lat: s.lat, lng: s.lng, km: s.km, scheduled, eta, passed, delayMin: eta ? Math.round((eta - scheduled) / 60000) : null };
  });
}
function publicBus(bus) {
  const route = routes.get(bus.routeId);
  if (!route) return null;
  const st = stopTimes(bus);
  const next = st.find(s => !s.passed) || null;
  const stale = bus.status === 'running' && Date.now() - bus.lastUpdate > STALE_MS;
  const delayMin = next ? next.delayMin : 0;
  let label;
  if (bus.status === 'not_started') label = 'Not started';
  else if (bus.status === 'completed') label = 'Journey completed';
  else if (bus.alert && bus.alert.kind !== 'diversion') label = bus.alert.kind === 'breakdown' ? 'Breakdown reported' : 'Emergency reported';
  else if (stale) label = 'GPS signal lost';
  else if (delayMin > 3) label = `Delayed ${delayMin} min`;
  else if (delayMin < -3) label = `Early ${-delayMin} min`;
  else label = 'On time';
  return {
    id: bus.id, plate: bus.plate, number: bus.number || route.number, type: bus.type, routeId: bus.routeId, routeName: route.name,
    status: bus.status, label, delayMin, lat: bus.lat, lng: bus.lng, speedKmh: Math.round(bus.speedKmh),
    progressKm: +Math.max(0, bus.progressKm).toFixed(2), totalKm: +route.totalKm.toFixed(2), remainingKm: +(route.totalKm - Math.max(0, bus.progressKm)).toFixed(2),
    lastUpdate: bus.lastUpdate, stale, alert: bus.alert, offRoute: bus.offRoute, source: bus.source, crowd: !!bus.rider, roadSnapped: route.snapped,
    nextStop: next && { id: next.id, name: next.name, eta: next.eta, distanceKm: +(next.km - bus.progressKm).toFixed(2) },
    stops: st, polyline: route.poly,
  };
}
const slim = pb => { const x = { ...pb }; delete x.stops; delete x.polyline; return x; };

// ---------- live fan-out (SSE) ----------
const sseClients = new Set();
function broadcast(bus) {
  const pb = publicBus(bus); if (!pb) return;
  const data = `event: bus\ndata: ${JSON.stringify(pb)}\n\n`;
  for (const c of sseClients) if (!c.busId || c.busId === bus.id) c.res.write(data);
}

// ---------- GPS ingestion ----------
function applyLocation(bus, { lat, lng, speedKmh }, source) {
  const route = routes.get(bus.routeId);
  const now = Date.now();
  const proj = project(route, { lat, lng });
  const dtH = (now - bus.lastUpdate) / 3600000;
  const spd = typeof speedKmh === 'number' && speedKmh >= 0 ? speedKmh
    : (dtH > 0 && proj.km > bus.progressKm ? (proj.km - bus.progressKm) / dtH : bus.speedKmh);
  bus.lat = lat; bus.lng = lng;
  bus.progressKm = Math.max(bus.progressKm, proj.km);
  bus.offRoute = proj.offKm > 1.0;
  bus.speedKmh = spd;
  if (spd > 3) bus.avgKmh = bus.avgKmh * 0.8 + Math.min(spd, 80) * 0.2;
  bus.lastUpdate = now; bus.source = source;
  if (route.totalKm - bus.progressKm < 0.1) bus.status = 'completed';
}

// ---------- demo simulator (seed buses only) ----------
const simPause = new Map();
setInterval(() => {
  const now = Date.now();
  if (REPLAY && gtfsCount) replayTick();
  for (const bus of buses.values()) {
    if (bus.rider) { // rider-shared trips end themselves when the phone goes quiet, then disappear
      if (bus.status === 'running' && now - bus.lastUpdate > 5 * 60000) { bus.status = 'completed'; bus.endedAt = now; }
      if (bus.status === 'completed') { bus.endedAt = bus.endedAt || now; if (now - bus.endedAt > 10 * 60000) { buses.delete(bus.id); continue; } }
    }
    if (!bus.routeId) continue;
    if (bus.sim) {
      const route = routes.get(bus.routeId);
      if (bus.status === 'running' && !bus.alert) {
        const speed = 28 + Math.random() * 18;
        const km = bus.progressKm + speed * (TICK_MS / 3600000);
        applyLocation(bus, { ...pointAt(route, km), speedKmh: speed }, 'sim');
        bus.progressKm = km;
      } else if (bus.status === 'completed') {
        if (!simPause.has(bus.id)) simPause.set(bus.id, now + 20000);
        if (now > simPause.get(bus.id)) {
          simPause.delete(bus.id);
          Object.assign(bus, { status: 'running', progressKm: -3, tripStart: now + (3 / SCHEDULE_KMH) * 3600000, ...pointAt(route, 0), lastUpdate: now, alert: null, avgKmh: SCHEDULE_KMH });
        }
      }
    }
    if (bus.status !== 'not_started') broadcast(bus);
  }
  // drop finished, driver-created routes after a while
  for (const [id, r] of routes) if (r.dynamic && !timetables.some(t => t.routeId === id) && ![...buses.values()].some(b => b.routeId === id)) routes.delete(id);
}, TICK_MS);
setInterval(() => { for (const c of sseClients) c.res.write(': ping\n\n'); }, 25000);

// ---------- search & nearby (work with raw coordinates, so any place works) ----------
const runningBuses = () => [...buses.values()].filter(b => b.routeId && b.status === 'running' && routes.has(b.routeId));
function nearestStop(route, p) { let best = route.stops[0], d = Infinity; for (const s of route.stops) { const x = haversineKm(s, p); if (x < d) { d = x; best = s; } } return best; }

function searchBuses(from, to) {
  const out = [];
  for (const bus of runningBuses()) {
    const route = routes.get(bus.routeId);
    const pf = project(route, from), pt = project(route, to);
    if (pf.offKm > WALK_KM || pt.offKm > WALK_KM || pt.km <= pf.km + 0.1) continue; // route must pass both, in the right order
    if (bus.progressKm > pf.km + 0.05) continue;                                    // bus already passed the boarding point
    const speed = Math.max(15, bus.avgKmh), pb = publicBus(bus);
    const boardStop = nearestStop(route, from), destStop = nearestStop(route, to);
    const sched = km => bus.tripStart + (km / SCHEDULE_KMH) * 3600000, eta = km => Date.now() + ((km - bus.progressKm) / speed) * 3600000;
    out.push({
      id: bus.id, plate: bus.plate, number: pb.number, type: bus.type, routeName: route.name, status: bus.status, label: pb.label, crowd: !!bus.rider,
      boarding: { id: boardStop.id, name: boardStop.name, scheduled: sched(pf.km), eta: eta(pf.km), distanceKm: +(pf.km - Math.max(0, bus.progressKm)).toFixed(1), walkM: Math.round(pf.offKm * 1000) },
      destination: { name: destStop.name, scheduled: sched(pt.km), eta: eta(pt.km), walkM: Math.round(pt.offKm * 1000) },
      durationMin: Math.round(((pt.km - pf.km) / speed) * 60), fareHint: Math.round((pt.km - pf.km) * 1.4),
    });
  }
  return out.sort((a, b) => a.boarding.eta - b.boarding.eta);
}
function busesNear(p, maxKm = 30) {
  const out = [];
  for (const bus of runningBuses()) {
    const route = routes.get(bus.routeId), pu = project(route, p);
    if (pu.offKm > 1.5 || bus.progressKm > pu.km + 0.05 || pu.km - Math.max(0, bus.progressKm) > maxKm) continue;
    const pb = publicBus(bus), stop = nearestStop(route, p), speed = Math.max(15, bus.avgKmh);
    out.push({ id: bus.id, number: pb.number, plate: bus.plate, routeName: route.name, label: pb.label, crowd: !!bus.rider, status: bus.status, boardStopId: stop.id, boardStopName: stop.name,
      distanceKm: +(pu.km - Math.max(0, bus.progressKm)).toFixed(1), eta: Date.now() + ((pu.km - bus.progressKm) / speed) * 3600000, walkM: Math.round(pu.offKm * 1000) });
  }
  return out.sort((a, b) => a.eta - b.eta);
}

function scheduledResults(from, to) {
  const out = [], now = Date.now();
  for (const tt of timetables) {
    const route = routes.get(tt.routeId); if (!route) continue;
    const pf = project(route, from), pt = project(route, to);
    if (pf.offKm > WALK_KM || pt.offKm > WALK_KM || pt.km <= pf.km + 0.1) continue;
    const boardStop = nearestStop(route, from), destStop = nearestStop(route, to);
    let n = 0;
    for (const dep of departures(tt)) {
      const board = dep + (pf.km / SCHEDULE_KMH) * 3600000; if (board < now - 2 * 60000) continue;
      out.push({ id: tt.id, dep, number: tt.number, type: tt.type, routeName: route.name,
        boarding: { id: boardStop.id, name: boardStop.name, time: board, walkM: Math.round(pf.offKm * 1000) },
        destination: { name: destStop.name, time: dep + (pt.km / SCHEDULE_KMH) * 3600000, walkM: Math.round(pt.offKm * 1000) },
        durationMin: Math.round(((pt.km - pf.km) / SCHEDULE_KMH) * 60), fareHint: Math.round((pt.km - pf.km) * 1.4) });
      if (++n >= 3) break;
    }
  }
  return out.sort((a, b) => a.boarding.time - b.boarding.time).slice(0, 12);
}
function lookup(text) {
  const t = text.toLowerCase();
  const live = [...buses.values()].map(publicBus).filter(Boolean).filter(b => b.status !== 'not_started' && (String(b.number).toLowerCase().includes(t) || b.routeName.toLowerCase().includes(t) || String(b.plate).toLowerCase().includes(t))).map(slim)
    .sort((a, b) => (a.status === 'running' ? 0 : 1) - (b.status === 'running' ? 0 : 1));
  const scheduled = timetables.map(tt => { const r = routes.get(tt.routeId); return r && (String(tt.number).toLowerCase().includes(t) || r.name.toLowerCase().includes(t)) ? { id: tt.id, number: tt.number, type: tt.type, routeName: r.name, next: departures(tt).find(d => d > Date.now() - 2 * 60000), times: tt.times.map(fmtHM) } : null; }).filter(Boolean);
  return { live: live.slice(0, 20), scheduled: scheduled.slice(0, 20) };
}
async function restoreTimetables() {
  for (const t of storedTimetables) {
    try { const r = await createRoute(t.from, t.to, t.number); timetables.push({ ...t, routeId: r.id, custom: true }); } catch (e) { console.warn('Could not restore timetable', t.id, e.message); }
  }
}

// ---------- HTTP ----------
const MIME = { '.webmanifest': 'application/manifest+json', '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };
function json(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); }
function readBody(req) {
  return new Promise(resolve => {
    let s = ''; req.on('data', c => { s += c; if (s.length > 2e5) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(s || '{}')); } catch { resolve({}); } });
  });
}
const authOf = req => verify((req.headers.authorization || '').replace(/^Bearer /, ''));
const clean = (s, n) => String(s ?? '').replace(/[<>]/g, '').trim().slice(0, n);
const mapErr = (res, e) => { console.warn('map service error:', e.message); json(res, 502, { error: 'Map service unavailable (' + String(e.message).slice(0, 120) + '). Try again in a moment.' }); };

const handler = async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname, q = url.searchParams, ip = req.socket.remoteAddress;
  try {
    if (p === '/api/version') return json(res, 200, { version: VERSION });
    if (p === '/api/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      const client = { res, busId: q.get('bus') };
      sseClients.add(client);
      const b = client.busId && buses.get(client.busId), pb = b && publicBus(b);
      if (pb) res.write(`event: bus\ndata: ${JSON.stringify(pb)}\n\n`);
      req.on('close', () => sseClients.delete(client));
      return;
    }
    // --- places & maps (anywhere) ---
    if (p === '/api/geocode') {
      const text = clean(q.get('q'), 100); if (text.length < 2) return json(res, 200, []);
      if (rateLimited('geo' + ip, 60, 60000)) return json(res, 429, { error: 'Too many searches, slow down.' });
      const near = validPt({ lat: q.get('lat'), lng: q.get('lng') }) ? { lat: +q.get('lat'), lng: +q.get('lng') } : null;
      try { return json(res, 200, await geocode(text, near)); } catch (e) { return mapErr(res, e); }
    }
    if (p === '/api/reverse') {
      if (!validPt({ lat: q.get('lat'), lng: q.get('lng') })) return json(res, 400, { error: 'Bad coordinates' });
      try { return json(res, 200, await reverseGeocode(+q.get('lat'), +q.get('lng'))); } catch (e) { return mapErr(res, e); }
    }
    if (p === '/api/nearby-stops') {
      if (!validPt({ lat: q.get('lat'), lng: q.get('lng') })) return json(res, 400, { error: 'Bad coordinates' });
      const r = Math.min(3000, Math.max(200, +q.get('radius') || 1500));
      try { return json(res, 200, await nearbyStops(+q.get('lat'), +q.get('lng'), r)); } catch (e) { return mapErr(res, e); }
    }
    // --- passenger API ---
    if (p === '/api/nearby-buses') {
      if (!validPt({ lat: q.get('lat'), lng: q.get('lng') })) return json(res, 400, { error: 'Bad coordinates' });
      return json(res, 200, busesNear({ lat: +q.get('lat'), lng: +q.get('lng') }));
    }
    if (p === '/api/search') {
      const from = { lat: +q.get('fromLat'), lng: +q.get('fromLng') }, to = { lat: +q.get('toLat'), lng: +q.get('toLng') };
      if (!validPt(from) || !validPt(to)) return json(res, 400, { error: 'Bad coordinates' });
      return json(res, 200, { live: searchBuses(from, to), scheduled: scheduledResults(from, to) });
    }
    let m;
    if (p === '/api/buses') return json(res, 200, [...buses.values()].map(publicBus).filter(Boolean).map(slim));
    if (p === '/api/lookup') return json(res, 200, lookup(clean(q.get('q'), 40)));
    if ((m = p.match(/^\/api\/timetable\/([\w-]+)$/))) {
      const tt = timetables.find(x => x.id === m[1]), route = tt && routes.get(tt.routeId);
      if (!route) return json(res, 404, { error: 'Service not found' });
      const dep = num(q.get('dep')) || departures(tt)[0];
      return json(res, 200, { id: tt.id, number: tt.number, type: tt.type, routeName: route.name, routeId: route.id, dep, times: tt.times.map(fmtHM),
        stops: route.stops.map(s => ({ id: s.id, name: s.name, lat: s.lat, lng: s.lng, km: s.km, scheduled: dep + (s.km / SCHEDULE_KMH) * 3600000 })), polyline: route.poly });
    }
    if ((m = p.match(/^\/api\/buses\/([\w-]+)$/))) {
      const b = buses.get(m[1]), pb = b && publicBus(b); return pb ? json(res, 200, pb) : json(res, 404, { error: 'Bus not found' });
    }
    // --- rider-shared buses (no account; anyone on a bus can share it) ---
    if (p === '/api/rider/start' && req.method === 'POST') {
      if (rateLimited('rider' + ip, 6, 3600000)) return json(res, 429, { error: 'Too many shared trips from this connection. Try again later.' });
      const b = await readBody(req);
      if (!validPt(b.from) || !validPt(b.to)) return json(res, 400, { error: 'Pick a destination first.' });
      const from = { lat: +b.from.lat, lng: +b.from.lng, name: clean(b.from.name, 60) || 'Start' }, to = { lat: +b.to.lat, lng: +b.to.lng, name: clean(b.to.name, 60) || 'Destination' };
      if (haversineKm(from, to) < 0.5) return json(res, 400, { error: 'Destination is too close to where you are.' });
      const number = clean(b.number, 8) || 'Bus';
      let route; try { route = await createRoute(from, to, number); } catch (e) { return json(res, e.status || 502, { error: e.message }); }
      const id = 'r' + crypto.randomBytes(4).toString('hex');
      addBusRecord({ id, plate: 'Shared ' + id.slice(1, 5).toUpperCase(), number, type: clean(b.type, 20) || 'Ordinary' });
      const bus = buses.get(id);
      Object.assign(bus, { rider: true, routeId: route.id, status: 'running', source: 'rider', tripStart: Date.now(), lastUpdate: Date.now(), ...pointAt(route, 0) });
      broadcast(bus);
      return json(res, 200, { token: sign({ role: 'rider', busId: id }, 8 * 3600), bus: slim(publicBus(bus)) });
    }
    if (p.startsWith('/api/rider/')) {
      const auth = authOf(req);
      const bus = auth && auth.role === 'rider' && buses.get(auth.busId);
      if (!bus) return json(res, 401, { error: 'Sharing session expired. Start again.' });
      const body = req.method === 'POST' ? await readBody(req) : {};
      if (p === '/api/rider/end') { bus.status = 'completed'; bus.endedAt = Date.now(); broadcast(bus); return json(res, 200, { ok: true }); }
      if (p === '/api/rider/location') {
        const { lat, lng, speedKmh } = body;
        if (typeof lat !== 'number' || typeof lng !== 'number' || Math.abs(lat) > 90 || Math.abs(lng) > 180) return json(res, 400, { error: 'Bad coordinates' });
        if (bus.status !== 'running') return json(res, 409, { error: 'Trip ended' });
        const route = routes.get(bus.routeId), pr = project(route, { lat, lng });
        const dtH = (Date.now() - bus.lastUpdate) / 3600000, jumpKmh = bus.lat == null ? 0 : haversineKm(bus, { lat, lng }) / Math.max(dtH, 1 / 3600);
        if (pr.offKm > 3 || jumpKmh > 150) return json(res, 200, { ok: true, ignored: true, offRoute: pr.offKm > 3 }); // not plausible for this bus: ignore the reading
        applyLocation(bus, { lat, lng, speedKmh: typeof speedKmh === 'number' ? speedKmh * 3.6 : undefined }, 'rider');
        broadcast(bus); return json(res, 200, { ok: true, progressKm: bus.progressKm, completed: bus.status === 'completed' });
      }
    }
    // --- driver API ---
    if (p === '/api/driver/register' && req.method === 'POST') {
      if (rateLimited('reg' + ip, 10, 3600000)) return json(res, 429, { error: 'Too many registrations from this address.' });
      const b = await readBody(req);
      const name = clean(b.name, 40), plate = clean(b.plate, 20).toUpperCase(), pin = String(b.pin || '');
      if (name.length < 2 || plate.length < 3) return json(res, 400, { error: 'Enter your name and the bus registration number.' });
      if (!/^\d{4,8}$/.test(pin)) return json(res, 400, { error: 'PIN must be 4-8 digits.' });
      if ([...buses.values()].some(x => x.plate === plate)) return json(res, 409, { error: 'That bus is already registered.' });
      let n = 200 + drivers.length, id; do { id = 'D' + n++; } while (drivers.some(d => d.id === id));
      const busId = 'u' + crypto.randomBytes(3).toString('hex'), salt = crypto.randomBytes(8).toString('hex');
      addBusRecord({ id: busId, plate, number: clean(b.number, 8) || null, type: clean(b.type, 20) || 'Ordinary' });
      drivers.push({ id, name, salt, hash: hashPin(pin, salt), busId }); saveStore();
      return json(res, 200, { driverId: id, message: 'Registered. Log in with this driver ID and your PIN.' });
    }
    if (p === '/api/driver/login' && req.method === 'POST') {
      if (rateLimited('login' + ip, 15, 60000)) return json(res, 429, { error: 'Too many attempts, wait a minute.' });
      const { driverId, pin } = await readBody(req);
      const d = drivers.find(x => x.id === driverId);
      const ok = d && crypto.timingSafeEqual(Buffer.from(hashPin(pin, d.salt)), Buffer.from(d.hash));
      if (!ok) return json(res, 401, { error: 'Invalid driver ID or PIN' });
      const bus = buses.get(d.busId), route = routes.get(bus.routeId);
      return json(res, 200, { token: sign({ role: 'driver', driverId: d.id, busId: d.busId }), name: d.name,
        bus: { id: bus.id, plate: bus.plate, number: bus.number || (route && route.number) || '', routeName: route ? route.name : null, presets: BUSES_SEED.some(x => x.id === bus.id) ? ROUTES_SEED.map(r => ({ id: r.id, name: r.name })) : [] } });
    }
    if (p.startsWith('/api/driver/')) {
      const auth = authOf(req);
      if (!auth || auth.role !== 'driver') return json(res, 401, { error: 'Unauthorized' });
      const bus = buses.get(auth.busId);
      if (!bus) return json(res, 401, { error: 'Unknown bus' });
      const body = req.method === 'POST' ? await readBody(req) : {};
      if (p === '/api/driver/status') return json(res, 200, publicBus(bus) || { status: 'not_started', label: 'No trip yet', remainingKm: 0, nextStop: null });
      if (p === '/api/driver/start') {
        let route;
        if (validPt(body.from) && validPt(body.to)) {
          const from = { lat: +body.from.lat, lng: +body.from.lng, name: clean(body.from.name, 60) || 'Start' }, to = { lat: +body.to.lat, lng: +body.to.lng, name: clean(body.to.name, 60) || 'Destination' };
          if (haversineKm(from, to) < 0.2) return json(res, 400, { error: 'Start and destination are too close together' });
          try { route = await createRoute(from, to, clean(body.number, 8) || bus.number || bus.plate.slice(-4)); }
          catch (e) { return json(res, e.status || 502, { error: e.message }); }
        } else if (body.routeId && routes.has(body.routeId) && !routes.get(body.routeId).dynamic) route = routes.get(body.routeId);
        else if (bus.routeId && routes.has(bus.routeId)) route = routes.get(bus.routeId);
        else return json(res, 400, { error: 'Choose a start and destination first.' });
        Object.assign(bus, { routeId: route.id, sim: false, status: 'running', progressKm: 0, tripStart: Date.now(), alert: null, driverOnline: true, source: 'driver',
          lastUpdate: Date.now(), avgKmh: SCHEDULE_KMH, speedKmh: 0, offRoute: false, ...pointAt(route, 0) });
        const pb = publicBus(bus); broadcast(bus); return json(res, 200, pb);
      }
      if (p === '/api/driver/end') { bus.status = 'completed'; bus.driverOnline = false; bus.sim = false; broadcast(bus); return json(res, 200, publicBus(bus)); }
      if (p === '/api/driver/location') {
        const { lat, lng, speedKmh } = body;
        if (typeof lat !== 'number' || typeof lng !== 'number' || Math.abs(lat) > 90 || Math.abs(lng) > 180) return json(res, 400, { error: 'Bad coordinates' });
        if (bus.status !== 'running') return json(res, 409, { error: 'Start the journey first' });
        bus.driverOnline = true;
        applyLocation(bus, { lat, lng, speedKmh: typeof speedKmh === 'number' ? speedKmh * 3.6 : undefined }, 'driver');
        broadcast(bus); return json(res, 200, { ok: true, progressKm: bus.progressKm, offRoute: bus.offRoute });
      }
      if (p === '/api/driver/alert') {
        const kind = ['breakdown', 'emergency', 'diversion'].includes(body.kind) ? body.kind : null;
        if (!kind) return json(res, 400, { error: 'Unknown alert kind' });
        if (!bus.routeId) return json(res, 409, { error: 'No active trip' });
        bus.alert = body.clear ? null : { kind, at: Date.now(), note: clean(body.note, 200) };
        broadcast(bus); return json(res, 200, publicBus(bus));
      }
    }
    // --- admin API ---
    if (p === '/api/admin/login' && req.method === 'POST') {
      if (rateLimited('adm' + ip, 10, 60000)) return json(res, 429, { error: 'Too many attempts, wait a minute.' });
      const { password } = await readBody(req);
      return password === ADMIN_PASSWORD ? json(res, 200, { token: sign({ role: 'admin' }) }) : json(res, 401, { error: 'Wrong password' });
    }
    if (p === '/api/admin/timetables' || p === '/api/admin/timetable' || p === '/api/admin/timetable/delete') {
      const a = authOf(req); if (!a || a.role !== 'admin') return json(res, 401, { error: 'Unauthorized' });
      if (p === '/api/admin/timetables') return json(res, 200, timetables.map(t => ({ id: t.id, number: t.number, type: t.type, routeName: (routes.get(t.routeId) || {}).name || '?', times: t.times.map(fmtHM), custom: !!t.custom })));
      const b = await readBody(req);
      if (p === '/api/admin/timetable/delete') { const i = timetables.findIndex(t => t.id === b.id); if (i >= 0) { timetables.splice(i, 1); saveStore(); } return json(res, 200, { ok: true }); }
      if (!validPt(b.from) || !validPt(b.to)) return json(res, 400, { error: 'Pick start and end places from the suggestions.' });
      const times = (Array.isArray(b.times) ? b.times : String(b.times || '').split(/[,\s]+/)).filter(Boolean).map(hhmm);
      if (!times.length || times.includes(null)) return json(res, 400, { error: 'Enter times like 06:00, 07:30, 09:15 (24-hour).' });
      const from = { lat: +b.from.lat, lng: +b.from.lng, name: clean(b.from.name, 60) || 'Start' }, to = { lat: +b.to.lat, lng: +b.to.lng, name: clean(b.to.name, 60) || 'Destination' };
      const number = clean(b.number, 8) || 'Bus';
      let route; try { route = await createRoute(from, to, number); } catch (e) { return json(res, e.status || 502, { error: e.message }); }
      const tt = { id: 'c' + crypto.randomBytes(3).toString('hex'), routeId: route.id, number, type: clean(b.type, 20) || 'Ordinary', times: [...new Set(times)].sort((x, y) => x - y), custom: true, from, to };
      timetables.push(tt); saveStore();
      return json(res, 200, { id: tt.id, routeName: route.name, stops: route.stops.length });
    }
    if (p === '/api/admin/fleet') {
      const a = authOf(req); if (!a || a.role !== 'admin') return json(res, 401, { error: 'Unauthorized' });
      const fleet = [...buses.values()].filter(b => b.routeId).map(b => { const x = slim(publicBus(b)); x.driverOnline = b.driverOnline; return x; });
      return json(res, 200, { summary: { total: buses.size, running: fleet.filter(b => b.status === 'running').length, delayed: fleet.filter(b => b.delayMin > 3).length, alerts: fleet.filter(b => b.alert).length }, fleet });
    }
    // --- static files ---
    let file = p === '/' ? '/index.html' : p;
    if (file === '/driver') file = '/driver.html';
    if (file === '/admin') file = '/admin.html';
    const root = path.join(__dirname, 'public'), full = path.join(root, path.normalize(file).replace(/^(\.\.[/\\])+/, ''));
    if (!full.startsWith(root)) { res.writeHead(403); return res.end(); }
    fs.readFile(full, (err, buf) => {
      if (err) { res.writeHead(404); return res.end('Not found'); }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream', 'Cache-Control': 'no-store' }); res.end(buf);
    });
  } catch (e) { console.error(e); json(res, 500, { error: 'Server error' }); }
};
// Optional built-in HTTPS (set HTTPS_KEY and HTTPS_CERT to file paths). Phones only allow GPS on https pages.
const useTls = process.env.HTTPS_KEY && process.env.HTTPS_CERT;
const server = useTls ? require('https').createServer({ key: fs.readFileSync(process.env.HTTPS_KEY), cert: fs.readFileSync(process.env.HTTPS_CERT) }, handler) : http.createServer(handler);
restoreTimetables();
if (REPLAY && gtfsCount) replayTick(); // data is there from the first request
server.listen(PORT, '0.0.0.0', () => {
  const scheme = useTls ? 'https' : 'http';
  console.log(`SmartBus ${VERSION} running  (demo simulator ${SIMULATE ? 'ON' : 'off'})`);
  console.log(`  On this computer:  ${scheme}://localhost:${PORT}`);
  for (const list of Object.values(require('os').networkInterfaces())) for (const i of list || []) if (i.family === 'IPv4' && !i.internal) console.log(`  On your Wi-Fi:     ${scheme}://${i.address}:${PORT}   ${useTls ? '' : '(phones block location on plain http - use an https link, see README)'}`);
});
