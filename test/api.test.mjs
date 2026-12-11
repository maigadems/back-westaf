// Tests d'intégration de bout en bout sur un vrai MySQL (éphémère).
// PayTech et l'API WhatsApp de Meta sont remplacés, UNIQUEMENT ICI, par un serveur
// local qui enregistre les requêtes reçues pour vérifier ce que l'API envoie.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import express from 'express';
import { execFileSync } from 'child_process';
import https from 'https';

// --- Faux fournisseurs externes ---
// PayTech est désactivé (compte compromis) : les paiements en ligne passent par l'API Wave Checkout.
// sent.paytech garde son nom historique et contient les sessions Wave créées ({ ref_command, item_price }).
const sent = { paytech: [], whatsapp: [], push: [], wave: [] };
const waveSessions = new Map();
const mock = express();
mock.use(express.json());
mock.post('/payment/request-payment', (req, res) => {
  sent.wave.push({ unexpected_paytech: true });
  res.status(500).json({ success: 0 });
});
mock.post('/wave/v1/checkout/sessions', (req, res) => {
  if (req.headers.authorization !== 'Bearer wave-test-key') return res.status(401).json({ code: 'unauthorized' });
  const id = `cos-${waveSessions.size + 1}`;
  const s = {
    id, amount: req.body.amount, currency: req.body.currency, client_reference: req.body.client_reference,
    success_url: req.body.success_url, error_url: req.body.error_url,
    checkout_status: 'open', payment_status: 'processing', wave_launch_url: `https://pay.wave.test/c/${id}`
  };
  waveSessions.set(id, s);
  sent.paytech.push({ ref_command: s.client_reference, item_price: Number(s.amount), currency: s.currency, session_id: id, success_url: s.success_url });
  res.json(s);
});
mock.get('/wave/v1/checkout/sessions/:id', (req, res) => {
  if (req.headers.authorization !== 'Bearer wave-test-key') return res.status(401).json({ code: 'unauthorized' });
  const s = waveSessions.get(req.params.id);
  return s ? res.json(s) : res.status(404).json({ code: 'not-found' });
});
mock.post('/:version/:phoneId/messages', (req, res) => {
  sent.whatsapp.push(req.body);
  res.json({ messages: [{ id: `wamid.${sent.whatsapp.length}` }] });
});
// Faux service push en HTTPS (comme les vrais : Google, Apple, Mozilla), certificat auto-signé
const cert = (await import('selfsigned')).default.generate([{ name: 'commonName', value: 'localhost' }], { days: 1, keySize: 2048 });
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'; // uniquement pour ce faux service local
const pushMock = express();
pushMock.post('/push/:device', (req, res) => {
  let size = 0;
  req.on('data', (c) => { size += c.length; });
  req.on('end', () => {
    sent.push.push({ device: req.params.device, encoding: req.headers['content-encoding'], size });
    res.status(201).end();
  });
});
const pushServer = await new Promise((r) => { const s = https.createServer({ key: cert.private, cert: cert.cert }, pushMock).listen(0, () => r(s)); });
const pushUrl = `https://127.0.0.1:${pushServer.address().port}`;
const mockServer = await new Promise((r) => { const s = mock.listen(0, () => r(s)); });
const mockUrl = `http://127.0.0.1:${mockServer.address().port}`;

process.env.PAYTECH_BASE_URL = mockUrl;
process.env.WAVE_API_BASE = `${mockUrl}/wave/v1`;
process.env.WHATSAPP_API_BASE = mockUrl;
process.env.WHATSAPP_TOKEN = 'wa-token';
process.env.WHATSAPP_PHONE_NUMBER_ID = '123456';
process.env.PORT = '0';
await import('./env.js');
execFileSync(process.execPath, ['test/seed-legacy.mjs'], { stdio: 'ignore' });

const { start } = await import('../server.js');
const { pool } = await import('../config/db.js');
const { runReminders, runPaymentLinks } = await import('../services/scheduler.js');
const { toSql, addMinutes } = await import('../lib/time.js');
let server, base;

before(async () => {
  server = await start();
  base = `http://127.0.0.1:${server.address().port}`;
  // Mode manuel par défaut en production ; les tests vérifient aussi l'envoi automatique, réactivable
  const { updateSettings } = await import('../services/settingsService.js');
  await updateSettings({ whatsapp_auto: '1', wave_api_key: 'wave-test-key' }); // validation Wave automatique
});
after(async () => {
  server?.close();
  mockServer.close();
  pushServer.close();
  await pool.end();
});

const api = async (method, path, { token, body, headers = {} } = {}) => {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
};

