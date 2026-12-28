'use strict';
/*
 * Fel i async-rutter ska gå till felhanteraren, inte avsluta processen.
 *
 * Express 4 fångar bara fel som kastas synkront. En async-rutt som kastar ger
 * ett avvisat promise som ingen tar hand om, och Node.js 15+ avslutar då hela
 * processen. Ett enda felaktigt anrop (kakan "x=%", ett nolltecken i e-posten,
 * ett id som är för stort för databasen) stoppade därför tjänsten för alla –
 * och nollställde gränserna mot lösenordsgissning, som ligger i minnet
 * (säkerhetsgranskning 2026-12-28, fynd 1).
 *
 * Lösningen ändrar Express lager på ett ställe, så att alla rutter och
 * middlewares omfattas, även i admin-, omröstnings- och ämnesrutterna. Samma
 * sak som Express 5 gör inbyggt; ta bort filen vid byte till Express 5.
 */
const Layer = require('express/lib/router/layer');

const vidarePromise = (resultat, next) => {
  if (resultat && typeof resultat.then === 'function') {
    resultat.then(undefined, (err) => next(err || new Error('Avvisat utan felorsak')));
  }
};

Layer.prototype.handle_request = function handle(req, res, next) {
  const fn = this.handle;
  if (fn.length > 3) return next();
  try {
    vidarePromise(fn(req, res, next), next);
  } catch (err) {
    next(err);
  }
};

Layer.prototype.handle_error = function handle_error(error, req, res, next) {
  const fn = this.handle;
  if (fn.length !== 4) return next(error);
  try {
    vidarePromise(fn(error, req, res, next), next);
  } catch (err) {
    next(err);
  }
};

// Skyddsnät för avvisade promises utanför anropen (t.ex. i bakgrundsjobb):
// logga i stället för att låta Node avsluta processen.
process.on('unhandledRejection', (err) => {
  console.error('Ohanterat avvisat promise:', err && err.stack ? err.stack : err);
});
