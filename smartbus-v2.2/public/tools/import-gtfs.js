#!/usr/bin/env node
// Turns a GTFS schedule zip (e.g. BMTC Bengaluru) into gtfs.json for SmartBus. Zero dependencies, streams big files.
//   node tools/import-gtfs.js bmtc.zip [--near 12.97,77.59,5] [--routes 335E,500D] [--search whitefield] [--limit 25] [--out gtfs.json]
// --near lat,lng,km : routes that stop within km of that point (use your own area!)
// --routes a,b      : routes by short name   --search text : short or long name contains text
const fs = require('fs'), zlib = require('zlib'), readline = require('readline'), { Readable } = require('stream');

// ---------- args ----------
const argv = process.argv.slice(2), file = argv.find(a => !a.startsWith('--') && /\.zip$/i.test(a));
const opt = n => { const i = argv.indexOf('--' + n); return i >= 0 ? argv[i + 1] : null; };
if (!file) { console.error('Usage: node tools/import-gtfs.js <gtfs.zip> [--near lat,lng,km] [--routes A,B] [--search text] [--limit 25] [--out gtfs.json]'); process.exit(1); }
const LIMIT = +opt('limit') || 25, OUT = opt('out') || 'gtfs.json';

// ---------- minimal zip reader (deflate or stored; no zip64) ----------
let buf; try { buf = fs.readFileSync(file); } catch (e) { console.error('Error: cannot read ' + file + ' (' + e.code + ')'); process.exit(1); }
const entries = new Map();
(function readDir() {
  let e = buf.length - 22; while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new Error('Not a zip file');
  let n = buf.readUInt16LE(e + 10), p = buf.readUInt32LE(e + 16);
  while (n-- > 0 && buf.readUInt32LE(p) === 0x02014b50) {
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20), nl = buf.readUInt16LE(p + 28), el = buf.readUInt16LE(p + 30), cl = buf.readUInt16LE(p + 32), off = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nl).replace(/^.*\//, '').toLowerCase(); // ignore folders inside the zip
    entries.set(name, { method, csize, off }); p += 46 + nl + el + cl;
  }
})();
function lines(name) {
  const en = entries.get(name); if (!en) return null;
  const start = en.off + 30 + buf.readUInt16LE(en.off + 26) + buf.readUInt16LE(en.off + 28), raw = buf.subarray(start, start + en.csize);
  const src = Readable.from([raw]); return readline.createInterface({ input: en.method === 8 ? src.pipe(zlib.createInflateRaw()) : src, crlfDelay: Infinity });
}
function csv(line) { const out = []; let cur = '', q = false; for (let i = 0; i < line.length; i++) { const c = line[i]; if (q) { if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; } else if (c === '"') q = true; else if (c === ',') { out.push(cur); cur = ''; } else cur += c; } out.push(cur); return out; }
async function each(name, fn) { // fn(row, col)
  const rl = lines(name); if (!rl) return false; let col = null;
  for await (const line of rl) { if (!line) continue; if (!col) { col = {}; csv(line.replace(/^﻿/, '')).forEach((h, i) => col[h.trim()] = i); continue; } fn(csv(line), col); }
  return true;
}
const mins = t => { const m = /^(\d+):(\d\d)/.exec((t || '').trim()); return m ? (+m[1] * 60 + +m[2]) % 1440 : null; };
const hav = (a, b) => { const r = x => x * Math.PI / 180, dl = r(b[0] - a[0]), dg = r(b[1] - a[1]); const x = Math.sin(dl / 2) ** 2 + Math.cos(r(a[0])) * Math.cos(r(b[0])) * Math.sin(dg / 2) ** 2; return 12742 * Math.asin(Math.sqrt(x)); };

