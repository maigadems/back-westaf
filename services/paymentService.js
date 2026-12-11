// Paiements PayTech : acompte / total à la réservation, solde avant la session.
import axios from 'axios';
import crypto from 'crypto';
import { q, one, pool } from '../config/db.js';
import { config, paytechConfigured } from '../config/env.js';
import { HttpError, badRequest } from '../lib/http.js';
import { legacySlotsToRange, hoursBetween, rangeToLegacySlots } from '../lib/time.js';
import { intlPhone } from '../lib/phone.js';
import { confirmBalancePayment, confirmInitialPayment, getReservation, requestCashPayment } from './reservationService.js';
import { assertSlotAvailable } from './availabilityService.js';
import { fromSql, nowSql } from '../lib/time.js';
import { logHistory } from './historyService.js';
import * as notify from './notifier.js';
import { issueAfterPayment } from './invoiceService.js';
import { confirmMilestonePayment, requestMilestoneCash } from './orderService.js';
import { getSetting } from './settingsService.js';
import { tooMany } from '../lib/rateLimit.js';

// ---------------------------------------------------------------------------
// Paiement Wave Business (lien marchand du studio). PayTech est désactivé.
// Le lien Wave ne notifie pas le serveur : AUCUN paiement n'est considéré comme reçu
// tant que le studio ne l'a pas constaté dans Wave Business et validé dans l'administration.
//  - initial   : la réservation reste « en attente » (aucun créneau bloqué) jusqu'au clic
//                « Paiement reçu » de l'administrateur (declareInitialPayment).
//  - balance / milestone : le paiement passe « à valider » (même circuit que les espèces).
// ---------------------------------------------------------------------------
export const DEFAULT_WAVE_URL = 'https://pay.wave.com/m/M_sn_zCHJuLFd2WBm/c/sn/';

export const waveUrl = async (amount) => {
  const base = String((await getSetting('wave_payment_url')) || DEFAULT_WAVE_URL).trim();
  return `${base}${base.includes('?') ? '&' : '?'}amount=${encodeURIComponent(amount)}`;
};

// --- Mode automatique : API Wave Checkout -----------------------------------------------------
// Le site crée une session de paiement Wave au montant exact. La réservation n'est validée que
// lorsque l'API Wave elle-même répond « succeeded » pour cette session (vérifiée côté serveur :
// une simple notification ou un retour navigateur ne suffit jamais).
// WAVE_API_BASE ne sert qu'aux tests automatiques (faux serveur Wave) ; en production : API officielle
const WAVE_API = process.env.WAVE_API_BASE || 'https://api.wave.com/v1';
const waveKey = () => getSetting('wave_api_key');
export const waveAutoEnabled = async () => !!(await waveKey());

const waveHeaders = async () => ({ Authorization: `Bearer ${await waveKey()}`, 'Content-Type': 'application/json' });

const createWaveCheckout = async (reservation, kind, amount, milestone) => {
  const ref = `${kind === 'initial' ? 'WRES' : kind === 'milestone' ? 'WETP' : 'WBAL'}_${reservation.id.slice(0, 8)}_${Date.now()}`;
  await q("INSERT INTO payments (reservation_id, ref_command, kind, milestone_id, method, amount, status, provider_method) VALUES (?, ?, ?, ?, 'online', ?, 'pending', 'wave')", [
    reservation.id, ref, kind, milestone?.id || null, amount
  ]);
  const ret = `${config.frontendUrl}/paiement/retour?ref=${encodeURIComponent(ref)}&r=${encodeURIComponent(reservation.id)}`;
  try {
    const { data } = await axios.post(`${WAVE_API}/checkout/sessions`, {
      amount: String(amount),
      currency: 'XOF',
      client_reference: ref,
      success_url: `${ret}&status=success`,
      error_url: `${ret}&status=cancel`
    }, { headers: await waveHeaders(), timeout: 15000 });
    if (!data?.id || !data?.wave_launch_url) throw new Error(`Réponse Wave inattendue : ${JSON.stringify(data).slice(0, 300)}`);
    await q('UPDATE payments SET provider_token = ? WHERE ref_command = ?', [data.id, ref]);
    return { redirectUrl: data.wave_launch_url, ref };
  } catch (e) {
    await q("UPDATE payments SET status = 'failed' WHERE ref_command = ?", [ref]);
    console.error('❌ Wave checkout:', e.response?.status, e.response?.data || e.message);
    throw new HttpError(502, 'Impossible de créer le paiement Wave pour le moment. Réessayez dans quelques instants.');
  }
};

