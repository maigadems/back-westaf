import { Router } from 'express';
import { one } from '../config/db.js';
import { ah, badRequest, notFound } from '../lib/http.js';
import { fromSql, isValidDate, minutesUntil, nowSql } from '../lib/time.js';
import { requireClient } from '../middleware/auth.js';
import { tooMany } from '../lib/rateLimit.js';
import { getDaySlots, getDaysSummary } from '../services/availabilityService.js';
import { getInt } from '../services/settingsService.js';
import { getInvoice, listInvoices, sendInvoice } from '../services/invoiceService.js';
import { invoiceFilename, renderInvoicePdf } from '../services/invoicePdf.js';
import { declareWavePaid, startPayment, syncPendingWave } from '../services/paymentService.js';
import {
  abandonHold, assertOwner, createBooking, forClient, getReservation, listReservations, requestCashPayment, rescheduleReservation
} from '../services/reservationService.js';
import { currentDueMilestone, orderInfo, requestMilestoneCash } from '../services/orderService.js';

const router = Router();
router.use(requireClient);

const withRules = async (r) => {
  const limit = await getInt('reschedule_limit_minutes', 120);
  const out = forClient(r);
  out.can_reschedule = r.booking_mode === 'slot' && r.statut === 'confirmee' && !!r.start_at &&
    !['en_cours', 'terminee', 'absent'].includes(r.session_status) && minutesUntil(r.start_at) >= limit;
  out.reschedule_limit_minutes = limit;
  out.can_pay_balance = r.statut === 'confirmee' && r.solde > 0 && r.payment_status !== 'en_attente_validation';
  // Paiement Wave par lien direct : le client signale « J'ai payé », Jeuss vérifie puis valide
  const pendingWave = await one("SELECT kind FROM payments WHERE reservation_id = ? AND provider_method = 'wave' AND status = 'pending' AND provider_token IS NULL ORDER BY created_at DESC LIMIT 1", [r.id]);
  out.payment_declared = !!(await one("SELECT id FROM payments WHERE reservation_id = ? AND status = 'awaiting_validation' LIMIT 1", [r.id]));
  out.can_confirm_payment = !!pendingWave && !out.payment_declared &&
    (pendingWave.kind === 'initial' ? ['en_attente', 'expiree'].includes(r.statut) : ['confirmee', 'terminee'].includes(r.statut));
  out.can_resume_payment = !!pendingWave && !out.payment_declared && r.statut === 'en_attente';
  out.invoice_id = (await one('SELECT id FROM invoices WHERE reservation_id = ?', [r.id]))?.id ?? null;
  // Commande (mixage, mastering) : on ne règle que l'étape demandée par le studio
  const order = await orderInfo(r);
  if (order && order.milestones.length) {
    out.order = order;
    const due = order.milestones.find((m) => m.id === order.current_id);
    out.can_pay_balance = ['confirmee', 'terminee'].includes(r.statut) && due?.status === 'demande';
  }
  return out;
};

router.get('/reservations', ah(async (req, res) => {
  // Réservations en attente visibles ; une expirée reste visible 24 h (« J'ai payé » encore possible)
  const dayAgo = Date.now() - 86400000;
  const rows = (await listReservations({ userId: req.user.id, includeHolds: true, statut: req.query.statut || undefined }))
    .filter((r) => r.statut !== 'expiree' || (fromSql(r.created_at).getTime() > dayAgo && (!r.start_at || r.start_at > nowSql())));
  res.json({ reservations: await Promise.all(rows.map(withRules)) });
}));

router.get('/reservations/:id', ah(async (req, res) => {
  let r = assertOwner(await getReservation(req.params.id), req.user);
  // Retour de Wave : on demande directement à Wave si le paiement est bien reçu
  if (await syncPendingWave(r.id).catch((e) => { console.error('❌ Sync Wave:', e.message); return 0; })) r = await getReservation(r.id);
  res.json({ reservation: await withRules(r) });
}));

// Nouvelle réservation : paiement Wave. Elle reste « en attente » (aucun créneau
// bloqué) et n'est validée qu'une fois le paiement confirmé (API Wave ou constat du studio).
router.post('/reservations', ah(async (req, res) => {
  // Anti-abus : au plus 30 tentatives de réservation par compte et par heure
  if (tooMany(`booking:${req.user.id}`, 30, 60)) throw badRequest('Trop de tentatives de réservation. Réessayez dans une heure ou contactez le studio.');
  const { reservation, amountNow } = await createBooking(req.user, req.body || {});
  try {
    const pay = await startPayment(req.body?.payment_method, reservation, 'initial', amountNow, { via: 'espace_client' });
    res.status(201).json({ reservation: await withRules(reservation), amountNow, ...pay });
  } catch (e) {
    await abandonHold(reservation.id);
    throw e;
  }
}));

