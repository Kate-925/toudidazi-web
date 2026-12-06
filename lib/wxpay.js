const crypto = require('crypto');

// 微信虚拟支付（Midas / xpay）官方双签名与消息推送加解密工具（零依赖）

function calcPaySig(uri, postBody, appKey) {
  return crypto
    .createHmac('sha256', String(appKey || ''))
    .update(`${uri}&${postBody}`)
    .digest('hex');
}

function calcUserSignature(postBody, sessionKey) {
  return crypto
    .createHmac('sha256', String(sessionKey || ''))
    .update(String(postBody || ''))
    .digest('hex');
}

function generateOutTradeNo() {
  const now = new Date();
  const pad = n => String(n).padStart(2, '0');
  const ts = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const rnd = crypto.randomBytes(5).toString('hex').toUpperCase();
  // 8-32 位字母数字，不以下划线开头
  return `ODZ${ts}${rnd}`.slice(0, 28);
}

function sha1Hex(parts) {
  return crypto
    .createHash('sha1')
    .update(parts.map(s => String(s || '')).sort().join(''))
    .digest('hex');
}

function verifyMsgPushSignature({ token, timestamp, nonce, signature }) {
  if (!token || !signature) return false;
  const expected = sha1Hex([token, timestamp, nonce]);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(String(signature), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function verifyEncryptedMsgSignature({ token, timestamp, nonce, encrypt, msgSignature }) {
  if (!token || !encrypt || !msgSignature) return false;
  const expected = sha1Hex([token, timestamp, nonce, encrypt]);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(String(msgSignature), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function decryptWxMessage(encryptBase64, encodingAesKey, expectedAppId) {
  const aesKey = Buffer.from(String(encodingAesKey || '') + '=', 'base64');
  if (aesKey.length !== 32) {
    throw new Error('WX_XPAY_ENCODING_AES_KEY 长度无效（需 43 位字符）');
  }
  const iv = aesKey.subarray(0, 16);
  const decipher = crypto.createDecipheriv('aes-256-cbc', aesKey, iv);
  decipher.setAutoPadding(false);
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(String(encryptBase64 || ''), 'base64')),
    decipher.final()
  ]);

  // PKCS#7 unpad (block size 32 in WeChat spec)
  const pad = decrypted[decrypted.length - 1];
  const unpadded = (pad >= 1 && pad <= 32) ? decrypted.subarray(0, decrypted.length - pad) : decrypted;
  if (unpadded.length < 20) throw new Error('解密后的消息体格式无效');

  const msgLen = unpadded.readUInt32BE(16);
  const msg = unpadded.subarray(20, 20 + msgLen).toString('utf8');
  const appId = unpadded.subarray(20 + msgLen).toString('utf8');
  if (expectedAppId && appId && appId !== expectedAppId) {
    throw new Error('消息推送 AppID 校验不匹配');
  }
  return msg;
}

function extractXmlTag(xml, tagName) {
  const re = new RegExp(`<${tagName}>(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([^<]*))</${tagName}>`, 'i');
  const m = String(xml || '').match(re);
  if (!m) return '';
  return (m[1] !== undefined ? m[1] : m[2] || '').trim();
}

function extractXmlBlock(xml, tagName) {
  const re = new RegExp(`<${tagName}>([\\s\\S]*?)</${tagName}>`, 'i');
  const m = String(xml || '').match(re);
  return m ? m[1] : '';
}

function parseWxNotifyPayload(rawBody) {
  const trimmed = String(rawBody || '').trim();
  if (!trimmed) return { format: 'xml', raw: '' };

  if (trimmed.startsWith('{')) {
    const obj = JSON.parse(trimmed);
    const payInfo = obj.WeChatPayInfo || obj.weChatPayInfo || {};
    const goodsInfo = obj.GoodsInfo || obj.goodsInfo || {};
    return {
      format: 'json',
      encrypt: obj.Encrypt || '',
      event: obj.Event || '',
      openId: obj.OpenId || obj.FromUserName || '',
      outTradeNo: obj.OutTradeNo || '',
      wxOrderId: payInfo.MchOrderNo || obj.WxOrderId || '',
      productId: goodsInfo.ProductId || obj.ProductId || '',
      quantity: Math.max(1, parseInt(goodsInfo.Quantity || obj.Quantity || '1', 10) || 1),
      attach: goodsInfo.Attach || obj.Attach || '',
      rawObj: obj
    };
  }

  const payBlock = extractXmlBlock(trimmed, 'WeChatPayInfo');
  const goodsBlock = extractXmlBlock(trimmed, 'GoodsInfo');
  return {
    format: 'xml',
    encrypt: extractXmlTag(trimmed, 'Encrypt'),
    event: extractXmlTag(trimmed, 'Event'),
    openId: extractXmlTag(trimmed, 'OpenId') || extractXmlTag(trimmed, 'FromUserName'),
    outTradeNo: extractXmlTag(trimmed, 'OutTradeNo'),
    wxOrderId: extractXmlTag(payBlock || trimmed, 'MchOrderNo') || extractXmlTag(trimmed, 'WxOrderId'),
    productId: extractXmlTag(goodsBlock || trimmed, 'ProductId'),
    quantity: Math.max(1, parseInt(extractXmlTag(goodsBlock || trimmed, 'Quantity') || '1', 10) || 1),
    attach: extractXmlTag(goodsBlock || trimmed, 'Attach') || extractXmlTag(trimmed, 'Attach')
  };
}

let cachedAccessToken = { token: '', expiresAt: 0, appId: '' };

async function getWxAccessToken({ appId, appSecret, fetchImpl = fetch }) {
  const now = Date.now();
  if (cachedAccessToken.token && cachedAccessToken.appId === appId && cachedAccessToken.expiresAt > now + 120000) {
    return cachedAccessToken.token;
  }
  const qs = new URLSearchParams({
    grant_type: 'client_credential',
    appid: appId,
    secret: appSecret
  });
  const res = await fetchImpl(`https://api.weixin.qq.com/cgi-bin/token?${qs.toString()}`, {
    method: 'GET',
    signal: AbortSignal.timeout(12000)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(data.errmsg || `获取微信 access_token 失败 (${data.errcode || res.status})`);
  }
  cachedAccessToken = {
    token: data.access_token,
    appId,
    expiresAt: now + Math.max(300, Number(data.expires_in) || 7200) * 1000
  };
  return data.access_token;
}

async function queryXpayOrder({ accessToken, appKey, openid, env = 0, orderId, fetchImpl = fetch }) {
  const postBody = JSON.stringify({
    openid,
    env: Number(env) || 0,
    order_id: orderId
  });
  const paySig = calcPaySig('/xpay/query_order', postBody, appKey);
  const url = `https://api.weixin.qq.com/xpay/query_order?access_token=${encodeURIComponent(accessToken)}&pay_sig=${encodeURIComponent(paySig)}`;
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: postBody,
    signal: AbortSignal.timeout(15000)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || (typeof data.errcode === 'number' && data.errcode !== 0)) {
    throw new Error(data.errmsg || `查询虚拟支付订单失败 (${data.errcode || res.status})`);
  }
  return data.order || null;
}

module.exports = {
  calcPaySig,
  calcUserSignature,
  generateOutTradeNo,
  verifyMsgPushSignature,
  verifyEncryptedMsgSignature,
  decryptWxMessage,
  parseWxNotifyPayload,
  getWxAccessToken,
  queryXpayOrder
};