// Validation d'un paiement confirmé par le prestataire (commun Wave / ancien PayTech)
const completeProviderPayment = async (payment, paidAmount, providerMethod) => {
  if (paidAmount < Number(payment.amount)) {
    await q("UPDATE payments SET status = 'failed' WHERE id = ? AND status = 'pending'", [payment.id]);
    await logHistory(payment.reservation_id, null, 'payment_conflict', { amount: paidAmount, expected: payment.amount, reason: 'Montant reçu inférieur au montant attendu' });
    return { handled: 'amount_mismatch' };
  }
  const [upd] = await pool.query(
    "UPDATE payments SET status = 'completed', completed_at = UTC_TIMESTAMP(), provider_method = ? WHERE id = ? AND status <> 'completed'",
    [String(providerMethod || '').slice(0, 60) || null, payment.id]
  );
  if (!upd.affectedRows) return { handled: 'duplicate' };
  const p = { ...payment, provider_method: providerMethod };
  try {
    if (payment.kind === 'initial') await confirmInitialPayment(payment.reservation_id, p);
    else if (payment.kind === 'milestone') await confirmMilestonePayment(p);
    else await confirmBalancePayment(payment.reservation_id, p);
  } catch (e) {
    await q("UPDATE payments SET status = 'pending', completed_at = NULL WHERE id = ?", [payment.id]).catch(() => {});
    throw e;
  }
  return { handled: payment.kind };
};

// Interroge Wave pour un paiement en attente et le valide seulement si Wave confirme « succeeded »
export const syncWavePayment = async (payment) => {
  if (!payment?.provider_token || payment.status !== 'pending' || payment.provider_method !== 'wave') return { handled: 'skip' };
  if (!(await waveKey())) return { handled: 'no_key' };
  const { data: s } = await axios.get(`${WAVE_API}/checkout/sessions/${encodeURIComponent(payment.provider_token)}`, { headers: await waveHeaders(), timeout: 15000 });
  if (s.client_reference && s.client_reference !== payment.ref_command) return { handled: 'ref_mismatch' };
  if (s.payment_status === 'succeeded') {
    if (String(s.currency || 'XOF') !== 'XOF') return { handled: 'currency_mismatch' };
    return completeProviderPayment(payment, Number(s.amount), 'wave');
  }
  if (s.checkout_status === 'expired' || s.payment_status === 'cancelled') {
    await q("UPDATE payments SET status = 'canceled' WHERE id = ? AND status = 'pending'", [payment.id]);
    // Paiement abandonné : la réservation n'est pas validée
    if (payment.kind === 'initial') {
      await q("UPDATE reservations SET statut = 'expiree', hold_expires_at = NULL WHERE id = ? AND statut = 'en_attente'", [payment.reservation_id]);
    }
    return { handled: 'expired' };
  }
  return { handled: 'pending' };
};

// Vérifie les paiements Wave en attente d'une réservation (retour du client) ou de toutes (planificateur)
export const syncPendingWave = async (reservationId = null) => {
  if (!(await waveKey())) return 0;
  // Une réservation consultée en boucle ne peut pas inonder l'API Wave (le planificateur passe chaque minute)
  if (reservationId && tooMany(`wave-sync:${reservationId}`, 20, 10)) return 0;
  const rows = await q(
    `SELECT * FROM payments WHERE status = 'pending' AND provider_method = 'wave' AND provider_token IS NOT NULL
       AND created_at > UTC_TIMESTAMP() - INTERVAL 2 DAY ${reservationId ? 'AND reservation_id = ?' : ''} ORDER BY created_at LIMIT 50`,
    reservationId ? [reservationId] : []
  );
  let done = 0;
  for (const p of rows) {
    try { if (['initial', 'milestone', 'balance'].includes((await syncWavePayment(p)).handled)) done++; } catch (e) { console.error('❌ Sync Wave', p.ref_command, e.response?.status || e.message); }
  }
  return done;
};

