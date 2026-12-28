'use strict';
// Slotmotorn. Här bor all tidslogik, och ingenting annat: modulen känner inte
// till databasen eller HTTP, så den går att enhetstesta.
//
// Grundregel: lediga tider räknas fram i värdens lokala tidszon och returneras
// i UTC. Veckoschemat är "09:00 lokal tid", inte ett UTC-klockslag — annars
// glider alla tider en timme vid sommartidsskiftet.

const { DateTime, Interval } = require('luxon');

/**
 * @param {object} p
 * @param {string} p.timezone            t.ex. 'Europe/Stockholm'
 * @param {Array}  p.rules               [{weekday 1-7, start_min, end_min}]
 * @param {Array}  p.overrides           [{on_date 'YYYY-MM-DD', unavailable, start_min, end_min}]
 * @param {object} p.eventType           {duration_min, buffer_before, buffer_after,
 *                                        slot_step_min, min_notice_min, max_days_ahead, max_per_day}
 * @param {Array}  p.busy                [{start: ISO|Date, end: ISO|Date}] — bokningar och upptaget i kalendern
 * @param {Array}  [p.booked]            [{start, end}] — bara bokningar via tjänsten; det är dem
 *                                       taket per dag räknar, inte värdens övriga möten
 * @param {string} p.fromDate            'YYYY-MM-DD' (lokalt datum, inklusive)
 * @param {string} p.toDate              'YYYY-MM-DD' (lokalt datum, inklusive)
 * @param {Date}   [p.now]
 * @returns {Array<{date: string, slots: Array<{start: string, end: string}>}>}
 */
function availableSlots(p) {
  const rulesByWeekday = groupRules(p.rules);
  const overrideByDate = groupOverrides(p.overrides);
  return slotsCore({
    ...p,
    windowsFor: (day) => windowsForDate(day, overrideByDate.get(day.toISODate()), rulesByWeekday),
    bookedSets: [p.booked],
  });
}

/**
 * Lediga tider för en tjänst där SAMTLIGA värdar ska vara med.
 *
 * Värdarnas arbetsfönster snittas först, och rutnätet läggs sedan från det
 * gemensamma fönstrets början. Att i stället räkna varje värds tider för sig
 * och snitta starttiderna missar nästan allt: rutnätet börjar där varje värds
 * fönster börjar, så 08:30, 09:30 … hos den ena och 10:00, 11:00 hos den andra
 * har inget gemensamt trots att båda är lediga 10–12 (fel upptäckt 2026-11-30).
 *
 * @param {object} p  som availableSlots, men i stället för rules/overrides/busy/booked:
 * @param {Array}  p.hosts  [{rules, overrides, busy, booked}] — en post per värd
 */
function availableSlotsForGroup(p) {
  const hosts = p.hosts || [];
  if (!hosts.length) return [];
  const perVard = hosts.map((h) => ({ rules: groupRules(h.rules), overrides: groupOverrides(h.overrides) }));
  return slotsCore({
    ...p,
    windowsFor: (day) =>
      perVard
        .map((v) => windowsForDate(day, v.overrides.get(day.toISODate()), v.rules))
        .reduce((acc, w) => intersectWindows(acc, w)),
    busy: hosts.flatMap((h) => h.busy || []),
    bookedSets: hosts.map((h) => h.booked),
  });
}

/** Kontrollerar en starttid mot gruppens gemensamma tider (samma regler som listan). */
function isGroupSlotAvailable(p, startIso) {
  const tz = p.timezone || 'Europe/Stockholm';
  const local = DateTime.fromISO(startIso, { zone: 'utc' }).setZone(tz);
  if (!local.isValid) return false;
  const days = availableSlotsForGroup({ ...p, fromDate: local.toISODate(), toDate: local.toISODate() });
  const wanted = local.toUTC().toISO();
  return days.some((d) => d.slots.some((s) => s.start === wanted));
}

/** Snittet av två listor med fönster i minuter från midnatt. */
function intersectWindows(a, b) {
  const ut = [];
  for (const x of a) {
    for (const y of b) {
      const start = Math.max(x.start_min, y.start_min);
      const end = Math.min(x.end_min, y.end_min);
      if (end > start) ut.push({ start_min: start, end_min: end });
    }
  }
  return ut.sort((m, n) => m.start_min - n.start_min);
}

