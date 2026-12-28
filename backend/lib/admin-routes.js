'use strict';
// Superadmin: användare och organisationsinställningar.
// Rollen 'admin' styr åtkomsten; 'host' ser bara sitt eget.

const fs = require('fs');
const path = require('path');
const { q, pool, audit } = require('./db');
const { loadPoll } = require('./polls-sql');
const { hashPassword, randomToken } = require('./crypto');
const { tema } = require('./farg');
const gallring = require('./gallring');
const feedSync = require('./feed-sync');
const { kontrolleraAdress } = require('./ics-feed');

const MEDIA = path.join(__dirname, '..', 'media');
const LOGO_MAX_BYTES = 1_536_000; // 1500 kB jämnt, så beskedet till användaren blir ett helt tal

// Bara bildformat webbläsare renderar utan att kunna köra skript. SVG lämnas
// medvetet utanför: en SVG kan bära skript och serveras här från samma ursprung.
const BILDTYPER = [
  { ext: 'png', mime: 'image/png', magi: (b) => b.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { ext: 'jpg', mime: 'image/jpeg', magi: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { ext: 'webp', mime: 'image/webp', magi: (b) => b.slice(0, 4).toString('ascii') === 'RIFF' && b.slice(8, 12).toString('ascii') === 'WEBP' },
];

/** Organisationen som den publika sidan behöver den. */
async function publikOrganisation() {
  const { rows } = await q(
    `SELECT name, website_url, logo_file, theme_color, poll_maybe_label,
            intro_rubrik, intro_text
     FROM organization WHERE id = 1`
  );
  const o = rows[0] || {};
  return {
    name: o.name || null,
    websiteUrl: o.website_url || null,
    logoUrl: o.logo_file ? `media/${o.logo_file}` : null,
    tema: o.theme_color ? tema(o.theme_color) : null,
    // Svarsalternativet mellan ja och nej. Verksamheter uttrycker det olika.
    kanskeText: o.poll_maybe_label || 'Om jag måste',
    intro: {
      rubrik: o.intro_rubrik || null,
      text: o.intro_text || null,
    },
  };
}

module.exports = function adminRoutes({ router, requireAuth, helpers }) {
  const { bad, str, int, isEmail, kommandeBokningar, releaseHolds } = helpers;

  async function requireAdmin(req, res, next) {
    if (req.user.role !== 'admin') return bad(res, 403, 'Kräver superadmin');
    next();
  }

  /* ---------- publikt ---------- */

  router.get('/api/organization', async (req, res) => {
    res.json(await publikOrganisation());
  });

  /* ---------- användare ---------- */

  router.get('/api/admin/users', requireAuth, async (req, res) => {
    // Alla inloggade får se listan: den behövs för att välja värdar till en
    // bokningstjänst. Bara superadmin ser e-postadresser och kan ändra något.
    const admin = req.user.role === 'admin';
    const { rows } = await q(
      `SELECT u.id, u.name, u.slug, u.title, u.email, u.role, u.active, u.created_via, u.created_at,
              u.organisation, u.feed_url, u.feed_error, u.feed_checked_at, u.feed_token,
              (SELECT count(*) FROM ms_accounts m WHERE m.user_id = u.id) > 0 AS kalender,
              (SELECT count(*) FROM event_types e WHERE e.user_id = u.id AND e.active) AS tjanster
       FROM users u ORDER BY u.active DESC, u.name`
    );
    res.json({
      admin,
      users: rows.map((u) => ({
        id: u.id,
        name: u.name,
        slug: u.slug,
        title: u.title,
        active: u.active,
        kalender: u.kalender,
        organisation: u.organisation,
        // Prenumerationen är inte hemlig för kollegorna, men adressen är en
        // nyckel till kalendern och lämnas bara ut till superadmin.
        prenumeration: u.feed_url
          ? { aktiv: true, fel: u.feed_error, hamtad: u.feed_checked_at }
          : null,
        ...(admin
          ? {
              email: u.email,
              role: u.role,
              feed_url: u.feed_url,
              externUrl: u.feed_token
                ? `${(process.env.PUBLIC_URL || '').replace(/\/$/, '')}/extern/${u.feed_token}`
                : null,
              created_via: u.created_via,
              created_at: u.created_at,
              tjanster: Number(u.tjanster),
            }
          : {}),
      })),
    });
  });

  router.post('/api/admin/users', requireAuth, requireAdmin, async (req, res) => {
    const name = str(req.body?.name, 120);
    const email = str(req.body?.email, 254).toLowerCase();
    const slug = rensaSlug(str(req.body?.slug, 60) || email.split('@')[0]);
    if (name.length < 2) return bad(res, 400, 'Ange namn');
    if (!isEmail(email)) return bad(res, 400, 'Ange en giltig e-postadress');
    if (!slug) return bad(res, 400, 'Ange ett kortnamn för bokningsadressen');
    if (RESERVERADE_SLUGS.has(slug)) return bad(res, 400, `Kortnamnet "${slug}" är upptaget av en sida i tjänsten. Välj ett annat.`);

    const role = ['admin', 'extern'].includes(req.body?.role) ? req.body.role : 'host';
    // Ett lösenord är valfritt: den som loggar in med Microsoft behöver inget.
    const losenord = str(req.body?.password, 200);
    if (losenord && losenord.length < 12) return bad(res, 400, 'Lösenordet måste vara minst 12 tecken');

    try {
      const { rows } = await q(
        `INSERT INTO users (slug, name, email, title, role, password_hash, created_via, organisation)
         VALUES ($1,$2,$3,$4,$5,$6,'admin',$7) RETURNING id, slug`,
        [
          slug,
          name,
          email,
          str(req.body?.title, 160) || null,
          role,
          losenord ? hashPassword(losenord) : null,
          str(req.body?.organisation, 160) || null,
        ]
      );
      const userId = rows[0].id;

      // Ett rimligt veckoschema, annars syns användaren utan att ha några tider.
      for (const weekday of [1, 2, 3, 4, 5]) {
        await q('INSERT INTO availability_rules (user_id, weekday, start_min, end_min) VALUES ($1,$2,$3,$4)', [
          userId,
          weekday,
          9 * 60,
          16 * 60,
        ]);
      }

      // En extern part loggar sällan in. Den personliga länken finns därför från
      // början, så superadmin kan skicka den direkt.
      const externLank = role === 'extern' ? await sakerstallFeedToken(userId) : null;

      await audit(req.user.email, 'user_created', { userId, slug: rows[0].slug, role, av: 'superadmin' });
      res.status(201).json({
        ok: true,
        id: userId,
        slug: rows[0].slug,
        externUrl: externLank ? `${process.env.PUBLIC_URL.replace(/\/$/, '')}/extern/${externLank}` : null,
      });
    } catch (err) {
      if (err.code === '23505') {
        return bad(res, 409, /slug/.test(err.detail || '') ? 'Kortnamnet används redan' : 'E-postadressen finns redan');
      }
      throw err;
    }
  });

  router.put('/api/admin/users/:id', requireAuth, requireAdmin, async (req, res) => {
    const id = int(req.params.id);
    const { rows: fanns } = await q('SELECT * FROM users WHERE id = $1', [id]);
    if (!fanns[0]) return bad(res, 404, 'Användaren finns inte');

    const aktiv = req.body?.active !== false;
    const role = ['admin', 'extern'].includes(req.body?.role) ? req.body.role : 'host';

    // Spärr mot utelåsning: den sista superadminen får inte tas bort eller
    // degraderas, och ingen kan avaktivera sig själv.
    if (id === req.user.id && (!aktiv || role !== 'admin')) {
      return bad(res, 409, 'Du kan inte ta bort din egen superadmin-behörighet');
    }
    if (fanns[0].role === 'admin' && (role !== 'admin' || !aktiv)) {
      const { rows: kvar } = await q(
        "SELECT count(*)::int AS n FROM users WHERE role = 'admin' AND active AND id <> $1",
        [id]
      );
      if (!kvar[0].n) return bad(res, 409, 'Det måste finnas minst en aktiv superadmin');
    }

    const slug = rensaSlug(str(req.body?.slug, 60) || fanns[0].slug);
    if (!slug) return bad(res, 400, 'Ange ett kortnamn');
    if (RESERVERADE_SLUGS.has(slug) && slug !== fanns[0].slug) {
      return bad(res, 400, `Kortnamnet "${slug}" är upptaget av en sida i tjänsten. Välj ett annat.`);
    }

    // E-postadressen får ändras, men den styr både inloggning och vart
    // bokningsbesked går. Ändras den måste personen logga in med den nya
    // adressen, även via Microsoft.
    const epost = str(req.body?.email, 254).toLowerCase() || fanns[0].email;
    if (!isEmail(epost)) return bad(res, 400, 'Ange en giltig e-postadress');
    const epostBytt = epost !== fanns[0].email.toLowerCase();

    try {
      const { rows } = await q(
        `UPDATE users SET name = $2, title = $3, slug = $4, role = $5, active = $6, email = $7,
           organisation = $8
         WHERE id = $1 RETURNING id, name, slug, role, active, email`,
        [
          id,
          str(req.body?.name, 120) || fanns[0].name,
          str(req.body?.title, 160) || null,
          slug,
          role,
          aktiv,
          epost,
          str(req.body?.organisation, 160) || null,
        ]
      );

      if (epostBytt) {
        const { rows: koppling } = await q('SELECT ms_upn FROM ms_accounts WHERE user_id = $1', [id]);
        await audit(req.user.email, 'user_email_changed', {
          userId: id,
          fran: fanns[0].email,
          till: epost,
          kalenderKopplingKvar: koppling[0]?.ms_upn || null,
        });
      }
      // En avstängd användare ska inte ha kvar en giltig session.
      if (!aktiv) await q('DELETE FROM sessions WHERE user_id = $1', [id]);
      await audit(req.user.email, 'user_updated', { userId: id, role, active: aktiv, epostBytt });
      res.json({ ok: true, user: rows[0], epostBytt });
    } catch (err) {
      if (err.code === '23505') {
        return bad(res, 409, /email/.test(err.detail || '') ? 'E-postadressen används redan' : 'Kortnamnet används redan');
      }
      throw err;
    }
  });

  router.delete('/api/admin/users/:id', requireAuth, requireAdmin, async (req, res) => {
    const id = int(req.params.id);
    const { rows: fanns } = await q('SELECT id, name, email, role, active, photo_file FROM users WHERE id = $1', [id]);
    const anv = fanns[0];
    if (!anv) return bad(res, 404, 'Användaren finns inte');
    if (id === req.user.id) return bad(res, 409, 'Du kan inte ta bort dig själv');
    if (anv.role === 'admin') {
      const { rows: kvar } = await q(
        "SELECT count(*)::int AS n FROM users WHERE role = 'admin' AND active AND id <> $1",
        [id]
      );
      if (!kvar[0].n) return bad(res, 409, 'Det måste finnas minst en aktiv superadmin');
    }

    const n = await kommandeBokningar('user', id);
    if (n) {
      return bad(
        res,
        409,
        `${anv.name} har ${n} kommande ${n === 1 ? 'möte' : 'möten'} som värd eller medvärd. ` +
          `Avboka ${n === 1 ? 'det' : 'dem'} först, eller stäng av kontot i stället.`
      );
    }

    // Reservationer från öppna omröstningar ligger i personens kalender och
    // måste släppas medan kalenderkopplingen ännu finns.
    const { rows: omr } = await q('SELECT id FROM polls WHERE user_id = $1', [id]);
    let slapptaReservationer = 0;
    for (const { id: pollId } of omr) {
      const poll = await loadPoll(pollId);
      if (poll) slapptaReservationer += await releaseHolds({ id }, poll);
    }

    const client = await pool.connect();
    const antal = {};
    try {
      await client.query('BEGIN');
      // Bokningar har ON DELETE RESTRICT mot både mötestyp och värd.
      antal.bokningar = (await client.query(
        'DELETE FROM bookings WHERE user_id = $1 OR event_type_id IN (SELECT id FROM event_types WHERE user_id = $1)',
        [id]
      )).rowCount;
      antal.motestyper = (await client.query('DELETE FROM event_types WHERE user_id = $1', [id])).rowCount;
      antal.omrostningar = omr.length;
      // Resten (schema, undantag, sessioner, kalenderkoppling, omröstningar,
      // medvärdskap) följer med via ON DELETE CASCADE.
      await client.query('DELETE FROM users WHERE id = $1', [id]);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    taBortFil(anv.photo_file);
    await audit(req.user.email, 'user_deleted', { userId: id, epost: anv.email, ...antal, slapptaReservationer });
    res.json({ ok: true, ...antal, slapptaReservationer });
  });

  router.post('/api/admin/users/:id/password', requireAuth, requireAdmin, async (req, res) => {
    const id = int(req.params.id);
    const nytt = str(req.body?.password, 200) || randomToken(9);
    if (nytt.length < 12) return bad(res, 400, 'Lösenordet måste vara minst 12 tecken');
    const { rowCount } = await q('UPDATE users SET password_hash = $2 WHERE id = $1', [id, hashPassword(nytt)]);
    if (!rowCount) return bad(res, 404, 'Användaren finns inte');
    const aterkallade = await require('./db').saguppAllAtkomst(id); // sessioner, länkar, agentnycklar (fynd 9)
    await audit(req.user.email, 'user_password_set', { userId: id, agentnycklarAterkallade: aterkallade });
    // Lösenordet visas en gång för superadmin att lämna vidare.
    res.json({ ok: true, password: nytt });
  });

  /* ---------- kalenderprenumeration ---------- */

  /** Ser till att en extern part har en personlig länk, och ger den tillbaka. */
  async function sakerstallFeedToken(userId) {
    const { rows } = await q('SELECT feed_token FROM users WHERE id = $1', [userId]);
    if (rows[0]?.feed_token) return rows[0].feed_token;
    const token = randomToken(24);
    await q('UPDATE users SET feed_token = $2 WHERE id = $1', [userId, token]);
    return token;
  }

  router.post('/api/admin/users/:id/extern-lank', requireAuth, requireAdmin, async (req, res) => {
    const id = int(req.params.id);
    const { rows } = await q('SELECT id, role FROM users WHERE id = $1', [id]);
    if (!rows[0]) return bad(res, 404, 'Användaren finns inte');

    // Förnya: den gamla länken slutar gälla i samma stund.
    if (req.body?.fornya) await q('UPDATE users SET feed_token = NULL WHERE id = $1', [id]);
    const token = await sakerstallFeedToken(id);

    await audit(req.user.email, req.body?.fornya ? 'extern_lank_fornyad' : 'extern_lank_skapad', { userId: id });
    res.json({ ok: true, url: `${process.env.PUBLIC_URL.replace(/\/$/, '')}/extern/${token}` });
  });

  /**
   * Sparar en ICS-adress och läser in den direkt, så att den som klistrar in
   * länken får veta på en gång om den fungerar. Adressen kontrolleras mot
   * interna nät innan något hämtas.
   */
  async function sparaPrenumeration(res, user, url, actor) {
    if (!url) {
      await q('UPDATE users SET feed_url = NULL, feed_error = NULL, feed_checked_at = NULL WHERE id = $1', [user.id]);
      await q('DELETE FROM feed_busy WHERE user_id = $1', [user.id]);
      await audit(actor, 'prenumeration_borttagen', { userId: user.id });
      return res.json({ ok: true, prenumeration: null });
    }

    try {
      await kontrolleraAdress(url.replace(/^webcal:\/\//i, 'https://'));
    } catch (err) {
      return bad(res, 400, err.message);
    }

    // Adressen sparas först när kalendern gått att läsa (granskning 2026-12-28, fynd 2).
    const resultat = await feedSync.uppdatera(user, { nyAdress: url });
    await audit(actor, 'prenumeration_sparad', { userId: user.id, ok: resultat.ok, antal: resultat.antal });

    if (!resultat.ok) {
      return bad(res, 502, `Adressen sparades inte – kalendern kunde inte läsas: ${resultat.skal}`);
    }
    res.json({ ok: true, antalTider: resultat.antal });
  }

  router.post('/api/admin/min-kalenderlank', requireAuth, async (req, res) => {
    await sparaPrenumeration(res, req.user, str(req.body?.url, 1000), req.user.email);
  });

  router.post('/api/admin/users/:id/kalenderlank', requireAuth, requireAdmin, async (req, res) => {
    const { rows } = await q('SELECT * FROM users WHERE id = $1', [int(req.params.id)]);
    if (!rows[0]) return bad(res, 404, 'Användaren finns inte');
    await sparaPrenumeration(res, rows[0], str(req.body?.url, 1000), req.user.email);
  });

  /** Läser om en prenumeration på begäran, för att se att den fortfarande går. */
  router.post('/api/admin/users/:id/kalenderlank/uppdatera', requireAuth, requireAdmin, async (req, res) => {
    const { rows } = await q('SELECT * FROM users WHERE id = $1', [int(req.params.id)]);
    if (!rows[0]) return bad(res, 404, 'Användaren finns inte');
    if (!rows[0].feed_url) return bad(res, 409, 'Användaren har ingen prenumeration');
    const resultat = await feedSync.uppdatera(rows[0]);
    res.json({ ok: resultat.ok, antalTider: resultat.antal, fel: resultat.skal });
  });

  /* ---------- organisation ---------- */

  router.get('/api/admin/organization', requireAuth, requireAdmin, async (req, res) => {
    const { rows } = await q('SELECT * FROM organization WHERE id = 1');
    const o = rows[0] || {};
    res.json({
      name: o.name || '',
      website_url: o.website_url || '',
      theme_color: o.theme_color || '',
      poll_maybe_label: o.poll_maybe_label || '',
      intro_rubrik: o.intro_rubrik || '',
      intro_text: o.intro_text || '',
      // Tomt = standardvärdet ur miljön, som visas bredvid fältet.
      gallring_bokningar_dagar: o.gallring_bokningar_dagar ?? null,
      gallring_bokningar_standard: gallring.standard().bokningar,
      logoUrl: o.logo_file ? `media/${o.logo_file}` : null,
      tema: o.theme_color ? tema(o.theme_color) : null,
      updated_at: o.updated_at,
      updated_by: o.updated_by,
    });
  });

  router.put('/api/admin/organization', requireAuth, requireAdmin, async (req, res) => {
    const namn = str(req.body?.name, 120);
    const webb = str(req.body?.website_url, 500);
    const farg = str(req.body?.theme_color, 20);
    const kanske = str(req.body?.poll_maybe_label, 40);
    const introRubrik = str(req.body?.intro_rubrik, 120);
    const introText = str(req.body?.intro_text, 600);

    // Gallringstid för bokningar: tomt = standard, 0 = gallras inte.
    const gallringRa = req.body?.gallring_bokningar_dagar;
    let gallringDagar = null;
    if (gallringRa !== null && gallringRa !== undefined && String(gallringRa).trim() !== '') {
      gallringDagar = Number(gallringRa);
      if (!Number.isInteger(gallringDagar) || gallringDagar < 0 || gallringDagar > 3650) {
        return bad(res, 400, 'Gallringstiden ska vara ett helt antal dagar, 0–3650 (0 = gallras inte)');
      }
    }

    if (webb && !/^https?:\/\/[^\s]+\.[^\s]+$/i.test(webb)) {
      return bad(res, 400, 'Webbadressen måste börja med http:// eller https://');
    }
    let temat = null;
    if (farg) {
      temat = tema(farg);
      if (!temat) return bad(res, 400, 'Färgen måste anges som hexkod, till exempel #58A618');
    }

    const { rows: fore } = await q('SELECT gallring_bokningar_dagar FROM organization WHERE id = 1');
    await q(
      `UPDATE organization SET name = $1, website_url = $2, theme_color = $3,
         poll_maybe_label = $5, intro_rubrik = $6, intro_text = $7, gallring_bokningar_dagar = $8,
         updated_at = now(), updated_by = $4 WHERE id = 1`,
      [namn || null, webb || null, farg || null, req.user.email, kanske || null,
       introRubrik || null, introText || null, gallringDagar]
    );
    const gallringAndrad = (fore[0]?.gallring_bokningar_dagar ?? null) !== gallringDagar;
    if (gallringAndrad) {
      await audit(req.user.email, 'gallringstid_andrad', {
        bokningar: { fran: fore[0]?.gallring_bokningar_dagar ?? null, till: gallringDagar },
        standard: gallring.standard().bokningar,
      });
    }
    // Vad nästa körning skulle radera med den nya tiden, så att en sänkning
    // inte tar bort mer än man räknat med utan att det syns.
    const nu = gallringAndrad ? await gallring.gallra({ torrkörning: true }) : null;
    await audit(req.user.email, 'organization_updated', {
      namn,
      webb,
      farg,
      kanskeText: kanske || null,
      justeradFarg: temat?.justerad,
    });
    res.json({
      ok: true,
      tema: temat,
      gallring: nu ? { dagar: nu.bokningar, bokningarAttRadera: nu.bokningarBorttagna } : undefined,
    });
  });

  /**
   * Tar emot en bild som base64 och sparar den i media-katalogen.
   * Filändelsen avgör ingenting: innehållet måste vara det format det utger sig
   * för. SVG tas inte emot — den kan bära skript och serveras från samma ursprung.
   */
  function tolkaBild(req, res, prefix) {
    const data = String(req.body?.data || '').replace(/^data:[^;]+;base64,/, '');
    if (!data) return bad(res, 400, 'Ingen fil togs emot'), null;

    let buf;
    try {
      buf = Buffer.from(data, 'base64');
    } catch {
      return bad(res, 400, 'Filen kunde inte tolkas'), null;
    }
    if (!buf.length) return bad(res, 400, 'Filen är tom'), null;
    if (buf.length > LOGO_MAX_BYTES) {
      bad(
        res,
        413,
        `Bilden är för stor (${Math.round(buf.length / 1024)} kB). Högst ${Math.round(LOGO_MAX_BYTES / 1024)} kB.`
      );
      return null;
    }

    const typ = BILDTYPER.find((t) => {
      try {
        return t.magi(buf);
      } catch {
        return false;
      }
    });
    if (!typ) return bad(res, 415, 'Bilden måste vara PNG, JPEG eller WebP. SVG stöds inte.'), null;

    fs.mkdirSync(MEDIA, { recursive: true });
    const filnamn = `${prefix}-${randomToken(6)}.${typ.ext}`;
    fs.writeFileSync(path.join(MEDIA, filnamn), buf);
    return { filnamn, typ, byte: buf.length };
  }

  function taBortFil(filnamn) {
    if (!filnamn) return;
    try {
      fs.unlinkSync(path.join(MEDIA, filnamn));
    } catch {
      /* redan borta */
    }
  }

  /* ---------- porträtt (varje användare sitt eget) ---------- */

  router.post('/api/admin/mitt-foto', requireAuth, async (req, res) => {
    const bild = tolkaBild(req, res, 'foto');
    if (!bild) return;

    const { rows } = await q('SELECT photo_file FROM users WHERE id = $1', [req.user.id]);
    await q('UPDATE users SET photo_file = $2 WHERE id = $1', [req.user.id, bild.filnamn]);
    if (rows[0]?.photo_file !== bild.filnamn) taBortFil(rows[0]?.photo_file);

    await audit(req.user.email, 'foto_uppladdat', { byte: bild.byte, typ: bild.typ.mime });
    res.json({ ok: true, photoUrl: `media/${bild.filnamn}` });
  });

  router.delete('/api/admin/mitt-foto', requireAuth, async (req, res) => {
    const { rows } = await q('SELECT photo_file FROM users WHERE id = $1', [req.user.id]);
    taBortFil(rows[0]?.photo_file);
    await q('UPDATE users SET photo_file = NULL WHERE id = $1', [req.user.id]);
    await audit(req.user.email, 'foto_borttaget', {});
    res.json({ ok: true });
  });

  router.post('/api/admin/organization/logo', requireAuth, requireAdmin, async (req, res) => {
    const bild = tolkaBild(req, res, 'logo');
    if (!bild) return;

    const { rows } = await q('SELECT logo_file FROM organization WHERE id = 1');
    await q('UPDATE organization SET logo_file = $1, updated_at = now(), updated_by = $2 WHERE id = 1', [
      bild.filnamn,
      req.user.email,
    ]);
    if (rows[0]?.logo_file !== bild.filnamn) taBortFil(rows[0]?.logo_file);

    await audit(req.user.email, 'organization_logo_uploaded', { typ: bild.typ.mime, byte: bild.byte });
    res.json({ ok: true, logoUrl: `media/${bild.filnamn}` });
  });

  router.delete('/api/admin/organization/logo', requireAuth, requireAdmin, async (req, res) => {
    const { rows } = await q('SELECT logo_file FROM organization WHERE id = 1');
    taBortFil(rows[0]?.logo_file);
    await q('UPDATE organization SET logo_file = NULL, updated_at = now(), updated_by = $1 WHERE id = 1', [
      req.user.email,
    ]);
    await audit(req.user.email, 'organization_logo_removed', {});
    res.json({ ok: true });
  });

  return { requireAdmin, publikOrganisation };
};

/*
 * Kortnamn som är sidor i tjänsten. En användare med något av dem skulle
 * aldrig nås: /boka/om/<x> är en ämnessida, inte värden "om".
 */
const RESERVERADE_SLUGS = new Set(['om', 'admin', 'avboka', 'omrostning', 'nytt-losenord', 'extern', 'api', 'media', 'mcp', 'css', 'js', 'auth', 'healthz']);

function rensaSlug(v) {
  return String(v || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60);
}

module.exports.publikOrganisation = publikOrganisation;
module.exports.RESERVERADE_SLUGS = RESERVERADE_SLUGS;
