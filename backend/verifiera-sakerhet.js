'use strict';
// Verifierar rättningarna efter den externa säkerhetsgranskningen (2026-12-28).
//
// Startar en egen testinstans (port 3999) mot en egen databas, utan e-post,
// Microsoft 365 och CRM. Rör inte driftens databas eller process. Städar efter sig.
//
//   docker compose exec -T boka-tid-app node verifiera-sakerhet.js

const { spawn } = require('child_process');
const { Client } = require('pg');

const PORT = 3999;
const BAS = `http://127.0.0.1:${PORT}`;
const TESTDB = 'boka_sakerhetstest';
const drift = new URL(process.env.DATABASE_URL);
const testUrl = new URL(process.env.DATABASE_URL);
testUrl.pathname = `/${TESTDB}`;

let fel = 0;
const rad = (ok, text, extra) => {
  console.log(`${ok ? '  OK  ' : ' FEL  '} ${text}${extra !== undefined ? ' — ' + extra : ''}`);
  if (!ok) fel++;
};
const vanta = (ms) => new Promise((r) => setTimeout(r, ms));

async function admin(sql) {
  const c = new Client({ connectionString: drift.toString() });
  await c.connect();
  try { await c.query(sql); } finally { await c.end(); }
}

let server = null;
let avslutad = null;
function startaServer() {
  avslutad = null;
  server = spawn('node', ['server.js'], {
    env: {
      ...process.env,
      PORT: String(PORT),
      DATABASE_URL: testUrl.toString(),
      BASE_PATH: '',
      PUBLIC_URL: BAS,
      ADMIN_EMAIL: 'admin@example.test',
      ADMIN_NAME: 'Ada',
      ADMIN_SLUG: 'ada',
      ADMIN_PASSWORD: 'initialt-admin-losenord',
      ALLOWED_EMAIL_DOMAINS: 'example.test',
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: '2599', // ingen lyssnar: inget mejl lämnar testet
      SMTP_USER: '',
      SMTP_PASS: '',
      MS_TENANT_ID: '',
      MS_CLIENT_ID: '',
      MS_CLIENT_SECRET: '',
      VITLISTAN_URL: '',
      VITLISTAN_TOKEN: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', () => {});
  server.stderr.on('data', () => {});
  server.on('exit', (kod) => { avslutad = kod ?? 'signal'; });
}
async function vantaPaServer() {
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`${BAS}/healthz`)).ok) return true; } catch {}
    await vanta(250);
  }
  return false;
}

async function anrop(vag, { metod = 'GET', kropp, huvuden = {} } = {}) {
  const res = await fetch(`${BAS}${vag}`, {
    method: metod,
    headers: { 'content-type': 'application/json', 'x-requested-with': 'boka-tid', ...huvuden },
    body: kropp === undefined ? undefined : typeof kropp === 'string' ? kropp : JSON.stringify(kropp),
  });
  return { status: res.status, kaka: res.headers.get('set-cookie'), text: await res.text() };
}