// Webhook Wave : signature vérifiée si un secret est configuré, puis on ne croit que l'API Wave
export const verifyWaveSignature = async (rawBody, header) => {
  const secret = await getSetting('wave_webhook_secret');
  if (!secret) return true; // sans secret, la confirmation repose uniquement sur l'appel à l'API Wave
  const parts = Object.fromEntries(String(header || '').split(',').map((x) => x.trim().split('=')).filter((x) => x.length === 2).map(([k, v]) => [k, v]));
  const sigs = String(header || '').split(',').map((x) => x.trim()).filter((x) => x.startsWith('v1=')).map((x) => x.slice(3));
  if (!parts.t || !sigs.length || !rawBody) return false;
  // Anti-rejeu : une notification de plus de 5 minutes est refusée
  if (!/^\d+$/.test(parts.t) || Math.abs(Date.now() / 1000 - Number(parts.t)) > 300) return false;
  const expected = crypto.createHmac('sha256', secret).update(parts.t + rawBody.toString('utf8')).digest('hex');
  return sigs.some((s) => s.length === expected.length && crypto.timingSafeEqual(Buffer.from(s), Buffer.from(expected)));
};

export const handleWaveWebhook = async (body) => {
  const ref = body?.data?.client_reference;
  if (!ref) return { handled: 'ignored' };
  const payment = await one('SELECT * FROM payments WHERE ref_command = ?', [ref]);
  if (!payment) return { handled: 'unknown' };
  return syncWavePayment(payment);
};

// Moyen de paiement unique : Wave (Orange Money retiré)
export const startPayment = (_method, reservation, kind, amount, opts = {}) => startWavePayment(reservation, kind, amount, opts);

export const startWavePayment = async (reservation, kind, amount, { via = 'web', milestone = null } = {}) => {
  if (!Number.isInteger(amount) || amount <= 0) throw badRequest('Montant invalide');
  // Lien de paiement direct forcé (pas d'API Wave Checkout) ; mettre WAVE_FORCE_AUTO=1 pour réactiver l'API
  if (process.env.WAVE_FORCE_AUTO === '1' && (await waveAutoEnabled())) {
    const pay = await createWaveCheckout(reservation, kind, amount, milestone);
    return { redirectUrl: pay.redirectUrl, amount, provider: 'wave', auto: true, reference: pay.ref };
  }
  // --- Lien marchand statique : Wave ne renvoie rien à l'app. Un paiement « en attente » est créé ;
  // le client signale « J'ai payé » (declareWavePaid) et Jeuss vérifie dans Wave Business avant de valider. ---
  const ref = `WLNK_${reservation.id.slice(0, 8)}_${Date.now()}`;
  await q("DELETE FROM payments WHERE reservation_id = ? AND kind = ? AND provider_method = 'wave' AND status = 'pending' AND provider_token IS NULL", [reservation.id, kind]);
  await q("INSERT INTO payments (reservation_id, ref_command, kind, milestone_id, method, amount, status, provider_method) VALUES (?, ?, ?, ?, 'online', ?, 'pending', 'wave')", [
    reservation.id, ref, kind, milestone?.id || null, amount
  ]);
  await logHistory(reservation.id, null, 'wave_redirect', { amount, via, kind });
  return { redirectUrl: await waveUrl(amount), amount, provider: 'wave', auto: false, reference: reservation.id.slice(0, 8).toUpperCase() };
};

