const { CONFIG } = require('./config');
const { signJwt, verifyJwt, generateOtp, hashOtp } = require('./crypto');
const {
  setCorsHeaders,
  sendJson,
  getClientIp,
  getDeviceId,
  getBearerToken,
  readJsonBody,
  readRawBody,
  getShanghaiDateKey
} = require('./http');
const { getStore } = require('./store');
const { sendOtpEmail } = require('./mailer');
const { buildTaskSpec, extractJSON, normalizeTaskResult } = require('./prompts');
const {
  extractTxtText,
  extractDocxText,
  extractPdfTextLocal,
  isReadableResumeText,
  extractDocumentViaDashScope
} = require('./docparser');
const {
  calcPaySig,
  calcUserSignature,
  generateOutTradeNo,
  verifyMsgPushSignature,
  verifyEncryptedMsgSignature,
  decryptWxMessage,
  parseWxNotifyPayload,
  getWxAccessToken,
  queryXpayOrder
} = require('./wxpay');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function resolveAuth(req) {
  const token = getBearerToken(req);
  if (!token) return { email: null, tokenInvalid: false };
  const payload = verifyJwt(token, CONFIG.jwtSecret);
  if (!payload || !payload.sub) return { email: null, tokenInvalid: true };
  return { email: String(payload.sub).toLowerCase(), tokenInvalid: false };
}

function extractModelContent(data) {
  if (!data || typeof data !== 'object') return '';
  const choice = data.choices && data.choices[0];
  if (choice) {
    const c = choice.message && choice.message.content;
    if (typeof c === 'string' && c.trim()) return c;
    if (Array.isArray(c)) {
      const joined = c.map(p => (typeof p === 'string' ? p : (p && p.text) || '')).filter(Boolean).join('\n');
      if (joined.trim()) return joined;
    }
    if (typeof choice.text === 'string' && choice.text.trim()) return choice.text;
    if (choice.message && typeof choice.message.reasoning_content === 'string' && choice.message.reasoning_content.trim()) {
      return choice.message.reasoning_content;
    }
  }
  if (typeof data.output_text === 'string' && data.output_text.trim()) return data.output_text;
  if (data.output && typeof data.output.text === 'string' && data.output.text.trim()) return data.output.text;
  return '';
}

async function callUpstreamModel({
  spec,
  signal,
  fetchImpl = fetch,
  forceNoJsonFormat = false,
  forceNoThinkingFlag = false
}) {
  const targetBaseUrl = spec.useVision ? CONFIG.visionBaseUrl : CONFIG.apiBaseUrl;
  const model = spec.useVision ? CONFIG.visionModel : CONFIG.textModel;

  const upstreamPayload = {
    model,
    messages: spec.messages,
    temperature: spec.temperature,
    max_tokens: spec.maxTokens
  };

  if (spec.enableSearch && CONFIG.enableSearch && !spec.useVision) {
    upstreamPayload.enable_search = true;
  }
  if (!spec.useVision && !CONFIG.enableThinking && !forceNoThinkingFlag) {
    upstreamPayload.enable_thinking = false;
  }
  if (spec.expectJson && !spec.useVision && !forceNoJsonFormat) {
    upstreamPayload.response_format = { type: 'json_object' };
  }

  const startedAt = Date.now();
  const timeoutSignal = AbortSignal.timeout(CONFIG.upstreamTimeoutMs);
  const combinedSignal = typeof AbortSignal.any === 'function'
    ? AbortSignal.any([signal, timeoutSignal])
    : signal;

  const upstreamRes = await fetchImpl(`${targetBaseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${CONFIG.apiKey}`
    },
    body: JSON.stringify(upstreamPayload),
    signal: combinedSignal
  });

  const rawText = await upstreamRes.text();
  let data = {};
  try { data = JSON.parse(rawText); } catch {}

  if (!upstreamRes.ok) {
    // Graceful fallback if an OpenAI-compatible provider rejects enable_thinking or response_format
    if (upstreamRes.status === 400 && !forceNoThinkingFlag && /enable_thinking/i.test(rawText)) {
      return callUpstreamModel({ spec, signal, fetchImpl, forceNoJsonFormat, forceNoThinkingFlag: true });
    }
    if (upstreamRes.status === 400 && upstreamPayload.response_format && /response_format/i.test(rawText)) {
      return callUpstreamModel({ spec, signal, fetchImpl, forceNoJsonFormat: true, forceNoThinkingFlag });
    }
    if (process.env.NODE_ENV !== 'test') {
      console.error(`[AI ERROR] model=${model} status=${upstreamRes.status} ms=${Date.now() - startedAt} body=${rawText.slice(0, 200)}`);
    }
    const errMsg = (data.error && data.error.message) || `上游接口报错 (${upstreamRes.status}): ${rawText.slice(0, 140)}`;
    const err = new Error(errMsg);
    err.statusCode = 502;
    throw err;
  }

  const content = extractModelContent(data);
  if (!content) {
    const err = new Error(`模型 [${model}] 返回空内容`);
    err.statusCode = 502;
    throw err;
  }
  if (process.env.NODE_ENV !== 'test') {
    console.log(`[AI OK] model=${model} ms=${Date.now() - startedAt} chars=${content.length}`);
  }
  return content;
}

