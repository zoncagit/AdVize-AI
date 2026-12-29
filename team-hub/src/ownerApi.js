// CE FICHIER EST POUR LE PROPRIETAIRE SEULEMENT (le navigateur apres connexion avec le mot de passe).
// Le serveur MCP (utilise par Claude et Muse) n'importe JAMAIS ce fichier.
import { tx } from './db.js';
import { newKey, hashKey, keyPrefix } from './keys.js';
import { HubError, clean, contentHash, fingerprint, makeAudit, toPublicPost, LIMITS } from './shared.js';
import { publishToOutbox } from './publish.js';

export function createOwnerApi(db, { publisher = publishToOutbox } = {}) {
  const audit = makeAudit(db);
  const getPost = db.prepare('SELECT * FROM posts WHERE id = ?');
  const OWNER = 'owner';

  const agentRow = (a) => ({
    id: a.id,
    name: a.name,
    service: a.service,
    key_prefix: a.key_prefix,
    key_created_at: a.key_created_at,
    last_used_at: a.last_used_at,
    revoked: Boolean(a.revoked_at) || !a.key_hash,
    revoked_at: a.revoked_at,
  });

  return {
    state() {
      const posts = db.prepare('SELECT * FROM posts ORDER BY id DESC LIMIT 200').all()
        .map((p) => ({ ...toPublicPost(db, p), content_hash: p.content_hash }));
      return {
        posts,
        agents: db.prepare('SELECT * FROM agents ORDER BY id').all().map(agentRow),
        audit: db.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT 50').all(),
        outbox: db.prepare('SELECT * FROM outbox ORDER BY id DESC LIMIT 20').all(),
      };
    },

    // APPROUVER: le proprietaire dit "j'ai vu CE texte-la, il est bon".
    // On compare avec l'empreinte du texte qu'il avait sous les yeux: si ca a bouge, on refuse.
    approve(id, seenHash) {
      return tx(db, () => {
        const p = getPost.get(id);
        if (!p) throw new HubError('not_found', `Message ${id} introuvable.`);
        if (p.status !== 'pending_approval') throw new HubError('wrong_status', `Message ${id} n'attend pas d'approbation (${p.status}).`);
        if (!seenHash || seenHash !== p.content_hash || contentHash(p) !== p.content_hash) {
          throw new HubError('changed_since_viewed', 'Le texte a change depuis que tu l\'as vu. Relis-le.');
        }
        if (db.prepare('SELECT 1 FROM published_log WHERE fingerprint = ?').get(p.fingerprint)) {
          throw new HubError('already_published', 'Ce contenu a deja ete publie.');
        }
        db.prepare("UPDATE posts SET status='approved', approved_hash=?, approved_at=?, updated_at=? WHERE id=?")
          .run(p.content_hash, Date.now(), Date.now(), id);
        audit(OWNER, 'approve', id);
        return toPublicPost(db, getPost.get(id));
      });
    },

    reject(id, reason) {
      const why = clean(reason).slice(0, LIMITS.reason) || 'refuse par le proprietaire';
      return tx(db, () => {
        const p = getPost.get(id);
        if (!p) throw new HubError('not_found', `Message ${id} introuvable.`);
        if (p.status === 'published') throw new HubError('locked', 'Deja publie.');
        db.prepare("UPDATE posts SET status='closed', closed_at=?, close_reason=?, approved_hash=NULL, approved_at=NULL, updated_at=? WHERE id=?")
          .run(Date.now(), why, Date.now(), id);
        audit(OWNER, 'reject', id, why);
        return toPublicPost(db, getPost.get(id));
      });
    },

    // PUBLIER: 3 verrous, tous dans la meme transaction.
    publish(id) {
      return tx(db, () => {
        const p = getPost.get(id);
        if (!p) throw new HubError('not_found', `Message ${id} introuvable.`);
        if (p.status === 'published') throw new HubError('already_published', 'Ce message est deja publie.');
        // Verrou 1: il faut une approbation.
        if (p.status !== 'approved') throw new HubError('not_approved', 'Pas approuve.');
        // Verrou 2: l'approbation doit correspondre EXACTEMENT au texte actuel (recalcule a partir du texte).
        if (p.approved_hash !== p.content_hash || contentHash(p) !== p.approved_hash) {
          throw new HubError('approval_stale', 'Le texte a change depuis l\'approbation. Il faut re-approuver.');
        }
        // Verrou 3: jamais publie avant (meme texte, meme a la mise en forme pres).
        const fp = fingerprint(p);
        const before = db.prepare('SELECT post_id FROM published_log WHERE fingerprint = ?').get(fp);
        if (before) throw new HubError('already_published', 'Ce contenu est deja sorti avant.', { post_id: before.post_id });

        const now = Date.now();
        db.prepare('INSERT INTO published_log(fingerprint, post_id, published_at) VALUES (?, ?, ?)').run(fp, id, now);
        publisher(db, p);
        db.prepare("UPDATE posts SET status='published', published_at=?, updated_at=? WHERE id=?").run(now, now, id);
        audit(OWNER, 'publish', id);
        return toPublicPost(db, getPost.get(id));
      });
    },

    closeAny(id, reason) {
      return this.reject(id, reason || 'ferme par le proprietaire');
    },

    // CLES: chaque agent a la sienne. On la montre UNE seule fois.
    rotateKey(agentId) {
      const a = db.prepare('SELECT * FROM agents WHERE id = ?').get(agentId);
      if (!a) throw new HubError('not_found', 'Agent inconnu.');
      const key = newKey(agentId);
      db.prepare('UPDATE agents SET key_hash=?, key_prefix=?, key_created_at=?, revoked_at=NULL, last_used_at=NULL WHERE id=?')
        .run(hashKey(key), keyPrefix(key), Date.now(), agentId);
      audit(OWNER, 'key_rotate', null, agentId);
      return { agent: agentId, key };
    },

    revokeKey(agentId) {
      const info = db.prepare('UPDATE agents SET revoked_at=? WHERE id=? AND revoked_at IS NULL').run(Date.now(), agentId);
      if (!db.prepare('SELECT 1 FROM agents WHERE id = ?').get(agentId)) throw new HubError('not_found', 'Agent inconnu.');
      audit(OWNER, 'key_revoke', null, agentId);
      return { agent: agentId, revoked: true, changed: info.changes > 0 };
    },
  };
}