const login = async (email, password) => {
  const r = await api('POST', '/auth/login', { body: { email, password } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data.token;
};

// Le client paie (ou abandonne) chez Wave, puis Wave prévient le site par webhook.
// Le serveur ne croit pas le webhook : il redemande l'état de la session à l'API Wave.
const ipn = (payment, type = 'sale_complete', { paidAmount } = {}) => {
  const s = [...waveSessions.values()].find((x) => x.client_reference === payment.ref_command);
  assert.ok(s, `session Wave introuvable pour ${payment.ref_command}`);
  if (type === 'sale_complete') Object.assign(s, { checkout_status: 'complete', payment_status: 'succeeded', amount: String(paidAmount ?? s.amount) });
  if (type === 'sale_canceled') Object.assign(s, { checkout_status: 'expired', payment_status: 'cancelled' });
  return api('POST', '/webhooks/wave', { body: { type: 'checkout.session.completed', data: { id: s.id, client_reference: s.client_reference } } });
};

const futureDay = (days) => {
  // Prochain jour ouvré (lundi–samedi) à J+days
  const d = new Date(Date.now() + days * 86400000);
  if (d.getUTCDay() === 0) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
};

const state = {};

test('comptes historiques : connexion par téléphone et par e-mail', async () => {
  state.legacyToken = await login('77 111 22 33', 'AncienMdp1');
  const byEmail = await login('awa@exemple.sn', 'AncienMdp1');
  const me = await api('GET', '/client/reservations', { token: byEmail });
  assert.equal(me.status, 200);
  assert.equal(me.data.reservations.length, 1, 'la réservation historique est rattachée au compte');
  assert.equal(me.data.reservations[0].payment_status, 'acompte');
});

test('inscription, doublon, connexion, profil', async () => {
  const reg = await api('POST', '/auth/register', { body: { first_name: 'Ibou', last_name: 'Fall', email: 'ibou@test.sn', password: 'MotDePasse1', phone: '77 222 33 44' } });
  assert.equal(reg.status, 201, JSON.stringify(reg.data));
  assert.equal(reg.data.user.role, 'client');
  const dup = await api('POST', '/auth/register', { body: { first_name: 'X', last_name: 'Y', email: 'IBOU@test.sn', password: 'MotDePasse1' } });
  assert.equal(dup.status, 409);
  const weak = await api('POST', '/auth/register', { body: { first_name: 'X', last_name: 'Y', email: 'weak@test.sn', password: 'court' } });
  assert.equal(weak.status, 400);
  state.client = await login('ibou@test.sn', 'MotDePasse1');
  const bad = await api('POST', '/auth/login', { body: { email: 'ibou@test.sn', password: 'mauvais1' } });
  assert.equal(bad.status, 401);
  const me = await api('GET', '/auth/me', { token: state.client });
  assert.equal(me.data.user.phone, '221772223344');
});

test('compte créé depuis d’anciennes réservations : récupéré à l’inscription', async () => {
  const r = await api('POST', '/auth/register', { body: { first_name: 'Moussa', last_name: 'Ndiaye', email: 'moussa@exemple.sn', password: 'Moussa2024' } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const list = await api('GET', '/client/reservations', { token: r.data.token });
  assert.equal(list.data.reservations.length, 2, 'historique retrouvé');
});

test('mot de passe oublié : lien à usage unique, sessions révoquées', async () => {
  const f = await api('POST', '/auth/forgot-password', { body: { email: 'ibou@test.sn' } });
  assert.equal(f.status, 200);
  const unknown = await api('POST', '/auth/forgot-password', { body: { email: 'inconnu@test.sn' } });
  assert.equal(unknown.status, 200, 'pas d’énumération des comptes');
  const [[row]] = await pool.query("SELECT COUNT(*) AS n FROM password_resets pr JOIN users u ON u.id = pr.user_id WHERE u.email = 'ibou@test.sn'");
  assert.equal(Number(row.n), 1);
  // Le lien réel n'est envoyé que par e-mail : on crée ici un jeton connu pour simuler le clic
  const token = crypto.randomBytes(32).toString('hex');
  const [[u]] = await pool.query("SELECT id FROM users WHERE email = 'ibou@test.sn'");
  await pool.query('INSERT INTO password_resets (user_id, token_hash, expires_at) VALUES (?, ?, UTC_TIMESTAMP() + INTERVAL 1 HOUR)', [u.id, crypto.createHash('sha256').update(token).digest('hex')]);
  const check = await api('GET', `/auth/reset-password/${token}`);
  assert.equal(check.data.valid, true);
  const reset = await api('POST', '/auth/reset-password', { body: { token, password: 'NouveauMdp2' } });
  assert.equal(reset.status, 200);
  const old = await api('GET', '/auth/me', { token: state.client });
  assert.equal(old.status, 401, 'ancienne session invalidée');
  const reuse = await api('POST', '/auth/reset-password', { body: { token, password: 'EncoreUn3' } });
  assert.equal(reuse.status, 400, 'lien à usage unique');
  state.client = await login('ibou@test.sn', 'NouveauMdp2');
});

test('Google : refus propre tant que GOOGLE_CLIENT_ID n’est pas configuré', async () => {
  const r = await api('POST', '/auth/google', { body: { credential: 'x' } });
  assert.equal(r.status, 503);
});

test('comptes initiaux et rôles', async () => {
  // Comptes fixés par la migration 012 : présents, actifs, mot de passe à changer à la première connexion
  const [staff] = await pool.query("SELECT role, email, must_change_password, is_active FROM users WHERE email IN ('papamatarndiaye@esp.sn', 'jeuss.beat@westafrecords.com') ORDER BY email DESC");
  assert.deepEqual(staff.map((u) => [u.role, u.must_change_password, u.is_active]), [['super_admin', 1, 1], ['admin', 1, 1]]);
  // Mot de passe de test pour le super admin (les vrais mots de passe ne figurent jamais dans les tests)
  const { hashPassword } = await import('../lib/password.js');
  await pool.query("UPDATE users SET password_hash = ?, must_change_password = 0 WHERE email = 'papamatarndiaye@esp.sn'", [hashPassword('SuperPass123')]);
  state.super = await login('papamatarndiaye@esp.sn', 'SuperPass123');
  const jeuss = await api('POST', '/admin/users', { token: state.super, body: { role: 'admin', first_name: 'Jeuss', email: 'jeuss@studio.test', password: 'JeussPass123' } });
  assert.equal(jeuss.status, 201);
  state.admin = await login('jeuss@studio.test', 'JeussPass123');
  // Jeuss ne peut pas créer d'administrateur ; le super admin oui
  const no = await api('POST', '/admin/users', { token: state.admin, body: { role: 'admin', first_name: 'A', email: 'a@studio.test' } });
  assert.equal(no.status, 403);
  const yes = await api('POST', '/admin/users', { token: state.super, body: { role: 'admin', first_name: 'Adjoint', email: 'adjoint@studio.test' } });
  assert.equal(yes.status, 201);
  assert.ok(yes.data.temporaryPassword);
  // Jeuss crée un ingénieur du son
  const eng = await api('POST', '/admin/users', { token: state.admin, body: { role: 'engineer', first_name: 'Pape', last_name: 'Sarr', email: 'pape@studio.test', phone: '77 999 88 77', password: 'Inge2024ok' } });
  assert.equal(eng.status, 201, JSON.stringify(eng.data));
  state.engineerId = eng.data.user.id;
  state.engineer = await login('pape@studio.test', 'Inge2024ok');
});

test('contrôle d’accès côté serveur', async () => {
  assert.equal((await api('GET', '/admin/dashboard')).status, 401);
  assert.equal((await api('GET', '/admin/dashboard', { token: state.client })).status, 403);
  assert.equal((await api('GET', '/admin/dashboard', { token: state.engineer })).status, 403, 'ingénieur : pas de tableau de bord financier');
  assert.equal((await api('GET', '/admin/payments', { token: state.engineer })).status, 403);
  assert.equal((await api('GET', '/admin/reservations', { token: state.engineer })).status, 403);
  assert.equal((await api('GET', '/engineer/sessions', { token: state.client })).status, 403);
  assert.equal((await api('GET', '/client/reservations', { token: state.engineer })).status, 403);
  const forged = await api('GET', '/admin/dashboard', { token: state.client.replace(/.$/, 'x') });
  assert.equal(forged.status, 401);
});

test('disponibilités publiques', async () => {
  const s = await api('GET', '/public/services');
  state.studio = s.data.services.find((x) => x.slug === 'enregistrement-studio');
  state.mixage = s.data.services.find((x) => x.slug === 'mixage');
  assert.ok(state.studio && state.mixage);
  const days = await api('GET', `/public/availability/days?service_id=${state.studio.id}&hours=2`);
  assert.equal(days.status, 200);
  const sunday = days.data.days.find((d) => new Date(`${d.date}T00:00:00Z`).getUTCDay() === 0);
  if (sunday) assert.equal(sunday.open, false, 'fermé le dimanche');
  state.day = futureDay(3);
  const slots = await api('GET', `/public/availability/slots?service_id=${state.studio.id}&hours=2&date=${state.day}`);
  assert.equal(slots.status, 200);
  assert.ok(slots.data.slots.length > 0);
  assert.equal(slots.data.slots[0].start, `${state.day} 08:00:00`);
  assert.ok(!slots.data.slots.some((x) => x.start === `${state.day} 23:00:00`), 'une session de 2 h ne peut pas commencer à 23 h');
});

test('réservation + paiement Wave + notifications WhatsApp', async () => {
  const before = sent.whatsapp.length;
  const r = await api('POST', '/client/reservations', { token: state.client, body: { service_id: state.studio.id, start: `${state.day} 10:00`, hours: 2, payment_option: 'deposit', message: 'Enregistrement voix' } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.amountNow, 30000, 'acompte 50 %');
  assert.equal(r.data.provider, 'wave');
  assert.match(r.data.redirectUrl, /^https:\/\/pay\.wave\.test\//);
  state.resId = r.data.reservation.id;
  const pay = sent.paytech.at(-1);
  assert.equal(pay.item_price, 30000, 'le montant exact est demandé à Wave');
  assert.equal(pay.currency, 'XOF');
  assert.match(pay.success_url, /^https:\/\/site\.test\/paiement\/retour\?/);
  assert.ok(!sent.wave.some((x) => x.unexpected_paytech), 'PayTech n’est plus jamais appelé');

  // Rien n'est bloqué tant que le paiement n'est pas confirmé : un autre client peut encore tenter sa chance
  const [noLock] = await pool.query('SELECT COUNT(*) AS n FROM slot_locks WHERE reservation_id = ?', [state.resId]);
  assert.equal(Number(noLock[0].n), 0, 'aucune heure bloquée sans paiement');
  const cal = await api('GET', `/admin/calendar?from=${state.day}&to=${state.day}`, { token: state.admin });
  assert.ok(!cal.data.reservations.some((x) => x.id === state.resId), 'réservation non payée absente du planning');
  const other = await api('POST', '/client/reservations', { token: state.legacyToken, body: { service_id: state.studio.id, start: `${state.day} 11:00`, hours: 1 } });
  assert.equal(other.status, 201, JSON.stringify(other.data));

  // Faux webhook alors que Wave n'a rien encaissé : rien n'est validé
  const fake = await api('POST', '/webhooks/wave', { body: { type: 'checkout.session.completed', data: { client_reference: pay.ref_command } } });
  assert.equal(fake.status, 200);
  const [[notPaid]] = await pool.query('SELECT statut, montant_paye FROM reservations WHERE id = ?', [state.resId]);
  assert.equal(notPaid.statut, 'en_attente', 'pas de validation sans paiement confirmé par Wave');
  assert.equal(Number(notPaid.montant_paye), 0);
  // Ancienne adresse PayTech : désactivée
  assert.equal((await api('POST', '/ipn', { body: { type_event: 'sale_complete', ref_command: pay.ref_command, item_price: 30000 } })).status, 410);

  const ok = await ipn(pay);
  assert.equal(ok.status, 200);
  const again = await ipn(pay);
  assert.equal(again.status, 200, 'webhook rejoué sans effet');
  const [[res]] = await pool.query('SELECT statut, payment_status, montant_paye, session_status FROM reservations WHERE id = ?', [state.resId]);
  assert.deepEqual(res, { statut: 'confirmee', payment_status: 'acompte', montant_paye: 30000, session_status: 'planifiee' });
  // Le premier payé obtient l'heure : la tentative non payée de l'autre client est close
  const [[lost]] = await pool.query('SELECT statut FROM reservations WHERE id = ?', [other.data.reservation.id]);
  assert.equal(lost.statut, 'expiree');
  const resume = await api('POST', `/client/reservations/${other.data.reservation.id}/resume-payment`, { token: state.legacyToken });
  assert.equal(resume.status, 400);
  const taken = await api('POST', '/client/reservations', { token: state.legacyToken, body: { service_id: state.studio.id, start: `${state.day} 11:00`, hours: 1 } });
  assert.ok([400, 409].includes(taken.status), 'créneau payé non réservable');

  const msgs = sent.whatsapp.slice(before);
  const toJeuss = msgs.find((m) => m.to === '221778600482');
  assert.ok(toJeuss, 'Jeuss notifié sur WhatsApp');
  assert.equal(toJeuss.template.name, 'studio_alerte_admin');
  const details = toJeuss.template.components[0].parameters[1].text;
  assert.match(details, /Ibou Fall/);
  assert.match(details, /\+221772223344/);
  assert.match(details, /10h00 – 12h00/);
  assert.ok(msgs.find((m) => m.to === '221772223344'), 'client notifié');
  assert.equal(msgs.filter((m) => m.to === '221778600482').length, 1, 'pas de doublon malgré l’IPN rejouée');

  const n = await api('GET', '/admin/notifications', { token: state.admin });
  assert.ok(n.data.notifications.some((x) => x.type === 'booking_new'));
});

test('concurrence : seul le premier paiement confirmé obtient le créneau', async () => {
  const day = futureDay(4);
  const [a, b] = await Promise.all([
    api('POST', '/client/reservations', { token: state.client, body: { service_id: state.studio.id, start: `${day} 15:00`, hours: 2, payment_option: 'full' } }),
    api('POST', '/client/reservations', { token: state.legacyToken, body: { service_id: state.studio.id, start: `${day} 16:00`, hours: 1, payment_option: 'full' } })
  ]);
  assert.equal(a.status, 201, JSON.stringify(a.data));
  assert.equal(b.status, 201, JSON.stringify(b.data));
  const payOf = async (id) => {
    const [[p]] = await pool.query("SELECT ref_command, amount FROM payments WHERE reservation_id = ? AND kind = 'initial'", [id]);
    return { ref_command: p.ref_command, item_price: Number(p.amount) };
  };
  const ids = [a.data.reservation.id, b.data.reservation.id];
  state.raceIds = ids;
  await Promise.all([ipn(await payOf(ids[0])), ipn(await payOf(ids[1]))]);
  const [rows] = await pool.query('SELECT id, statut FROM reservations WHERE id IN (?, ?)', ids);
  const statuses = rows.map((r) => r.statut).sort();
  assert.deepEqual(statuses, ['a_traiter', 'confirmee'], JSON.stringify(rows));
  const winner = rows.find((r) => r.statut === 'confirmee').id;
  const [locks] = await pool.query('SELECT reservation_id FROM slot_locks WHERE slot_start = ?', [`${day} 16:00:00`]);
  assert.deepEqual(locks.map((l) => l.reservation_id), [winner]);
  const [loserLocks] = await pool.query('SELECT COUNT(*) AS n FROM slot_locks WHERE reservation_id = ?', [ids.find((x) => x !== winner)]);
  assert.equal(Number(loserLocks[0].n), 0);
});

test('dates passées : jamais proposées ni réservables', async () => {
  const svc = state.studio;
  const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const days = await api('GET', `/public/availability/days?service_id=${svc.id}&hours=1&from=${yesterday}`);
  assert.ok(days.data.days.every((d) => d.date >= new Date().toISOString().slice(0, 10)), 'aucun jour passé');
  const slots = await api('GET', `/public/availability/slots?service_id=${svc.id}&hours=1&date=${yesterday}`);
  assert.equal(slots.data.slots.length, 0);
  const r = await api('POST', '/client/reservations', { token: state.client, body: { service_id: svc.id, start: `${yesterday} 10:00`, hours: 1 } });
  assert.equal(r.status, 400);

  // Paiement abandonné chez Wave : réservation immédiatement non validée
  const b = await api('POST', '/client/reservations', { token: state.client, body: { service_id: svc.id, start: `${futureDay(11)} 10:00`, hours: 1, payment_option: 'full' } });
  assert.equal(b.status, 201, JSON.stringify(b.data));
  await ipn(sent.paytech.at(-1), 'sale_canceled');
  const [[c]] = await pool.query('SELECT statut FROM reservations WHERE id = ?', [b.data.reservation.id]);
  assert.equal(c.statut, 'expiree');
});

test('report : libère l’ancien créneau, bloque le nouveau, limite des 2 h', async () => {
  const before = sent.whatsapp.length;
  const r = await api('POST', `/client/reservations/${state.resId}/reschedule`, { token: state.client, body: { start: `${state.day} 14:00` } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.reservation.start_at, `${state.day} 14:00:00`);
  const [locks] = await pool.query('SELECT slot_start FROM slot_locks WHERE reservation_id = ? ORDER BY slot_start', [state.resId]);
  assert.deepEqual(locks.map((l) => l.slot_start), [`${state.day} 14:00:00`, `${state.day} 15:00:00`]);
  const freed = await api('GET', `/public/availability/slots?service_id=${state.studio.id}&hours=2&date=${state.day}`);
  assert.equal(freed.data.slots.find((s) => s.start === `${state.day} 10:00:00`).available, true, 'ancien créneau libéré');
  assert.ok(sent.whatsapp.slice(before).some((m) => m.to === '221778600482'), 'Jeuss informé du report');

  // Un autre client ne peut pas reporter cette réservation
  const notMine = await api('POST', `/client/reservations/${state.resId}/reschedule`, { token: state.legacyToken, body: { start: `${state.day} 18:00` } });
  assert.equal(notMine.status, 404);

  // À moins de 2 h : bloqué
  const soon = toSql(new Date(Date.now() + 90 * 60000)).slice(0, 13) + ':00:00';
  await pool.query('DELETE FROM slot_locks WHERE reservation_id = ?', [state.resId]);
  await pool.query('UPDATE reservations SET start_at = ?, end_at = ? WHERE id = ?', [soon, addMinutes(soon, 120), state.resId]);
  const late = await api('POST', `/client/reservations/${state.resId}/reschedule`, { token: state.client, body: { start: `${futureDay(6)} 10:00` } });
  assert.equal(late.status, 403);
  const list = await api('GET', `/client/reservations/${state.resId}`, { token: state.client });
  assert.equal(list.data.reservation.can_reschedule, false);
});

test('ingénieur : affectation, aucune donnée financière', async () => {
  // Session à J+5 attribuée à l'ingénieur
  const day = futureDay(8);
  const r = await api('POST', '/admin/reservations', { token: state.admin, body: { service_id: state.studio.id, start: `${day} 14:00`, hours: 3, nom: 'Client Studio', telephone: '77 555 44 33', engineer_id: state.engineerId } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  state.engRes = r.data.reservation;
  assert.equal(state.engRes.montant_total, 90000);
  // Même saisie par l'admin, une session n'est validée qu'avec un paiement
  assert.equal(state.engRes.statut, 'en_attente');
  const [noLock] = await pool.query('SELECT COUNT(*) AS n FROM slot_locks WHERE reservation_id = ?', [state.engRes.id]);
  assert.equal(Number(noLock[0].n), 0, 'aucune heure bloquée sans paiement');
  assert.equal((await api('GET', '/engineer/sessions', { token: state.engineer })).data.sessions.length, 0);
  const forced = await api('PATCH', `/admin/reservations/${state.engRes.id}`, { token: state.admin, body: { statut: 'confirmee' } });
  assert.equal(forced.status, 400, 'confirmation sans paiement refusée');
  assert.equal((await api('POST', `/admin/reservations/${state.engRes.id}/validate-cash`, { token: state.admin })).status, 400);
  // L'admin déclare l'acompte reçu : le système valide la réservation et bloque les heures
  const tooMuch = await api('POST', `/admin/reservations/${state.engRes.id}/declare-payment`, { token: state.admin, body: { amount: 100000 } });
  assert.equal(tooMuch.status, 400);
  const dep = await api('POST', `/admin/reservations/${state.engRes.id}/declare-payment`, { token: state.admin, body: { amount: 45000 } });
  assert.equal(dep.status, 200, JSON.stringify(dep.data));
  assert.equal(dep.data.reservation.statut, 'confirmee');
  assert.equal(dep.data.reservation.payment_status, 'acompte');
  assert.equal(dep.data.reservation.session_status, 'planifiee');
  const [locked] = await pool.query('SELECT COUNT(*) AS n FROM slot_locks WHERE reservation_id = ?', [state.engRes.id]);
  assert.equal(Number(locked[0].n), 3);
  assert.equal((await api('POST', `/admin/reservations/${state.engRes.id}/declare-payment`, { token: state.admin, body: { amount: 45000 } })).status, 400, 'pas de double déclaration');

  const list = await api('GET', '/engineer/sessions', { token: state.engineer });
  assert.equal(list.status, 200);
  assert.equal(list.data.sessions.length, 1);
  const s = list.data.sessions[0];
  const json = JSON.stringify(list.data);
  for (const forbiddenKey of ['montant_total', 'montant_paye', 'solde', 'payment_status', 'type_paiement', 'price']) {
    assert.ok(!(forbiddenKey in s), `champ financier exposé : ${forbiddenKey}`);
    assert.ok(!json.includes(`"${forbiddenKey}"`), `champ financier exposé : ${forbiddenKey}`);
  }
  assert.equal(s.autorisee_a_commencer, false);
  const detail = await api('GET', `/engineer/sessions/${state.engRes.id}`, { token: state.engineer });
  assert.ok(!JSON.stringify(detail.data).includes('90000'), 'aucun montant dans le détail');
  const other = await api('GET', `/engineer/sessions/${state.resId}`, { token: state.engineer });
  assert.equal(other.status, 404, 'session non attribuée inaccessible');
  const notif = await api('GET', '/engineer/notifications', { token: state.engineer });
  assert.ok(notif.data.notifications.some((n) => n.type === 'session_assigned'));
  assert.ok(!JSON.stringify(notif.data).match(/FCFA|payé/), 'notifications sans montant');

  // Démarrage interdit tant que le paiement n'est pas confirmé
  const start = await api('POST', `/engineer/sessions/${state.engRes.id}/status`, { token: state.engineer, body: { status: 'en_cours' } });
  assert.equal(start.status, 403);
});

test('paiement en espèces : demande, notification Jeuss, validation, « Autorisée à commencer »', async () => {
  const [[{ action_token }]] = await pool.query('SELECT action_token FROM reservations WHERE id = ?', [state.engRes.id]);
  const page = await api('GET', `/actions/${action_token}`);
  assert.equal(page.data.reservation.amount_due, 45000, 'solde après l’acompte');
  const before = sent.whatsapp.length;
  const cash = await api('POST', `/actions/${action_token}/pay-cash`);
  assert.equal(cash.status, 200);
  assert.equal(cash.data.reservation.payment_status, 'en_attente_validation');
  assert.ok(sent.whatsapp.slice(before).some((m) => m.to === '221778600482' && /espèces/.test(JSON.stringify(m))), 'Jeuss notifié (WhatsApp)');
  const pending = await api('GET', '/admin/payments?status=awaiting_validation', { token: state.admin });
  assert.equal(pending.data.payments.length, 1);

  const v = await api('POST', `/admin/reservations/${state.engRes.id}/validate-cash`, { token: state.admin });
  assert.equal(v.status, 200);
  assert.equal(v.data.reservation.payment_status, 'paye');
  assert.equal(v.data.reservation.session_status, 'autorisee');
  const again = await api('POST', `/admin/reservations/${state.engRes.id}/validate-cash`, { token: state.admin });
  assert.equal(again.status, 400);

  const s = await api('GET', `/engineer/sessions/${state.engRes.id}`, { token: state.engineer });
  assert.equal(s.data.session.autorisee_a_commencer, true);
  assert.equal((await api('POST', `/engineer/sessions/${state.engRes.id}/status`, { token: state.engineer, body: { status: 'en_cours' } })).status, 200);
  const done = await api('POST', `/engineer/sessions/${state.engRes.id}/status`, { token: state.engineer, body: { status: 'terminee' } });
  assert.equal(done.data.session.statut, 'terminee');
});

test('solde en ligne via le lien de paiement', async () => {
  const [[{ action_token }]] = await pool.query('SELECT action_token FROM reservations WHERE id = ?', [state.resId]);
  const r = await api('POST', `/actions/${action_token}/pay-online`);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const pay = sent.paytech.at(-1);
  assert.equal(pay.item_price, 30000, 'montant restant uniquement');
  await ipn(pay);
  const [[res]] = await pool.query('SELECT payment_status, session_status, montant_paye FROM reservations WHERE id = ?', [state.resId]);
  assert.deepEqual(res, { payment_status: 'paye', session_status: 'autorisee', montant_paye: 60000 });
});

test('rappel 2 h avant et lien de paiement 10 min avant (sans doublon)', async () => {
  // Le test tourne à toute heure : on ouvre le studio 24 h/24 via l'API des horaires
  const hours = await api('PUT', '/admin/hours', { token: state.admin, body: { hours: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, is_open: true, open_time: '00:00', close_time: '24:00' })) } });
  assert.equal(hours.status, 200, JSON.stringify(hours.data));
  // Réservation confirmée qui commence dans 100 min, solde restant dû
  // Heure pleine située entre 60 et 120 min dans le futur
  const startAt = toSql(new Date(Math.ceil(Date.now() / 3600000) * 3600000 + 3600000)).slice(0, 16) + ':00';
  const r = await api('POST', '/admin/reservations', { token: state.admin, body: { service_id: state.studio.id, start: startAt, hours: 1, nom: 'Rappel Test', telephone: '77 123 45 67', payment_received: 'deposit', amount_received: 15000 } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.reservation.statut, 'confirmee', 'acompte déclaré à la création');
  assert.equal(r.data.reservation.montant_paye, 15000);
  await pool.query('UPDATE reservations SET created_at = UTC_TIMESTAMP() - INTERVAL 1 DAY WHERE id = ?', [r.data.reservation.id]);
  const before = sent.whatsapp.length;
  assert.equal(await runReminders(), 1);
  assert.equal(await runReminders(), 0, 'pas de second rappel');
  const reminder = sent.whatsapp.slice(before).find((m) => m.template?.name === 'studio_rappel_session');
  assert.ok(reminder);
  assert.equal(reminder.to, '221771234567');
  assert.equal(reminder.template.components[0].parameters[0].text, 'Rappel');
  const payload = reminder.template.components[1].parameters[0].payload;
  assert.match(payload, /^PRESENCE_OK:[a-f0-9]{48}$/);

  // Réponse « Confirmer ma présence » via le webhook signé
  const body = JSON.stringify({ entry: [{ changes: [{ value: { messages: [{ id: 'wamid.in.1', from: '221771234567', type: 'button', button: { payload, text: 'Confirmer ma présence' } }] } }] }] });
  const badSig = await fetch(`${base}/webhooks/whatsapp`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': 'sha256=00' }, body });
  assert.equal(badSig.status, 401);
  const sig = 'sha256=' + crypto.createHmac('sha256', 'wa-app-secret').update(body).digest('hex');
  const ok = await fetch(`${base}/webhooks/whatsapp`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sig }, body });
  assert.equal(ok.status, 200);
  await new Promise((r2) => setTimeout(r2, 300));
  await fetch(`${base}/webhooks/whatsapp`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sig }, body }); // rejoué
  await new Promise((r2) => setTimeout(r2, 300));
  const [[p]] = await pool.query('SELECT presence_status FROM reservations WHERE id = ?', [r.data.reservation.id]);
  assert.equal(p.presence_status, 'confirmee');
  const [[{ n }]] = await pool.query("SELECT COUNT(*) AS n FROM whatsapp_messages WHERE kind = 'reply_presence_ok'");
  assert.equal(Number(n), 1, 'webhook rejoué traité une seule fois');

  // Lien de paiement 10 min avant
  const soon = toSql(new Date(Date.now() + 8 * 60000)).slice(0, 16) + ':00';
  await pool.query('DELETE FROM slot_locks WHERE reservation_id = ?', [r.data.reservation.id]);
  await pool.query('UPDATE reservations SET start_at = ?, end_at = ? WHERE id = ?', [soon, addMinutes(soon, 60), r.data.reservation.id]);
  const b2 = sent.whatsapp.length;
  assert.equal(await runPaymentLinks(), 1);
  assert.equal(await runPaymentLinks(), 0);
  const link = sent.whatsapp.slice(b2).find((m) => m.template?.name === 'studio_lien_paiement');
  assert.ok(link);
  assert.match(link.template.components[0].parameters[1].text, /15 000 FCFA/);
  assert.equal(link.template.components[1].sub_type, 'url');
});

test('vérification du webhook Meta', async () => {
  const ok = await fetch(`${base}/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=wa-verify&hub.challenge=42`);
  assert.equal(await ok.text(), '42');
  const ko = await fetch(`${base}/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=faux&hub.challenge=42`);
  assert.equal(ko.status, 403);
});

test('numéro WhatsApp de Jeuss modifiable depuis les paramètres', async () => {
  const bad = await api('PUT', '/admin/settings', { token: state.admin, body: { whatsapp_admin_number: 'abc' } });
  assert.equal(bad.status, 400);
  const r = await api('PUT', '/admin/settings', { token: state.admin, body: { whatsapp_admin_number: '+221 70 000 11 22' } });
  assert.equal(r.status, 200);
  const before = sent.whatsapp.length;
  const res = await api('POST', `/admin/reservations/${state.resId}/cancel`, { token: state.admin, body: { reason: 'Test' } });
  assert.equal(res.status, 200);
  assert.ok(sent.whatsapp.slice(before).some((m) => m.to === '221700001122'), 'notification envoyée au nouveau numéro');
  const [locks] = await pool.query('SELECT * FROM slot_locks WHERE reservation_id = ?', [state.resId]);
  assert.equal(locks.length, 0, 'créneau libéré à l’annulation');
});

test('tableau de bord : chiffres réels, finances réservées aux admins', async () => {
  const d = await api('GET', '/admin/dashboard', { token: state.admin });
  assert.equal(d.status, 200);
  assert.ok(d.data.finance, 'Jeuss voit les finances');
  assert.ok(d.data.reservations.total >= 5);
  assert.equal(d.data.activeEngineers, 1);
  assert.ok(d.data.finance.collected >= 90000);
  const o = await api('GET', '/engineer/overview', { token: state.engineer });
  assert.ok(!JSON.stringify(o.data).includes('montant'));
});

test('services, équipements et galerie gérés par l’admin, visibles publiquement', async () => {
  const s = await api('PATCH', `/admin/services/${state.mixage.id}`, { token: state.admin, body: { price: 160000, is_featured: false } });
  assert.equal(s.data.service.price, 160000);
  const off = await api('PATCH', `/admin/services/${state.mixage.id}`, { token: state.admin, body: { is_active: false } });
  assert.equal(off.status, 200);
  assert.ok(!(await api('GET', '/public/services')).data.services.some((x) => x.id === state.mixage.id), 'service désactivé masqué');
  await api('PATCH', `/admin/services/${state.mixage.id}`, { token: state.admin, body: { is_active: true } });
  const del = await api('DELETE', `/admin/services/${state.studio.id}`, { token: state.admin });
  assert.equal(del.status, 409, 'service lié à des réservations non supprimable');

  const eq = await api('GET', '/admin/equipment', { token: state.admin });
  const first = eq.data.equipment[0];
  await api('PATCH', `/admin/equipment/${first.id}`, { token: state.admin, body: { is_featured: true, description: 'Micro statique de référence' } });
  const pub = await api('GET', '/public/equipment?featured=1');
  assert.equal(pub.data.equipment.length, 1);
  await api('PATCH', `/admin/equipment/${first.id}`, { token: state.admin, body: { is_public: false } });
  assert.equal((await api('GET', '/public/equipment?featured=1')).data.equipment.length, 0, 'équipement masqué');

  // Import d'une vraie image PNG (1×1)
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da6364f8cf000000040001021e0b8b0000000049454e44ae426082', 'hex');
  const form = new FormData();
  form.append('photos', new Blob([png], { type: 'image/png' }), 'studio.png');
  form.append('title', 'Cabine');
  const up = await fetch(`${base}/admin/gallery`, { method: 'POST', headers: { Authorization: `Bearer ${state.admin}` }, body: form });
  assert.equal(up.status, 201);
  const photo = (await up.json()).photos[0];
  const img = await fetch(base + photo.url);
  assert.equal(img.status, 200);
  assert.equal(img.headers.get('cross-origin-resource-policy'), 'cross-origin');
  const fakeImg = new FormData();
  fakeImg.append('photos', new Blob([Buffer.from('pas une image')], { type: 'image/png' }), 'x.png');
  assert.equal((await fetch(`${base}/admin/gallery`, { method: 'POST', headers: { Authorization: `Bearer ${state.admin}` }, body: fakeImg })).status, 400);
  assert.equal((await api('GET', '/public/gallery')).data.photos.length, 1);
  const engUp = await fetch(`${base}/admin/gallery`, { method: 'POST', headers: { Authorization: `Bearer ${state.engineer}` }, body: form });
  assert.equal(engUp.status, 403);
});

test('désactivation d’un compte : sessions révoquées', async () => {
  const r = await api('PATCH', `/admin/users/${state.engineerId}`, { token: state.admin, body: { is_active: false } });
  assert.equal(r.status, 200);
  assert.equal((await api('GET', '/engineer/sessions', { token: state.engineer })).status, 401);
  const del = await api('DELETE', `/admin/users/${state.engineerId}`, { token: state.admin });
  assert.equal(del.status, 409, 'compte lié à des sessions conservé');
});

test('factures : émission, numérotation, cloisonnement', async () => {
  const all = await api('GET', '/admin/invoices', { token: state.admin });
  assert.equal(all.status, 200);
  const numbers = all.data.invoices.map((i) => i.number);
  assert.ok(numbers.length >= 4, `factures émises : ${numbers.length}`);
  assert.ok(numbers.every((n) => /^WR-\d{4}-\d{4}$/.test(n)), numbers.join(','));
  assert.equal(new Set(numbers).size, numbers.length, 'numéros uniques');

  // Réservation historique (acompte) : facture créée par la migration, partiellement payée
  const legacy = await api('GET', '/client/invoices', { token: state.legacyToken });
  legacy.data.invoices = legacy.data.invoices.filter((i) => !state.raceIds.includes(i.reservation_id)); // hors test de concurrence
  assert.equal(legacy.data.invoices.length, 1);
  assert.equal(legacy.data.invoices[0].paid, 30000);
  assert.equal(legacy.data.invoices[0].status, 'partielle');

  // Client : acompte + solde en ligne (réservation annulée ensuite dans les tests)
  const mine = await api('GET', '/client/invoices', { token: state.client });
  const inv = mine.data.invoices.find((i) => i.reservation_id === state.resId);
  assert.ok(inv, 'facture du client');
  const detail = await api('GET', `/client/invoices/${inv.id}`, { token: state.client });
  assert.equal(detail.data.invoice.paid, 60000);
  assert.equal(detail.data.invoice.payments.length, 2);
  assert.equal(detail.data.invoice.lines[0].quantity, 2);
  assert.equal(detail.data.invoice.lines[0].unit_price, 30000);

  // Un client ne voit pas la facture d'un autre ; ni client ni ingénieur n'accèdent à la liste admin
  assert.equal((await api('GET', `/client/invoices/${inv.id}`, { token: state.legacyToken })).status, 404);
  assert.equal((await api('GET', '/admin/invoices', { token: state.client })).status, 403);

  // Paiement en espèces validé : facture soldée
  const cash = all.data.invoices.find((i) => i.reservation_id === state.engRes.id);
  assert.ok(cash);
  const c = await api('GET', `/admin/invoices/${cash.id}`, { token: state.admin });
  assert.equal(c.data.invoice.status, 'payee');
  assert.match(c.data.invoice.payments[0].label, /Espèces/);

  // Émission manuelle refusée sans encaissement
  const day = futureDay(9);
  const r = await api('POST', '/admin/reservations', { token: state.admin, body: { service_id: state.studio.id, start: `${day} 12:00`, hours: 1, nom: 'Sans paiement', telephone: '77 000 11 22' } });
  assert.equal((await api('POST', `/admin/reservations/${r.data.reservation.id}/invoice`, { token: state.admin })).status, 400);
  // Paiement intégral déclaré à la création : réservation validée, mais pas sur un créneau déjà payé
  const full = await api('POST', '/admin/reservations', { token: state.admin, body: { service_id: state.studio.id, start: `${day} 12:00`, hours: 1, nom: 'Payé cash', telephone: '77 000 11 23', payment_received: 'full' } });
  assert.equal(full.status, 201, JSON.stringify(full.data));
  assert.deepEqual([full.data.reservation.statut, full.data.reservation.payment_status, full.data.reservation.session_status], ['confirmee', 'paye', 'autorisee']);
  const clash = await api('POST', `/admin/reservations/${r.data.reservation.id}/declare-payment`, { token: state.admin, body: {} });
  assert.ok([400, 409].includes(clash.status), 'créneau déjà payé par un autre client');
  const [[still]] = await pool.query('SELECT statut, montant_paye FROM reservations WHERE id = ?', [r.data.reservation.id]);
  assert.deepEqual(still, { statut: 'expiree', montant_paye: 0 }, 'réservation non payée close quand le créneau est payé par un autre');
  // Suppression par l'admin : réservations non payées oui, réservation payée non
  assert.equal((await api('DELETE', `/admin/reservations/${r.data.reservation.id}`, { token: state.admin })).status, 200);
  const pend = await api('POST', '/admin/reservations', { token: state.admin, body: { service_id: state.studio.id, start: `${day} 15:00`, hours: 1, nom: 'Jamais payé', telephone: '77 000 11 24' } });
  assert.equal(pend.data.reservation.statut, 'en_attente');
  assert.equal((await api('DELETE', `/admin/reservations/${pend.data.reservation.id}`, { token: state.admin })).status, 200);
  const [gone] = await pool.query('SELECT id FROM reservations WHERE id IN (?, ?)', [r.data.reservation.id, pend.data.reservation.id]);
  assert.equal(gone.length, 0);
  assert.equal((await api('DELETE', `/admin/reservations/${full.data.reservation.id}`, { token: state.admin })).status, 400, 'réservation payée non supprimable');
});

test('factures : téléchargement PDF (client, admin) et contrôle d’accès', async () => {
  const mine = await api('GET', '/client/invoices', { token: state.client });
  const inv = mine.data.invoices[0];
  const get = (path, token) => fetch(base + path, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  const r = await get(`/client/invoices/${inv.id}/pdf`, state.client);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'application/pdf');
  assert.match(r.headers.get('content-disposition'), new RegExp(`facture-${inv.number}\.pdf`));
  const bytes = Buffer.from(await r.arrayBuffer());
  assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
  assert.equal((await get(`/client/invoices/${inv.id}/pdf`, state.legacyToken)).status, 404, 'facture d’un autre client');
  assert.equal((await get(`/client/invoices/${inv.id}/pdf`)).status, 401);
  assert.equal((await get(`/admin/invoices/${inv.id}/pdf`, state.admin)).status, 200, 'Jeuss');
  assert.equal((await get(`/admin/invoices/${inv.id}/pdf`, state.super)).status, 200, 'super admin');
  assert.equal((await get(`/admin/invoices/${inv.id}/pdf`, state.client)).status, 403);
});

test('sécurité paiement : PayTech désactivé, montant Wave inférieur refusé', async () => {
  const day = futureDay(13);
  const svc = (await api('GET', '/public/services')).data.services.find((s) => s.slug === 'enregistrement-studio');
  const r = await api('POST', '/client/reservations', { token: state.client, body: { service_id: svc.id, start: `${day} 10:00`, hours: 1, payment_option: 'full' } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const req = sent.paytech[sent.paytech.length - 1];
  assert.equal(req.item_price, r.data.amountNow, 'le vrai montant est demandé');

  // IPN PayTech correctement signée (clés volées) : ignorée
  const key = process.env.PAYTECH_API_KEY, secret = process.env.PAYTECH_API_SECRET;
  const hmac = crypto.createHmac('sha256', secret).update(`${req.item_price}|${req.ref_command}|${key}`).digest('hex');
  const res = await api('POST', '/ipn', { body: { type_event: 'sale_complete', ref_command: req.ref_command, item_price: req.item_price, payment_method: 'Wave', hmac_compute: hmac } });
  assert.equal(res.status, 410);

  // Wave a encaissé moins que prévu : rien n'est validé
  await ipn(req, 'sale_complete', { paidAmount: req.item_price - 1000 });
  const [[p]] = await pool.query('SELECT status FROM payments WHERE ref_command = ?', [req.ref_command]);
  assert.equal(p.status, 'failed', 'paiement incomplet non comptabilisé');
  const [[row]] = await pool.query('SELECT montant_paye, statut FROM reservations WHERE id = ?', [r.data.reservation.id]);
  assert.equal(Number(row.montant_paye), 0, 'rien n’est marqué payé');
  assert.notEqual(row.statut, 'confirmee');
});

test('Orange Money retiré (Wave seul) et onglet Validations : approuver valide, refuser n’encaisse rien', async () => {
  const svc = (await api('GET', '/public/services')).data.services.find((s) => s.slug === 'enregistrement-studio');
  const before = sent.whatsapp.length;
  // 1. Orange Money demandé : ignoré, seul Wave est proposé. En attente, rien de bloqué
  const a = await api('POST', '/client/reservations', { token: state.client, body: { service_id: svc.id, start: `${futureDay(16)} 10:00`, hours: 1, payment_option: 'full', payment_method: 'orange_money' } });
  assert.equal(a.status, 201, JSON.stringify(a.data));
  assert.equal(a.data.provider, 'wave', 'Orange Money n’est plus proposé');
  assert.ok(!a.data.number);
  assert.equal(a.data.amount, a.data.amountNow);
  assert.ok(a.data.redirectUrl, 'redirection Wave');
  assert.ok(!sent.whatsapp.slice(before).some((m) => /Orange Money/.test(JSON.stringify(m))), 'plus aucune mention d’Orange Money');
  const [[lockA]] = await pool.query('SELECT COUNT(*) AS n FROM slot_locks WHERE reservation_id = ?', [a.data.reservation.id]);
  assert.equal(Number(lockA.n), 0, 'aucun créneau bloqué sans paiement vérifié');
  const mine = await api('GET', '/client/reservations', { token: state.client });
  assert.ok(mine.data.reservations.some((x) => x.id === a.data.reservation.id && x.statut === 'en_attente'), 'visible dans l’espace client');

  // 2. Une seconde réservation, payée « nulle part »
  const b = await api('POST', '/client/reservations', { token: state.client, body: { service_id: svc.id, start: `${futureDay(16)} 14:00`, hours: 1, payment_option: 'full', payment_method: 'orange_money' } });
  assert.equal(b.status, 201, JSON.stringify(b.data));

  // 3. Onglet Validations : les deux y figurent, avec le moyen de paiement
  const v = await api('GET', '/admin/validations', { token: state.admin });
  assert.equal(v.status, 200);
  const itemA = v.data.items.find((x) => x.reservation_id === a.data.reservation.id);
  assert.ok(itemA && itemA.method !== 'orange_money' && itemA.type === 'initial', JSON.stringify(itemA));
  assert.ok(v.data.items.some((x) => x.reservation_id === b.data.reservation.id));
  assert.equal((await api('GET', '/admin/validations', { token: state.client })).status, 403);

  // 4. Approuver : le système valide et bloque le créneau
  const ok = await api('POST', `/admin/reservations/${a.data.reservation.id}/declare-payment`, { token: state.admin, body: { amount: a.data.amountNow } });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.reservation.statut, 'confirmee');
  const [[lockA2]] = await pool.query('SELECT COUNT(*) AS n FROM slot_locks WHERE reservation_id = ?', [a.data.reservation.id]);
  assert.equal(Number(lockA2.n), 1);

  // 5. Refuser : réservation close, rien d'encaissé, client prévenu
  const no = await api('POST', `/admin/reservations/${b.data.reservation.id}/payment-not-received`, { token: state.admin });
  assert.equal(no.status, 200, JSON.stringify(no.data));
  assert.equal(no.data.reservation.statut, 'annulee');
  assert.equal(Number(no.data.reservation.montant_paye), 0);
  assert.equal((await api('POST', `/admin/reservations/${b.data.reservation.id}/declare-payment`, { token: state.admin })).status, 400, 'plus validable une fois refusée');
  const after = (await api('GET', '/admin/validations', { token: state.admin })).data.items;
  assert.ok(!after.some((x) => [a.data.reservation.id, b.data.reservation.id].includes(x.reservation_id)), 'retirées de la file');
});

test('lien Wave direct : « J’ai payé » ne valide rien, Jeuss vérifie puis valide ou refuse', async () => {
  const prev = process.env.WAVE_FORCE_AUTO;
  process.env.WAVE_FORCE_AUTO = '0';
  try {
    const svc = (await api('GET', '/public/services')).data.services.find((s) => s.slug === 'enregistrement-studio');
    const book = (hour) => api('POST', '/client/reservations', { token: state.client, body: { service_id: svc.id, start: `${futureDay(19)} ${hour}`, hours: 1, payment_option: 'full' } });
    const locks = async (id) => Number((await pool.query('SELECT COUNT(*) AS n FROM slot_locks WHERE reservation_id = ?', [id]))[0][0].n);

    // 1. Réservation : lien Wave, aucun créneau bloqué, délai de 20 minutes
    const a = await book('10:00');
    assert.equal(a.status, 201, JSON.stringify(a.data));
    assert.equal(a.data.auto, false);
    assert.match(a.data.redirectUrl, /^https:\/\/pay\.wave\.com\//);
    const id = a.data.reservation.id;
    assert.equal(await locks(id), 0, 'aucun créneau bloqué sans paiement vérifié');
    const [[h]] = await pool.query('SELECT hold_expires_at FROM reservations WHERE id = ?', [id]);
    assert.ok(h.hold_expires_at, 'expiration automatique si rien n’est payé');
    let mine = (await api('GET', `/client/reservations/${id}`, { token: state.client })).data.reservation;
    assert.equal(mine.can_confirm_payment, true);
    assert.equal(mine.payment_declared, false);

    // 2. « J'ai payé » : rien n'est validé, Jeuss est prévenu
    const before = sent.whatsapp.length;
    const c = await api('POST', `/client/reservations/${id}/confirm-payment`, { token: state.client });
    assert.equal(c.status, 200, JSON.stringify(c.data));
    assert.equal(c.data.reservation.statut, 'en_attente', 'pas confirmée par le client');
    assert.equal(Number(c.data.reservation.montant_paye), 0);
    assert.equal(c.data.reservation.payment_declared, true);
    assert.equal(c.data.reservation.can_confirm_payment, false);
    assert.equal(await locks(id), 0);
    assert.ok(sent.whatsapp.slice(before).some((m) => /indique avoir payé/.test(JSON.stringify(m))), 'Jeuss prévenu');
    assert.equal((await api('POST', `/client/reservations/${id}/confirm-payment`, { token: state.client })).status, 400, 'signalé une seule fois');
    const [[pc]] = await pool.query("SELECT COUNT(*) AS n FROM payments WHERE reservation_id = ? AND status = 'completed'", [id]);
    assert.equal(Number(pc.n), 0, 'aucun paiement encaissé');

    // 3. Onglet Validations : la réservation y figure, marquée « signalée payée »
    const item = (await api('GET', '/admin/validations', { token: state.admin })).data.items.find((x) => x.reservation_id === id);
    assert.ok(item && item.type === 'initial' && item.declared === true && item.method === 'wave', JSON.stringify(item));

    // 4. Jeuss valide : réservation confirmée, créneau bloqué, paiement enregistré comme Wave
    const ok = await api('POST', `/admin/reservations/${id}/declare-payment`, { token: state.admin, body: { amount: a.data.amount } });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.equal(ok.data.reservation.statut, 'confirmee');
    assert.equal(await locks(id), 1);
    const [pays] = await pool.query('SELECT status, provider_method FROM payments WHERE reservation_id = ?', [id]);
    assert.ok(pays.some((p) => p.status === 'completed' && p.provider_method === 'wave'), JSON.stringify(pays));
    assert.ok(!pays.some((p) => ['pending', 'awaiting_validation'].includes(p.status)), 'plus rien en attente');
    assert.ok(!(await api('GET', '/admin/validations', { token: state.admin })).data.items.some((x) => x.reservation_id === id));

    // 5. Faux « J'ai payé » : Jeuss refuse, rien n'est encaissé, le créneau reste libre
    const b = await book('14:00');
    assert.equal((await api('POST', `/client/reservations/${b.data.reservation.id}/confirm-payment`, { token: state.client })).status, 200);
    const no = await api('POST', `/admin/reservations/${b.data.reservation.id}/payment-not-received`, { token: state.admin });
    assert.equal(no.status, 200, JSON.stringify(no.data));
    assert.equal(no.data.reservation.statut, 'annulee');
    assert.equal(Number(no.data.reservation.montant_paye), 0);
    assert.equal(await locks(b.data.reservation.id), 0);

    // 6. Le client ne peut pas signaler un paiement sur la réservation d'un autre
    const other = await book('16:00');
    assert.notEqual((await api('POST', `/client/reservations/${other.data.reservation.id}/confirm-payment`, { token: state.admin })).status, 200);
    await api('POST', `/admin/reservations/${other.data.reservation.id}/payment-not-received`, { token: state.admin });
  } finally {
    if (prev === undefined) delete process.env.WAVE_FORCE_AUTO; else process.env.WAVE_FORCE_AUTO = prev;
  }
});

test('location du studio : 50 000 FCFA / heure, réservation de créneaux sur le même calendrier', async () => {
  const services = (await api('GET', '/public/services')).data.services;
  const rent = services.find((s) => s.slug === 'location-studio');
  assert.ok(rent, 'service visible sur le site');
  assert.equal(rent.booking_mode, 'slot');
  assert.equal(rent.price, 50000);
  assert.equal(rent.price_unit, 'heure');
  const rec = services.find((s) => s.slug === 'enregistrement-studio');
  assert.equal(rec.price, 30000, 'enregistrement inchangé');

  const day = futureDay(22);
  const r = await api('POST', '/client/reservations', { token: state.client, body: { service_id: rent.id, start: `${day} 10:00`, hours: 3, payment_option: 'full' } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.amountNow, 150000, '3 h × 50 000 FCFA');
  assert.equal(r.data.reservation.montant_total, 150000);

  // Validé par le studio : la salle est occupée, ces heures ne sont plus proposées pour l'enregistrement
  const ok = await api('POST', `/admin/reservations/${r.data.reservation.id}/declare-payment`, { token: state.admin, body: { amount: 150000 } });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.reservation.statut, 'confirmee');
  const slots = (await api('GET', `/public/availability/slots?service_id=${rec.id}&hours=1&date=${day}`)).data.slots;
  for (const h of ['10:00', '11:00', '12:00']) {
    const sl = slots.find((x) => x.start === `${day} ${h}:00`);
    assert.ok(!sl || !sl.available, `${h} occupé par la location`);
  }
  assert.ok(slots.find((x) => x.start === `${day} 13:00:00`)?.available, '13:00 reste libre');
});

test('session de plusieurs heures : créneaux, blocage complet, facture', async () => {
  const day = futureDay(11);
  const svc = (await api('GET', '/public/services')).data.services.find((s) => s.slug === 'enregistrement-studio');
  assert.equal(svc.max_hours, 16, 'jusqu’à 16 h consécutives (08h–00h)');
  const full = await api('GET', `/public/availability/slots?service_id=${svc.id}&hours=16&date=${day}`);
  // Une session de 16 h doit finir au plus tard à minuit : dernier début possible 08:00
  const labels = full.data.slots.filter((s) => s.available).map((s) => s.label);
  assert.ok(labels.includes('08:00 – 00:00'), labels.join(','));
  assert.ok(!full.data.slots.some((s) => s.start > `${day} 08:00:00`), 'aucune session ne déborde après minuit');

  const r = await api('POST', '/client/reservations', { token: state.client, body: { service_id: svc.id, start: `${day} 10:00`, hours: 6, payment_option: 'full' } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.amountNow, 180000);
  await ipn(sent.paytech.at(-1)); // les heures ne sont bloquées qu'une fois le paiement confirmé
  const [locks] = await pool.query('SELECT slot_start FROM slot_locks WHERE reservation_id = ? ORDER BY slot_start', [r.data.reservation.id]);
  assert.equal(locks.length, 6, '6 heures bloquées');
  assert.equal(locks[5].slot_start, `${day} 15:00:00`);

  // Un autre client ne peut pas prendre une heure au milieu de la session
  const clash = await api('POST', '/client/reservations', { token: state.legacyToken, body: { service_id: svc.id, start: `${day} 13:00`, hours: 1 } });
  assert.ok([400, 409].includes(clash.status));
  // Une session de 3 h qui se terminerait pendant la session n'est pas proposée
  const slots = await api('GET', `/public/availability/slots?service_id=${svc.id}&hours=3&date=${day}`);
  assert.equal(slots.data.slots.find((s) => s.start === `${day} 08:00:00`).available, false);
  assert.equal(slots.data.slots.find((s) => s.start === `${day} 16:00:00`).available, true);

  // Facture avec la bonne quantité
  const inv = (await api('GET', '/client/invoices', { token: state.client })).data.invoices.find((i) => i.reservation_id === r.data.reservation.id);
  const detail = await api('GET', `/client/invoices/${inv.id}`, { token: state.client });
  assert.equal(detail.data.invoice.lines[0].quantity, 6);
  assert.equal(detail.data.invoice.total, 180000);
});

test('commande de mixage payée par étapes : acompte, premiers livrables, livraison finale', async () => {
  const svc = (await api('GET', '/public/services')).data.services.find((s) => s.slug === 'mixage');
  assert.equal(svc.deposit_percent, 30);
  assert.equal(svc.milestone_percent, 40);
  const total = svc.price * 2;

  // 1. Commande + acompte en ligne
  const c = await api('POST', '/client/reservations', { token: state.client, body: { service_id: svc.id, tracks: 2 } });
  assert.equal(c.status, 201, JSON.stringify(c.data));
  assert.equal(c.data.amountNow, Math.round(total * 0.3));
  const id = c.data.reservation.id;
  await ipn(sent.paytech.at(-1));
  let r = (await api('GET', `/client/reservations/${id}`, { token: state.client })).data.reservation;
  assert.equal(r.statut, 'confirmee');
  assert.deepEqual(r.order.milestones.map((m) => [m.kind, m.status]), [['acompte', 'paye'], ['premiers_livrables', 'a_venir'], ['livraison_finale', 'a_venir']]);
  assert.equal(r.order.milestones.reduce((s, m) => s + m.amount, 0), total, 'somme des étapes = total');
  assert.equal(r.can_pay_balance, false, 'rien à payer tant que Jeuss n’a rien demandé');
  assert.equal((await api('POST', `/client/reservations/${id}/pay-balance`, { token: state.client })).status, 400);

  // Jeuss ajuste l'échéancier de cette commande : 50 % aux premiers livrables, 20 % à la fin
  const ms = r.order.milestones;
  const plan = await api('PATCH', `/admin/reservations/${id}/plan`, { token: state.admin, body: { percents: { [ms[1].id]: 50 } } });
  assert.equal(plan.status, 200, JSON.stringify(plan.data));
  assert.deepEqual(plan.data.order.milestones.map((m) => m.percent), [30, 50, 20]);

  // 2. Premiers livrables : demande de paiement → client paie en ligne
  const before = sent.whatsapp.length;
  const req1 = await api('POST', `/admin/reservations/${id}/milestones/${ms[1].id}/request`, { token: state.admin, body: { note: 'Écoute : https://drive.example/mix-v1' } });
  assert.equal(req1.status, 200, JSON.stringify(req1.data));
  const wa = sent.whatsapp.slice(before).find((m) => m.to === '221772223344');
  assert.ok(wa && /paiement\//.test(JSON.stringify(wa)) && /mix-v1/.test(JSON.stringify(wa)), 'client prévenu avec le lien des livrables et de paiement');
  // Impossible de demander la livraison finale avant le règlement des premiers livrables
  assert.equal((await api('POST', `/admin/reservations/${id}/milestones/${ms[2].id}/request`, { token: state.admin, body: {} })).status, 400);
  const pay = await api('POST', `/client/reservations/${id}/pay-balance`, { token: state.client });
  assert.equal(pay.status, 200, JSON.stringify(pay.data));
  assert.equal(sent.paytech.at(-1).item_price, Math.round(total * 0.5));
  await ipn(sent.paytech.at(-1));

  // 3. Livraison finale : le client choisit les espèces, Jeuss valide
  await api('POST', `/admin/reservations/${id}/milestones/${ms[2].id}/request`, { token: state.admin, body: { note: 'Fichiers finaux envoyés' } });
  const [[{ action_token }]] = await pool.query('SELECT action_token FROM reservations WHERE id = ?', [id]);
  const page = await api('GET', `/actions/${action_token}`);
  assert.equal(page.data.reservation.milestone.label, 'Livraison finale');
  assert.equal(page.data.reservation.amount_due, total - Math.round(total * 0.3) - Math.round(total * 0.5));
  assert.equal((await api('POST', `/actions/${action_token}/pay-cash`)).status, 200);
  const val = await api('POST', `/admin/reservations/${id}/milestones/${ms[2].id}/validate-cash`, { token: state.admin });
  assert.equal(val.status, 200, JSON.stringify(val.data));
  assert.equal(val.data.reservation.statut, 'terminee');
  assert.equal(val.data.reservation.payment_status, 'paye');
  assert.equal(val.data.reservation.montant_paye, total);

  // Liste admin des commandes et facture avec les 3 étapes
  const orders = await api('GET', '/admin/orders', { token: state.admin });
  assert.ok(orders.data.orders.some((o) => o.id === id && o.order.milestones.every((m) => m.status === 'paye')));
  const inv = (await api('GET', '/client/invoices', { token: state.client })).data.invoices.find((i) => i.reservation_id === id);
  const detail = await api('GET', `/client/invoices/${inv.id}`, { token: state.client });
  assert.deepEqual(detail.data.invoice.payments.map((p) => p.label.split(' · ')[0]), ['Acompte à la commande', 'Premiers livrables', 'Livraison finale']);
  assert.equal(detail.data.invoice.due, 0);
});

test('mixage d’un titre avec le mastering en option : une seule commande, deux lignes de facture', async () => {
  const services = (await api('GET', '/public/services')).data.services;
  const mix = services.find((s) => s.slug === 'mixage');
  const master = services.find((s) => s.slug === 'mastering');
  const total = mix.price + master.price;
  const c = await api('POST', '/client/reservations', { token: state.client, body: { service_id: mix.id, tracks: 1, with_mastering: true } });
  assert.equal(c.status, 201, JSON.stringify(c.data));
  assert.equal(c.data.reservation.montant_total, total);
  assert.equal(c.data.reservation.service_name, `${mix.name} + ${master.name}`);
  assert.equal(c.data.amountNow, Math.round(total * 0.3), 'acompte sur le total mixage + mastering');
  // Option refusée sur un autre service
  assert.equal((await api('POST', '/client/reservations', { token: state.client, body: { service_id: master.id, tracks: 1, with_mastering: true } })).status, 400);
  await ipn(sent.paytech.at(-1));
  const inv = (await api('GET', '/client/invoices', { token: state.client })).data.invoices.find((i) => i.reservation_id === c.data.reservation.id);
  const lines = (await api('GET', `/client/invoices/${inv.id}`, { token: state.client })).data.invoice.lines;
  assert.deepEqual(lines.map((l) => [l.label, l.quantity, l.unit_price]), [[mix.name, 1, mix.price], [master.name, 1, master.price]]);
});

test('facture envoyée après chaque paiement, renvoi à la demande et lien public', async () => {
  const svc = (await api('GET', '/public/services')).data.services.find((s) => s.slug === 'mastering');
  const before = sent.whatsapp.length;
  const c = await api('POST', '/client/reservations', { token: state.client, body: { service_id: svc.id, tracks: 1 } });
  assert.equal(c.status, 201, JSON.stringify(c.data));
  await ipn(sent.paytech.at(-1));
  // WhatsApp automatique avec le lien de la facture
  const msg = sent.whatsapp.slice(before).find((m) => m.to === '221772223344' && /facture N° WR-/.test(JSON.stringify(m)));
  assert.ok(msg, 'facture envoyée au client après le paiement');
  const link = JSON.stringify(msg).match(/\/facture\/([a-f0-9]{48})/);
  assert.ok(link, 'lien de téléchargement présent');

  // Lien public : facture + PDF, sans connexion
  const pub = await api('GET', `/actions/${link[1]}/invoice`);
  assert.equal(pub.status, 200);
  assert.ok(!('user_id' in pub.data.invoice));
  const pdf = await fetch(`${base}/actions/${link[1]}/invoice/pdf`);
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');

  // La réservation du client indique sa facture
  const r = await api('GET', `/client/reservations/${c.data.reservation.id}`, { token: state.client });
  assert.equal(r.data.reservation.invoice_id, pub.data.invoice.id);

  // Renvoi : par Jeuss (e-mail + WhatsApp) et par le client (e-mail) — SMTP non configuré dans les tests
  const b2 = sent.whatsapp.length;
  const adminSend = await api('POST', `/admin/invoices/${pub.data.invoice.id}/send`, { token: state.admin, body: { email: true, whatsapp: true } });
  assert.deepEqual(adminSend.data.result, { email: 'not_configured', whatsapp: 'sent' });
  assert.equal(sent.whatsapp.length, b2 + 1, 'renvoi manuel effectué');
  const clientSend = await api('POST', `/client/invoices/${pub.data.invoice.id}/send`, { token: state.client });
  assert.deepEqual(clientSend.data.result, { email: 'not_configured' });
  assert.equal((await api('POST', `/client/invoices/${pub.data.invoice.id}/send`, { token: state.legacyToken })).status, 404);
  assert.equal((await api('POST', `/admin/invoices/${pub.data.invoice.id}/send`, { token: state.client })).status, 403);
});

test('productions : sons du studio gérés par l’admin et affichés publiquement', async () => {
  // Les 3 titres de l'ancien site sont repris
  const initial = (await api('GET', '/public/productions')).data.productions;
  assert.ok(initial.some((p) => p.title === 'Fatou Sangaré' && /music\.apple\.com/.test(p.link_url)));

  // Nouvelle production avec pochette et extrait audio
  const c = await api('POST', '/admin/productions', { token: state.admin, body: { title: 'Nouveau single', artist: 'Artiste test', link_url: 'https://open.spotify.com/track/xyz', platform: 'spotify', release_date: '2026-11-01', is_featured: true } });
  assert.equal(c.status, 201, JSON.stringify(c.data));
  const id = c.data.production.id;
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da6364f8cf000000040001021e0b8b0000000049454e44ae426082', 'hex');
  const fdc = new FormData();
  fdc.append('image', new Blob([png], { type: 'image/png' }), 'cover.png');
  assert.equal((await fetch(`${base}/admin/productions/${id}/cover`, { method: 'POST', headers: { Authorization: `Bearer ${state.admin}` }, body: fdc })).status, 200);
  const mp3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(200)]);
  const fda = new FormData();
  fda.append('audio', new Blob([mp3], { type: 'audio/mpeg' }), 'extrait.mp3');
  const up = await fetch(`${base}/admin/productions/${id}/audio`, { method: 'POST', headers: { Authorization: `Bearer ${state.admin}` }, body: fda });
  assert.equal(up.status, 200);
  const fake = new FormData();
  fake.append('audio', new Blob([Buffer.from('pas un son')], { type: 'audio/mpeg' }), 'x.mp3');
  assert.equal((await fetch(`${base}/admin/productions/${id}/audio`, { method: 'POST', headers: { Authorization: `Bearer ${state.admin}` }, body: fake })).status, 400);

  const pub = (await api('GET', '/public/productions')).data.productions;
  assert.equal(pub[0].title, 'Nouveau single', 'la nouveauté apparaît en premier');
  assert.ok(pub[0].cover_url && pub[0].audio_url);
  assert.equal((await fetch(base + pub[0].audio_url)).status, 200);

  // Masquage, contrôle d'accès, lien invalide
  await api('PATCH', `/admin/productions/${id}`, { token: state.admin, body: { is_public: false } });
  assert.ok(!(await api('GET', '/public/productions')).data.productions.some((p) => p.id === id));
  assert.equal((await api('POST', '/admin/productions', { token: state.admin, body: { title: 'X', link_url: 'javascript:alert(1)' } })).status, 400);
  assert.equal((await api('GET', '/admin/productions', { token: state.client })).status, 403);
  assert.equal((await api('DELETE', `/admin/productions/${id}`, { token: state.admin })).status, 200);
});

test('notifications push : le téléphone de Jeuss reçoit chaque notification', async () => {
  const cfg = await api('GET', '/public/config');
  assert.ok(cfg.data.vapidPublicKey, 'clé publique fournie au site');
  // Abonnement d'un appareil (clés de chiffrement d'un vrai navigateur simulées)
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const subscription = (device) => ({ endpoint: pushUrl + '/push/' + device, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') } });
  assert.equal((await api('POST', '/auth/push/subscribe', { token: state.admin, body: { subscription: subscription('jeuss'), app: 'admin' } })).status, 201);
  assert.equal((await api('POST', '/auth/push/subscribe', { body: { subscription: subscription('anonyme') } })).status, 401);
  assert.equal((await api('POST', '/auth/push/subscribe', { token: state.admin, body: { subscription: { endpoint: 'pas-une-url' } } })).status, 400);

  // Nouvelle réservation payée → notification push sur le téléphone de Jeuss
  const before = sent.push.length;
  const day = futureDay(12);
  const svc = (await api('GET', '/public/services')).data.services.find((x) => x.slug === 'enregistrement-studio');
  const r = await api('POST', '/client/reservations', { token: state.client, body: { service_id: svc.id, start: day + ' 09:00', hours: 1, payment_option: 'full' } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  await ipn(sent.paytech.at(-1));
  await new Promise((ok) => setTimeout(ok, 500));
  const pushes = sent.push.slice(before).filter((x) => x.device === 'jeuss');
  assert.ok(pushes.length >= 1, 'notification push envoyée');
  assert.equal(pushes[0].encoding, 'aes128gcm', 'contenu chiffré de bout en bout');

  // Désabonnement : plus d'envoi
  await api('POST', '/auth/push/unsubscribe', { token: state.admin, body: { endpoint: pushUrl + '/push/jeuss' } });
  const b2 = sent.push.length;
  await api('POST', '/admin/reservations/' + r.data.reservation.id + '/cancel', { token: state.admin, body: { reason: 'test push' } });
  await new Promise((ok) => setTimeout(ok, 300));
  assert.equal(sent.push.slice(b2).filter((x) => x.device === 'jeuss').length, 0);
});
