// The owner's page of the portable worker: requests to accept, friends, what is offered, the log,
// updates. It listens on 127.0.0.1 only. The page itself holds nothing; every call carries the secret
// that is in the address's fragment (never sent to the server by the browser, never written to the log).
import crypto from 'node:crypto';
import http from 'node:http';
import { bearer, HttpError, readJson, sameToken, sendJson } from '../common.js';

const HTML = `<!doctype html>
<html lang="ro"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>aihub worker</title><link rel="stylesheet" href="/app.css">
<header><h1>aihub worker</h1><p id="status">Se încarcă…</p>
<div class="bar"><button id="pause" hidden>Pauză</button><button id="update" hidden></button><button id="stop">Oprește</button></div></header>
<p id="error" role="alert" hidden></p>
<section id="urgent" hidden><h2>Oprire de urgență</h2><p id="urgentText"></p><button id="urgentLift">Ridică oprirea</button></section>
<section id="tailscale" hidden><h2>Tailscale</h2>
<p>Ca să vă găsiți, îți trebuie <a href="https://tailscale.com/download/windows" target="_blank" rel="noreferrer">Tailscale</a>: instalează-l și intră în cont, sau lipește mai jos invitația primită.</p></section>
<section id="invite" hidden><h2>Am o invitație</h2>
<form id="joinForm"><input id="key" type="password" autocomplete="off" placeholder="tskey-auth-…"><button>Intră în rețea</button></form></section>
<section><h2>Cereri</h2><table id="requests"></table></section>
<section><h2>Prieteni</h2><table id="friends"></table></section>
<section><h2>PC-urile la care trimit de lucru</h2>
<table id="mine"></table><button id="find">Caută PC-uri</button><table id="found"></table></section>
<section><h2>Sesiune de cluster</h2>
<p id="sessionText"></p>
<div class="bar"><button id="s1" hidden>Pornește 1 oră</button><button id="s3" hidden>Pornește 3 ore</button><button id="sEnd" hidden>Încheie acum</button></div>
<table id="invites"></table>
<small>În sesiune, lucrările pe care le trimiți merg la PC-urile care au intrat. La final nu se mai dau bucăți; cea în curs mai are cel mult 5 minute.</small>
<label><input type="checkbox" id="wake"> Lasă PC-urile acceptate să mă trezească din somn (numai din aceeași rețea de acasă)</label></section>
<section><h2>Lucrări</h2>
<form id="render"><input id="blend" placeholder="calea fișierului .blend de pe acest PC"><input id="frames" placeholder="cadre: 1-240"><input id="chunk" placeholder="câte pe bucată: 10"><select id="split"><option value="">cadre întregi</option><option value="samples">un cadru, pe eșantioane</option><option value="tiles">un cadru, pe fâșii</option></select><button>Trimite la randat</button></form>
<form id="rpr"><input id="rprFile" placeholder="scenă .rprs (RadeonProRender) de pe acest PC"><input id="rprSize" placeholder="mărime: 1280x720"><input id="rprSamples" placeholder="eșantioane: 256"><input id="rprParts" placeholder="părți: 8"><button>Randează pe cluster</button></form>
<small>Rezultatele ajung în folderul „rezultate” de lângă Porneste.cmd. Dacă închizi acest PC, celelalte continuă, dacă s-au adăugat și între ele.</small>
<table id="jobs"></table><figure id="live" hidden><img id="liveImg" alt="cadrul unit din părțile sosite"><figcaption id="liveText"></figcaption></figure></section>
<section><h2>Ce ofer</h2>
<label><input type="checkbox" id="gpu"> Placa video, pentru modele de limbaj (llama.cpp)</label>
<small>Cât e bifată, o poate folosi orice dispozitiv pe care regulile Tailscale îl lasă să ajungă la tine, nu doar cei acceptați. Prima dată se descarcă llama.cpp.</small>
<label><input type="checkbox" id="blender"> Randări Blender</label>
<input id="blenderPath" placeholder="calea către blender.exe (gol: cel găsit)"><small id="blenderNote"></small>
<label><input type="checkbox" id="rpr1"> RadeonProRender (alpha)</label>
<input id="rpr1Path" placeholder="folderul randorului (cu rprframe.exe)"><small id="rpr1Note"></small>
<label><input type="checkbox" id="comfy"> ComfyUI</label>
<input id="comfyPath" placeholder="folderul ComfyUI (cel cu input și output)"><small id="comfyNote"></small>
<label><input type="checkbox" id="auto"> Actualizează singur, fără să întrebe</label>
<label id="autostartRow" hidden><input type="checkbox" id="autostart"> Pornește odată cu Windows, cu fereastra minimizată</label>
<label><input type="checkbox" id="emergencies"> Permite oprirea de urgență de către PC-urile acceptate (poți s-o ridici oricând)</label></section>
<section><h2>Acest PC</h2><table id="usage"><tr><td>Se citește…</td></tr></table></section>
<section><h2>Jurnal</h2><pre id="log"></pre></section>
<script src="/app.js"></script></html>`;