// « J'ai payé » : le client SIGNALE son paiement Wave (lien direct, Wave ne confirme rien au site).
// Rien n'est validé ici : le paiement passe « à vérifier » dans l'onglet Validations et Jeuss
// l'approuve (le système confirme et bloque le créneau) ou le refuse après contrôle dans Wave Business.
export const declareWavePaid = async (reservation, { via = 'espace_client' } = {}) => {
  const r = reservation;
  const payment = await one(
    "SELECT * FROM payments WHERE reservation_id = ? AND provider_method = 'wave' AND status = 'pending' AND provider_token IS NULL ORDER BY created_at DESC LIMIT 1",
    [r.id]
  );
  if (!payment) throw badRequest('Aucun paiement Wave en attente pour cette réservation');
  const amount = Number(payment.amount);
  if (payment.kind === 'initial') {
    if (!['en_attente', 'expiree'].includes(r.statut)) throw badRequest('Cette réservation n’attend pas de paiement');
    if (r.statut === 'expiree' && Date.now() - fromSql(r.created_at).getTime() > 86400000) throw badRequest('Réservation expirée : faites une nouvelle réservation ou contactez le studio.');
    if (r.start_at) {
      if (r.start_at <= nowSql()) throw badRequest('Ce créneau est passé : faites une nouvelle réservation');
      await assertSlotAvailable(r.start_at, r.duree_heures || 1, { excludeReservationId: r.id, ignoreLeadTime: true, ignoreWindow: true });
    }
    const [upd] = await pool.query("UPDATE payments SET status = 'awaiting_validation' WHERE id = ? AND status = 'pending'", [payment.id]);
    if (!upd.affectedRows) throw badRequest('Paiement déjà signalé');
    // En attente de vérification : plus d'expiration automatique, Jeuss tranche (créneau toujours non bloqué)
    await q("UPDATE reservations SET statut = 'en_attente', hold_expires_at = NULL WHERE id = ? AND statut IN ('en_attente','expiree')", [r.id]);
  } else {
    // Solde / étape : même circuit que les espèces (Validations), marqué Wave
    await q("UPDATE payments SET status = 'canceled' WHERE id = ? AND status = 'pending'", [payment.id]);
    if (payment.kind === 'milestone') await requestMilestoneCash(r, `wave_declared_${via}`, { silent: true });
    else await requestCashPayment(r, `wave_declared_${via}`, { silent: true });
  }
  await logHistory(r.id, null, 'payment_declared', { amount, kind: payment.kind, via });
  const updated = await getReservation(r.id);
  await notify.wavePaymentPending(updated, amount, payment.kind);
  return updated;
};

const headers = () => ({
  Accept: 'application/json',
  'Content-Type': 'application/json',
  API_KEY: config.paytech.apiKey,
  API_SECRET: config.paytech.apiSecret
});

const ipnUrl = () => config.paytech.ipnUrl || (config.publicApiUrl ? `${config.publicApiUrl}/ipn` : '');

/**
 * Crée une demande de paiement PayTech pour une réservation.
 * kind : 'initial' (acompte / total) ou 'balance' (solde avant session).
 */
export const startPaytechPayment = async (reservation, kind, amount, milestone = null) => {
  // PayTech débranché (service en panne) : cette fonction ne doit plus être appelée
  if (process.env.PAYTECH_ENABLED !== '1' || !paytechConfigured()) throw new HttpError(503, 'Le paiement en ligne est momentanément indisponible. Contactez le studio.');
  if (!Number.isInteger(amount) || amount <= 0) throw badRequest('Montant invalide');
  const ref = `${kind === 'initial' ? 'RES' : kind === 'milestone' ? 'ETP' : 'BAL'}_${reservation.id.slice(0, 8)}_${Date.now()}`;
  await q("INSERT INTO payments (reservation_id, ref_command, kind, milestone_id, method, amount, status) VALUES (?, ?, ?, ?, 'online', ?, 'pending')", [
    reservation.id, ref, kind, milestone?.id || null, amount
  ]);
  const ret = `${config.frontendUrl}/paiement/retour?ref=${encodeURIComponent(ref)}&r=${encodeURIComponent(reservation.id)}`;
  const label = `${reservation.service_name}${reservation.start_at ? ` — ${reservation.start_at.slice(0, 16)}` : ''}`;
  const payload = {
    item_name: kind === 'initial' ? label : kind === 'milestone' ? `${milestone.label} — ${label}` : `Solde — ${label}`,
    item_price: amount,
    currency: config.paytech.currency,
    ref_command: ref,
    command_name: kind === 'initial' ? `Réservation ${reservation.service_name}` : `Solde réservation ${reservation.id.slice(0, 8)}`,
    env: config.paytech.env,
    ipn_url: ipnUrl(),
    success_url: `${ret}&status=success`,
    cancel_url: `${ret}&status=cancel`,
    custom_field: JSON.stringify({ ref, reservation_id: reservation.id, kind })
  };
  if (config.paytech.refundNotifUrl) payload.refund_notif_url = config.paytech.refundNotifUrl;

  try {
    const { data } = await axios.post(`${config.paytech.baseUrl}/payment/request-payment`, payload, { headers: headers(), timeout: 15000 });
    if (data.success !== 1 || !data.redirect_url) throw new Error(`Réponse PayTech inattendue : ${JSON.stringify(data).slice(0, 300)}`);
    await q('UPDATE payments SET provider_token = ? WHERE ref_command = ?', [data.token || null, ref]);
    return { redirectUrl: data.redirect_url, ref };
  } catch (e) {
    await q("UPDATE payments SET status = 'failed' WHERE ref_command = ?", [ref]);
    console.error('❌ PayTech request-payment:', e.response?.data || e.message);
    throw new HttpError(502, 'Impossible de créer le paiement en ligne pour le moment. Réessayez dans quelques instants.');
  }
};

