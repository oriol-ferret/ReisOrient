require('dotenv').config();
const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const querystring = require('querystring');
const gps = require('./gps');
const towns = require('./towns');

// ============================================================
// Configuració (tot opcional via variables d'entorn)
// ============================================================
const PORT = process.env.PORT || 8080;
// Sense TOWN: instància principal (La Roca, /tracker), que a més engega un procés per a cada poble de towns.js.
// Amb TOWN: un d'aquests processos fills (només escolta a 127.0.0.1 i rep les peticions de gateway.js).
const TOWN = process.env.TOWN ? towns[process.env.TOWN] : null;
if (process.env.TOWN && !TOWN) { console.error(`TOWN desconegut: ${process.env.TOWN}`); process.exit(1); }
const BASE = TOWN ? TOWN.base : '/tracker';
const DATA_DIR = process.env.DATA_PATH || path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'data.json');
const HISTORY_MS = (Number(process.env.HISTORY_HOURS) || 24) * 3600 * 1000; // historial màxim
const MAX_POINTS = Number(process.env.MAX_POINTS) || 20000;                 // punts màxims per rei
const MAX_STATE_POINTS = 900;   // punts per rei enviats en la càrrega inicial (es redueix si cal)
const MAX_KINGS = 20;            // dispositius diferents acceptats
const MAX_BODY = 4096;           // bytes màxims d'un ping
const PING_TOKEN = process.env.PING_TOKEN || ''; // si es defineix, els pings han d'incloure ?token=...

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

// ============================================================
// Dades en memòria: id -> [[timestampMs, lat, lng], ...] ordenat per temps
// ============================================================
const kings = new Map();
let version = 0;      // s'incrementa a cada canvi (invalida els snapshots)
let dirty = false;    // hi ha canvis pendents d'escriure a disc

function validPoint(p) {
    return Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]) && Number.isFinite(p[2]);
}

function prune(arr) {
    const cutoff = Date.now() - HISTORY_MS;
    let i = 0;
    while (i < arr.length && arr[i][0] < cutoff) i++;
    if (arr.length - i > MAX_POINTS) i = arr.length - MAX_POINTS;
    if (i > 0) arr.splice(0, i);
}

function readDb(file) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return e.code === 'ENOENT' ? undefined : null; }
}

function loadFromDisk() {
    let raw = readDb(DATA_FILE);
    if (raw === null) { // existeix però està corrupte: es guarda a part (no se sobreescriu) i es prova la còpia
        const bad = `${DATA_FILE}.corrupt-${Date.now()}`;
        try { fs.renameSync(DATA_FILE, bad); console.error(`[DB] data.json corrupte, desat a ${bad}`); } catch (e) { /* res */ }
        raw = readDb(DATA_FILE + '.bak');
        if (raw) console.warn('[DB] Recuperat des de data.json.bak');
    }
    if (!raw || typeof raw !== 'object') return;
    if (raw.v === 2 && raw.kings) {
        for (const id of Object.keys(raw.kings)) kings.set(id, (raw.kings[id] || []).filter(validPoint));
    } else {
        // Format antic: { Rei: { p_123: { location: { coords, timestamp } } } }
        for (const id of Object.keys(raw)) {
            const pts = Object.values(raw[id] || {}).map(d => {
                const c = d && d.location && d.location.coords;
                return c ? [Date.parse(d.location.timestamp), Number(c.latitude), Number(c.longitude)] : null;
            }).filter(validPoint).sort((a, b) => a[0] - b[0]);
            kings.set(id, pts);
        }
    }
    for (const [id, arr] of kings) {
        prune(arr);
        // Neteja els salts falsos que s'hagin desat abans d'existir el filtre (anada i tornada impossible a peu)
        const clean = gps.despike(arr);
        if (clean.length !== arr.length) { console.log(`[DB] ${id}: ${arr.length - clean.length} salts falsos eliminats de l'historial`); kings.set(id, clean); dirty = true; }
    }
}
loadFromDisk();
console.log(`[DB] Reis en memòria: ${[...kings.keys()].join(', ') || 'cap (net)'}`);

// Neteja de rastres des de /admin: un rei concret o tots. Els clients ho detecten pel canvi d'«ep» i es recarreguen.
let trailEpoch = Date.now();
function trailsInfo() {
    return [...kings].map(([id, a]) => ({ id, points: a.length, last: a.length ? a[a.length - 1][0] : null }));
}
function clearTrails(id) {
    const n = id ? (kings.get(id) || []).length : [...kings.values()].reduce((s, a) => s + a.length, 0);
    if (id) kings.delete(id); else kings.clear();
    gpsFilter.reset(id || undefined);
    trailEpoch = Math.max(Date.now(), trailEpoch + 1);
    version++; dirty = true;
    for (const k in snapCache) delete snapCache[k]; // la resposta següent ja surt buida (sense esperar la memòria cau de 2 s)
    persist().catch(() => {});
    return n;
}

function addPoint(id, ts, lat, lng) {
    let arr = kings.get(id);
    if (!arr) kings.set(id, arr = []);
    const p = [ts, lat, lng];
    if (!arr.length || ts >= arr[arr.length - 1][0]) arr.push(p);
    else { arr.push(p); arr.sort((a, b) => a[0] - b[0]); } // ping endarrerit (buffer offline)
    prune(arr);
    version++;
    dirty = true;
}

// Escriptura a disc: asíncrona, atòmica i com a màxim cada 5 s
let writing = false, lastBackup = 0;
async function persist() {
    if (!dirty || writing) return;
    writing = true;
    dirty = false;
    try {
        const tmp = DATA_FILE + '.tmp';
        await fsp.writeFile(tmp, JSON.stringify({ v: 2, kings: Object.fromEntries(kings) }));
        if (Date.now() - lastBackup > 300000) { // còpia de seguretat cada 5 min del darrer fitxer bo
            lastBackup = Date.now();
            await fsp.copyFile(DATA_FILE, DATA_FILE + '.bak').catch(() => {});
        }
        await fsp.rename(tmp, DATA_FILE);
    } catch (e) {
        dirty = true;
        console.error('[DB] Error escrivint:', e.message);
    } finally {
        writing = false;
    }
}
setInterval(persist, 5000);

function flushSync() {
    try { fs.writeFileSync(DATA_FILE, JSON.stringify({ v: 2, kings: Object.fromEntries(kings) })); } catch (e) { /* res */ }
}

