import { createHash } from 'node:crypto';

export const LIMITS = { title: 200, body: 5000, target: 100, reason: 300 };
export const STATUSES = ['pending_approval', 'approved', 'published', 'closed'];

export class HubError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    this.extra = extra;
  }
}

const norm = (s) => String(s ?? '').normalize('NFC').trim();
const collapse = (s) => norm(s).toLowerCase().replace(/\s+/g, ' ');
const sha = (s) => createHash('sha256').update(s).digest('hex');

// Empreinte EXACTE du contenu: si un seul caractere change, elle change.
// C'est elle que l'approbation "memorise".
export const contentHash = ({ target, title, body }) =>
  sha(JSON.stringify([norm(target), norm(title), norm(body)]));

// Empreinte "souple" (majuscules et espaces ignores): sert a reperer un doublon deja publie,
// meme si quelqu'un change juste la mise en forme.
export const fingerprint = ({ target, title, body }) =>
  sha(JSON.stringify([collapse(target), collapse(title), collapse(body)]));

export const clean = (s) => norm(s);

export function checkText(field, value, { min = 1, max }) {
  const v = norm(value);
  if (v.length < min) throw new HubError('invalid', `${field} est vide.`);
  if (v.length > max) throw new HubError('invalid', `${field} est trop long (max ${max} caracteres).`);
  return v;
}

export function makeAudit(db) {
  const stmt = db.prepare('INSERT INTO audit(at, actor, action, post_id, detail) VALUES (?, ?, ?, ?, ?)');
  return (actor, action, postId = null, detail = '') =>
    stmt.run(Date.now(), actor, action, postId, String(detail).slice(0, 300));
}

export function toPublicPost(db, p) {
  const seen = db.prepare('SELECT post_id FROM published_log WHERE fingerprint = ?').get(p.fingerprint);
  return {
    id: p.id,
    author: p.author,
    target: p.target,
    title: p.title,
    body: p.body,
    status: p.status,
    // "approved" n'est vrai que si l'approbation correspond EXACTEMENT au texte actuel.
    approved: p.status === 'approved' && p.approved_hash === p.content_hash,
    already_published_elsewhere: Boolean(seen) && seen.post_id !== p.id,
    created_at: p.created_at,
    updated_at: p.updated_at,
    published_at: p.published_at,
    closed_at: p.closed_at,
    close_reason: p.close_reason,
    is_example: Boolean(p.is_example),
  };
}