function groupRules(rules) {
  const m = new Map();
  for (const r of rules || []) {
    if (!m.has(r.weekday)) m.set(r.weekday, []);
    m.get(r.weekday).push(r);
  }
  return m;
}

function groupOverrides(overrides) {
  const m = new Map();
  for (const o of overrides || []) m.set(dateKey(o.on_date), o);
  return m;
}

function slotsCore(p) {
  const tz = p.timezone || 'Europe/Stockholm';
  const et = p.eventType;
  const now = DateTime.fromJSDate(p.now ? new Date(p.now) : new Date()).setZone(tz);

  const duration = et.duration_min;
  const bufBefore = et.buffer_before || 0;
  const bufAfter = et.buffer_after || 0;
  const step = et.slot_step_min || 30;

  const earliest = now.plus({ minutes: et.min_notice_min || 0 });
  const latest = now.plus({ days: et.max_days_ahead || 60 }).endOf('day');

  const tillIntervall = (lista) =>
    (lista || []).map((b) => Interval.fromDateTimes(toDT(b.start, tz), toDT(b.end, tz))).filter((iv) => iv.isValid);
  const busy = tillIntervall(p.busy);
  // Taket per dag gäller varje värd för sig.
  const bookedSets = (p.bookedSets || [p.booked]).map(tillIntervall);

  const out = [];
  let day = DateTime.fromISO(p.fromDate, { zone: tz }).startOf('day');
  const lastDay = DateTime.fromISO(p.toDate, { zone: tz }).startOf('day');
  if (!day.isValid || !lastDay.isValid) throw new Error('Ogiltigt datumintervall');

  let guard = 0;
  while (day <= lastDay && guard++ < 400) {
    const key = day.toISODate();
    const windows = p.windowsFor(day);
    const slots = [];

    if (windows.length && bookedSets.every((booked) => withinDayLimit(day, booked, et.max_per_day))) {
      for (const w of windows) {
        for (let m = w.start_min; m + duration <= w.end_min; m += step) {
          const start = atMinutes(day, m, tz);
          // Icke-existerande lokal tid (timmen som hoppas över i mars) hoppas över.
          if (!start || start.minute !== m % 60 || start.hour !== Math.floor(m / 60)) continue;
          const end = start.plus({ minutes: duration });

          if (start < earliest) continue;
          if (start > latest) continue;

          const blocked = Interval.fromDateTimes(
            start.minus({ minutes: bufBefore }),
            end.plus({ minutes: bufAfter })
          );
          if (busy.some((iv) => iv.overlaps(blocked))) continue;

          slots.push({ start: start.toUTC().toISO(), end: end.toUTC().toISO() });
        }
      }
    }

    // Dubbletter kan uppstå om två regler för samma veckodag överlappar.
    const seen = new Set();
    const unique = slots.filter((s) => (seen.has(s.start) ? false : seen.add(s.start)));
    unique.sort((a, b) => a.start.localeCompare(b.start));
    out.push({ date: key, slots: unique });
    day = day.plus({ days: 1 });
  }
  return out;
}

function windowsForDate(day, override, rulesByWeekday) {
  if (override) {
    if (override.unavailable) return [];
    if (override.start_min != null && override.end_min != null) {
      return [{ start_min: override.start_min, end_min: override.end_min }];
    }
  }
  return (rulesByWeekday.get(day.weekday) || []).map((r) => ({
    start_min: r.start_min,
    end_min: r.end_min,
  }));
}

// Tak för antal bokningar per dag räknas på värdens lokala dygn. Bara bokningar
// via tjänsten räknas: med värdens alla Outlook-möten inräknade stängdes varje
// normal arbetsdag, och taket betydde något annat än det som står i formuläret.
function withinDayLimit(day, booked, maxPerDay) {
  if (!maxPerDay) return true;
  const dayIv = Interval.fromDateTimes(day, day.plus({ days: 1 }));
  const count = booked.filter((iv) => iv.overlaps(dayIv)).length;
  return count < maxPerDay;
}

function atMinutes(day, minutes, tz) {
  const dt = day.set({ hour: Math.floor(minutes / 60), minute: minutes % 60, second: 0, millisecond: 0 });
  return dt.isValid ? dt.setZone(tz) : null;
}