// ============================================================
// Snapshots precomputats (JSON + gzip + ETag), reconstruïts com a màxim cada 2 s
// ============================================================
function downsample(arr, max) {
    if (arr.length <= max) return arr;
    const step = arr.length / max, out = [];
    for (let i = 0; i < max - 1; i++) out.push(arr[Math.floor(i * step)]);
    out.push(arr[arr.length - 1]); // l'últim punt sempre hi és
    return out;
}

// Per a la xarxa: segons sencers i 5 decimals (~1 m). Redueix molt el pes comprimit sense canviar res visible.
const slim = ([ts, lat, lng]) => [Math.round(ts / 1000) * 1000, Math.round(lat * 1e5) / 1e5, Math.round(lng * 1e5) / 1e5];

const builders = {
    // Historial compacte per a la càrrega inicial: { kings: { Rei: [[ts,lat,lng],...] } }
    state: () => ({ ep: trailEpoch, cfgv: appConfig.get().version, ...townState(), kings: Object.fromEntries([...kings].map(([id, a]) => [id, downsample(a, MAX_STATE_POINTS).map(slim)])) }),
    // Només l'última posició de cada rei (resposta minúscula per al polling)
    latest: () => ({ ep: trailEpoch, cfgv: appConfig.get().version, ...townState(), kings: Object.fromEntries([...kings].filter(([, a]) => a.length).map(([id, a]) => [id, slim(a[a.length - 1])])) }),
    // Format antic, per compatibilitat amb /data.json
    legacy: () => {
        const out = {};
        for (const [id, a] of kings) {
            out[id] = {};
            for (const [ts, lat, lng] of a) {
                out[id]['p_' + ts] = { device_id: id, location: { coords: { latitude: lat, longitude: lng }, timestamp: new Date(ts).toISOString() } };
            }
        }
        return out;
    },
};

const snapCache = {};
function snapshot(name) {
    const c = snapCache[name], now = Date.now();
    if (c && (c.ver === version || now - c.at < 2000)) return c;
    const body = Buffer.from(JSON.stringify(builders[name]()));
    return (snapCache[name] = {
        ver: version, at: now, body, gz: zlib.gzipSync(body),
        etag: 'W/"' + crypto.createHash('md5').update(body).digest('hex').slice(0, 16) + '"',
    });
}

function sendBuf(req, res, snap, type, cacheControl) {
    const h = {
        'Content-Type': type, 'Cache-Control': cacheControl, 'ETag': snap.etag,
        'Access-Control-Allow-Origin': '*', 'Vary': 'Accept-Encoding',
    };
    if (snap.csp) h['Content-Security-Policy'] = snap.csp;
    if (req.headers['if-none-match'] === snap.etag) { res.writeHead(304, h); return res.end(); }
    if (snap.gz && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
        h['Content-Encoding'] = 'gzip';
        h['Content-Length'] = snap.gz.length;
        res.writeHead(200, h);
        return res.end(snap.gz);
    }
    h['Content-Length'] = snap.body.length;
    res.writeHead(200, h);
    res.end(snap.body);
}

// ============================================================
// Fitxers estàtics: només una llista permesa (mai .env, server.js, .git…)
// ============================================================
const MIMES = {
    '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json',
    '.geojson': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.svg': 'image/svg+xml', '.gif': 'image/gif', '.webp': 'image/webp', '.mp4': 'video/mp4',
    '.webm': 'video/webm', '.woff2': 'font/woff2', '.ico': 'image/x-icon',
};
const TEXTUAL = new Set(['.html', '.css', '.js', '.json', '.geojson', '.svg']);

function resolveStatic(p) {
    let decoded;
    try { decoded = decodeURIComponent(p); } catch (e) { return null; }
    if (decoded.includes('\0') || decoded.includes('..') || decoded.includes('\\')) return null;
    const ext = path.extname(decoded).toLowerCase();
    if (!MIMES[ext]) return null;
    const ok = /^\/(index|admin)\.html$/.test(decoded)
        || /^\/[\w.-]+\.geojson$/.test(decoded)
        || /^\/share\/[\w-]+\.jpg$/.test(decoded)
        || /^\/vendor\/[\w\/.-]+$/.test(decoded)
        || (process.env.SERVE_PROMO === '1' && /^\/promo-video\/[\w\/.-]+$/.test(decoded));
    return ok ? { file: path.join(__dirname, decoded), ext } : null;
}

// CSP: només recursos propis (els mosaics també passen pel nostre servidor). Els scripts/estils en línia es permeten per hash
// (calculat del propi fitxer), així cap script injectat s'executaria.
function buildCSP(rawHtml) {
    // El navegador normaliza CRLF -> LF dentro de <script>/<style> antes de comprobar el hash
    const html = rawHtml.replace(/\r\n?/g, '\n');
    const hashes = re => [...html.matchAll(re)].map(m => `'sha256-${crypto.createHash('sha256').update(m[1]).digest('base64')}'`).join(' ');
    return [
        "default-src 'self'",
        `script-src 'self' ${hashes(/<script>([\s\S]*?)<\/script>/g)}`.trim(),
        `style-src 'self' ${hashes(/<style>([\s\S]*?)<\/style>/g)}`.trim(),
        "style-src-attr 'unsafe-inline'",
        // TEMPORAL (prova mapa lliure): el navegador carrega mosaics directament d'OSM. Treure l'host en tornar als mosaics propis.
        "img-src 'self' data: https://tile.openstreetmap.org",
        "font-src 'self'",
        "connect-src 'self'",
        "object-src 'none'", "base-uri 'self'", "form-action 'self'", "frame-ancestors 'none'",
    ].join('; ');
}

