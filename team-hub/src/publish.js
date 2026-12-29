// Destination de publication. Pour l'instant c'est un EXEMPLE: on ecrit dans la table "outbox".
// Plus tard, c'est ICI (et seulement ici) qu'on branchera le vrai service (email, API, reseau social...).
export function publishToOutbox(db, post) {
  db.prepare('INSERT INTO outbox(post_id, target, title, body, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(post.id, post.target, post.title, post.body, Date.now());
}
