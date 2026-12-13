'use strict';
/**
 * Arrenca un procés fill per a cada poble de towns.js i li reenvia les peticions del seu camí.
 * Si un fill cau, es torna a engegar sol i la instància principal no se n'assabenta.
 */
const http = require('http');
const path = require('path');
const { fork } = require('child_process');

function create({ towns, dataDir, clientIp }) {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 512 });
    const list = Object.values(towns).map(t => ({ ...t, child: null, port: 0, fails: 0 }));
    let closing = false;

    function start(t) {
        const child = t.child = fork(path.join(__dirname, 'server.js'), [], {
            // TRUST_PROXY_HOPS=1: aquest procés ja li passa la IP real resolta, en una sola entrada de X-Forwarded-For
            env: { ...process.env, TOWN: t.id, DATA_PATH: path.join(path.resolve(dataDir), t.id), PORT: '0', TRUST_PROXY_HOPS: '1' },
        });
        const startedAt = Date.now();
        child.on('message', m => { if (m && m.port) { t.port = m.port; console.log(`[POBLES] ${t.name} a punt a ${t.base}/`); } });
        child.on('error', e => console.error(`[POBLES] ${t.id}:`, e.message));
        child.on('exit', code => {
            t.port = 0; t.child = null;
            if (closing) return;
            t.fails = Date.now() - startedAt > 60000 ? 1 : t.fails + 1;
            const wait = Math.min(15000, 500 * 2 ** t.fails);
            console.error(`[POBLES] ${t.id} s'ha aturat (codi ${code}); es torna a engegar en ${wait} ms`);
            setTimeout(() => { if (!closing) start(t); }, wait);
        });
    }
    list.forEach(start);

    const find = pathname => list.find(t => pathname === t.base || pathname.startsWith(t.base + '/'));

    function proxy(t, req, res) {
        const fail = () => {
            if (res.headersSent) return res.destroy();
            res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': '3', 'Cache-Control': 'no-store' });
            res.end('Servei temporalment no disponible. Torna-ho a provar en uns segons.');
        };
        if (!t.port) return fail();
        const up = http.request({
            host: '127.0.0.1', port: t.port, agent, method: req.method, path: req.url,
            headers: { ...req.headers, 'x-forwarded-for': clientIp(req) },
        }, r => {
            const headers = { ...r.headers };
            delete headers.connection; delete headers['keep-alive'];
            res.writeHead(r.statusCode, headers);
            r.pipe(res);
            r.on('error', () => res.destroy());
        });
        up.setTimeout(20000, () => up.destroy());
        up.on('error', fail);
        res.on('close', () => { if (!res.writableEnded) up.destroy(); });
        req.pipe(up);
    }

    // Tancament ordenat: cada fill desa les seves dades abans d'acabar
    function close() {
        closing = true;
        return Promise.all(list.filter(t => t.child).map(t => new Promise(done => {
            t.child.once('exit', done);
            try { t.child.send({ shutdown: true }); } catch (e) { done(); }
        })));
    }

    return { find, proxy, close };
}

module.exports = { create };