function createHandlers(deps = {}) {
  const resolveStore = () => deps.store || getStore();
  const sendMail = deps.sendOtpEmail || sendOtpEmail;
  const fetchImpl = deps.fetchImpl || fetch;

  async function handleQuota(req, res) {
    setCorsHeaders(res);
    if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'Method Not Allowed' });

    try {
      const store = resolveStore();
      const { email, tokenInvalid } = resolveAuth(req);
      const ip = getClientIp(req);
      const deviceId = getDeviceId(req);
      const dateKey = getShanghaiDateKey();
      let snap = await store.getQuotaSnapshot({ email, deviceId, ip, dateKey });
      if (email && !snap.loggedIn) {
        await store.getOrCreateUser(email, CONFIG.userFreeBonus);
        snap = await store.getQuotaSnapshot({ email, deviceId, ip, dateKey });
      }
      return sendJson(res, 200, { ...snap, tokenExpired: tokenInvalid });
    } catch (err) {
      return sendJson(res, 500, { error: '获取额度状态失败：' + err.message });
    }
  }

  async function handleSendCode(req, res) {
    setCorsHeaders(res);
    if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method Not Allowed' });

    let body;
    try { body = await readJsonBody(req, 64 * 1024); }
    catch (err) { return sendJson(res, err.statusCode || 400, { error: err.message }); }

    const email = String(body.email || '').trim().toLowerCase();
    if (!EMAIL_RE.test(email) || email.length > 120) {
      return sendJson(res, 400, { error: '请输入有效的邮箱地址' });
    }

    try {
      const store = resolveStore();
      const ip = getClientIp(req);
      const code = generateOtp();
      const codeHash = hashOtp(email, code, CONFIG.jwtSecret);

      const stored = await store.checkAndStoreOtp({
        email,
        ip,
        codeHash,
        ttlSec: CONFIG.otpTtlSec,
        cooldownSec: CONFIG.otpCooldownSec,
        ipHourlyLimit: CONFIG.otpIpHourlyLimit
      });
      if (!stored.ok) {
        return sendJson(res, stored.statusCode || 429, { error: stored.error });
      }

      const mailRes = await sendMail(email, code);
      const resp = {
        ok: true,
        message: '验证码已发送，请查收邮箱（10 分钟内有效）',
        provider: mailRes.provider
      };
      if (CONFIG.allowDevOtpEcho && mailRes.provider === 'console') {
        resp.devCode = code;
      }
      return sendJson(res, 200, resp);
    } catch (err) {
      return sendJson(res, 502, { error: '发送验证码失败：' + err.message });
    }
  }

  async function handleLogin(req, res) {
    setCorsHeaders(res);
    if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method Not Allowed' });

    let body;
    try { body = await readJsonBody(req, 64 * 1024); }
    catch (err) { return sendJson(res, err.statusCode || 400, { error: err.message }); }

    const email = String(body.email || '').trim().toLowerCase();
    const code = String(body.code || '').trim();
    if (!EMAIL_RE.test(email)) return sendJson(res, 400, { error: '请输入有效的邮箱地址' });
    if (!/^\d{6}$/.test(code)) return sendJson(res, 400, { error: '请输入 6 位数字验证码' });

    try {
      const store = resolveStore();
      const codeHash = hashOtp(email, code, CONFIG.jwtSecret);
      const check = await store.verifyAndConsumeOtp({
        email,
        codeHash,
        maxAttempts: CONFIG.otpMaxAttempts
      });
      if (!check.ok) {
        return sendJson(res, 400, { error: check.error });
      }

      const { user, isNew } = await store.getOrCreateUser(email, CONFIG.userFreeBonus);
      const token = signJwt({ sub: user.email }, CONFIG.jwtSecret, CONFIG.jwtTtlSec);
      const quota = await store.getQuotaSnapshot({
        email: user.email,
        deviceId: getDeviceId(req),
        ip: getClientIp(req),
        dateKey: getShanghaiDateKey()
      });

      return sendJson(res, 200, {
        ok: true,
        token,
        email: user.email,
        isNewUser: isNew,
        quota
      });
    } catch (err) {
      return sendJson(res, 500, { error: '登录失败：' + err.message });
    }
  }

  async function handleWxLogin(req, res) {
    setCorsHeaders(res);
    if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method Not Allowed' });

    const appId = deps.wxAppId || CONFIG.wxAppId || (process.env.WX_APPID || '').trim();
    const appSecret = deps.wxAppSecret || CONFIG.wxAppSecret || (process.env.WX_APPSECRET || '').trim();
    if (!appId || !appSecret) {
      return sendJson(res, 500, { error: '服务端尚未配置 WX_APPID / WX_APPSECRET 环境变量' });
    }

    let body;
    try { body = await readJsonBody(req, 64 * 1024); }
    catch (err) { return sendJson(res, err.statusCode || 400, { error: err.message }); }

    const code = String(body.code || '').trim();
    if (!code || code.length > 128) {
      return sendJson(res, 400, { error: '缺少有效的微信登录凭证 code' });
    }

    try {
      const qs = new URLSearchParams({
        appid: appId,
        secret: appSecret,
        js_code: code,
        grant_type: 'authorization_code'
      });
      const wxRes = await fetchImpl(`https://api.weixin.qq.com/sns/jscode2session?${qs.toString()}`, {
        method: 'GET',
        signal: AbortSignal.timeout(12000)
      });
      const wxData = await wxRes.json().catch(() => ({}));
      if (!wxRes.ok || wxData.errcode || !wxData.openid) {
        const msg = wxData.errmsg
          ? `微信登录校验失败 (${wxData.errcode || wxRes.status}): ${wxData.errmsg}`
          : '微信登录校验失败，请检查 WX_APPID 与 WX_APPSECRET 是否匹配';
        return sendJson(res, 400, { error: msg });
      }

      const openid = String(wxData.openid).trim();
      const accountId = `wx:${openid}`;
      const store = resolveStore();
      const { user, isNew } = await store.getOrCreateUser(accountId, CONFIG.userFreeBonus);
      const token = signJwt({ sub: user.email, provider: 'wechat' }, CONFIG.jwtSecret, CONFIG.jwtTtlSec);
      const quota = await store.getQuotaSnapshot({
        email: user.email,
        deviceId: getDeviceId(req),
        ip: getClientIp(req),
        dateKey: getShanghaiDateKey()
      });

      return sendJson(res, 200, {
        ok: true,
        token,
        email: user.email,
        provider: 'wechat',
        isNewUser: isNew,
        quota
      });
    } catch (err) {
      return sendJson(res, 502, { error: '微信登录请求失败：' + err.message });
    }
  }

  async function handleVipRedeem(req, res) {
    setCorsHeaders(res);
    if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method Not Allowed' });

    const { email } = resolveAuth(req);
    if (!email) {
      return sendJson(res, 401, { code: 'NEED_LOGIN', error: '请先登录邮箱账号后再兑换卡密' });
    }

    let body;
    try { body = await readJsonBody(req, 64 * 1024); }
    catch (err) { return sendJson(res, err.statusCode || 400, { error: err.message }); }

    const code = String(body.code || '').trim().toUpperCase();
    if (!code || code.length > 64) {
      return sendJson(res, 400, { error: '请输入有效的卡密' });
    }

    try {
      const store = resolveStore();
      const envCards = CONFIG.getEnvVipCards();
      const envCardDays = envCards[code] ? envCards[code].days : 0;

      const result = await store.redeemVipCard({ email, code, envCardDays });
      if (!result.ok) {
        return sendJson(res, 400, { error: result.error });
      }

      const quota = await store.getQuotaSnapshot({
        email,
        deviceId: getDeviceId(req),
        ip: getClientIp(req),
        dateKey: getShanghaiDateKey()
      });

      return sendJson(res, 200, {
        ok: true,
        days: result.days,
        proExpiresAt: result.proExpiresAt,
        quota
      });
    } catch (err) {
      return sendJson(res, 500, { error: '兑换卡密失败：' + err.message });
    }
  }

  async function handleChat(req, res) {
    setCorsHeaders(res);
    if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method Not Allowed' });
    if (!CONFIG.apiKey && !deps.fetchImpl) {
      return sendJson(res, 500, { error: '服务端尚未配置 DASHSCOPE_API_KEY' });
    }

    let clientDisconnected = false;
    const abortController = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) {
        clientDisconnected = true;
        abortController.abort();
      }
    });

    let body;
    try { body = await readJsonBody(req); }
    catch (err) { return sendJson(res, err.statusCode || 400, { error: err.message }); }

    const task = String(body.task || '').trim();
    const payload = body.payload && typeof body.payload === 'object' ? body.payload : {};
    const analysisId = typeof body.analysisId === 'string'
      ? body.analysisId.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64)
      : '';

    let spec;
    try {
      spec = buildTaskSpec(task, payload);
    } catch (err) {
      return sendJson(res, err.statusCode || 400, { error: err.message });
    }

    const store = resolveStore();
    const { email, tokenInvalid } = resolveAuth(req);
    if (tokenInvalid) {
      return sendJson(res, 401, { code: 'TOKEN_EXPIRED', error: '登录状态已过期，请重新登录邮箱' });
    }

    const ip = getClientIp(req);
    const deviceId = getDeviceId(req);
    const dateKey = getShanghaiDateKey();
    const isOcrTask = task === 'ocr_jd' || task === 'ocr_resume';
    const slot = (task === 'stage1' || task === 'stage2') ? task : 'single';

    let reservedOcr = false;
    let reservedCredit = null;

    try {
      if (isOcrTask) {
        const snap = await store.getQuotaSnapshot({ email, deviceId, ip, dateKey });
        if (snap.plan !== 'pro' && snap.remaining <= 0) {
          return sendJson(res, 402, {
            code: email ? 'NEED_PRO' : 'NEED_LOGIN',
            error: email
              ? '免费解析次数已用完，兑换卡密解锁 Pro 即可继续识图与分析'
              : '游客 2 次体验已用完，登录即可再领 3 次免费解析！',
            quota: snap
          });
        }
        const ocrRes = await store.reserveDailyOcr({ email, deviceId, ip, dateKey });
        if (!ocrRes.ok) {
          return sendJson(res, 429, {
            code: 'OCR_DAILY_LIMIT',
            error: '今日识图请求过于频繁，请明天再试或直接粘贴文本 JD',
            quota: snap
          });
        }
        reservedOcr = true;
      } else {
        reservedCredit = await store.reserveAnalysisCredit({
          email,
          deviceId,
          ip,
          dateKey,
          analysisId,
          slot
        });
        if (!reservedCredit.ok && email && reservedCredit.code === 'NEED_LOGIN') {
          await store.getOrCreateUser(email, CONFIG.userFreeBonus);
          reservedCredit = await store.reserveAnalysisCredit({
            email,
            deviceId,
            ip,
            dateKey,
            analysisId,
            slot
          });
        }
        if (!reservedCredit.ok) {
          return sendJson(res, 402, {
            code: reservedCredit.code,
            error: reservedCredit.error,
            quota: reservedCredit.quota
          });
        }
      }

      let rawContent = await callUpstreamModel({ spec, signal: abortController.signal, fetchImpl });

      if (clientDisconnected || res.destroyed || res.writableEnded) {
        throw Object.assign(new Error('CLIENT_DISCONNECTED'), { isDisconnect: true });
      }

      let parsedData = null;
      if (spec.expectJson) {
        try {
          parsedData = normalizeTaskResult(task, extractJSON(rawContent));
        } catch {
          // One automatic JSON repair retry
          const retrySpec = {
            ...spec,
            temperature: 0.1,
            messages: [
              ...spec.messages,
              { role: 'assistant', content: rawContent.slice(0, 3000) },
              { role: 'user', content: '你刚才的输出不是合法 JSON。请严格只输出一个完整合法的 JSON 对象，不要包含任何解释、注释或 Markdown 标记。' }
            ]
          };
          rawContent = await callUpstreamModel({ spec: retrySpec, signal: abortController.signal, fetchImpl });
          if (clientDisconnected || res.destroyed || res.writableEnded) {
            throw Object.assign(new Error('CLIENT_DISCONNECTED'), { isDisconnect: true });
          }
          parsedData = normalizeTaskResult(task, extractJSON(rawContent));
        }
      }

      if (!isOcrTask && (slot === 'stage1' || slot === 'stage2') && analysisId) {
        await store.markAnalysisSlotDone({ email, deviceId, ip, analysisId, slot });
      }

      const freshQuota = await store.getQuotaSnapshot({ email, deviceId, ip, dateKey });
      return sendJson(res, 200, {
        ok: true,
        task,
        data: parsedData,
        content: rawContent,
        quota: freshQuota
      });
    } catch (err) {
      // Always refund reserved quota/OCR on upstream failure, parse failure, or client disconnect
      try {
        if (reservedOcr) {
          await store.refundDailyOcr({ email, deviceId, ip, dateKey });
        }
        if (reservedCredit && reservedCredit.ok) {
          await store.refundAnalysisCredit({
            email,
            deviceId,
            ip,
            analysisId,
            slot,
            wasCharged: reservedCredit.charged
          });
        }
      } catch {}

      if (clientDisconnected || err.isDisconnect || err.name === 'AbortError') {
        return;
      }
      const isTimeout = err.name === 'TimeoutError' || /timeout/i.test(err.message);
      const status = isTimeout ? 504 : (err.statusCode || 500);
      const message = isTimeout
        ? 'AI 响应超时（本次未扣除次数），请稍后重试'
        : `调用 AI 服务失败（本次未扣除次数）：${err.message}`;
      return sendJson(res, status, { error: message });
    }
  }

  async function handleParseResume(req, res) {
    setCorsHeaders(res);
    if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method Not Allowed' });

    let body;
    try { body = await readJsonBody(req, Math.max(CONFIG.maxBodyBytes, 4.2 * 1024 * 1024)); }
    catch (err) { return sendJson(res, err.statusCode || 400, { error: err.message }); }

    const fileName = String(body.fileName || 'resume.pdf').trim();
    const rawBase64 = String(body.base64 || '').replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
    if (!rawBase64) {
      return sendJson(res, 400, { error: '缺少文档内容，请重新选择文件' });
    }

    const ext = (fileName.split('.').pop() || '').toLowerCase();
    if (ext === 'doc') {
      return sendJson(res, 400, { error: '暂不支持旧版 .doc 格式，请先另存为 PDF 或 .docx 再上传' });
    }
    if (!['pdf', 'docx', 'txt', 'md'].includes(ext)) {
      return sendJson(res, 400, { error: '仅支持 PDF / DOCX / TXT 格式简历文档' });
    }

    let buffer;
    try {
      buffer = Buffer.from(rawBase64, 'base64');
    } catch {
      return sendJson(res, 400, { error: '文档编码无效，请重新选择文件' });
    }
    if (!buffer.length) {
      return sendJson(res, 400, { error: '文档内容为空' });
    }
    if (buffer.length > 3.2 * 1024 * 1024) {
      return sendJson(res, 413, { error: '文档大小超过 3MB，请压缩后上传或改用「截图识别」' });
    }

    try {
      if (ext === 'txt' || ext === 'md') {
        const text = extractTxtText(buffer);
        if (!text || text.length < 15) {
          return sendJson(res, 422, { error: '未在文本文件中提取到有效内容' });
        }
        return sendJson(res, 200, { ok: true, fileName, text, method: 'local-txt' });
      }

      if (ext === 'docx') {
        const text = extractDocxText(buffer);
        if (!text || text.length < 15) {
          return sendJson(res, 422, { error: '未能从该 DOCX 中提取到有效文字（可能是纯图片简历，请改用「截图识别」）' });
        }
        return sendJson(res, 200, { ok: true, fileName, text, method: 'local-docx' });
      }

      // PDF: Tier 1 零成本纯本地快速提取（支持 FlateDecode + ToUnicode CMap 中文）
      const localText = extractPdfTextLocal(buffer);
      if (isReadableResumeText(localText)) {
        return sendJson(res, 200, { ok: true, fileName, text: localText, method: 'local-pdf' });
      }

      // PDF: Tier 2 复杂字体/扫描版 PDF 自动兜底调用百炼 qwen-long 文档解析（不扣分析次数，仅受防刷限流保护）
      const store = resolveStore();
      const { email } = resolveAuth(req);
      const ip = getClientIp(req);
      const deviceId = getDeviceId(req);
      const dateKey = getShanghaiDateKey();
      const ocrReserve = await store.reserveDailyOcr({
        email,
        deviceId,
        ip,
        dateKey,
        limit: email ? CONFIG.maxDailyOcr : CONFIG.maxDailyOcrGuest
      });
      if (!ocrReserve.ok) {
        return sendJson(res, ocrReserve.statusCode || 429, { error: ocrReserve.error });
      }

      try {
        const aiText = await extractDocumentViaDashScope({
          buffer,
          fileName,
          apiBaseUrl: CONFIG.apiBaseUrl,
          apiKey: deps.apiKey !== undefined ? deps.apiKey : CONFIG.apiKey,
          timeoutMs: CONFIG.upstreamTimeoutMs,
          fetchImpl
        });
        if (!aiText || aiText.length < 15) {
          await store.refundDailyOcr({ email, deviceId, ip, dateKey });
          return sendJson(res, 422, { error: '该 PDF 可能是纯图片扫描件，建议截图后使用「从相册选简历截图识别」' });
        }
        return sendJson(res, 200, { ok: true, fileName, text: aiText, method: 'ai-pdf' });
      } catch (aiErr) {
        try { await store.refundDailyOcr({ email, deviceId, ip, dateKey }); } catch {}
        return sendJson(res, 422, { error: aiErr.message || '该 PDF 暂无法直接解析，请改用「从相册选简历截图识别」' });
      }
    } catch (err) {
      return sendJson(res, 422, { error: '解析文档失败：' + (err.message || '文件可能已加密或损坏') });
    }
  }

  async function handleUpdateProfile(req, res) {
    setCorsHeaders(res);
    if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method Not Allowed' });

    const { email, tokenInvalid } = resolveAuth(req);
    if (!email) {
      return sendJson(res, 401, {
        error: tokenInvalid ? '登录已过期，请重新登录' : '请先登录后再设置昵称',
        code: 'NEED_LOGIN'
      });
    }

    let body;
    try { body = await readJsonBody(req, 16 * 1024); }
    catch (err) { return sendJson(res, err.statusCode || 400, { error: err.message }); }

    const nickname = String(body.nickname || '').trim().slice(0, 24);
    if (!nickname) {
      return sendJson(res, 400, { error: '昵称不能为空' });
    }

    try {
      const store = resolveStore();
      const updated = await store.updateUserNickname(email, nickname);
      if (!updated.ok) return sendJson(res, 400, { error: updated.error });
      const quota = await store.getQuotaSnapshot({
        email,
        deviceId: getDeviceId(req),
        ip: getClientIp(req),
        dateKey: getShanghaiDateKey()
      });
      return sendJson(res, 200, { ok: true, nickname: updated.nickname, quota });
    } catch (err) {
      return sendJson(res, 500, { error: '更新昵称失败：' + err.message });
    }
  }

  async function handleWxVirtualOrder(req, res) {
    setCorsHeaders(res);
    if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method Not Allowed' });

    const { email, tokenInvalid } = resolveAuth(req);
    if (!email) {
      return sendJson(res, 401, {
        error: tokenInvalid ? '登录已过期，请重新微信登录后开通会员' : '请先点击「微信一键登录」后再开通会员',
        code: 'NEED_LOGIN'
      });
    }
    if (!email.startsWith('wx:')) {
      return sendJson(res, 400, { error: '微信虚拟支付仅支持微信一键登录账号；邮箱账号请使用卡密兑换或切换微信登录' });
    }

    const appId = deps.wxAppId || CONFIG.wxAppId || (process.env.WX_APPID || '').trim();
    const appSecret = deps.wxAppSecret || CONFIG.wxAppSecret || (process.env.WX_APPSECRET || '').trim();
    const offerId = deps.wxXpayOfferId || CONFIG.wxXpayOfferId || (process.env.WX_XPAY_OFFER_ID || '').trim();
    const appKey = deps.wxXpayAppKey || CONFIG.wxXpayAppKey || (process.env.WX_XPAY_APPKEY || '').trim();
    const envVal = deps.wxXpayEnv !== undefined ? deps.wxXpayEnv : CONFIG.wxXpayEnv;

    if (!appId || !appSecret || !offerId || !appKey) {
      return sendJson(res, 503, {
        error: '虚拟支付正在配置中：请在服务端配置 WX_XPAY_OFFER_ID 与 WX_XPAY_APPKEY 环境变量'
      });
    }

    let body;
    try { body = await readJsonBody(req, 32 * 1024); }
    catch (err) { return sendJson(res, err.statusCode || 400, { error: err.message }); }

    const planId = String(body.planId || '').trim().toLowerCase();
    const code = String(body.code || '').trim();
    const plans = CONFIG.getVipPlans();
    const plan = plans[planId];
    if (!plan) {
      return sendJson(res, 400, { error: '无效的会员套餐（仅支持 month 月卡 / quarter 季卡）' });
    }
    if (!code || code.length > 128) {
      return sendJson(res, 400, { error: '缺少微信会话凭证 code，请重试' });
    }

    try {
      const qs = new URLSearchParams({
        appid: appId,
        secret: appSecret,
        js_code: code,
        grant_type: 'authorization_code'
      });
      const wxRes = await fetchImpl(`https://api.weixin.qq.com/sns/jscode2session?${qs.toString()}`, {
        method: 'GET',
        signal: AbortSignal.timeout(12000)
      });
      const wxData = await wxRes.json().catch(() => ({}));
      if (!wxRes.ok || wxData.errcode || !wxData.openid || !wxData.session_key) {
        return sendJson(res, 401, {
          error: `获取微信支付会话失败 (${wxData.errcode || wxRes.status})，请重试`
        });
      }

      const openid = String(wxData.openid);
      if (`wx:${openid}`.toLowerCase() !== email) {
        return sendJson(res, 403, { error: '当前微信身份与登录账号不一致，请退出后重新微信登录' });
      }

      const outTradeNo = generateOutTradeNo();
      const signDataObj = {
        offerId: String(offerId),
        buyQuantity: 1,
        env: Number(envVal) || 0,
        currencyType: 'CNY',
        productId: plan.productId,
        goodsPrice: plan.priceFen,
        outTradeNo,
        attach: `plan=${plan.id}`
      };
      // 原样 JSON 字符串，前后端签名与拉起支付必须严格一致
      const signData = JSON.stringify(signDataObj);
      const paySig = calcPaySig('requestVirtualPayment', signData, appKey);
      const signature = calcUserSignature(signData, wxData.session_key);

      const store = resolveStore();
      await store.createVirtualOrder({
        outTradeNo,
        email,
        openid,
        planId: plan.id,
        productId: plan.productId,
        days: plan.days,
        goodsPrice: plan.priceFen
      });

      return sendJson(res, 200, {
        ok: true,
        outTradeNo,
        plan: { id: plan.id, name: plan.name, days: plan.days, priceYuan: plan.priceYuan },
        payData: {
          signData,
          mode: 'short_series_goods',
          paySig,
          signature
        }
      });
    } catch (err) {
      return sendJson(res, 502, { error: '创建支付订单失败：' + err.message });
    }
  }

  async function handleWxVirtualQuery(req, res) {
    setCorsHeaders(res);
    if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method Not Allowed' });

    const { email, tokenInvalid } = resolveAuth(req);
    if (!email) {
      return sendJson(res, 401, { error: tokenInvalid ? '登录已过期' : '请先登录', code: 'NEED_LOGIN' });
    }

    let body;
    try { body = await readJsonBody(req, 16 * 1024); }
    catch (err) { return sendJson(res, err.statusCode || 400, { error: err.message }); }

    const outTradeNo = String(body.outTradeNo || '').trim();
    if (!outTradeNo) return sendJson(res, 400, { error: '缺少订单号 outTradeNo' });

    try {
      const store = resolveStore();
      const order = await store.getVirtualOrder(outTradeNo);
      if (!order) return sendJson(res, 404, { error: '订单不存在' });
      if (order.email !== email) return sendJson(res, 403, { error: '无权查询该订单' });

      const getFreshQuota = () => store.getQuotaSnapshot({
        email,
        deviceId: getDeviceId(req),
        ip: getClientIp(req),
        dateKey: getShanghaiDateKey()
      });

      if (order.status === 'paid') {
        return sendJson(res, 200, { ok: true, paid: true, days: order.days, quota: await getFreshQuota() });
      }

      const appId = deps.wxAppId || CONFIG.wxAppId || (process.env.WX_APPID || '').trim();
      const appSecret = deps.wxAppSecret || CONFIG.wxAppSecret || (process.env.WX_APPSECRET || '').trim();
      const appKey = deps.wxXpayAppKey || CONFIG.wxXpayAppKey || (process.env.WX_XPAY_APPKEY || '').trim();
      const envVal = deps.wxXpayEnv !== undefined ? deps.wxXpayEnv : CONFIG.wxXpayEnv;

      if (!appId || !appSecret || !appKey) {
        return sendJson(res, 200, { ok: true, paid: false, quota: await getFreshQuota() });
      }

      const accessToken = await getWxAccessToken({ appId, appSecret, fetchImpl });
      const wxOrder = await queryXpayOrder({
        accessToken,
        appKey,
        openid: order.openid,
        env: envVal,
        orderId: outTradeNo,
        fetchImpl
      });

      // 微信 xpay 订单状态：2=已支付、3=发货中、4=已发货完成（均代表已扣款成功）
      const st = wxOrder ? Number(wxOrder.status) : 0;
      if (wxOrder && (st === 2 || st === 3 || st === 4)) {
        const fulfilled = await store.fulfillVirtualOrder({
          outTradeNo,
          wxOrderId: wxOrder.wx_order_id || wxOrder.wxpay_order_id || null,
          email: order.email,
          openid: order.openid,
          planId: order.planId,
          productId: order.productId,
          days: order.days,
          goodsPrice: order.goodsPrice
        });
        return sendJson(res, 200, {
          ok: true,
          paid: true,
          days: fulfilled.days || order.days,
          quota: await getFreshQuota()
        });
      }

      return sendJson(res, 200, { ok: true, paid: false, status: st, quota: await getFreshQuota() });
    } catch (err) {
      return sendJson(res, 502, { error: '核验订单状态失败：' + err.message });
    }
  }

  async function handleWxVirtualNotify(req, res) {
    const parsedUrl = new URL(req.url || '/', 'http://localhost');
    const q = Object.fromEntries(parsedUrl.searchParams.entries());
    const token = deps.wxXpayMsgToken || CONFIG.wxXpayMsgToken || (process.env.WX_XPAY_MSG_TOKEN || '').trim();
    const aesKey = deps.wxXpayEncodingAesKey || CONFIG.wxXpayEncodingAesKey || (process.env.WX_XPAY_ENCODING_AES_KEY || '').trim();
    const appId = deps.wxAppId || CONFIG.wxAppId || (process.env.WX_APPID || '').trim();

    // GET: 微信公众平台配置消息推送 URL 时的签名校验
    if (req.method === 'GET') {
      if (!verifyMsgPushSignature({ token, timestamp: q.timestamp, nonce: q.nonce, signature: q.signature })) {
        res.statusCode = 403;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        return res.end('invalid signature');
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      return res.end(q.echostr || '');
    }

    if (req.method !== 'POST') {
      res.statusCode = 405;
      return res.end('Method Not Allowed');
    }

    try {
      const rawBody = await readRawBody(req, 256 * 1024);
      let payload = parseWxNotifyPayload(rawBody);

      // 安全模式（加密推送）或明文模式验签
      if (payload.encrypt) {
        if (!verifyEncryptedMsgSignature({
          token,
          timestamp: q.timestamp,
          nonce: q.nonce,
          encrypt: payload.encrypt,
          msgSignature: q.msg_signature
        })) {
          res.statusCode = 403;
          return res.end('invalid msg_signature');
        }
        const decryptedText = decryptWxMessage(payload.encrypt, aesKey, appId);
        payload = parseWxNotifyPayload(decryptedText);
      } else if (token) {
        if (!verifyMsgPushSignature({ token, timestamp: q.timestamp, nonce: q.nonce, signature: q.signature })) {
          res.statusCode = 403;
          return res.end('invalid signature');
        }
      }

      if (payload.event === 'xpay_goods_deliver_notify') {
        const store = resolveStore();
        const plans = CONFIG.getVipPlans();
        let grantDays = 30;
        let planId = 'month';
        let goodsPrice = 1990;

        if (payload.productId === plans.quarter.productId || /quarter|90/i.test(payload.productId) || /plan=quarter/i.test(payload.attach)) {
          grantDays = plans.quarter.days;
          planId = 'quarter';
          goodsPrice = plans.quarter.priceFen;
        } else if (payload.productId === plans.month.productId || /month|30/i.test(payload.productId) || /plan=month/i.test(payload.attach)) {
          grantDays = plans.month.days;
          planId = 'month';
          goodsPrice = plans.month.priceFen;
        }

        const totalDays = grantDays * Math.max(1, payload.quantity || 1);
        await store.fulfillVirtualOrder({
          outTradeNo: payload.outTradeNo,
          wxOrderId: payload.wxOrderId,
          email: payload.openId ? `wx:${payload.openId}` : '',
          openid: payload.openId,
          planId,
          productId: payload.productId,
          days: totalDays,
          goodsPrice
        });
      }

      if (payload.format === 'json') {
        return sendJson(res, 200, { ErrCode: 0, ErrMsg: 'success' });
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/xml; charset=utf-8');
      return res.end('<xml><ErrCode>0</ErrCode><ErrMsg><![CDATA[success]]></ErrMsg></xml>');
    } catch (err) {
      if (process.env.NODE_ENV !== 'test') {
        console.error('[XPAY NOTIFY ERROR]', err.message);
      }
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/xml; charset=utf-8');
      return res.end('<xml><ErrCode>-1</ErrCode><ErrMsg><![CDATA[fail]]></ErrMsg></xml>');
    }
  }

  return {
    handleQuota,
    handleSendCode,
    handleLogin,
    handleWxLogin,
    handleUpdateProfile,
    handleVipRedeem,
    handleChat,
    handleParseResume,
    handleWxVirtualOrder,
    handleWxVirtualQuery,
    handleWxVirtualNotify
  };
}

const defaultHandlers = createHandlers();

module.exports = {
  ...defaultHandlers,
  createHandlers
};
