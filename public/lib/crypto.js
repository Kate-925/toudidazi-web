const crypto = require('crypto');

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function base64UrlDecode(str) {
  const norm = String(str).replace(/-/g, '+').replace(/_/g, '/');
  const pad = norm.length % 4 === 0 ? '' : '='.repeat(4 - (norm.length % 4));
  return Buffer.from(norm + pad, 'base64').toString('utf8');
}

function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function signJwt(payload, secret, ttlSec = 30 * 24 * 3600) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'HS256', typ: 'JWT' };
  const body = { ...payload, iat: now, exp: now + ttlSec };
  const unsigned = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(JSON.stringify(body))}`;
  const sig = crypto.createHmac('sha256', secret).update(unsigned).digest();
  return `${unsigned}.${base64UrlEncode(sig)}`;
}

function verifyJwt(token, secret) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [h64, p64, s64] = parts;
  try {
    const header = JSON.parse(base64UrlDecode(h64));
    if (!header || header.alg !== 'HS256' || header.typ !== 'JWT') return null;
    const expectedSig = base64UrlEncode(
      crypto.createHmac('sha256', secret).update(`${h64}.${p64}`).digest()
    );
    if (!timingSafeEqualStr(expectedSig, s64)) return null;
    const payload = JSON.parse(base64UrlDecode(p64));
    const now = Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== 'number' || payload.exp <= now) return null;
    return payload;
  } catch {
    return null;
  }
}

function generateOtp() {
  return String(crypto.randomInt(100000, 1000000));
}

function hashOtp(email, code, secret) {
  return crypto
    .createHmac('sha256', secret)
    .update(`otp:${String(email).toLowerCase()}:${String(code)}`)
    .digest('hex');
}

const CARD_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
function generateCardCode(prefix = 'ODZ') {
  const seg = () => {
    let out = '';
    for (let i = 0; i < 4; i++) {
      out += CARD_ALPHABET[crypto.randomInt(0, CARD_ALPHABET.length)];
    }
    return out;
  };
  return `${String(prefix || 'ODZ').toUpperCase()}-${seg()}-${seg()}-${seg()}`;
}

module.exports = {
  signJwt,
  verifyJwt,
  generateOtp,
  hashOtp,
  timingSafeEqualStr,
  generateCardCode
};
