// Guacamole "encrypted JSON" authentication payload (official extension format):
// base64( AES-128-CBC(zero IV, PKCS7)( HMAC-SHA256(json) || json ) ).
import { createCipheriv, createHmac, createHash, randomBytes, createDecipheriv, timingSafeEqual } from 'crypto';

export function buildGuacData({ keyHex, username, expiresMs, hostname, port = 3389, rdpUser, rdpPassword, connName = 'Workspace' }) {
  const key = Buffer.from(keyHex, 'hex');
  if (key.length !== 16) throw new Error('WORKSPACE_GUAC_KEY must be 16 bytes (32 hex chars)');
  const json = Buffer.from(JSON.stringify({
    username, expires: expiresMs,
    connections: {
      [connName]: {
        protocol: 'rdp',
        parameters: {
          hostname, port: String(port), username: rdpUser, password: rdpPassword,
          security: 'any', 'ignore-cert': 'true', 'resize-method': 'display-update',
          'disable-copy': 'false', 'enable-wallpaper': 'false',
        },
      },
    },
  }));
  const sig = createHmac('sha256', key).update(json).digest();
  const c = createCipheriv('aes-128-cbc', key, Buffer.alloc(16));
  return Buffer.concat([c.update(Buffer.concat([sig, json])), c.final()]).toString('base64');
}

// For tests only.
export function openGuacData(keyHex, data) {
  const key = Buffer.from(keyHex, 'hex');
  const d = createDecipheriv('aes-128-cbc', key, Buffer.alloc(16));
  const plain = Buffer.concat([d.update(Buffer.from(data, 'base64')), d.final()]);
  const sig = plain.subarray(0, 32), json = plain.subarray(32);
  const ok = timingSafeEqual(sig, createHmac('sha256', key).update(json).digest());
  return ok ? JSON.parse(json.toString()) : null;
}

// Per-user RDP credential, AES-256-GCM encrypted at rest with WORKSPACE_CRED_KEY (32 bytes hex).
export const newRdpPassword = () => randomBytes(24).toString('base64url');
export function sealSecret(keyHex, text) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), iv);
  const ct = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), ct].map((b) => b.toString('base64')).join('.');
}
export function openSecret(keyHex, sealed) {
  const [iv, tag, ct] = sealed.split('.').map((s) => Buffer.from(s, 'base64'));
  const d = createDecipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]).toString('utf8');
}

export const hashToken = (t) => createHash('sha256').update(t).digest('hex');
export function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}