// Au premier demarrage: cree les agents (Claude, Muse) avec une cle chacun.
export function ensureAgents(db, config) {
  const created = [];
  for (const a of config) {
    if (db.prepare('SELECT 1 FROM agents WHERE id = ?').get(a.id)) continue;
    const key = newKey(a.id);
    db.prepare('INSERT INTO agents(id, name, service, key_hash, key_prefix, key_created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(a.id, a.name, a.service, hashKey(key), keyPrefix(key), Date.now());
    created.push({ agent: a.id, key });
  }
  return created;
}

// Donnees d'EXEMPLE (inventees, aucun vrai client).
export function seedExamples(db) {
  if (db.prepare('SELECT COUNT(*) AS n FROM posts').get().n > 0) return 0;
  const now = Date.now();
  const rows = [
    ['claude', 'exemple', 'EXEMPLE: brouillon de texte pub', 'Texte fictif pour tester: "Decouvrez notre produit exemple, livraison rapide." Aucune vraie donnee.'],
    ['muse', 'exemple', 'EXEMPLE: idee de visuel', 'Idee fictive pour tester: photo claire, fond neutre, produit au centre. Aucune vraie donnee.'],
  ];
  for (const [author, target, title, body] of rows) {
    const doc = { target, title, body };
    db.prepare(`INSERT INTO posts(author, target, title, body, status, content_hash, fingerprint, is_example, created_at, updated_at)
                VALUES (?, ?, ?, ?, 'pending_approval', ?, ?, 1, ?, ?)`)
      .run(author, target, title, body, contentHash(doc), fingerprint(doc), now, now);
  }
  return rows.length;
}
