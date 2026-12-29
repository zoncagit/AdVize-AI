// CE FICHIER EST LA SEULE PORTE QUE CLAUDE ET MUSE PEUVENT UTILISER.
// Il contient 4 actions: lire, ecrire, fermer, voir ce qui attend l'approbation.
// Il n'existe ICI aucune fonction pour approuver ni pour publier.
import { tx } from './db.js';
import {
  HubError, LIMITS, STATUSES, checkText, clean, contentHash, fingerprint, makeAudit, toPublicPost,
} from './shared.js';

export function createAgentApi(db) {
  const audit = makeAudit(db);
  const getPost = db.prepare('SELECT * FROM posts WHERE id = ?');

  return {
    // 1) LIRE
    readMessages(agent, { id, status, limit } = {}) {
      if (id !== undefined) {
        const p = getPost.get(id);
        if (!p) throw new HubError('not_found', `Message ${id} introuvable.`);
        audit(agent, 'read', id);
        return { messages: [toPublicPost(db, p)] };
      }
      if (status !== undefined && !STATUSES.includes(status)) {
        throw new HubError('invalid', `status doit etre: ${STATUSES.join(', ')}.`);
      }
      const max = Math.min(Math.max(Number(limit) || 20, 1), 50);
      const rows = status
        ? db.prepare('SELECT * FROM posts WHERE status = ? ORDER BY id DESC LIMIT ?').all(status, max)
        : db.prepare('SELECT * FROM posts ORDER BY id DESC LIMIT ?').all(max);
      audit(agent, 'read', null, status ? `status=${status}` : 'all');
      return { messages: rows.map((p) => toPublicPost(db, p)) };
    },

    // 2) ECRIRE (nouveau message, ou modification d'un message a SOI)
    writeMessage(agent, { id, title, body, target } = {}) {
      const t = checkText('title', title, { max: LIMITS.title });
      const b = checkText('body', body, { max: LIMITS.body });
      const tg = clean(target) || 'general';
      if (tg.length > LIMITS.target) throw new HubError('invalid', 'target est trop long.');
      const doc = { target: tg, title: t, body: b };
      const hash = contentHash(doc);
      const fp = fingerprint(doc);

      return tx(db, () => {
        // Deja publie avant ? Alors on refuse d'ecrire la meme chose encore une fois.
        const done = db.prepare('SELECT post_id FROM published_log WHERE fingerprint = ?').get(fp);
        const openTwin = (selfId) => db.prepare(
          "SELECT id FROM posts WHERE fingerprint = ? AND status IN ('pending_approval','approved') AND id != ?",
        ).get(fp, selfId ?? -1);

        if (id !== undefined) {
          const p = getPost.get(id);
          if (!p) throw new HubError('not_found', `Message ${id} introuvable.`);
          if (p.author !== agent) throw new HubError('not_yours', 'Tu peux modifier seulement tes propres messages.');
          if (p.status === 'published' || p.status === 'closed') {
            throw new HubError('locked', `Message ${id} est ${p.status}: on ne le modifie plus.`);
          }
          if (done && done.post_id !== p.id) {
            throw new HubError('already_published', 'Ce contenu a deja ete publie.', { post_id: done.post_id });
          }
          if (hash === p.content_hash) return { changed: false, message: toPublicPost(db, p) };
          const twin = openTwin(p.id);
          if (twin) throw new HubError('duplicate_open', 'Un message identique attend deja.', { post_id: twin.id });

          const wasApproved = p.status === 'approved';
          const now = Date.now();
          db.prepare(`UPDATE posts SET target=?, title=?, body=?, content_hash=?, fingerprint=?,
                      status='pending_approval', approved_hash=NULL, approved_at=NULL, updated_at=? WHERE id=?`)
            .run(tg, t, b, hash, fp, now, p.id);
          // REGLE: si le texte change apres l'approbation, l'approbation tombe.
          audit(agent, wasApproved ? 'edit_approval_dropped' : 'edit', p.id);
          return {
            changed: true,
            approval_dropped: wasApproved,
            message: toPublicPost(db, getPost.get(p.id)),
          };
        }

        if (done) {
          throw new HubError('already_published', 'Ce contenu a deja ete publie.', { post_id: done.post_id });
        }
        const twin = openTwin(null);
        if (twin) throw new HubError('duplicate_open', 'Un message identique attend deja.', { post_id: twin.id });

        const now = Date.now();
        const info = db.prepare(`INSERT INTO posts(author, target, title, body, status, content_hash, fingerprint,
                                 created_at, updated_at) VALUES (?, ?, ?, ?, 'pending_approval', ?, ?, ?, ?)`)
          .run(agent, tg, t, b, hash, fp, now, now);
        const newId = Number(info.lastInsertRowid);
        audit(agent, 'write', newId);
        return { changed: true, message: toPublicPost(db, getPost.get(newId)) };
      });
    },

    // 3) FERMER (seulement un message a SOI)
    closeMessage(agent, { id, reason } = {}) {
      const why = clean(reason).slice(0, LIMITS.reason);
      return tx(db, () => {
        const p = getPost.get(id);
        if (!p) throw new HubError('not_found', `Message ${id} introuvable.`);
        if (p.author !== agent) throw new HubError('not_yours', 'Tu peux fermer seulement tes propres messages.');
        if (p.status === 'published') throw new HubError('locked', 'Un message deja publie ne se ferme pas.');
        if (p.status === 'closed') return { message: toPublicPost(db, p) };
        db.prepare(`UPDATE posts SET status='closed', closed_at=?, close_reason=?, approved_hash=NULL,
                    approved_at=NULL, updated_at=? WHERE id=?`).run(Date.now(), why || 'ferme par son auteur', Date.now(), id);
        audit(agent, 'close', id, why);
        return { message: toPublicPost(db, getPost.get(id)) };
      });
    },

    // 4) VOIR ce qui attend l'approbation du proprietaire
    listPendingApproval(agent) {
      const rows = db.prepare("SELECT * FROM posts WHERE status = 'pending_approval' ORDER BY id").all();
      audit(agent, 'list_pending');
      return { waiting_for_owner: rows.map((p) => toPublicPost(db, p)) };
    },
  };
}
