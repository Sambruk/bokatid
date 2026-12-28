'use strict';
/*
 * Tolkning av främmande kalendrar i en egen tråd med tidsgräns och minnestak.
 *
 * ical.js kan fastna för alltid på vissa regler (FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30,
 * en tidszon med RRULE:FREQ=SECONDLY – ical.js issue 1038/1054). Node kör allt i en
 * tråd, så en enda sådan kalender stoppade varje annat anrop, och eftersom adressen
 * redan var sparad låste den tjänsten igen vid varje omstart
 * (säkerhetsgranskning 2026-12-28, fynd 2). Taket på 2000 varv hjälpte inte: det
 * kontrollerades bara mellan anropen till it.next().
 *
 * Här körs tolkningen i en worker som avbryts efter TIMEOUT_MS. Det täcker även
 * fel i tolken som ännu inte är kända.
 */
const path = require('path');
const { Worker } = require('worker_threads');

const TIMEOUT_MS = Number(process.env.ICS_TOLK_TIMEOUT_MS) || 5000;
const MAX_SAMTIDIGA = 3;
let igang = 0;
const ko = [];

function nastaIKon() {
  if (igang >= MAX_SAMTIDIGA || !ko.length) return;
  igang++;
  const { text, fonster, resolve, reject } = ko.shift();
  const worker = new Worker(path.join(__dirname, 'ics-tolk-worker.js'), {
    workerData: { text, fonster },
    resourceLimits: { maxOldGenerationSizeMb: 192, maxYoungGenerationSizeMb: 32 },
  });
  let klar = false;
  const avsluta = (fn) => {
    if (klar) return;
    klar = true;
    clearTimeout(timer);
    igang--;
    worker.terminate().catch(() => {});
    fn();
    nastaIKon();
  };
  const timer = setTimeout(
    () => avsluta(() => reject(new Error('Kalendern tog för lång tid att läsa (en regel för återkommande möten går inte att veckla ut)'))),
    TIMEOUT_MS
  );
  worker.once('message', (m) => avsluta(() => (m.ok ? resolve(m.upptaget) : reject(new Error(m.fel)))));
  worker.once('error', (err) => avsluta(() => reject(new Error(`Kalendern kunde inte läsas: ${err.message}`))));
  worker.once('exit', (kod) => avsluta(() => reject(new Error(`Kalendern kunde inte läsas (kod ${kod})`))));
}

function tolkaIcsIsolerat(text, fonster) {
  return new Promise((resolve, reject) => {
    ko.push({ text, fonster, resolve, reject });
    nastaIKon();
  });
}

module.exports = { tolkaIcsIsolerat };
