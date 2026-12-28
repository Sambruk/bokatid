'use strict';
// Prenumeration på en kalenderlänk (ICS).
//
// Så här delar en extern part sina upptagna tider utan att tjänsten någonsin kan
// skriva i deras kalender: de publicerar en läsbar ICS-adress ur Outlook, Google
// eller Nextcloud, och vi hämtar den. Läsning är allt som är möjligt.
//
// Två saker avgör om det här blir rätt eller farligt:
//  1. Återkommande möten måste vecklas ut. Missas de visas bokade tider som lediga.
//  2. Adressen kommer utifrån och pekar dit någon vill. Den får inte kunna användas
//     för att nå tjänster på det inre nätet.

const dns = require('dns').promises;
const net = require('net');
const http = require('http');
const https = require('https');
const zlib = require('zlib');
const ICAL = require('ical.js');

const MAX_BYTES = 4_000_000;
const TIMEOUT_MS = 15_000;
const MAX_OMDIRIGERINGAR = 3;

/*
 * Adresser dit hämtningen aldrig får gå: privata, lokala, länklokala, reserverade
 * och adresser som bäddar in andra (NAT64, 6to4, Teredo). net.BlockList matchar
 * även IPv4-mappade IPv6-adresser i alla skrivsätt – den gamla strängjämförelsen
 * släppte igenom t.ex. ::ffff:7f00:1 (= 127.0.0.1). Listan kompletterad efter
 * säkerhetsgranskningen 2026-12-28 (fynd 11: 198.18.0.0/15, 64:ff9b::/96, hela fe80::/10).
 */
const SPARR = new net.BlockList();
for (const [n, l] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) SPARR.addSubnet(n, l, 'ipv4');
for (const [n, l] of [
  ['::', 128], ['::1', 128], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 32],
  ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
]) SPARR.addSubnet(n, l, 'ipv6');

/** Privata, lokala och reserverade adresser — dit får hämtningen aldrig gå. */
function privatAdress(ip) {
  const ren = String(ip).replace(/^\[|\]$/g, '');
  const typ = net.isIPv4(ren) ? 'ipv4' : net.isIPv6(ren) ? 'ipv6' : null;
  if (!typ) return true; // okänt format: neka
  return SPARR.check(ren, typ);
}

async function kontrolleraAdress(url, { arPrivat = privatAdress, uppslag = dns.lookup } = {}) {
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new Error('Adressen är inte en giltig webbadress');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new Error('Adressen måste börja med https://');
  }
  // webcal:// är vanligt i kalenderprogram men är bara https i förklädnad.
  const vardar = net.isIP(u.hostname.replace(/^\[|\]$/g, ''))
    ? [u.hostname.replace(/^\[|\]$/g, '')]
    : (await uppslag(u.hostname, { all: true })).map((a) => a.address);
  if (!vardar.length) throw new Error('Servernamnet går inte att slå upp');
  for (const ip of vardar) {
    if (arPrivat(ip)) throw new Error('Adressen pekar på ett internt nät och kan inte användas');
  }
  return u;
}

/*
 * DNS-uppslag vid själva anslutningen. Förr kontrollerades namnet med ett uppslag
 * och fetch() gjorde ett eget – svarade DNS-servern med 127.0.0.1 andra gången gick
 * förfrågan till den interna adressen (DNS-rebinding, fynd 11). Nu ansluter
 * förfrågan till exakt den adress som kontrollerades här.
 */
function sakertUppslag({ uppslag = dns.lookup, arPrivat = privatAdress }) {
  return (hostname, options, callback) => {
    uppslag(hostname, { all: true }).then(
      (adresser) => {
        if (!adresser.length) return callback(new Error('Servernamnet går inte att slå upp'));
        if (adresser.some((a) => arPrivat(a.address))) {
          return callback(new Error('Adressen pekar på ett internt nät och kan inte användas'));
        }
        if (options && options.all) return callback(null, adresser);
        callback(null, adresser[0].address, adresser[0].family);
      },
      (err) => callback(err)
    );
  };
}

/** En GET med kontrollerad anslutning, uppackning och byteräkning. */
function hamtaEn(u, beroenden) {
  const modul = u.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = modul.get(u, {
      lookup: sakertUppslag(beroenden),
      headers: {
        accept: 'text/calendar, text/plain;q=0.9, */*;q=0.5',
        'accept-encoding': 'gzip, deflate, br',
        'user-agent': 'Boka tid (kalenderprenumeration)',
      },
      timeout: TIMEOUT_MS,
    }, (svar) => {
      const status = svar.statusCode;
      if ([301, 302, 303, 307, 308].includes(status)) {
        svar.resume();
        return resolve({ status, location: svar.headers.location });
      }
      if (status < 200 || status >= 300) {
        svar.resume();
        return resolve({ status });
      }
      const langd = Number(svar.headers['content-length'] || 0);
      const kodning = String(svar.headers['content-encoding'] || '').toLowerCase();
      if (!kodning && langd > MAX_BYTES) {
        svar.destroy();
        return reject(new Error(`Kalendern är för stor (${Math.round(langd / 1024)} kB)`));
      }
      // Byte räknas EFTER uppackning medan svaret läses: 0,45 MB gzip blev förr
      // 1,5 GB i minnet innan storleken kontrollerades (fynd 2).
      let strom = svar;
      if (kodning === 'gzip' || kodning === 'x-gzip') strom = svar.pipe(zlib.createGunzip());
      else if (kodning === 'deflate') strom = svar.pipe(zlib.createInflate());
      else if (kodning === 'br') strom = svar.pipe(zlib.createBrotliDecompress());
      else if (kodning && kodning !== 'identity') { svar.destroy(); return reject(new Error(`Okänd kodning: ${kodning}`)); }
      const delar = [];
      let lasta = 0;
      strom.on('data', (d) => {
        lasta += d.length;
        if (lasta > MAX_BYTES) {
          svar.destroy();
          strom.destroy();
          return reject(new Error('Kalendern är för stor'));
        }
        delar.push(d);
      });
      strom.on('end', () => resolve({ status, text: Buffer.concat(delar).toString('utf8') }));
      strom.on('error', (e) => reject(new Error(`Kalendern kunde inte läsas: ${e.message}`)));
    });
    req.on('timeout', () => req.destroy(new Error('Servern svarade inte i tid')));
    req.on('error', reject);
  });
}