// Paiement réalisé en mode test chez PayTech : seul un petit montant aléatoire a été prélevé
export const isTestModeIpn = (b) => String(b.env || '').toLowerCase() === 'test' && config.paytech.env === 'prod';

// Authentification de l'IPN (logique identique à l'ancienne intégration)
export const verifyIpn = (b) => {
  const { apiKey, apiSecret } = config.paytech;
  if (!apiKey || !apiSecret) return false;
  if (b.hmac_compute) {
    const message = `${b.final_item_price || b.item_price}|${b.ref_command}|${apiKey}`;
    const expected = crypto.createHmac('sha256', apiSecret).update(message).digest('hex');
    return expected.length === String(b.hmac_compute).length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(String(b.hmac_compute)));
  }
  if (b.api_key_sha256 && b.api_secret_sha256) {
    const k = crypto.createHash('sha256').update(apiKey).digest('hex');
    const s = crypto.createHash('sha256').update(apiSecret).digest('hex');
    return k === b.api_key_sha256 && s === b.api_secret_sha256;
  }
  return false;
};

export const handleIpn = async (b) => {
  const payment = b.ref_command ? await one('SELECT * FROM payments WHERE ref_command = ?', [b.ref_command]) : null;

  if (!payment) {
    // Paiement initié par l'ancienne version du site (données dans custom_field)
    return handleLegacyIpn(b);
  }
  if (b.type_event === 'sale_canceled') {
    await q("UPDATE payments SET status = 'canceled' WHERE id = ? AND status = 'pending'", [payment.id]);
    // Paiement abandonné : la réservation n'est pas validée
    if (payment.kind === 'initial') {
      await q("UPDATE reservations SET statut = 'expiree', hold_expires_at = NULL WHERE id = ? AND statut = 'en_attente'", [payment.reservation_id]);
    }
    return { handled: 'canceled' };
  }
  if (b.type_event !== 'sale_complete') return { handled: 'ignored' };
  if (payment.status === 'completed') return { handled: 'duplicate' };
  if (isTestModeIpn(b)) {
    await q("UPDATE payments SET status = 'failed' WHERE id = ? AND status = 'pending'", [payment.id]);
    await logHistory(payment.reservation_id, null, 'payment_conflict', { amount: Number(b.item_price || b.final_item_price), reason: 'Paiement PayTech en mode test (petit montant prélevé) : non comptabilisé' });
    console.error(`❌ IPN en mode test ignoré (${payment.ref_command}) : le montant réel n'a pas été prélevé`);
    return { handled: 'test_mode_ignored' };
  }

  const paidAmount = Number(b.item_price || b.final_item_price);
  if (paidAmount !== Number(payment.amount)) {
    console.error(`❌ IPN : montant ${paidAmount} ≠ attendu ${payment.amount} (${payment.ref_command})`);
    await logHistory(payment.reservation_id, null, 'payment_conflict', { amount: paidAmount, expected: payment.amount, reason: 'Montant IPN inattendu' });
      if (paidAmount < Number(payment.amount)) {
    await q("UPDATE payments SET status = 'failed' WHERE id = ? AND status = 'pending'", [payment.id]);
    return { handled: 'amount_mismatch' };
  }
  }
  const [upd] = await pool.query(
    "UPDATE payments SET status = 'completed', completed_at = UTC_TIMESTAMP(), provider_method = ? WHERE id = ? AND status <> 'completed'",
    [String(b.payment_method || '').slice(0, 60) || null, payment.id]
  );
  if (!upd.affectedRows) return { handled: 'duplicate' };

  const p = { ...payment, provider_method: b.payment_method };
  try {
    if (payment.kind === 'initial') await confirmInitialPayment(payment.reservation_id, p);
    else if (payment.kind === 'milestone') await confirmMilestonePayment(p);
    else await confirmBalancePayment(payment.reservation_id, p);
  } catch (e) {
    // Traitement interrompu : le paiement redevient « en attente » pour qu'un nouvel envoi de l'IPN soit traité
    await q("UPDATE payments SET status = 'pending', completed_at = NULL WHERE id = ?", [payment.id]).catch(() => {});
    throw e;
  }
  return { handled: payment.kind };
};

