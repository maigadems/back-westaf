// « J'ai payé » ne valide plus rien : Jeuss vérifie dans Wave Business puis valide (onglet Validations).
// Les réservations non payées créées avec l'ancien fonctionnement (créneau bloqué, sans expiration)
// libèrent leur créneau ; celles non signalées payées retrouvent un délai de 20 minutes.
export default {
  id: '015_unpaid_no_slot_lock',
  async up(conn) {
    await conn.query(
      "DELETE l FROM slot_locks l JOIN reservations r ON r.id = l.reservation_id WHERE r.statut = 'en_attente'"
    );
    await conn.query(
      `UPDATE reservations r SET r.hold_expires_at = UTC_TIMESTAMP() + INTERVAL 20 MINUTE
       WHERE r.statut = 'en_attente' AND r.hold_expires_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.reservation_id = r.id AND p.status = 'awaiting_validation')`
    );
  }
};