/**
 * Hämtar ICS-innehållet, med egen hantering av omdirigeringar så varje hopp kontrolleras.
 * `beroenden` ({ uppslag, arPrivat }) används bara av verifiera-sakerhet.js.
 */
async function hamtaIcs(url, beroenden = {}) {
  let aktuell = String(url).replace(/^webcal:\/\//i, 'https://');

  for (let hopp = 0; hopp <= MAX_OMDIRIGERINGAR; hopp++) {
    const u = await kontrolleraAdress(aktuell, beroenden);
    const svar = await hamtaEn(u, beroenden);

    if ([301, 302, 303, 307, 308].includes(svar.status)) {
      if (!svar.location) throw new Error(`Servern svarade ${svar.status} utan att säga vart`);
      aktuell = new URL(svar.location, u).toString();
      continue;
    }
    if (svar.text === undefined) throw new Error(`Servern svarade ${svar.status}`);
    if (!/BEGIN:VCALENDAR/i.test(svar.text)) throw new Error('Adressen svarar inte med en kalender (ingen VCALENDAR)');
    return svar.text;
  }
  throw new Error('För många omdirigeringar');
}

/**
 * Tolkar ICS och returnerar upptagna tider i ett fönster.
 * Återkommande möten vecklas ut; undantag (EXDATE) och ändrade enstaka
 * förekomster hanteras av ical.js.
 */
function tolkaIcs(text, { fromIso, toIso }) {
  const from = new Date(fromIso);
  const to = new Date(toIso);

  /*
   * Standarden kräver CRLF, men alla servrar följer den inte — en kalender med
   * enbart LF avvisas av tolken med "component began but did not end", vilket
   * inte säger någon någonting. Normalisera i stället för att neka.
   */
  const normaliserad = text.replace(/\r\n|\r|\n/g, '\r\n');
  const comp = new ICAL.Component(ICAL.parse(normaliserad));
  const upptaget = [];

  for (const vevent of comp.getAllSubcomponents('vevent')) {
    const handelse = new ICAL.Event(vevent);

    // Tider som är markerade som lediga blockerar ingenting: den som satt
    // "ledig" i sin kalender menar att tiden går att boka.
    const transp = String(vevent.getFirstPropertyValue('transp') || '').toUpperCase();
    const status = String(vevent.getFirstPropertyValue('status') || '').toUpperCase();
    const msStatus = String(vevent.getFirstPropertyValue('x-microsoft-cdo-busystatus') || '').toUpperCase();
    if (transp === 'TRANSPARENT' || status === 'CANCELLED' || msStatus === 'FREE') continue;

    const lagg = (start, slut) => {
      const s = start.toJSDate();
      const e = slut ? slut.toJSDate() : new Date(s.getTime() + 30 * 60_000);
      if (e > from && s < to) upptaget.push({ start: s.toISOString(), end: e.toISOString() });
    };

    if (!handelse.isRecurring()) {
      lagg(handelse.startDate, handelse.endDate);
      continue;
    }

    // Utveckla serien inom fönstret. Taket hindrar att en serie utan slut
    // (FREQ=MINUTELY och liknande) låser tjänsten.
    const it = handelse.iterator();
    let nasta;
    let varv = 0;
    while ((nasta = it.next()) && varv++ < 2000) {
      const start = nasta.toJSDate();
      if (start > to) break;
      const detalj = handelse.getOccurrenceDetails(nasta);
      if (detalj.endDate.toJSDate() > from) {
        lagg(detalj.startDate, detalj.endDate);
      }
    }
  }

  // Slå ihop överlappande poster: färre intervall att jämföra mot per tid.
  upptaget.sort((a, b) => a.start.localeCompare(b.start));
  const ihop = [];
  for (const post of upptaget) {
    const forra = ihop[ihop.length - 1];
    if (forra && post.start <= forra.end) {
      if (post.end > forra.end) forra.end = post.end;
    } else {
      ihop.push({ ...post });
    }
  }
  return ihop;
}

/** Hämtar och tolkar i ett steg. Tolkningen körs i en egen tråd med tidsgräns (fynd 2). */
async function hamtaUpptaget(url, { fromIso, toIso }) {
  const text = await hamtaIcs(url);
  return require('./ics-tolk').tolkaIcsIsolerat(text, { fromIso, toIso });
}

module.exports = { hamtaIcs, tolkaIcs, hamtaUpptaget, privatAdress, kontrolleraAdress };
