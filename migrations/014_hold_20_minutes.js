// Une réservation non payée passe « expirée » au bout de 20 minutes (au lieu de 30).
// Le créneau n'est de toute façon jamais bloqué sans paiement validé ; un paiement Wave
// reçu après ce délai reste validable (automatiquement ou via « Paiement reçu »).
export default {
  id: '014_hold_20_minutes',
  async up(conn) {
    await conn.query("INSERT INTO settings (skey, svalue) VALUES ('hold_minutes', '20') ON DUPLICATE KEY UPDATE svalue = '20'");
  }
};