(async () => {
  if (!entries.has('stops.txt') || !entries.has('stop_times.txt') || !entries.has('trips.txt') || !entries.has('routes.txt')) throw new Error('This zip is missing routes/trips/stops/stop_times.txt (is it a GTFS feed?)');
  // routes
  const routes = new Map();
  await each('routes.txt', (r, c) => routes.set(r[c.route_id], { id: r[c.route_id], short: (r[c.route_short_name] || '').trim(), long: (r[c.route_long_name] || '').trim(), type: r[c.route_type] }));
  // stops
  const stops = new Map();
  await each('stops.txt', (r, c) => { const lat = +r[c.stop_lat], lng = +r[c.stop_lon]; if (Number.isFinite(lat) && Number.isFinite(lng) && (lat || lng)) stops.set(r[c.stop_id], { id: r[c.stop_id], name: (r[c.stop_name] || 'Bus stop').trim(), lat, lng }); });
  // trips
  const trips = new Map(), tripsPerRoute = new Map();
  await each('trips.txt', (r, c) => { const t = { id: r[c.trip_id], route: r[c.route_id], dir: r[c.direction_id] || '0' }; trips.set(t.id, t); tripsPerRoute.set(t.route, (tripsPerRoute.get(t.route) || 0) + 1); });
  console.log(`Feed: ${routes.size} routes, ${trips.size} trips, ${stops.size} stops`);

  // ----- choose routes -----
  let chosen = new Set(), why = '';
  const near = (opt('near') || '').split(',').map(Number), wanted = (opt('routes') || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean), search = (opt('search') || '').toLowerCase();
  if (near.length === 3 && near.every(Number.isFinite)) {
    const nearStops = new Set([...stops.values()].filter(s => hav([s.lat, s.lng], [near[0], near[1]]) <= near[2]).map(s => s.id));
    const tripHit = new Set();
    await each('stop_times.txt', (r, c) => { if (nearStops.has(r[c.stop_id])) tripHit.add(r[c.trip_id]); });
    for (const t of tripHit) { const tr = trips.get(t); if (tr) chosen.add(tr.route); }
    why = `routes with a stop within ${near[2]} km of ${near[0]},${near[1]} (${nearStops.size} stops there)`;
  } else if (wanted.length) { for (const r of routes.values()) if (wanted.includes(r.short.toLowerCase())) chosen.add(r.id); why = 'routes ' + wanted.join(', '); }
  else if (search) { for (const r of routes.values()) if ((r.short + ' ' + r.long).toLowerCase().includes(search)) chosen.add(r.id); why = `routes matching "${search}"`; }
  else { why = 'the busiest routes'; chosen = new Set(routes.keys()); }
  chosen = new Set([...chosen].sort((a, b) => (tripsPerRoute.get(b) || 0) - (tripsPerRoute.get(a) || 0)).slice(0, LIMIT));
  if (!chosen.size) throw new Error('No routes matched. Try a different --near/--routes/--search.');
  console.log(`Importing ${chosen.size} routes: ${why}`);

  // ----- stop_times for chosen trips only -----
  const want = new Set([...trips.values()].filter(t => chosen.has(t.route)).map(t => t.id)), seq = new Map();
  await each('stop_times.txt', (r, c) => { const id = r[c.trip_id]; if (!want.has(id)) return; let a = seq.get(id); if (!a) seq.set(id, a = []); a.push({ n: +r[c.stop_sequence], stop: r[c.stop_id], t: mins(r[c.departure_time]) ?? mins(r[c.arrival_time]) }); });
  const freq = new Map(); // frequencies.txt (headway-based trips)
  await each('frequencies.txt', (r, c) => { if (want.has(r[c.trip_id])) { const a = freq.get(r[c.trip_id]) || []; a.push({ s: mins(r[c.start_time]), e: (() => { const m = /^(\d+):(\d\d)/.exec(r[c.end_time] || ''); return m ? +m[1] * 60 + +m[2] : null })(), h: Math.max(60, +r[c.headway_secs]) / 60 }); freq.set(r[c.trip_id], a); } });

  // ----- patterns: most common stop sequence per route + direction, with all its departure times -----
  const out = []; let id = 0;
  for (const rid of chosen) {
    const byPattern = new Map();
    for (const t of trips.values()) {
      if (t.route !== rid) continue; const a = seq.get(t.id); if (!a || a.length < 2) continue;
      a.sort((x, y) => x.n - y.n); const sig = t.dir + '|' + a.map(x => x.stop).join('>');
      let p = byPattern.get(sig); if (!p) byPattern.set(sig, p = { dir: t.dir, stops: a.map(x => x.stop), times: new Set(), trips: 0 });
      p.trips++; const first = a[0].t;
      if (freq.has(t.id) && first != null) { for (const f of freq.get(t.id)) if (f.s != null && f.e != null) for (let m = f.s, k = 0; m <= f.e && k < 200; m += f.h, k++) p.times.add(Math.round(m) % 1440); }
      else if (first != null) p.times.add(first);
    }
    const bestPerDir = new Map();
    for (const p of byPattern.values()) { const cur = bestPerDir.get(p.dir); if (!cur || p.trips > cur.trips) bestPerDir.set(p.dir, p); }
    const rt = routes.get(rid);
    for (const p of bestPerDir.values()) {
      const st = []; for (const sid of p.stops) { const s = stops.get(sid); if (!s) continue; const last = st[st.length - 1]; if (last && last.lat === s.lat && last.lng === s.lng) continue; st.push(s); }
      if (st.length < 2 || !p.times.size) continue;
      const dist = st.reduce((d, s, i) => i ? d + hav([st[i - 1].lat, st[i - 1].lng], [s.lat, s.lng]) : 0, 0); if (dist < 0.5) continue;
      out.push({ id: 'G' + (++id), number: rt.short || rt.id, name: `${st[0].name} → ${st[st.length - 1].name}`, type: 'City bus', stops: st, times: [...p.times].sort((a, b) => a - b), km: +dist.toFixed(1) });
    }
  }
  fs.writeFileSync(OUT, JSON.stringify({ source: file.split(/[\\/]/).pop(), generated: new Date().toISOString(), patterns: out }));
  console.log(`\nWrote ${out.length} services to ${OUT} (${(fs.statSync(OUT).size / 1024).toFixed(0)} KB)`);
  out.slice(0, 8).forEach(p => console.log(`  ${p.number.padEnd(8)} ${p.name}  (${p.stops.length} stops, ${p.km} km, ${p.times.length} departures)`));
  if (out.length > 8) console.log(`  ... and ${out.length - 8} more`);
  console.log('\nNext: put gtfs.json next to server.js and restart the server.');
})().catch(e => { console.error('Error:', e.message); process.exit(1); });
