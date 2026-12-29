import { randomBytes, createHash, scryptSync, timingSafeEqual } from 'node:crypto';

// Une cle = un long secret aleatoire. On ne garde QUE son empreinte (hash) dans la base.
export const newKey = (agentId) => `hub_${agentId}_${randomBytes(24).toString('base64url')}`;
export const hashKey = (key) => createHash('sha256').update(String(key)).digest('hex');
export const keyPrefix = (key) => String(key).slice(0, 12);

export function hashPassword(password, salt = randomBytes(16)) {
  const hash = scryptSync(String(password), salt, 32);
  return `${salt.toString('hex')}:${hash.toString('hex')}`;
}

export function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [saltHex, hashHex] = stored.split(':');
  const expected = Buffer.from(hashHex, 'hex');
  const actual = scryptSync(String(password), Buffer.from(saltHex, 'hex'), expected.length);
  return timingSafeEqual(actual, expected);
}