function toDT(v, tz) {
  if (v instanceof Date) return DateTime.fromJSDate(v).setZone(tz);
  return DateTime.fromISO(String(v), { zone: 'utc' }).setZone(tz);
}

function dateKey(v) {
  if (v instanceof Date) return DateTime.fromJSDate(v, { zone: 'utc' }).toISODate();
  return String(v).slice(0, 10);
}

/** Kontrollerar att en föreslagen starttid verkligen är en av de lediga tiderna. */
function isSlotAvailable(p, startIso) {
  const tz = p.timezone || 'Europe/Stockholm';
  const local = DateTime.fromISO(startIso, { zone: 'utc' }).setZone(tz);
  if (!local.isValid) return false;
  const days = availableSlots({ ...p, fromDate: local.toISODate(), toDate: local.toISODate() });
  const wanted = local.toUTC().toISO();
  return days.some((d) => d.slots.some((s) => s.start === wanted));
}

/**
 * Snittet av flera värdars lediga tider. En tid erbjuds bara när den finns hos
 * samtliga — det är innebörden av en bokningstjänst med flera värdar.
 *
 * @param {Array<Array<{date: string, slots: Array<{start: string, end: string}>}>>} perVard
 *        En lista per värd, i den form availableSlots returnerar.
 */
function intersectDays(perVard) {
  if (!perVard || !perVard.length) return [];
  const [forsta, ...ovriga] = perVard;

  /*
   * Snittet räknas per dag, inte på starttiderna i en enda hög. Skillnaden
   * spelar roll om en värd inte har dagen med alls: då ska dagen bli tom, inte
   * ärva en annan dags tider. Alla värdar frågas i dag med samma datumintervall,
   * men logiken ska inte vila på det antagandet.
   */
  const perDagOchVard = ovriga.map((vard) => {
    const karta = new Map();
    for (const d of vard) karta.set(d.date, new Set(d.slots.map((s) => s.start)));
    return karta;
  });

  return forsta.map((d) => ({
    date: d.date,
    slots: d.slots.filter((s) =>
      perDagOchVard.every((karta) => karta.get(d.date)?.has(s.start))
    ),
  }));
}

/**
 * Unionen av flera värdars lediga tider, för bokning med "någon av" värdarna.
 * Varje tid bär med sig vilka värdar som är lediga då (index i perVard), så
 * att bokningen kan läggas hos en av dem. Dagarna sorteras och slås ihop per
 * datum; en tid som finns hos flera värdar förekommer bara en gång.
 *
 * @param {Array<Array<{date: string, slots: Array<{start: string, end: string}>}>>} perVard
 * @returns {Array<{date: string, slots: Array<{start: string, end: string, vardar: number[]}>}>}
 */
function unionDays(perVard) {
  const dagar = new Map();
  (perVard || []).forEach((vard, i) => {
    for (const d of vard) {
      if (!dagar.has(d.date)) dagar.set(d.date, new Map());
      const tider = dagar.get(d.date);
      for (const s of d.slots) {
        if (!tider.has(s.start)) tider.set(s.start, { start: s.start, end: s.end, vardar: [] });
        tider.get(s.start).vardar.push(i);
      }
    }
  });
  return [...dagar.keys()].sort().map((date) => ({
    date,
    slots: [...dagar.get(date).values()].sort((a, b) => a.start.localeCompare(b.start)),
  }));
}

/** Svensk formatering för e-post och webbsidor: "torsdag 24 september 2026, 09:00–09:30". */
function formatSwedish(startIso, endIso, tz = 'Europe/Stockholm') {
  const s = DateTime.fromISO(startIso, { zone: 'utc' }).setZone(tz).setLocale('sv');
  const e = DateTime.fromISO(endIso, { zone: 'utc' }).setZone(tz).setLocale('sv');
  return `${s.toFormat("cccc d LLLL yyyy',' HH:mm")}–${e.toFormat('HH:mm')}`;
}

module.exports = {
  availableSlots,
  availableSlotsForGroup,
  isSlotAvailable,
  isGroupSlotAvailable,
  intersectDays,
  unionDays,
  formatSwedish,
};