// --- Compatibilité : paiements lancés avant la mise en production de la nouvelle version ---
const handleLegacyIpn = async (b) => {
  if (isTestModeIpn(b)) { console.error('❌ IPN (ancienne version) en mode test ignoré'); return { handled: 'test_mode_ignored' }; }
  if (b.type_event !== 'sale_complete') return { handled: 'legacy_ignored' };
  let data = null;
  try { data = JSON.parse(b.custom_field); } catch {
    try { data = JSON.parse(Buffer.from(String(b.custom_field || ''), 'base64').toString('utf-8')); } catch { data = null; }
  }
  const d = data?.reservationData;
  if (!d || !d.nom || !d.email) return { handled: 'legacy_no_data' };

  const dup = await one(
    'SELECT id FROM reservations WHERE email = ? AND date_reservation = ? AND type_service = ? AND created_at >= (UTC_TIMESTAMP() - INTERVAL 5 MINUTE)',
    [d.email, d.date_reservation, d.type_service]
  );
  if (dup) return { handled: 'legacy_duplicate' };

  const id = crypto.randomUUID();
  const partiel = d.type_service === 'horaire' && d.paymentOption === 'half';
  const paid = partiel ? Math.ceil(d.montant_total / 2) : Number(d.montant_total);
  const range = d.type_service === 'horaire' ? legacySlotsToRange(d.date_reservation, d.creneaux) : null;
  const service = await one('SELECT id FROM services WHERE slug = ?', [{ horaire: 'enregistrement-studio', mixage: 'mixage', mastering: 'mastering' }[d.type_service] || '']);
  const user = await one('SELECT id FROM users WHERE email = ?', [String(d.email).toLowerCase()]);
  const ps = paid >= d.montant_total ? 'paye' : 'acompte';
  await q(
    `INSERT INTO reservations (id, user_id, service_id, nom, email, telephone, message, date_reservation, start_at, end_at, creneaux,
       duree_heures, montant_total, type_paiement, montant_paye, payment_status, statut, session_status, type_service, nombre_titres, action_token)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'confirmee', ?, ?, ?, ?)`,
    [id, user?.id || null, service?.id || null, d.nom, d.email, intlPhone(d.telephone) || d.telephone, d.message || '', d.date_reservation,
      range?.start || null, range?.end || null, range ? JSON.stringify(rangeToLegacySlots(range.start, range.end)) : null,
      d.duree_heures ?? null, d.montant_total, partiel ? 'partiel' : 'total', paid, ps, ps === 'paye' && range ? 'autorisee' : 'planifiee',
      d.type_service, d.nombre_titres ?? null, crypto.randomBytes(24).toString('hex')]
  );
  if (range) for (const h of hoursBetween(range.start, range.end)) await q('INSERT IGNORE INTO slot_locks (slot_start, reservation_id) VALUES (?, ?)', [h, id]);
  await q("INSERT INTO payments (reservation_id, ref_command, kind, method, amount, status, completed_at) VALUES (?, ?, 'initial', 'online', ?, 'completed', UTC_TIMESTAMP())", [
    id, String(b.ref_command || `LEGACY_${id}`), paid
  ]);
  await logHistory(id, null, 'payment_initial', { amount: paid, legacy: true });
  await issueAfterPayment(id);
  await notify.bookingConfirmed(await getReservation(id), paid);
  return { handled: 'legacy_created', id };
};

