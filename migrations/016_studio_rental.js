// Location du studio (tournages, shootings photo, podcasts…) : réservation de créneaux à l'heure,
// 50 000 FCFA / heure. Même calendrier que l'enregistrement (c'est la même salle : un créneau loué
// n'est plus disponible pour une autre session). Ajout seulement si le service n'existe pas encore ;
// rien d'existant n'est modifié. Tarif, durée et acompte restent réglables dans l'administration.
export default {
  id: '016_studio_rental',
  async up(conn) {
    await conn.query(
      `INSERT IGNORE INTO services (slug, name, tagline, description, booking_mode, price, price_unit, min_hours, max_hours,
         allow_deposit, deposit_percent, features, is_active, is_featured, sort_order)
       VALUES (?, ?, ?, ?, 'slot', 50000, 'heure', 1, 16, 0, 50, ?, 1, 0, 2)`,
      [
        'location-studio',
        'Location du studio',
        'Le studio comme lieu de tournage et de shooting, à l’heure.',
        'Louez l’espace du studio pour vos productions audiovisuelles et vos séances photo : clips, contenus promotionnels, interviews, podcasts. Choisissez votre créneau en ligne, le studio est réservé pour vous sur toute la durée.',
        JSON.stringify(['Tournage de clips vidéo', 'Shooting photo', 'Vidéos promotionnelles', 'Interviews', 'Podcasts', 'Contenus audiovisuels'])
      ]
    );
  }
};