const staticCache = new Map();
const staticInflight = new Map();
function loadStatic(file, ext) {
    const c = staticCache.get(file);
    if (c && Date.now() - c.at < 60000) return Promise.resolve(c);
    if (!staticInflight.has(file)) staticInflight.set(file, readStatic(file, ext).finally(() => staticInflight.delete(file)));
    return staticInflight.get(file);
}
async function readStatic(file, ext) {
    let body = await fsp.readFile(file);
    const isPage = file === path.join(__dirname, 'index.html') || file === path.join(__dirname, 'admin.html');
    if (file === path.join(__dirname, 'index.html')) {
        // Configuració (reis i rutes) incrustada: el mapa la té des del primer instant, sense una petició més
        const json = JSON.stringify({ ...appConfig.publicConfig(), ...townPublic() }).replace(/</g, '\\u003c');
        body = Buffer.from(townHead(body.toString('utf8')).replace('__APP_CONFIG__', () => json), 'utf8');
    }
    const entry = {
        at: Date.now(), body, ext,
        gz: TEXTUAL.has(ext) && body.length > 1024 ? zlib.gzipSync(body) : null,
        etag: 'W/"' + crypto.createHash('md5').update(body).digest('hex').slice(0, 16) + '"',
        csp: isPage ? buildCSP(body.toString('utf8')) : null,
    };
    staticCache.set(file, entry);
    return entry;
}

// ============================================================
// Receptor de pings (Traccar Client)
// ============================================================
function normalizeId(raw) {
    if (!raw || !/^[A-Za-z][\w-]{0,23}$/.test(raw)) return null;
    const id = raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase();
    return id === 'Melchor' ? 'Melcior' : id;
}

// Comparació de temps constant que tampoc revela la llargada del secret (es comparen resums de mida fixa)
const safeEqual = (a, b) => {
    const h = v => crypto.createHash('sha256').update(String(v)).digest();
    return crypto.timingSafeEqual(h(a), h(b)) && String(a).length === String(b).length;
};

const inBox = (lat, lon, [minLat, minLon, maxLat, maxLon]) => lat >= minLat && lat <= maxLat && lon >= minLon && lon <= maxLon;
const warnedAt = new Map();
const gpsFilter = gps.createFilter(); // salts falsos: vegeu gps.js
const warnPing = (id, why) => {
    if (Date.now() - (warnedAt.get(id) || 0) > 10000) { warnedAt.set(id, Date.now()); console.warn(`[PING] ${id}: ${why}`); }
};

// Decideix quins punts s'afegeixen: rebutja fixos absurds i passa la resta pel filtre de salts (pot retenir un punt
// fins al ping següent, o alliberar-ne diversos de cop quan es confirma un moviment real).
function filterPing(id, ts, lat, lon, accuracy) {
    if (!inBox(lat, lon, GEO_BBOX)) { warnPing(id, 'descartat: fora de zona'); return []; }
    const arr = kings.get(id), last = arr && arr.length ? arr[arr.length - 1] : null, p = [ts, lat, lon];
    if (last && ts < last[0]) {
        const why = gps.checkLate(arr, p, accuracy);
        if (why) { warnPing(id, 'descartat: ' + why); return []; }
        return [p];
    }
    const r = gpsFilter.check(id, p, accuracy, last);
    if (r.drop) warnPing(id, r.drop);
    return r.accept;
}

