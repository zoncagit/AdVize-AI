// Tout le contenu venant des agents est affiche avec textContent (jamais innerHTML).
let csrf = '';
const $ = (id) => document.getElementById(id);
function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) { if (k === 'class') e.className = v; else if (k === 'onclick') e.onclick = v; else e.setAttribute(k, v); }
  for (const k of kids) e.append(k);
  return e;
}
const say = (t) => { $('msg').textContent = t; };
async function api(path, body) {
  const r = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf': csrf }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (r.status === 401) { show(false); throw new Error('login'); }
  if (!r.ok) throw new Error(j.message || j.error || 'erreur');
  return j;
}
function show(on) { $('app').hidden = !on; $('login').hidden = on; }
async function run(path, body, okText) { try { await api(path, body); say(okText); } catch (e) { say('Refuse: ' + e.message); } load(); }

function card(p, buttons) {
  return el('div', { class: 'card' },
    el('div', {}, el('span', { class: 'tag' }, '#' + p.id), el('span', { class: 'tag' }, p.author), el('span', { class: 'tag' }, p.target),
      p.is_example ? el('span', { class: 'tag' }, 'EXEMPLE') : '', p.already_published_elsewhere ? el('span', { class: 'tag' }, 'DEJA PUBLIE AILLEURS') : ''),
    el('strong', {}, p.title), el('pre', {}, p.body), ...buttons);
}
async function load() {
  let s; try { s = await api('/owner/api/state'); } catch { return; }
  for (const id of ['pending', 'approved', 'published', 'closed']) $(id).replaceChildren();
  for (const p of s.posts) {
    const b = [];
    if (p.status === 'pending_approval') {
      b.push(el('button', { class: 'ok', onclick: () => run('/owner/api/approve', { id: p.id, hash: p.content_hash }, 'Approuve #' + p.id) }, 'Approve'));
      b.push(el('button', { class: 'bad', onclick: () => run('/owner/api/reject', { id: p.id }, 'Refuse #' + p.id) }, 'Refuser'));
    } else if (p.status === 'approved') {
      b.push(el('button', { class: 'ok', onclick: () => run('/owner/api/publish', { id: p.id }, 'Publie #' + p.id) }, 'Publier'));
      b.push(el('button', { onclick: () => run('/owner/api/close', { id: p.id }, 'Ferme #' + p.id) }, 'Fermer'));
    }
    const slot = { pending_approval: 'pending', approved: 'approved', published: 'published', closed: 'closed' }[p.status];
    $(slot).append(card(p, b));
  }
  const ag = $('agents'); ag.replaceChildren();
  for (const a of s.agents) {
    ag.append(el('div', { class: 'card' },
      el('strong', {}, a.name), el('span', { class: 'tag' }, a.revoked ? 'REVOQUEE' : 'active'),
      el('div', {}, 'Service: ' + a.service), el('div', {}, 'Cle: ' + a.key_prefix + '...'),
      el('button', { onclick: async () => { try { const r = await api(`/owner/api/keys/${a.id}/rotate`, {}); say(''); ag.prepend(el('div', { class: 'card' }, 'Nouvelle cle ' + a.name + ' (affichee UNE seule fois): ', el('code', {}, r.key))); } catch (e) { say(e.message); } } }, 'Nouvelle cle'),
      el('button', { class: 'bad', onclick: () => run(`/owner/api/keys/${a.id}/revoke`, {}, 'Cle ' + a.name + ' revoquee') }, 'Revoquer')));
  }
  $('audit').replaceChildren(...s.audit.map((x) => el('div', {}, `${new Date(x.at ?? x.created_at ?? 0).toLocaleString()} - ${x.actor} ${x.action} ${x.post_id ?? ''} ${x.detail ?? ''}`)));
  $('outbox').replaceChildren(...s.outbox.map((x) => el('div', {}, `#${x.post_id} -> ${x.target}: ${x.title}`)));
}
$('lf').onsubmit = async (e) => {
  e.preventDefault();
  const r = await fetch('/owner/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: $('pw').value }) });
  const j = await r.json();
  if (!r.ok) { $('lerr').textContent = 'Mot de passe incorrect.'; return; }
  csrf = j.csrf; $('pw').value = ''; show(true); load();
};
$('logout').onclick = async () => { await api('/owner/logout', {}); show(false); };
(async () => { try { csrf = (await api('/owner/api/me')).csrf; show(true); load(); } catch { show(false); } })();
