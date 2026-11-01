// Web Push with nothing but WebCrypto, so the same code runs in the edge function (Deno) and in the tests (Node):
//   - the message is encrypted for the one device it's for (RFC 8291, "aes128gcm" content coding, RFC 8188);
//   - the request is signed with Luster's VAPID key (RFC 8292), so push services know who is sending.
// The tests check the encryption against the worked example in RFC 8291, Appendix A.
const enc = new TextEncoder();
const subtle = globalThis.crypto.subtle;

export const b64u = (bytes) => {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
export const unb64u = (s) => {
  const t = String(s).replace(/=+$/, '').replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(t + '='.repeat((4 - (t.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};
const concat = (...parts) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out; };

// an uncompressed P-256 point (0x04 || x || y) and its private scalar, as a JWK WebCrypto can import
const jwkOf = (publicRaw, d) => ({ kty: 'EC', crv: 'P-256', x: b64u(publicRaw.subarray(1, 33)), y: b64u(publicRaw.subarray(33, 65)), ...(d ? { d } : {}), ext: true });

async function hkdf(salt, ikm, info, length) {
  const key = await subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8));
}

async function encryptWith({ payload, uaPublic, authSecret, asKeyPair, salt }) {
  const ua = typeof uaPublic === 'string' ? unb64u(uaPublic) : uaPublic;
  const auth = typeof authSecret === 'string' ? unb64u(authSecret) : authSecret;
  if (ua.length !== 65 || ua[0] !== 4) throw new Error('bad p256dh key');
  if (auth.length !== 16) throw new Error('bad auth secret');
  const asPublic = new Uint8Array(await subtle.exportKey('raw', asKeyPair.publicKey));
  const uaKey = await subtle.importKey('raw', ua, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: uaKey }, asKeyPair.privateKey, 256));
  // RFC 8291 §3.4: the shared secret, mixed with the device's auth secret and both public keys
  const ikm = await hkdf(auth, ecdh, concat(enc.encode('WebPush: info\0'), ua, asPublic), 32);
  // RFC 8188 §2.2: content key and nonce from a fresh salt
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const data = typeof payload === 'string' ? enc.encode(payload) : payload;
  if (data.length > 3800) throw new Error('push message too long');
  const key = await subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const sealed = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, concat(data, new Uint8Array([2]))));   // 0x02: the last (only) record
  const rs = new Uint8Array([0, 0, 0x10, 0]);   // record size 4096
  return concat(salt, rs, new Uint8Array([asPublic.length]), asPublic, sealed);
}

// a fresh one-time key pair and salt for every message
export async function encrypt({ payload, p256dh, auth }) {
  const asKeyPair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  return encryptWith({ payload, uaPublic: p256dh, authSecret: auth, asKeyPair, salt: globalThis.crypto.getRandomValues(new Uint8Array(16)) });
}
// the same, with the fixed keys and salt of a test vector
export async function encryptForTest({ payload, uaPublic, authSecret, asPrivate, asPublic, salt }) {
  const pub = unb64u(asPublic);
  const privateKey = await subtle.importKey('jwk', { ...jwkOf(pub, asPrivate), key_ops: ['deriveBits'] }, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const publicKey = await subtle.importKey('raw', pub, { name: 'ECDH', namedCurve: 'P-256' }, true, []);
  return encryptWith({ payload, uaPublic, authSecret, asKeyPair: { privateKey, publicKey }, salt: unb64u(salt) });
}

// Luster's sending identity: made once by the push function and kept in the database
export async function newVapidKeys() {
  const kp = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await subtle.exportKey('jwk', kp.privateKey);
  const publicKey = b64u(await subtle.exportKey('raw', kp.publicKey));
  return { publicKey, privateJwk: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d } };
}

// RFC 8292: a signed note saying who sends, for which push service, valid for 12 hours
export async function vapidAuthorization(endpoint, keys, subject) {
  const aud = new URL(endpoint).origin; const exp = Math.floor(Date.now() / 1000) + 12 * 3600;
  const head = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const body = b64u(enc.encode(JSON.stringify({ aud, exp, sub: subject })));
  const key = await subtle.importKey('jwk', { ...keys.privateJwk, ext: true, key_ops: ['sign'] }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = new Uint8Array(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(`${head}.${body}`)));   // r || s, as JWS wants
  return `vapid t=${head}.${body}.${b64u(sig)}, k=${keys.publicKey}`;
}

// only the big browsers' push services; the database refuses anything else too
export const PUSH_HOST = /^https:\/\/([a-z0-9-]+\.)*(push\.apple\.com|fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)\//;

// one message to one device; resolves to the push service's HTTP status (404 / 410: the device unsubscribed)
export async function sendPush(sub, message, keys, subject, fetchImpl = fetch) {
  if (!PUSH_HOST.test(sub.endpoint)) return 0;
  const body = await encrypt({ payload: JSON.stringify(message), p256dh: sub.p256dh, auth: sub.auth });
  const res = await fetchImpl(sub.endpoint, {
    method: 'POST', body,
    headers: { Authorization: await vapidAuthorization(sub.endpoint, keys, subject), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '86400', Urgency: 'high' },
  });
  return res.status;
}