function handlePing(params, res) {
    const reply = (code, text) => { res.writeHead(code, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' }); res.end(text); };
    if (PING_TOKEN && !safeEqual(params.token || '', PING_TOKEN)) return reply(403, 'FORBIDDEN');

    const id = normalizeId(params.id || params.deviceid);
    const lat = Number(params.lat || params.latitude);
    const lon = Number(params.lon || params.longitude);
    if (!id || !Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
        console.warn(`[PING] invàlid id=${params.id} lat=${params.lat} lon=${params.lon}`);
        return reply(200, 'MISSING_FIELDS'); // 200 perquè l'app no entri en bucle de reintents
    }
    if (!kings.has(id) && kings.size >= MAX_KINGS) return reply(200, 'TOO_MANY_DEVICES');
    // Només els dispositius donats d'alta a /admin (evita que algú ompli el mapa de «reis» inventats).
    // ALLOW_UNKNOWN_DEVICES=1 ho desactiva (p. ex. per provar un mòbil nou abans de crear-lo).
    if (process.env.ALLOW_UNKNOWN_DEVICES !== '1' && !appConfig.get().kings.some(k => k.id === id)) {
        warnPing(id, "dispositiu desconegut (dona'l d'alta a /admin)");
        return reply(200, 'UNKNOWN_DEVICE');
    }

    // Si el dispositiu envia l'hora real (pings en buffer sense cobertura) i és plausible, s'usa
    let ts = Date.now();
    let t = Number(params.timestamp);
    if (Number.isFinite(t) && t > 0) {
        if (t < 1e12) t *= 1000; // segons -> ms
        if (t <= ts + 60000 && t >= ts - HISTORY_MS) ts = t;
    }
    // Sempre 200: l'app no ha de reintentar un punt que hem descartat a propòsit
    const accepted = filterPing(id, ts, lat, lon, Number(params.accuracy));
    for (const [t2, la, lo] of accepted) addPoint(id, t2, la, lo);
    inc(hourBucket(Date.now()).pings ||= {}, id, 20); lastPing.set(id, Date.now()); statsDirty = true;
    if (process.env.DEBUG) console.log(`[PING] ${id} ${lat},${lon}`);
    reply(200, 'OK');
}

// ============================================================
// Analítiques pròpies i anònimes (sense tercers, sense desar IP ni user-agent)
// ============================================================
const STATS_FILE = path.join(DATA_DIR, 'stats.json');
const STATS_KEY = process.env.STATS_KEY || ''; // sense clau, /stats està desactivat
let stats = { hours: {}, days: {}, minutes: {} };
try { stats = JSON.parse(fs.readFileSync(STATS_FILE, 'utf8')); stats.hours ||= {}; stats.days ||= {}; stats.minutes ||= {}; }
catch (e) {
    if (e.code !== 'ENOENT') { // fitxer il·legible: es guarda una còpia perquè no es perdi en silenci
        try { fs.copyFileSync(STATS_FILE, STATS_FILE + '.corrupt'); } catch (e2) { /* res */ }
        console.warn('[STATS] stats.json il·legible, comencem de zero (còpia a stats.json.corrupt)');
    }
    stats = { hours: {}, days: {}, minutes: {} };
}
async function saveStats() { // escriptura atòmica: mai queda un fitxer a mitges si es talla el procés
    const tmp = STATS_FILE + '.tmp';
    await fsp.writeFile(tmp, JSON.stringify(stats));
    await fsp.rename(tmp, STATS_FILE);
}
const live = new Map();          // sessió (en memòria, només d'aquesta càrrega de pàgina) -> últim senyal
let seenHour = new Set(), seenHourKey = '';
let seenDay = new Set(), seenDayKey = '';
let statsDirty = false;
const hourKey = t => new Date(t).toISOString().slice(0, 13);
const minKey = t => new Date(t).toISOString().slice(0, 16);
// Per minut: [visites, pic de persones connectades]. Es conserven 30 dies.
const minBucket = now => stats.minutes[minKey(now)] ||= [0, 0];
const inc = (obj, key, max = 30) => { if (Object.keys(obj).length < max || obj[key]) obj[key] = (obj[key] || 0) + 1; };
const recent = [];            // últimes visites (només memòria): hora, dispositiu, idioma, país, origen. Sense IP ni identificadors
const lastPing = new Map();   // rei -> hora de l'últim ping rebut (memòria)

function hourBucket(now) {
    const k = hourKey(now);
    if (k !== seenHourKey) { seenHourKey = k; seenHour = new Set(); }
    return stats.hours[k] ||= { views: 0, active: 0, peak: 0, mobile: 0, desktop: 0, consentYes: 0, consentNo: 0, opens: {}, beats: 0, errors: 0, homes: 0, favs: 0 };
}
const dayBucket = dk => stats.days[dk] ||= { visitors: 0, anon: 0, views: 0, homes: {}, src: {} };

// Visitants únics SENSE cookie: hash(sal del dia + IP + navegador). La sal és aleatòria, només és a memòria i canvia cada dia (UTC);
// ni la IP ni el hash es desen mai: només es compta quantes empremtes diferents hi ha hagut avui. Amb la sal esborrada,
// és impossible reconèixer ningú d'un dia a l'altre. Si el servidor es reinicia, la sal canvia i aquell dia pot comptar algú dues vegades.
let anonSalt = crypto.randomBytes(16), anonDay = '', anonSeen = new Set();
function countAnonVisitor(req, now) {
    const dk = new Date(now).toISOString().slice(0, 10);
    if (dk !== anonDay) { anonDay = dk; anonSalt = crypto.randomBytes(16); anonSeen = new Set(); }
    if (anonSeen.size >= 200000) return;
    const h = crypto.createHash('sha256').update(anonSalt).update(clientIp(req)).update('|').update(String(req.headers['user-agent'] || '')).digest('base64url').slice(0, 16);
    if (!anonSeen.has(h)) { anonSeen.add(h); dayBucket(dk).anon++; statsDirty = true; }
}

function handleHit(req, res) {
    let body = '', size = 0;
    req.on('error', () => {});
    req.on('data', c => {
        size += c.length;
        if (size > 512) { req.destroy(); return; }
        body += c;
    });
    req.on('end', () => {
        res.writeHead(204);
        res.end();
        let e;
        try { e = JSON.parse(body); } catch (err) { return; }
        if (!e || !/^[\w-]{8,40}$/.test(e.s || '') || !['view', 'beat', 'open', 'home', 'fav', 'err'].includes(e.t)) return;
        const now = Date.now();
        countAnonVisitor(req, now);
        if (live.size < 100000) live.set(e.s, now);
        const mb = minBucket(now); mb[1] = Math.max(mb[1], live.size);
        const b = hourBucket(now);
        if (!seenHour.has(e.s)) { seenHour.add(e.s); b.active++; }
        b.peak = Math.max(b.peak, live.size);
        const dk0 = new Date(now).toISOString().slice(0, 10);
        if (e.t === 'beat') b.beats++;
        else if (e.t === 'err') b.errors++;
        else if (e.t === 'fav') b.favs++;
        else if (e.t === 'home') {
            b.homes++;
            // Quina ruta té més demanda (només el nom de la ruta, mai la ubicació)
            const rk = /^[\w-]{1,24}$/.test(e.r || '') ? e.r : 'cap';
            const hd = dayBucket(dk0).homes;
            if (Object.keys(hd).length < 20 || hd[rk]) hd[rk] = (hd[rk] || 0) + 1;
        }
        if (e.t === 'view') {
            b.views++;
            mb[0]++;
            const d0 = dayBucket(dk0); d0.views++;
            const al = String(req.headers['accept-language'] || '').split(',')[0].split('-')[0].toLowerCase();
            const lang = /^[a-z]{2,3}$/.test(al) ? al : '';
            const ccRaw = String(req.headers['cf-ipcountry'] || '').toUpperCase();
            const cc = /^[A-Z]{2}$/.test(ccRaw) && ccRaw !== 'XX' && ccRaw !== 'T1' ? ccRaw : '';
            const ref = /^[a-z0-9.-]{1,40}$/i.test(e.ref || '') ? e.ref.toLowerCase() : '';
            if (lang) inc(b.lang ||= {}, lang);
            if (cc) inc(b.cc ||= {}, cc);
            if (ref) inc(d0.ref ||= {}, ref);
            recent.push({ t: now, dev: /Mobi|Android|iPhone|iPad/i.test(req.headers['user-agent'] || '') ? 'm' : 'd', lang, cc, src: /^[a-z0-9_-]{1,16}$/i.test(e.src || '') ? e.src : '', ref });
            if (recent.length > 150) recent.shift();
            // Origen opcional (?src=cartell): per saber quin cartell/QR/xarxa porta visitants
            if (/^[a-z0-9_-]{1,16}$/i.test(e.src || '') && (Object.keys(d0.src).length < 20 || d0.src[e.src])) d0.src[e.src] = (d0.src[e.src] || 0) + 1;
            if (/Mobi|Android|iPhone|iPad/i.test(req.headers['user-agent'] || '')) b.mobile++; else b.desktop++;
            if (e.c === 1) b.consentYes++; else if (e.c === 0) b.consentNo++;
        } else if (e.t === 'open' && /^[A-Za-z]{1,24}$/.test(e.k || '') && (Object.keys(b.opens).length < 30 || b.opens[e.k])) {
            b.opens[e.k] = (b.opens[e.k] || 0) + 1;
        }
        // Visitants únics per dia: només amb consentiment (cookie ro_vid)
        if (/^[0-9a-f]{16,32}$/.test(e.v || '')) {
            const dk = new Date(now).toISOString().slice(0, 10);
            if (dk !== seenDayKey) { seenDayKey = dk; seenDay = new Set(); }
            if (!seenDay.has(e.v)) { seenDay.add(e.v); dayBucket(dk).visitors++; }
        }
        statsDirty = true;
    });
}

setInterval(() => {
    const now = Date.now();
    for (const [sid, t] of live) if (now - t > 75000) live.delete(sid);
    const b = hourBucket(now);
    if (live.size > b.peak) { b.peak = live.size; statsDirty = true; }
    const mb = minBucket(now); if (live.size > mb[1]) { mb[1] = live.size; statsDirty = true; }
    const minCut = minKey(now - 30 * 86400000); // minuts: 30 dies
    for (const k of Object.keys(stats.minutes)) if (k < minCut) delete stats.minutes[k];
    const cutoff = hourKey(now - 180 * 86400000); // hores: 180 dies
    for (const k of Object.keys(stats.hours)) if (k < cutoff) delete stats.hours[k];
    const dayCut = new Date(now - 730 * 86400000).toISOString().slice(0, 10);
    for (const k of Object.keys(stats.days)) if (k < dayCut) delete stats.days[k];
    if (statsDirty) {
        statsDirty = false;
        saveStats().catch(e => { statsDirty = true; console.error('[STATS]', e.message); });
    }
}, 30000);

const esc = v => String(v).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const statsPage = require('./statspage');
function handleStats(req, res, query, pathname) {
    if (!STATS_KEY || !safeEqual(req.headers['x-stats-key'] || query.key || '', STATS_KEY)) { res.writeHead(404); return res.end('Not Found'); }
    const r = statsPage.render({ pathname, query, stats, live, recent, lastPing, now: Date.now() });
    res.writeHead(r.status, r.headers);
    res.end(r.body);
}

// ============================================================
// Seguretat: cabeceres, límit de ritme per IP
// ============================================================
const SEC_HEADERS = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin', // OSM demana el Referer als mosaics
    'Permissions-Policy': 'geolocation=(self), camera=(), microphone=(), payment=()',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'X-Permitted-Cross-Domain-Policies': 'none',
};

const buckets = new Map();
function limited(key, max, windowMs = 60000) {
    const now = Date.now();
    let b = buckets.get(key);
    if (!b || now > b.reset) { b = { n: 0, reset: now + windowMs }; buckets.set(key, b); }
    return ++b.n > max;
}
setInterval(() => {
    const now = Date.now();
    for (const [k, b] of buckets) if (now > b.reset) buckets.delete(k);
    if (buckets.size > 100000) buckets.clear();
}, 60000);
// Darrere d'un proxy la IP real arriba a X-Forwarded-For; sense proxy, a l'adreça del socket
// X-Forwarded-For només es creu si la connexió arriba d'un proxy local/privat, i es pren l'entrada que ha
// afegit el nostre proxy (no la primera, que la controla el client). Amb CDN + proxy: TRUST_PROXY_HOPS=2.
const TRUST_HOPS = Math.max(1, Number(process.env.TRUST_PROXY_HOPS) || 1);
const PRIVATE_IP = /^(::ffff:)?(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)|^(::1|f[cd][0-9a-f]{2}:)/i;
function clientIp(req) {
    const sock = req.socket.remoteAddress || '?';
    const xff = req.headers['x-forwarded-for'];
    if (!xff || !PRIVATE_IP.test(sock)) return sock;
    const parts = String(xff).split(',').map(x => x.trim()).filter(Boolean);
    return parts[Math.max(0, parts.length - TRUST_HOPS)] || sock;
}

// ============================================================
// Geocodificació inversa (nom del carrer) amb memòria cau i cua d'1 petició/s cap a Nominatim
// ============================================================
const GEO_URL = process.env.GEOCODER_URL || 'https://nominatim.openstreetmap.org/reverse';
// Els processos dels pobles van més a poc a poc: entre tots no s'ha de passar d'1 petició/s a Nominatim
const GEO_INTERVAL_MS = TOWN ? 5000 : 1100;
const GEO_UA = `ReisOrient/1.0 (+https://github.com/oriol-ferret/ReisOrient${process.env.NOMINATIM_EMAIL ? '; ' + process.env.NOMINATIM_EMAIL : ''})`;
const GEO_BBOX = (process.env.GEO_BBOX || '40.4,0.1,42.9,3.4').split(',').map(Number); // minLat,minLon,maxLat,maxLon
// Zona permesa: l'entorn de les rutes (+~600 m). Així l'endpoint no serveix de proxy obert a tot el món.
let GEO_ZONE = GEO_BBOX; // s'actualitza amb les rutes de la configuració (applyZone)

const geoCache = new Map();
const geoInflight = new Map();
let geoChain = Promise.resolve(), geoQueued = 0, geoLastAt = 0;

function geocode(lat, lon) {
    const key = `${lat.toFixed(4)},${lon.toFixed(4)}`;
    const c = geoCache.get(key);
    if (c && Date.now() - c.at < 86400000) return Promise.resolve(c.street);
    if (geoInflight.has(key)) return geoInflight.get(key);
    if (geoQueued >= 15) return Promise.resolve(undefined); // saturat: el client ho reintenta
    geoQueued++;
    const p = geoChain = geoChain.then(async () => {
        const wait = geoLastAt + GEO_INTERVAL_MS - Date.now();
        if (wait > 0) await new Promise(r => setTimeout(r, wait));
        geoLastAt = Date.now();
        try {
            const r = await fetch(`${GEO_URL}?format=jsonv2&lat=${lat.toFixed(5)}&lon=${lon.toFixed(5)}&zoom=18&addressdetails=1`,
                { headers: { 'User-Agent': GEO_UA, 'Accept-Language': 'ca' }, signal: AbortSignal.timeout(5000) });
            if (!r.ok) throw new Error('HTTP ' + r.status);
            const d = await r.json(), a = d.address || {};
            const road = a.road || a.pedestrian || a.footway || a.path || '';
            const place = a.suburb || a.village || a.town || a.city || '';
            const street = road ? road + (place ? `, ${place}` : '') : (d.display_name ? d.display_name.split(',')[0] : null);
            geoCache.set(key, { street, at: Date.now() });
            if (geoCache.size > 5000) geoCache.delete(geoCache.keys().next().value);
            return street;
        } catch (e) {
            return undefined;
        } finally {
            geoQueued--;
            geoInflight.delete(key);
        }
    });
    geoInflight.set(key, p);
    return p;
}

async function handleGeocode(req, res, query) {
    const lat = Number(query.lat), lon = Number(query.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || !inBox(lat, lon, GEO_ZONE)) {
        res.writeHead(400); return res.end();
    }
    const ip = clientIp(req), cached = geoCache.get(`${lat.toFixed(4)},${lon.toFixed(4)}`);
    if (limited('geo:' + ip, 3000)) { res.writeHead(429); return res.end(); }
    // Només les consultes que no són a la memòria cau arriben a Nominatim: aquestes tenen un límit baix per IP
    if (!(cached && Date.now() - cached.at < 86400000) && limited('geomiss:' + ip, 30)) { res.writeHead(429); return res.end(); }
    // Si Nominatim va lent, no es deixa el client esperant: es respon sense carrer (no-store) i la cerca continua
    // en segon pla per omplir la memòria cau; el client ho reintenta al cap de 12 s.
    const street = await Promise.race([geocode(lat, lon), new Promise(r => setTimeout(r, 2500, undefined))]);
    res.writeHead(200, {
        'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*',
        'Cache-Control': street === undefined ? 'no-store' : 'public, max-age=3600, s-maxage=3600',
    });
    res.end(JSON.stringify({ street: street === undefined ? null : street }));
}

// ============================================================
// Mosaics del mapa: proxy amb memòria cau (només el servidor parla amb OpenStreetMap)
// ============================================================
// Els visitants demanen /tiles/z/x/y.png. Cada mosaic es baixa UNA vegada d'OSM i es guarda a memòria i a disc;
// la resta de visitants el reben de la cau. Així OSM veu centenars de peticions, no milers, i no coneix cap visitant.
// Política d'OSM: User-Agent propi, cau d'almenys 7 dies i volum baix. Cal mantenir l'atribució "© OpenStreetMap".
const TILE_UPSTREAM = process.env.TILE_UPSTREAM || 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const TILE_DIR = path.join(DATA_DIR, 'tiles');
const TILE_TTL = 7 * 86400 * 1000;
const TILE_MIN_Z = 13, TILE_MAX_Z = 18;
const TILE_UA = `ReisOrient/1.0 (+https://github.com/oriol-ferret/ReisOrient${process.env.NOMINATIM_EMAIL ? '; ' + process.env.NOMINATIM_EMAIL : ''})`;
// Zona de mosaics: les rutes + 0,032° N/S i 0,047° E/O (~3,5 km). Ha de contenir l'àrea que el client deixa veure
// (MAP_PAD a index.html: 0,03 / 0,045). Fora, 404: l'endpoint no és un proxy obert de tot el món.
let TILE_ZONE = [GEO_ZONE[0] - 0.026, GEO_ZONE[1] - 0.039, GEO_ZONE[2] + 0.026, GEO_ZONE[3] + 0.039];

// ============================================================
// Configuració editable (reis i rutes) — es gestiona des de /admin i es desa al volum de dades
// ============================================================
const configMod = require('./config');
const adminMod = require('./admin');
function applyZone(cfg) {
    const b = configMod.bboxOf(cfg);
    GEO_ZONE = b ? [b[0] - 0.006, b[1] - 0.008, b[2] + 0.006, b[3] + 0.008] : GEO_BBOX;
    TILE_ZONE = [GEO_ZONE[0] - 0.026, GEO_ZONE[1] - 0.039, GEO_ZONE[2] + 0.026, GEO_ZONE[3] + 0.039];
}
const appConfig = configMod.create({
    dataDir: DATA_DIR, rootDir: __dirname, defaults: TOWN,
    onChange: cfg => {
        applyZone(cfg);
        version++; for (const k in snapCache) delete snapCache[k]; // els clients veuen el canvi (cfgv) al següent sondeig
        staticCache.clear();                                           // l'HTML porta la configuració incrustada
    },
});

// ---------- Pobles (TOWN): simulació o directe en un sol enllaç ----------
// auto → directe només dins de l'interval de l'esdeveniment; es pot forçar des de /admin (sim | live).
const fmtTown = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' });
function townMode() {
    const m = appConfig.get().mode;
    if (m === 'sim' || m === 'live') return m;
    const p = Object.fromEntries(fmtTown.formatToParts(new Date()).map(x => [x.type, x.value]));
    const t = `${p.month}-${p.day}T${p.hour}`;
    return t >= TOWN.event.from && t < TOWN.event.to ? 'live' : 'sim';
}
function townState() { return TOWN ? { mode: townMode() } : {}; }
function townPublic() {
    if (!TOWN) return {};
    const { id, name, parade, destination, center, zoom, speedMps, event } = TOWN;
    return { mode: townMode(), town: { id, name, parade, destination, center, zoom, speedMps, eventLabel: event.label } };
}
// Títol i descripció propis (també per a la previsualització de l'enllaç a WhatsApp i xarxes)
function townHead(html) {
    if (!TOWN) return html;
    const meta = (k, v) => `\n    <meta ${k.startsWith('og:') ? 'property' : 'name'}="${k}" content="${esc(String(v))}">`;
    const { image: img, url } = TOWN;
    const card = meta('og:type', 'website') + meta('og:locale', 'ca_ES') + meta('og:url', url)
        + meta('og:title', TOWN.title) + meta('og:description', TOWN.description)
        + meta('og:image', url + img.file) + meta('og:image:type', 'image/jpeg')
        + meta('og:image:width', img.width) + meta('og:image:height', img.height) + meta('og:image:alt', img.alt)
        + meta('twitter:card', 'summary_large_image');
    return html
        .replace(/<title>[^<]*<\/title>/, () => `<title>${esc(TOWN.title)}</title>${card}`)
        .replace(/(<meta name="description"\s+content=")[^"]*"/, (_, a) => `${a}${esc(TOWN.description)}"`)
        .replace('<div class="header__subtitle">Seguiment en temps real</div>', () => `<div class="header__subtitle">${esc(TOWN.name)}</div>`);
}
if (TOWN) {
    let lastMode = townMode();
    setInterval(() => { // en canviar de mode, les pàgines obertes ho veuen al següent sondeig i es recarreguen
        const m = townMode();
        if (m === lastMode) return;
        lastMode = m; version++; for (const k in snapCache) delete snapCache[k]; staticCache.clear();
        console.log(`[MODE] ${TOWN.name}: ${m === 'live' ? 'directe' : 'simulació'}`);
    }, 5000).unref();
}

const ADMIN_KEY = process.env.ADMIN_KEY || STATS_KEY; // si no hi ha ADMIN_KEY, es reutilitza STATS_KEY
const adminApi = adminMod.create({ cookieName: TOWN ? 'ro_admin_' + TOWN.id : 'ro_admin', town: TOWN, config: appConfig, adminKey: ADMIN_KEY, limited, clientIp, safeEqual, trails: { list: trailsInfo, clear: clearTrails } });
const lon2x = (lon, z) => Math.floor((lon + 180) / 360 * 2 ** z);
const lat2y = (lat, z) => { const r = lat * Math.PI / 180; return Math.floor((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * 2 ** z); };
// PROVA TEMPORAL: TILE_UNLIMITED=1 desactiva el límit de zona i zoom (qualsevol lloc del món). Treure la variable per tornar-hi.
const TILE_UNLIMITED = process.env.TILE_UNLIMITED === '1';
function tileAllowed(z, x, y) {
    if (TILE_UNLIMITED) return z >= 0 && z <= 19 && x >= 0 && y >= 0 && x < 2 ** z && y < 2 ** z;
    return z >= TILE_MIN_Z && z <= TILE_MAX_Z
        && x >= lon2x(TILE_ZONE[1], z) && x <= lon2x(TILE_ZONE[3], z)
        && y >= lat2y(TILE_ZONE[2], z) && y <= lat2y(TILE_ZONE[0], z);
}

const tileMem = new Map();      // clau -> { buf, at }   (LRU senzill: els més recents al final)
const tileInflight = new Map(); // clau -> Promise<Buffer|null>
let tileActive = 0;
const tileWaiters = [];
const tileSlot = async () => { if (tileActive >= 2) await new Promise(r => tileWaiters.push(r)); tileActive++; };
const tileRelease = () => { tileActive--; const w = tileWaiters.shift(); if (w) w(); };

function memPut(key, buf) {
    tileMem.delete(key);
    tileMem.set(key, { buf, at: Date.now() });
    if (tileMem.size > 600) tileMem.delete(tileMem.keys().next().value);
}

// Retorna { buf, hit } o null. hit=false vol dir que s'ha hagut de baixar d'OSM.
async function getTile(z, x, y, ip) {
    const key = `${z}/${x}/${y}`;
    const m = tileMem.get(key);
    if (m && Date.now() - m.at < TILE_TTL) { tileMem.delete(key); tileMem.set(key, m); return { buf: m.buf, hit: true }; }

    const file = path.join(TILE_DIR, String(z), String(x), `${y}.png`);
    let stale = null;
    try {
        const st = await fsp.stat(file);
        const buf = await fsp.readFile(file);
        if (Date.now() - st.mtimeMs < TILE_TTL) { memPut(key, buf); return { buf, hit: true }; }
        stale = buf; // caducat: s'intenta renovar, però serveix si OSM falla
    } catch (e) { /* no és a disc */ }

    // Les baixades noves ja estan acotades (zona finita, 2 concurrents). Aquest límit només frena abusos evidents;
    // ha de ser alt perquè una pantalla gran amb la cau freda en necessita desenes per nivell de zoom.
    if (limited('tile:' + ip, 1200)) return { buf: stale, hit: false, limited: !stale };
    if (tileInflight.has(key)) return { buf: await tileInflight.get(key), hit: false };
    const p = (async () => {
        await tileSlot();
        try {
            const r = await fetch(TILE_UPSTREAM.replace('{z}', z).replace('{x}', x).replace('{y}', y),
                { headers: { 'User-Agent': TILE_UA }, signal: AbortSignal.timeout(8000) });
            const type = r.headers.get('content-type') || '';
            if (!r.ok || !type.startsWith('image/')) throw new Error('HTTP ' + r.status);
            const buf = Buffer.from(await r.arrayBuffer());
            if (buf.length < 50 || buf.length > 500000) throw new Error('mida estranya');
            memPut(key, buf);
            fsp.mkdir(path.dirname(file), { recursive: true })
                .then(() => fsp.writeFile(file + '.tmp', buf)).then(() => fsp.rename(file + '.tmp', file)).catch(() => {});
            return buf;
        } catch (e) {
            if (!stale) console.warn(`[TILE] ${key}: ${e.message}`);
            return stale; // si hi ha còpia vella, millor que res
        } finally {
            tileRelease();
            tileInflight.delete(key);
        }
    })();
    tileInflight.set(key, p);
    return { buf: await p, hit: false };
}

async function handleTile(req, res, z, x, y) {
    if (!tileAllowed(z, x, y)) { res.writeHead(404); return res.end(); }
    const t = await getTile(z, x, y, clientIp(req));
    if (!t || !t.buf) {
        res.writeHead(t && t.limited ? 429 : 502, { 'Cache-Control': 'no-store' });
        return res.end();
    }
    res.writeHead(200, {
        'Content-Type': 'image/png', 'Content-Length': t.buf.length, 'X-Tile-Cache': t.hit ? 'hit' : 'miss',
        'Cache-Control': 'public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400',
        'Access-Control-Allow-Origin': '*',
    });
    res.end(t.buf);
}

// ============================================================
// Servidor HTTP
// ============================================================
async function handle(req, res) {
    const u = new URL(req.url, 'http://localhost');
    let pathname = u.pathname;
    const townHit = gateway && gateway.find(pathname);
    if (townHit) return gateway.proxy(townHit, req, res);
    const query = Object.fromEntries(u.searchParams);
    for (const k in SEC_HEADERS) res.setHeader(k, SEC_HEADERS[k]);
    // HSTS només si la petició va per HTTPS (via el proxy); mai a localhost/HTTP
    if (String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https') res.setHeader('Strict-Transport-Security', 'max-age=15552000');

    // /tracker (sense barra) -> /tracker/ només per a navegadors, no per als pings de Traccar
    // (es conserva la cerca perquè ?src=cartell no es perdi)
    if (pathname === BASE && req.method !== 'POST' && !query.id) {
        res.writeHead(301, { Location: BASE + '/' + u.search });
        return res.end();
    }
    if (pathname.startsWith(BASE + '/')) pathname = pathname.substring(BASE.length);
    // Als pobles hi ha un sol enllaç: la simulació surt a la pàgina principal quan toca
    if (TOWN && (pathname === '/demo' || pathname === '/demo/')) { res.writeHead(302, { Location: BASE + '/' }); return res.end(); }
    if (pathname === '/') pathname = '/index.html';
    // /demo és la mateixa interfície en mode simulació (el client la detecta pel camí). Sense barra final,
    // perquè les URL relatives (api/…, rutes) funcionin igual.
    if (pathname === '/demo/') { res.writeHead(301, { Location: '../demo' }); return res.end(); }
    if (pathname === '/demo') pathname = '/index.html';
    if (pathname === '/admin') pathname = '/admin.html';

    if (pathname === '/health' || req.method === 'HEAD') {
        res.writeHead(200);
        return res.end('OK');
    }

    // Analítiques
    if (pathname === '/api/hit' && req.method === 'POST') {
        if (limited('hit:' + clientIp(req), 1500)) { res.writeHead(204); return res.end(); }
        return handleHit(req, res);
    }
    if (pathname === '/stats' || pathname === '/stats.json' || pathname === '/stats.csv') return handleStats(req, res, query, pathname);

    // Administració de rutes i reis (només amb clau) i traçats públics de les rutes actives
    if (pathname.startsWith('/api/admin/')) { if (await adminApi.handle(req, res, pathname)) return; }
    const rm = /^\/api\/route\/([a-z0-9-]{1,24})\.geojson$/.exec(pathname);
    if (rm && req.method === 'GET') {
        const buf = appConfig.readRoute(rm[1]);
        if (!buf) { res.writeHead(404); return res.end(); }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': buf.length, 'Cache-Control': 'public, max-age=3600', 'Access-Control-Allow-Origin': '*' });
        return res.end(buf);
    }

    // Pings
    if ((req.method === 'POST' || (req.method === 'GET' && query.id)) && limited('ping:' + clientIp(req), 300)) {
        res.writeHead(429); return res.end();
    }
    if (req.method === 'POST' || (req.method === 'GET' && query.id)) {
        let body = '', size = 0;
        req.on('error', () => {});
        req.on('data', c => {
            size += c.length;
            if (size > MAX_BODY) { res.writeHead(413); res.end(); req.destroy(); return; }
            body += c;
        });
        req.on('end', () => {
            if (res.writableEnded) return;
            try { handlePing({ ...query, ...querystring.parse(body) }, res); }
            catch (e) { console.error('[PING] error', e); res.writeHead(500); res.end(); }
        });
        return;
    }
    if (req.method !== 'GET') { res.writeHead(405); return res.end(); }

    if (pathname === '/api/geocode') return handleGeocode(req, res, query);

    // API de dades (cacheable per navegador i CDN)
    if (pathname === '/api/state') return sendBuf(req, res, snapshot('state'), 'application/json', 'public, max-age=10, s-maxage=10, stale-while-revalidate=30');
    if (pathname === '/api/latest') return sendBuf(req, res, snapshot('latest'), 'application/json', 'public, max-age=4, s-maxage=4, stale-while-revalidate=10');
    if (pathname === '/data.json') return sendBuf(req, res, snapshot('legacy'), 'application/json', 'public, max-age=10, s-maxage=10');

    // Mosaics del mapa (proxy amb cau)
    const tm = /^\/tiles\/(\d{1,2})\/(\d{1,7})\/(\d{1,7})\.png$/.exec(pathname);
    if (tm) return handleTile(req, res, Number(tm[1]), Number(tm[2]), Number(tm[3]));

    // Estàtics
    const target = resolveStatic(pathname);
    if (!target) { res.writeHead(404); return res.end('Not Found'); }
    let f;
    try { f = await loadStatic(target.file, target.ext); }
    catch (e) { res.writeHead(404); return res.end('Not Found'); }
    const cc = target.ext === '.html' ? 'no-cache' : 'public, max-age=300';
    sendBuf(req, res, f, MIMES[target.ext], cc);
}

const gateway = TOWN || process.env.DISABLE_TOWNS === '1' ? null : require('./gateway').create({ towns, dataDir: DATA_DIR, clientIp });

const server = http.createServer((req, res) => {
    handle(req, res).catch(e => {
        console.error('[HTTP] error', e);
        if (!res.headersSent) res.writeHead(500);
        res.end();
    });
});
server.keepAliveTimeout = 65000;   // per sobre del timeout típic d'un proxy invers
server.headersTimeout = 20000;
server.requestTimeout = 20000;
server.on('clientError', (err, socket) => socket.destroy());

process.on('uncaughtException', e => console.error('[FATAL]', e));
process.on('unhandledRejection', e => console.error('[FATAL]', e));
let stopping = false;
function shutdown() {
    if (stopping) return;
    stopping = true;
    const townsClosed = gateway ? gateway.close() : Promise.resolve(); // cada poble desa les seves dades
    flushSync();
    try { fs.writeFileSync(STATS_FILE + '.tmp', JSON.stringify(stats)); fs.renameSync(STATS_FILE + '.tmp', STATS_FILE); } catch (e) { /* res */ }
    server.close(() => townsClosed.then(() => process.exit(0)));
    setTimeout(() => process.exit(0), TOWN ? 2000 : 3000).unref(); // no esperar connexions keep-alive
}
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, shutdown);
if (TOWN && process.send) {
    process.on('message', m => { if (m && m.shutdown) shutdown(); });
    process.on('disconnect', shutdown); // el procés principal ha mort: no es queda orfe
}

if (!PING_TOKEN) console.warn('[SEGURETAT] PING_TOKEN no definit: qualsevol pot enviar posicions falses. Defineix PING_TOKEN i afegeix ?token=... a la URL de Traccar.');
if (!STATS_KEY) console.log('[INFO] STATS_KEY no definit: /stats desactivat.');
try { fs.accessSync(DATA_DIR, fs.constants.W_OK); } catch (e) { console.error(`[DB] ${DATA_DIR} no és escrivible: les posicions NO es desaran entre reinicis.`); }

server.listen(PORT, TOWN ? '127.0.0.1' : '0.0.0.0', () => {
    console.log(`Servidor ${TOWN ? `de ${TOWN.name} ` : ''}escoltant al port ${server.address().port}`);
    if (TOWN && process.send) process.send({ port: server.address().port });
});
