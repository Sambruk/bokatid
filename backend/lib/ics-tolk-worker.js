'use strict';
// Kör tolkaIcs() i en egen tråd. Startas bara av ics-tolk.js.
const { parentPort, workerData } = require('worker_threads');
const { tolkaIcs } = require('./ics-feed');

try {
  parentPort.postMessage({ ok: true, upptaget: tolkaIcs(workerData.text, workerData.fonster) });
} catch (err) {
  parentPort.postMessage({ ok: false, fel: String((err && err.message) || err) });
}