export const listPayments = async ({ status, method, month, limit = 300 } = {}) => {
  const where = [];
  const params = [];
  if (/^\d{4}-\d{2}$/.test(String(month || ''))) { where.push('COALESCE(p.completed_at, p.created_at) >= ? AND COALESCE(p.completed_at, p.created_at) < (? + INTERVAL 1 MONTH)'); params.push(month + '-01', month + '-01'); }
  if (status) { where.push('p.status = ?'); params.push(status); }
  if (method) { where.push('p.method = ?'); params.push(method); }
  return q(
    `SELECT p.*, r.nom, r.telephone, r.start_at, r.montant_total, r.montant_paye, r.payment_status,
            COALESCE(s.name, r.type_service) AS service_name,
            TRIM(CONCAT(COALESCE(v.first_name,''),' ',COALESCE(v.last_name,''))) AS validated_by_name
     FROM payments p JOIN reservations r ON r.id = p.reservation_id
     LEFT JOIN services s ON s.id = r.service_id LEFT JOIN users v ON v.id = p.validated_by
     ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY p.created_at DESC LIMIT ?`,
    [...params, Math.min(Number(limit) || 300, 1000)]
  );
};

/**
 * Totaux encaissés pour l'administration (paiements confirmés : en ligne et espèces validées).
 * month : 'YYYY-MM' (mois courant par défaut).
 */
export const paymentSummary = async (month) => {
  const m = /^\d{4}-\d{2}$/.test(String(month || '')) ? month : new Date().toISOString().slice(0, 7);
  const start = m + '-01';
  const sum = async (where, params = []) => {
    const r = await one(
      "SELECT COALESCE(SUM(amount), 0) AS amount, COUNT(*) AS n FROM payments WHERE status = 'completed' AND " + where, params
    );
    return { amount: Number(r.amount), count: Number(r.n) };
  };
  const inMonth = 'completed_at >= ? AND completed_at < (? + INTERVAL 1 MONTH)';
  const [total, online, cash, prev, today, week, year, all] = await Promise.all([
    sum(inMonth, [start, start]),
    sum(inMonth + " AND method = 'online'", [start, start]),
    sum(inMonth + " AND method = 'cash'", [start, start]),
    sum('completed_at >= (? - INTERVAL 1 MONTH) AND completed_at < ?', [start, start]),
    sum('DATE(completed_at) = UTC_DATE()'),
    sum('completed_at >= UTC_DATE() - INTERVAL WEEKDAY(UTC_DATE()) DAY'),
    sum("completed_at >= DATE_FORMAT(UTC_DATE(), '%Y-01-01')"),
    sum('1 = 1')
  ]);
  const byKind = await q(
    "SELECT kind, COALESCE(SUM(amount), 0) AS amount, COUNT(*) AS n FROM payments WHERE status = 'completed' AND " + inMonth + ' GROUP BY kind',
    [start, start]
  );
  const daily = await q(
    "SELECT DATE(completed_at) AS day, SUM(amount) AS amount, COUNT(*) AS n FROM payments WHERE status = 'completed' AND " + inMonth + ' GROUP BY DATE(completed_at) ORDER BY day',
    [start, start]
  );
  const pendingCash = await one("SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS amount FROM payments WHERE method = 'cash' AND status = 'awaiting_validation'");
  const outstanding = await one(
    "SELECT COALESCE(SUM(montant_total - montant_paye), 0) AS due FROM reservations WHERE statut IN ('confirmee','a_traiter') AND montant_total > montant_paye"
  );
  return {
    month: m,
    total, online, cash, previousMonth: prev, today, week, year, allTime: all,
    byKind: Object.fromEntries(byKind.map((k) => [k.kind, { amount: Number(k.amount), count: Number(k.n) }])),
    daily: daily.map((d) => ({ day: d.day, amount: Number(d.amount), count: Number(d.n) })),
    pendingCash: { count: Number(pendingCash.n), amount: Number(pendingCash.amount) },
    outstanding: Number(outstanding.due)
  };
};