// « J'ai payé » : le client signale son paiement Wave ; Jeuss le vérifie puis valide ou refuse
router.post('/reservations/:id/confirm-payment', ah(async (req, res) => {
  const r = assertOwner(await getReservation(req.params.id), req.user);
  if (tooMany(`confirm-pay:${req.user.id}`, 20, 60)) throw badRequest('Trop de tentatives. Réessayez plus tard.');
  res.json({ reservation: await withRules(await declareWavePaid(r, { via: 'espace_client' })) });
}));

// Ouvre de nouveau le lien Wave d'une réservation en attente (le créneau reste réservé)
router.post('/reservations/:id/resume-payment', ah(async (req, res) => {
  const r = assertOwner(await getReservation(req.params.id), req.user);
  if (r.statut !== 'en_attente') throw badRequest('Cette réservation n’attend plus de paiement.');
  const amount = Number((await one("SELECT amount FROM payments WHERE reservation_id = ? AND kind = 'initial' AND status = 'pending' ORDER BY created_at DESC LIMIT 1", [r.id]))?.amount);
  if (!amount) throw badRequest('Aucun paiement en attente. Faites une nouvelle réservation.');
  res.json(await startPayment('wave', r, 'initial', amount, { via: 'espace_client' }));
}));

router.post('/reservations/:id/pay-balance', ah(async (req, res) => {
  const r = assertOwner(await getReservation(req.params.id), req.user);
  const m = await currentDueMilestone(r);
  if (m) {
    if (m.status !== 'demande') throw badRequest('Paiement en espèces déjà annoncé pour cette étape');
    return res.json(await startPayment(req.body?.payment_method, r, 'milestone', m.amount, { via: 'espace_client', milestone: m }));
  }
  if ((await orderInfo(r))?.milestones.length) throw badRequest('Aucun paiement n’est demandé pour le moment');
  if (r.statut !== 'confirmee' || r.solde <= 0) throw badRequest('Aucun solde à régler');
  if (r.payment_status === 'en_attente_validation') throw badRequest('Un paiement est déjà en cours de vérification par le studio');
  res.json(await startPayment(req.body?.payment_method, r, 'balance', r.solde, { via: 'espace_client' }));
}));

router.post('/reservations/:id/pay-cash', ah(async (req, res) => {
  const r = assertOwner(await getReservation(req.params.id), req.user);
  const isOrder = (await orderInfo(r))?.milestones.length;
  res.json({ reservation: await withRules(isOrder ? await requestMilestoneCash(r, 'espace_client') : await requestCashPayment(r, 'espace_client')) });
}));

// Disponibilités pour un report (le créneau actuel du client est considéré comme libre)
router.get('/reservations/:id/availability', ah(async (req, res) => {
  const r = assertOwner(await getReservation(req.params.id), req.user);
  if (r.booking_mode !== 'slot') throw notFound('Pas de créneau pour ce service');
  const hours = r.duree_heures || 1;
  if (req.query.date) {
    if (!isValidDate(req.query.date)) throw badRequest('Date invalide');
    return res.json({ slots: await getDaySlots(req.query.date, hours, { excludeReservationId: r.id }) });
  }
  res.json({ days: await getDaysSummary(req.query.from, await getInt('booking_window_days', 30), hours, { excludeReservationId: r.id }) });
}));

router.post('/reservations/:id/reschedule', ah(async (req, res) => {
  const r = assertOwner(await getReservation(req.params.id), req.user);
  const updated = await rescheduleReservation(r, req.body?.start, req.user, { enforceClientRules: true });
  res.json({ reservation: await withRules(updated) });
}));

// Factures du client connecté uniquement
router.get('/invoices', ah(async (req, res) => res.json({ invoices: await listInvoices({ userId: req.user.id }) })));
router.get('/invoices/:id/pdf', ah(async (req, res) => {
  const inv = await getInvoice(req.params.id);
  if (inv.user_id !== req.user.id) throw notFound('Facture introuvable');
  sendPdf(res, inv);
}));
// Le client reçoit sa facture par e-mail (à l'adresse de son compte uniquement)
router.post('/invoices/:id/send', ah(async (req, res) => {
  const inv = await getInvoice(req.params.id);
  if (inv.user_id !== req.user.id) throw notFound('Facture introuvable');
  res.json({ result: await sendInvoice(inv.id, { email: true, whatsapp: false }) });
}));
router.get('/invoices/:id', ah(async (req, res) => {
  const inv = await getInvoice(req.params.id);
  if (inv.user_id !== req.user.id) throw notFound('Facture introuvable');
  res.json({ invoice: inv });
}));

function sendPdf(res, inv) {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${invoiceFilename(inv)}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  renderInvoicePdf(inv, res);
}

export default router;