(async () => {
  await admin(`DROP DATABASE IF EXISTS ${TESTDB}`);
  await admin(`CREATE DATABASE ${TESTDB}`);
  startaServer();
  if (!(await vantaPaServer())) throw new Error('testinstansen startade inte');

  console.log('\nFynd 1: ett felaktigt anrop får inte avsluta processen');
  const r1 = await anrop('/api/me', { huvuden: { cookie: 'x=%' } });
  rad(r1.status === 401, 'trasig kaka x=% ger 401', r1.status);
  const r2 = await anrop('/api/login', { metod: 'POST', kropp: '{"email":"a\\u0000@example.test","password":"x"}', huvuden: { 'x-forwarded-for': '203.0.113.1' } });
  rad(r2.status === 400, 'nolltecken i e-post ger 400', r2.status);
  const login = await anrop('/api/login', { metod: 'POST', kropp: { email: 'admin@example.test', password: 'initialt-admin-losenord' }, huvuden: { 'x-forwarded-for': '203.0.113.2' } });
  const kaka = (login.kaka || '').split(';')[0];
  rad(login.status === 200 && kaka.startsWith('boka_session='), 'inloggning som administratör i testinstansen');
  const r3 = await anrop('/api/admin/event-types/99999999999', { metod: 'DELETE', huvuden: { cookie: kaka } });
  rad(r3.status >= 400 && r3.status < 500, 'för stort id ger ett 4xx-svar', r3.status);
  await vanta(500);
  rad(avslutad === null, 'processen lever efter alla tre', avslutad === null ? 'lever' : `avslutad ${avslutad}`);
  rad((await anrop('/healthz')).status === 200, 'healthz svarar');

  console.log('\nFynd 3: X-Forwarded-For styr inte gränserna');
  // nginx lägger till den riktiga adressen sist; anroparen styr det som står före.
  const svar = [];
  for (let i = 0; i < 11; i++) {
    svar.push((await anrop('/api/login', { metod: 'POST', kropp: { email: 'n@example.test', password: 'x' }, huvuden: { 'x-forwarded-for': `pahittad-${i}, 198.51.100.7` } })).status);
  }
  rad(svar[10] === 429, '11:e försöket från samma riktiga adress nekas trots nya påhittade värden', svar.join(' '));
  const konto = [];
  for (let i = 0; i < 31; i++) {
    konto.push((await anrop('/api/login', { metod: 'POST', kropp: { email: 'victor@example.test', password: `gissning${i}` }, huvuden: { 'x-forwarded-for': `198.51.100.${100 + Math.floor(i / 5)}` } })).status);
  }
  rad(konto[30] === 429, 'gräns per konto: 31:a gissningen från nya adresser nekas', konto.slice(-3).join(' '));
  const c = new Client({ connectionString: testUrl.toString() });
  await c.connect();
  await c.query("INSERT INTO users (name, email, slug, role, active) VALUES ('Victor','victor@example.test','victor','host',true) ON CONFLICT DO NOTHING");
  for (let i = 0; i < 6; i++) {
    await anrop('/api/losenord/begar', { metod: 'POST', kropp: { email: 'victor@example.test' }, huvuden: { 'x-forwarded-for': `198.51.100.${200 + i}` } });
  }
  const { rows: aters } = await c.query("SELECT count(*)::int n FROM password_resets p JOIN users u ON u.id = p.user_id WHERE u.email = 'victor@example.test'");
  const { rows: begar } = await c.query("SELECT count(*)::int n FROM audit_log WHERE action = 'losenord_begart' AND actor = 'victor@example.test'");
  rad(begar[0].n === 3, 'högst tre återställningar per mottagare och timme', `${begar[0].n} begärda, ${aters[0].n} länk(ar) kvar`);

  console.log('\nFynd 2: en kalender som får tolken att fastna');
  process.env.DATABASE_URL = testUrl.toString(); // lib/db i den här processen → testdatabasen
  const { tolkaIcsIsolerat } = require('./lib/ics-tolk');
  const feb30 = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:x\r\nBEGIN:VEVENT\r\nUID:1\r\nDTSTAMP:20260101T000000Z\r\nDTSTART:20260201T100000Z\r\nDTEND:20260201T110000Z\r\nRRULE:FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n';
  const vanlig = feb30.replace('FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30', 'FREQ=DAILY;COUNT=3');
  const fonster = { fromIso: '2026-01-01T00:00:00Z', toIso: '2026-12-31T00:00:00Z' };
  let tick = 0;
  const t = setInterval(() => tick++, 100);
  const start = Date.now();
  let utfall;
  try { await tolkaIcsIsolerat(feb30, fonster); utfall = 'tolkades'; } catch (e) { utfall = e.message; }
  clearInterval(t);
  const sek = (Date.now() - start) / 1000;
  rad(/för lång tid/.test(utfall) && sek < 8, `30 februari avbryts efter ${sek.toFixed(1)} s`, utfall);
  rad(tick >= sek * 5, 'processen svarade under tiden (händelseloopen gick)', `${tick} tick`);
  rad((await tolkaIcsIsolerat(vanlig, fonster)).length === 3, 'en vanlig serie tolkas som förut (3 tider)');

  // En lokal kalenderserver. hamtaIcs får egna beroenden (uppslag → 127.0.0.1, inga
  // spärrade adresser) så att den kan nå servern; driften anropar alltid utan dem.
  const http = require('http');
  const zlib = require('zlib');
  const { hamtaIcs, privatAdress } = require('./lib/ics-feed');
  let skickat = 0;
  const kalServer = http.createServer((req, res) => {
    if (req.url === '/big.ics') {
      // 450 MB 'A', packat till ungefär 0,45 MB – som i rapporten
      res.writeHead(200, { 'content-type': 'text/calendar', 'content-encoding': 'gzip' });
      const gz = zlib.createGzip({ level: 9 });
      gz.pipe(res);
      const mb = Buffer.alloc(1 << 20, 65);
      const skriv = () => {
        while (skickat < 450) { skickat++; if (!gz.write(mb)) return gz.once('drain', skriv); }
        gz.end();
      };
      res.on('close', () => { skickat = Math.min(skickat, skickat); gz.destroy(); });
      return skriv();
    }
    if (req.url === '/status') { res.writeHead(403); return res.end('internt'); }
    res.writeHead(200, { 'content-type': 'text/calendar' });
    res.end(vanlig);
  });
  await new Promise((r) => kalServer.listen(3998, '127.0.0.1', r));
  const lokalt = { uppslag: async () => [{ address: '127.0.0.1', family: 4 }], arPrivat: () => false };
  const fore = process.memoryUsage().rss;
  let bomb;
  try { await hamtaIcs('http://kalender.test:3998/big.ics', lokalt); bomb = 'lästes'; } catch (e) { bomb = e.message; }
  const okning = Math.round((process.memoryUsage().rss - fore) / 1048576);
  rad(/för stor/.test(bomb), `gzip-svar på 450 MB avbryts (${skickat} MB packades innan avbrottet)`, bomb);
  rad(okning < 100, `minnet ökade ${okning} MB`);
  rad(/VCALENDAR/.test(await hamtaIcs('http://kalender.test:3998/ok.ics', lokalt)), 'en vanlig kalender hämtas som förut');

  const feedSync = require('./lib/feed-sync');
  const { rows: v } = await c.query("SELECT * FROM users WHERE email = 'victor@example.test'");
  const res = await feedSync.uppdatera(v[0], { nyAdress: 'http://192.0.2.1/feb30.ics' });
  const { rows: efter } = await c.query("SELECT feed_url FROM users WHERE email = 'victor@example.test'");
  rad(!res.ok && efter[0].feed_url === null, 'en adress som inte går att läsa sparas inte', res.skal);

  console.log('\nFynd 11: DNS-rebinding');
  // Första uppslaget (kontrollen) ger en publik adress, andra (anslutningen) 127.0.0.1.
  let uppslagNr = 0;
  const rebind = { uppslag: async () => [{ address: ++uppslagNr === 1 ? '93.184.215.14' : '127.0.0.1', family: 4 }] };
  let rb;
  try { await hamtaIcs('http://rebind.test:3998/status', rebind); rb = 'nådde servern'; } catch (e) { rb = e.message; }
  rad(/internt nät/.test(rb), 'anslutningen går inte till 127.0.0.1 när DNS byter svar', rb);
  for (const ip of ['::ffff:7f00:1', '198.18.0.1', '64:ff9b::7f00:1', 'febf::1', '2002:7f00:1::1', '0.0.0.0']) {
    rad(privatAdress(ip), `${ip} räknas som intern`);
  }
  rad(!privatAdress('93.184.215.14') && !privatAdress('2a00:1450:4001::1'), 'publika adresser släpps igenom');
  kalServer.close();

  console.log('\nFynd 4: borttagen första administratör');
  const ada = await anrop('/api/login', { metod: 'POST', kropp: { email: 'admin@example.test', password: 'initialt-admin-losenord' }, huvuden: { 'x-forwarded-for': '203.0.113.9' } });
  const A = (ada.kaka || '').split(';')[0];
  await anrop('/api/admin/users', { metod: 'POST', kropp: { name: 'Ny', email: 'ny@example.test', role: 'admin', password: 'ny-admin-losenord-1' }, huvuden: { cookie: A } });
  await c.query("DELETE FROM users WHERE email = 'admin@example.test'");
  server.kill(); await vanta(800); startaServer(); await vantaPaServer();
  const { rows: adm } = await c.query("SELECT count(*)::int n FROM users WHERE email = 'admin@example.test'");
  rad(adm[0].n === 0, 'kommer inte tillbaka vid omstart');

  const ny = await anrop('/api/login', { metod: 'POST', kropp: { email: 'ny@example.test', password: 'ny-admin-losenord-1' }, huvuden: { 'x-forwarded-for': '203.0.113.10' } });
  const N = (ny.kaka || '').split(';')[0];
  rad(ny.status === 200, 'inloggning som den nya administratören');

  console.log('\nFynd 5: Microsoft-inloggningen binds till webbläsaren');
  await c.query("INSERT INTO oauth_states (state, user_id, verifier, purpose, expires_at, browser_hash) VALUES ('st1', NULL, 'v', 'login', now() + interval '5 minutes', 'ingen-matchar')");
  const cb = await fetch(`${BAS}/auth/ms/callback?state=st1&code=x`, { redirect: 'manual' });
  rad(/ms=state/.test(cb.headers.get('location') || ''), 'callback utan webbläsarens kaka nekas', cb.headers.get('location'));
  const { rows: st } = await c.query("SELECT count(*)::int n FROM audit_log WHERE action = 'ms_state_fel_webblasare'");
  rad(st[0].n === 1, 'försöket loggas');

  console.log('\nFynd 6: omröstningslänken räcker inte för att ändra någon annans svar');
  const dag = new Date(Date.now() + 21 * 86400_000).toISOString().slice(0, 10);
  const poll = await anrop('/api/admin/polls', { metod: 'POST', huvuden: { cookie: N }, kropp: { title: 'Styrelse', duration_min: 60, options: [`${dag}T09:00:00Z`, `${dag}T12:00:00Z`], participants: [{ name: 'Bo', email: 'bo@partner.test' }] } });
  const pollToken = (JSON.parse(poll.text).poll?.url || '').split('/').pop();
  const { rows: opt } = await c.query('SELECT min(id) id FROM poll_options');
  const r6 = await anrop(`/api/poll/${pollToken}/vote`, { metod: 'POST', kropp: { name: 'Bo', email: 'bo@partner.test', svar: { [opt[0].id]: 'nej' } }, huvuden: { 'x-forwarded-for': '203.0.113.11' } });
  const { rows: rost } = await c.query("SELECT count(*)::int n FROM poll_votes v JOIN poll_participants p ON p.id = v.participant_id WHERE p.email = 'bo@partner.test'");
  rad(r6.status === 409 && !/svar=/.test(r6.text) && rost[0].n === 0, 'svar med bara Bos adress nekas, ingen token i svaret', `${r6.status}, ${rost[0].n} röster`);
  const r6b = await anrop(`/api/poll/${pollToken}/vote`, { metod: 'POST', kropp: { name: 'Cia', email: 'cia@partner.test', svar: { [opt[0].id]: 'ja' } }, huvuden: { 'x-forwarded-for': '203.0.113.12' } });
  rad(r6b.status === 200, 'en ny deltagare kan fortfarande svara', r6b.status);

  console.log('\nFynd 7: extern part');
  await anrop('/api/admin/users', { metod: 'POST', huvuden: { cookie: N }, kropp: { name: 'Partner', email: 'partner@partner.test', role: 'extern', password: 'partnerns-losenord-1' } });
  const r7 = await anrop('/api/login', { metod: 'POST', kropp: { email: 'partner@partner.test', password: 'partnerns-losenord-1' }, huvuden: { 'x-forwarded-for': '203.0.113.13' } });
  rad(r7.status === 403 && !r7.kaka, 'lösenordsinloggning nekas', r7.status);
  await anrop('/api/losenord/begar', { metod: 'POST', kropp: { email: 'partner@partner.test' }, huvuden: { 'x-forwarded-for': '203.0.113.14' } });
  const { rows: pr } = await c.query("SELECT count(*)::int n FROM password_resets p JOIN users u ON u.id = p.user_id WHERE u.email = 'partner@partner.test'");
  rad(pr[0].n === 0, 'ingen återställningslänk skapas');
  const { rows: pu } = await c.query("SELECT id FROM users WHERE email = 'partner@partner.test'");
  const tok = require('./lib/crypto').randomToken(32);
  await c.query("INSERT INTO sessions (token, user_id, expires_at) VALUES ($1, $2, now() + interval '1 day')", [tok, pu[0].id]).catch(() => {});
  const r7b = await anrop('/api/admin/users', { huvuden: { cookie: `boka_session=${tok}` } });
  rad(r7b.status === 403 || r7b.status === 401, 'en befintlig session ger ingen åtkomst', r7b.status);

  console.log('\nFynd 8: öppen omdirigering i roten');
  const r8 = await fetch(`${BAS}//ond.example/`, { redirect: 'manual' });
  const plats = r8.headers.get('location') || '';
  rad(!/^\/\/|^\/\\|^https?:/i.test(plats), 'omdirigeringen stannar på webbplatsen', `${r8.status} → ${plats}`);

  console.log('\nFynd 9: agentnyckel efter lösenordsbyte');
  const k = await anrop('/api/admin/agentnycklar', { metod: 'POST', huvuden: { cookie: N }, kropp: { name: 'gammal', scopes: ['las', 'boka'], dagar: 365 } });
  const nyckel = JSON.parse(k.text).nyckel;
  const med = (h) => anrop('/api/admin/bookings', { huvuden: { authorization: `Bearer ${nyckel}`, ...h } });
  rad((await med()).status === 200, 'nyckeln fungerar före bytet');
  await anrop('/api/admin/password', { metod: 'PUT', huvuden: { cookie: N }, kropp: { current: 'ny-admin-losenord-1', next: 'ny-admin-losenord-2' } });
  const r9 = await med();
  rad(r9.status === 401 || r9.status === 403, 'nyckeln slutar gälla när lösenordet byts', r9.status);

  console.log('\nFynd 10: överlappande bokningar');
  const N2 = ((await anrop('/api/login', { metod: 'POST', kropp: { email: 'ny@example.test', password: 'ny-admin-losenord-2' }, huvuden: { 'x-forwarded-for': '203.0.113.15' } })).kaka || '').split(';')[0];
  for (const [slug, min] of [['mote', 30], ['lang', 60]]) {
    await anrop('/api/admin/event-types', { metod: 'POST', huvuden: { cookie: N2 }, kropp: { slug, title: slug, duration_min: min, slot_step_min: 30, min_notice_min: 0, location_type: 'teams' } });
  }
  const { rows: nyAnv } = await c.query("SELECT slug FROM users WHERE email = 'ny@example.test'");
  const slots = JSON.parse((await anrop(`/api/slots/${nyAnv[0].slug}/lang`)).text);
  const starter = (slots.days || []).flatMap((d) => d.slots.map((x) => x.start)).filter((_, i) => i % 4 === 0).slice(1, 11);
  const bk = (typ, startIso, i) => anrop(`/api/book/${nyAnv[0].slug}/${typ}`, { metod: 'POST', kropp: { name: 'Race', email: 'r@partner.test', start: startIso }, huvuden: { 'x-forwarded-for': `203.0.113.${50 + i}` } });
  for (let i = 0; i < starter.length; i++) {
    const halv = new Date(new Date(starter[i]).getTime() + 30 * 60_000).toISOString();
    await Promise.all([bk('lang', starter[i], 2 * i), bk('mote', halv, 2 * i + 1)]);
  }
  const { rows: overlapp } = await c.query(`SELECT count(*)::int n FROM bookings a JOIN bookings b ON a.id < b.id AND a.user_id = b.user_id
    AND a.status = 'confirmed' AND b.status = 'confirmed' AND a.start_utc < b.end_utc AND b.start_utc < a.end_utc`);
  const { rows: antal } = await c.query("SELECT count(*)::int n FROM bookings WHERE status = 'confirmed'");
  rad(starter.length >= 5 && overlapp[0].n === 0, `${starter.length} par samtidigt: inga överlappande bekräftade`, `${antal[0].n} bekräftade, ${overlapp[0].n} överlapp`);

  await c.end();
  require('./lib/db').pool.end().catch(() => {});
  server.kill();
  await vanta(500);
  await admin(`DROP DATABASE IF EXISTS ${TESTDB}`);
  console.log(`\n${fel ? `${fel} FEL` : 'Allt OK'}`);
  process.exit(fel ? 1 : 0);
})().catch(async (err) => {
  console.error('Avbrutet:', err);
  if (server) server.kill();
  await vanta(500);
  await admin(`DROP DATABASE IF EXISTS ${TESTDB}`).catch(() => {});
  process.exit(2);
});