const CSS = `:root{color-scheme:light dark;font:15px/1.45 "Segoe UI",system-ui,sans-serif}
body{max-width:760px;margin:0 auto;padding:16px}
h1{margin:0;font-size:1.3em}h2{font-size:1.05em;margin:22px 0 6px}
.bar{display:flex;gap:8px}button,input{font:inherit;padding:4px 10px}
input:not([type=checkbox]){width:100%;box-sizing:border-box}
form{display:flex;gap:8px;flex-wrap:wrap}select{font:inherit;padding:4px}figure{margin:10px 0}figure img{max-width:100%;display:block}form button{white-space:nowrap}#render input:not(#blend),#rpr input:not(#rprFile){width:11em}
label{display:block;margin-top:10px}small{display:block;opacity:.7;margin:2px 0 4px}
table{width:100%;border-collapse:collapse}td{padding:4px 8px 4px 0;border-bottom:1px solid #8884}td:last-child:not(:first-child){text-align:right}
pre{max-height:260px;overflow:auto;border:1px solid #8884;padding:8px;font-size:12px}
#error{color:#c33}`;

// runs in the browser: served as /app.js
function client() {
  const $ = (id) => document.getElementById(id);
  const token = location.hash.slice(1);
  let busy = false;
  let stopped = false;
  const show = (e) => {
    $('error').textContent = e || '';
    $('error').hidden = !e;
  };
  async function call(method, path, body) {
    const r = await fetch('/api' + path, { method, headers: { authorization: 'Bearer ' + token }, body: body && JSON.stringify(body) });
    const out = await r.json();
    if (!r.ok) throw new Error(out.error);
    return out;
  }
  const act = async (path, body) => {
    try {
      busy = true;
      show('');
      await call('POST', path, body);
    } catch (e) {
      show(e.message);
    }
    busy = false;
    draw();
  };
  function rows(id, list, cells, buttons, none) {
    const table = $(id);
    const key = JSON.stringify(list);
    if (table.dataset.key === key) return;
    table.dataset.key = key;
    table.textContent = '';
    if (!list.length) table.insertRow().insertCell().textContent = none;
    for (const item of list) {
      const tr = table.insertRow();
      for (const text of cells(item)) {
        const td = tr.insertCell();
        if (text instanceof Node) td.append(text);
        else td.textContent = text;
      }
      const last = tr.insertCell();
      for (const [label, run, when] of buttons) {
        if (when && !when(item)) continue;
        const b = document.createElement('button');
        b.textContent = label;
        b.onclick = () => run(item);
        last.append(b, ' ');
      }
    }
  }
  async function draw() {
    if (stopped) return;
    let s;
    try {
      s = await call('GET', '/state');
    } catch (e) {
      $('status').textContent = 'Worker-ul nu răspunde. Pornește-l din nou cu Porneste.cmd.';
      return;
    }
    const w = s.worker;
    $('status').textContent = s.trouble || (s.working ? s.working : w ? (w.paused ? 'În pauză' : 'Pornit') + ' · ' + w.id + ' · ' + w.listen + ':' + w.port + (w.busy ? ' · lucrează' : '') : 'Pornește…') + ' · versiunea ' + s.version;
    $('tailscale').hidden = !s.noTailscale;
    $('invite').hidden = !s.noTailscale;
    $('pause').hidden = !w;
    $('pause').textContent = w && w.paused ? 'Reia' : 'Pauză';
    $('pause').onclick = () => act(w && w.paused ? '/resume' : '/pause');
    $('update').hidden = !s.update;
    $('update').textContent = 'Actualizează la ' + s.update;
    document.title = (s.requests.length ? '(' + s.requests.length + ') ' : '') + 'aihub worker';
    rows('requests', s.requests, (r) => [r.code, r.name, r.login, r.ip], [
      ['Accept', (r) => confirm('Codul ' + r.code + ' e același cu cel pe care îl vede ' + r.name + '?\n\nAcceptă numai dacă da. Va putea folosi ce ai bifat la „Ce ofer”.') && act('/accept', { id: r.id })],
      ['Refuz', (r) => act('/refuse', { id: r.id })],
    ], 'Nimeni nu cere nimic.');
    rows('friends', s.peers, (p) => [p.name, p.login, 'din ' + p.paired.slice(0, 10)], [
      ['Revocă', (p) => confirm('Scoți ' + p.name + '? Nu mai poate folosi PC-ul tău.') && act('/revoke', { id: p.id })],
    ], 'Niciun prieten încă.');
    const o = s.offers;
    for (const id of ['gpu', 'blender', 'rpr1', 'comfy', 'auto']) $(id).disabled = busy || !!s.working || (id !== 'auto' && !o);
    $('auto').checked = s.auto;
    $('autostartRow').hidden = s.autostart === null;
    if (!busy) $('autostart').checked = !!s.autostart;
    if (o && !busy) {
      $('gpu').checked = o.gpu;
      $('blender').checked = !!o.blender;
      $('comfy').checked = !!o.comfy;
      $('rpr1').checked = !!o.rpr;
      $('rpr1Note').textContent = o.rpr || 'Randează o dată o imagine mică ca să verifice placa.';
      $('blenderNote').textContent = o.blender || (o.blenderFound ? 'Găsit: ' + o.blenderFound : 'Blender nu a fost găsit: scrie calea.');
      $('comfyNote').textContent = o.comfy || 'Trebuie să fie pornit, pe 127.0.0.1:8188.';
    }
    const text = s.log.map((l) => new Date(l.ts).toLocaleString('sv-SE') + '  ' + l.type + '  ' + (l.login ? l.login + ': ' : '') + l.text).reverse().join('\n');
    if ($('log').textContent !== text) $('log').textContent = text;
  }
  const gb = (mb) => (mb === null || mb === undefined ? '–' : (mb / 1024).toFixed(1) + ' GB');
  const speed = (kbs) => (kbs === null || kbs === undefined ? '–' : (kbs / 1024).toFixed(1) + ' MB/s');
  // reading the PC starts a program: only while the page is looked at
  async function use() {
    if (stopped || document.visibilityState !== 'visible') return;
    const u = await call('GET', '/usage').then((r) => r.usage, () => null);
    if (!u || !u.cpu) return;
    const lines = [
      ['Procesor', (u.cpu.busyPct === null ? '–' : u.cpu.busyPct + '%') + ' din ' + u.cpu.cores + ' fire'],
      ['Memorie', gb(u.ram.freeMb) + ' libere din ' + gb(u.ram.totalMb)],
      ['Disc', gb(u.disk.freeMb) + ' liberi din ' + gb(u.disk.totalMb) + ' · citește ' + speed(u.disk.readKBs) + ' · scrie ' + speed(u.disk.writeKBs)],
      ['Rețea', u.net ? 'primește ' + speed(u.net.downKBs) + ' · trimite ' + speed(u.net.upKBs) + ' (prin Tailscale ' + speed(u.net.tailDownKBs) + ' / ' + speed(u.net.tailUpKBs) + ')' : '–'],
      ...u.gpus.map((g) => ['Placa', g.name + ' · ' + (g.usedMb === null ? gb(g.totalMb) : gb(g.totalMb - g.usedMb) + ' libere din ' + gb(g.totalMb) + (g.utilPct === null ? '' : ' · ' + g.utilPct + '%'))]),
    ];
    const table = $('usage');
    table.textContent = '';
    for (const line of lines) {
      const tr = table.insertRow();
      for (const text of line) tr.insertCell().textContent = text;
    }
  }
  use();
  setInterval(use, 5000);
  const STATES = { running: 'lucrează', waiting: 'așteaptă', paused: 'pe pauză', done: 'gata', cancelled: 'anulată', 'session over': 'sesiune încheiată', 'ended with errors': 'gata, cu erori' };
  const note = (s) => (s || '').replace(/^waiting for (.*?), place (\d+) in line$/, 'așteaptă la $1 (al $2-lea la rând)').replace(/^waiting for /, 'așteaptă la ').replace(/ went away$/, ' nu mai răspunde');
  async function cluster() {
    if (stopped) return;
    const c = await call('GET', '/cluster').catch(() => null);
    if (!c) return;
    const e = c.emergency;
    $('urgent').hidden = !e;
    if (e) $('urgentText').textContent = e.name + ': ' + e.reason + ' (până la ' + new Date(e.until).toLocaleTimeString('ro-RO') + ')';
    $('emergencies').checked = c.emergencies;
    const s = c.session;
    const hhmm = (t) => new Date(t).toLocaleTimeString('ro-RO', { hour: '2-digit', minute: '2-digit' });
    $('s1').hidden = $('s3').hidden = !!s.mine;
    $('sEnd').hidden = !s.mine;
    $('sessionText').textContent = s.mine ? 'Sesiunea ta ține până la ' + hhmm(s.mine.until) + '. Au intrat: ' + (s.mine.joined.map((j) => j.name + ' (' + j.give.join(', ') + ')').join(', ') || 'nimeni încă') + '.' : '';
    $('wake').checked = s.allowWake;
    const gives = (i) => {
      if (i.state === 'joined') return 'dai: ' + i.give.join(', ');
      if (!s.offered.length) return 'bifează întâi ceva la „Ce ofer”';
      const box = document.createElement('div');
      for (const what of s.offered) {
        const label = document.createElement('label');
        const tick = document.createElement('input');
        tick.type = 'checkbox';
        tick.value = what;
        tick.checked = true;
        label.append(tick, ' ' + what);
        box.append(label);
      }
      i.box = box;
      return box;
    };
    rows('invites', s.invites, (i) => [i.name + (i.state === 'joined' ? ': ești în sesiune' : i.state === 'left' ? ': ai ieșit' : ' te invită'), 'până la ' + hhmm(i.until), gives(i)], [
      ['Intru', (i) => act('/session/join', { id: i.id, give: [...i.box.querySelectorAll('input:checked')].map((x) => x.value) }), (i) => i.state !== 'joined' && s.offered.length],
      ['Nu', (i) => act('/session/refuse', { id: i.id }), (i) => i.state === 'asked'],
      ['Ies acum', (i) => act('/session/leave', { id: i.id }), (i) => i.state === 'joined'],
    ], 'Nicio invitație.');
    rows('mine', c.peers, (p) => [p.id, !p.up ? 'nu răspunde' : !p.uid ? 'versiune veche' : p.emergency ? 'urgență: ' + p.emergency.name : p.paused ? 'în pauză' : p.busy ? 'lucrează' + (p.line ? ', ' + p.line + ' la rând' : '') : 'liber', p.offers.join(', ')], [
      ['Urgență', (p) => {
        const reason = prompt('Oprește ce rulează pe ' + p.id + ' și trece tu în față, pentru o oră. Numai în caz de urgență. De ce?');
        if (reason && reason.trim()) act('/cluster/emergency', { uid: p.uid, reason });
      }],
      ['Ridică', (p) => act('/cluster/lift', { uid: p.uid })],
      ['Trezește', (p) => act('/wake', { id: p.id }), (p) => p.canWake],
      ['Scoate', (p) => confirm('Scoți ' + p.id + '?') && act('/cluster/remove', { id: p.id })],
    ], 'Niciun PC adăugat: apasă „Caută PC-uri”.');
    const asking = Object.entries(c.pairing).filter(([, p]) => p.state !== 'added').map(([ip, p]) => ({ ip, id: p.worker, text: p.state === 'waiting' ? 'cod ' + p.code + ': acceptă pe acel PC' : p.note }));
    const found = (c.found || []).filter((w) => !c.pairing[w.ip]).map((w) => ({ ip: w.ip, port: w.port, id: w.id, text: w.name, add: true }));
    rows('found', asking.concat(found), (w) => [w.id, w.ip, w.text], c.found ? [['Adaugă', (w) => act('/cluster/add', { ip: w.ip, port: w.port })]] : [], c.found ? 'Niciun alt PC cu aihub găsit.' : '');
    rows('jobs', c.jobs, (j) => [j.title + (j.mine ? '' : ' (de la ' + j.from + ')'), STATES[j.state] || j.state, j.done + ' din ' + j.total + (j.failed ? ', ' + j.failed + ' eșuate' : ''), j.on.length ? 'pe ' + j.on.join(', ') : ['done', 'session over', 'ended with errors'].includes(j.state) ? j.made.map((m) => m.name + ': ' + m.pieces + ' în ' + m.seconds + ' s').join(', ') : note(j.note)], [
      ['Pauză', (j) => act('/cluster/job', { id: j.id, action: 'pause' })],
      ['Reia', (j) => act('/cluster/job', { id: j.id, action: 'resume' })],
      ['Anulează', (j) => confirm('Anulezi „' + j.title + '”?') && act('/cluster/job', { id: j.id, action: 'cancel' }), (j) => !['done', 'cancelled'].includes(j.state)],
      ['Video', (j) => act('/cluster/video', { id: j.id }), (j) => j.mine && !j.split && j.done > 1 && ['done', 'session over', 'ended with errors'].includes(j.state)],
    ], 'Nicio lucrare.');
    // the newest split frame of this PC, as far as it has come
    const j = c.jobs.find((x) => x.mine && x.split);
    const key = j ? j.id + ':' + j.split.joined : '';
    if (j && j.split.error) show(j.split.error);
    if (key === $('live').dataset.key) return;
    const png = j && j.split.joined ? (await call('POST', '/cluster/preview', { id: j.id }).catch(() => null))?.png : null;
    $('live').hidden = !png;
    if (!png) return;
    $('live').dataset.key = key;
    $('liveImg').src = 'data:image/png;base64,' + png;
    $('liveText').textContent = j.title + ': ' + j.split.joined + ' din ' + j.total + ' părți';
  }
  cluster();
  setInterval(cluster, 3000);
  $('find').onclick = () => act('/cluster/find', {});
  $('s1').onclick = () => act('/session/start', { minutes: 60 });
  $('s3').onclick = () => act('/session/start', { minutes: 180 });
  $('sEnd').onclick = () => confirm('Închei sesiunea?') && act('/session/end', {});
  $('wake').onchange = (e) => act('/wake/allow', { on: e.target.checked });
  $('urgentLift').onclick = () => act('/emergency/lift', {});
  $('emergencies').onchange = (e) => act('/emergency/allow', { on: e.target.checked });
  $('render').onsubmit = (e) => {
    e.preventDefault();
    act('/cluster/render', { file: $('blend').value, frames: $('frames').value, size: $('chunk').value, split: $('split').value, parts: $('chunk').value });
  };
  $('rpr').onsubmit = (e) => {
    e.preventDefault();
    act('/cluster/rpr', { file: $('rprFile').value, size: $('rprSize').value, samples: $('rprSamples').value, parts: $('rprParts').value });
  };
  for (const [what, id] of [['gpu', 'gpu'], ['blender', 'blender'], ['rpr', 'rpr1'], ['comfy', 'comfy']]) {
    $(id).onchange = (e) => act('/offer', { what, on: e.target.checked, path: ($(id + 'Path') || {}).value || undefined });
  }
  $('auto').onchange = (e) => act('/auto', { on: e.target.checked });
  $('autostart').onchange = (e) => act('/autostart', { on: e.target.checked });
  $('update').onclick = () => act('/update');
  $('stop').onclick = async () => {
    if (!confirm('Oprești worker-ul?')) return;
    await act('/stop');
    stopped = true;
    $('status').textContent = 'Oprit. Poți închide pagina.';
  };
  $('joinForm').onsubmit = (e) => {
    e.preventDefault();
    const key = $('key').value.trim();
    $('key').value = '';
    act('/join', { key });
  };
  draw();
  setInterval(draw, 2000);
}

