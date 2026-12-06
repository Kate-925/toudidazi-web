const { CONFIG } = require('./config');

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', CONFIG.allowOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Device-Id');
  res.setHeader('Access-Control-Max-Age', '86400');
}

function sendJson(res, statusCode, payload) {
  if (res.destroyed || res.writableEnded) return;
  setCorsHeaders(res);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

function getClientIp(req) {
  if (CONFIG.trustProxy) {
    // Prefer platform-verified headers that clients cannot trivially spoof on Vercel/Cloudflare/Aliyun
    const platformIp =
      req.headers['x-vercel-forwarded-for'] ||
      req.headers['cf-connecting-ip'] ||
      req.headers['x-real-ip'] ||
      req.headers['x-envoy-external-address'];
    if (typeof platformIp === 'string' && platformIp.trim()) {
      return platformIp.split(',')[0].trim().slice(0, 64);
    }
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) {
      // Take the last entry appended by the immediate trusted reverse proxy (harder to spoof than index 0)
      const list = xff.split(',').map(s => s.trim()).filter(Boolean);
      if (list.length) return list[list.length - 1].slice(0, 64);
    }
  }
  const remote = (req.socket && req.socket.remoteAddress) || 'unknown';
  return String(remote).replace(/^::ffff:/, '').slice(0, 64);
}

function getDeviceId(req) {
  const dev = req.headers['x-device-id'];
  if (typeof dev !== 'string') return 'anon';
  const clean = dev.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
  return clean || 'anon';
}

function getBearerToken(req) {
  const auth = req.headers['authorization'];
  if (typeof auth !== 'string') return '';
  const m = auth.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : '';
}

async function readJsonBody(req, maxBytes = CONFIG.maxBodyBytes) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    return req.body;
  }
  if (typeof req.body === 'string') {
    if (Buffer.byteLength(req.body, 'utf8') > maxBytes) {
      const err = new Error('请求体过大（请减少截图数量或降低分辨率）');
      err.statusCode = 413;
      throw err;
    }
    return req.body ? JSON.parse(req.body) : {};
  }

  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    const fail = (message, statusCode = 400) => {
      if (settled) return;
      settled = true;
      const err = new Error(message);
      err.statusCode = statusCode;
      reject(err);
    };

    req.on('data', chunk => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        req.pause();
        fail(`请求体过大（超过 ${(maxBytes / (1024 * 1024)).toFixed(1)}MB 上限，请减少截图数量）`, 413);
        try { req.destroy(); } catch {}
        return;
      }
      chunks.push(buf);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        const err = new Error('无效的 JSON 请求体');
        err.statusCode = 400;
        reject(err);
      }
    });

    req.on('error', err => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function readRawBody(req, maxBytes = 256 * 1024) {
  if (typeof req.body === 'string') {
    if (Buffer.byteLength(req.body, 'utf8') > maxBytes) {
      const err = new Error('请求体过大');
      err.statusCode = 413;
      throw err;
    }
    return Promise.resolve(req.body);
  }
  if (Buffer.isBuffer(req.body)) {
    if (req.body.length > maxBytes) {
      const err = new Error('请求体过大');
      err.statusCode = 413;
      throw err;
    }
    return Promise.resolve(req.body.toString('utf8'));
  }
  if (req.body && typeof req.body === 'object') {
    return Promise.resolve(JSON.stringify(req.body));
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on('data', chunk => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        settled = true;
        const err = new Error('请求体过大');
        err.statusCode = 413;
        reject(err);
        try { req.destroy(); } catch {}
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(chunks.length ? Buffer.concat(chunks).toString('utf8') : '');
    });
    req.on('error', err => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function getShanghaiDateKey(now = new Date()) {
  // Asia/Shanghai is UTC+8 without DST
  const shifted = new Date(now.getTime() + 8 * 3600 * 1000);
  return shifted.toISOString().slice(0, 10);
}

module.exports = {
  setCorsHeaders,
  sendJson,
  getClientIp,
  getDeviceId,
  getBearerToken,
  readJsonBody,
  readRawBody,
  getShanghaiDateKey
};