const FILES = {
  '/': ['text/html', HTML],
  '/app.css': ['text/css', CSS],
  '/app.js': ['text/javascript', `(${client})();`],
};

/**
 * Serves the page. routes: {'GET /state': fn, 'POST /x': fn(body)}. Returns {url, port, token, close}.
 */
export async function startPage({ routes, port = 0 }) {
  const token = crypto.randomBytes(24).toString('hex');
  let host;
  const server = http.createServer(async (req, res) => {
    res.setHeader('content-security-policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src data:; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'");
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('cache-control', 'no-store');
    try {
      // another name pointing here (DNS rebinding), or another site asking, gets nothing
      if (req.headers.host !== host) throw new HttpError(403, 'wrong host');
      if (req.headers.origin && req.headers.origin !== `http://${host}`) throw new HttpError(403, 'wrong origin');
      const { pathname } = new URL(req.url, 'http://page');
      const file = req.method === 'GET' && FILES[pathname];
      if (file) {
        res.writeHead(200, { 'content-type': `${file[0]}; charset=utf-8` });
        return res.end(file[1]);
      }
      if (!sameToken(bearer(req), token)) throw new HttpError(401, 'token required');
      const route = routes[`${req.method} ${pathname.replace(/^\/api/, '')}`];
      if (!route || !pathname.startsWith('/api/')) throw new HttpError(404, 'no such route');
      const body = req.method === 'POST' ? await readJson(req, 4096) : {};
      sendJson(res, 200, (await route(body)) ?? {});
    } catch (e) {
      if (!res.headersSent) sendJson(res, e.status ?? 500, { error: e.message });
      else res.destroy();
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  host = `127.0.0.1:${server.address().port}`;
  return {
    port: server.address().port, token, url: `http://${host}/#${token}`,
    close: () => new Promise((r) => {
      server.close(r);
      server.closeAllConnections?.();
    }),
  };
}
