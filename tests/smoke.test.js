const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-secret-key-for-toudidazi-smoke-suite-32bytes';

const { createSqliteStore, createFileStore } = require('../lib/store');
const { createHandlers } = require('../lib/handlers');
const { sendViaSmtp } = require('../lib/mailer');
const { createServer } = require('../scripts/server');

const TINY_JPEG_DATA_URL = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==';

function startTestServer(handlers) {
  return new Promise(resolve => {
    const srv = http.createServer((req, res) => {
      const p = (req.url || '/').split('?')[0];
      if (p === '/api/quota') return handlers.handleQuota(req, res);
      if (p === '/api/auth/send-code') return handlers.handleSendCode(req, res);
      if (p === '/api/auth/login') return handlers.handleLogin(req, res);
      if (p === '/api/vip/redeem') return handlers.handleVipRedeem(req, res);
      if (p === '/api/chat') return handlers.handleChat(req, res);
      res.statusCode = 404;
      res.end('Not Found');
    });
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise(r => srv.close(r))
      });
    });
  });
}

async function reqJson(baseUrl, urlPath, { method = 'GET', headers = {}, body } = {}) {
  const res = await fetch(baseUrl + urlPath, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, json, text };
}

function makeMockFetch(modeRef) {
  return async (_url, opts) => {
    const parsed = JSON.parse(opts.body);
    if (modeRef.fail) {
      return new Response(JSON.stringify({ error: { message: 'mock upstream down' } }), { status: 500 });
    }
    const sys = parsed.messages?.[0]?.content || '';
    let content = '{"ok":true}';
    if (sys.includes('OCR')) {
      content = JSON.stringify({ platform: 'Boss', company: '星辰科技', jobTitle: 'AI产品经理', salary: '25-35K', city: '深圳', jdText: '负责大模型产品规划与落地' });
    } else if (sys.includes('4 维度匹配度打分')) {
      // Deliberately give wrong matchScore (88) while breakdown sums to 74 to test server reconciliation
      content = JSON.stringify({
        company: '星辰科技',
        jobTitle: 'AI产品经理',
        matchScore: 88,
        verdict: '可以尝试',
        summary: '匹配度良好',
        pros: ['优势1'],
        cons: ['短板1'],
        jobAnalysis: {
          corePainPoints: ['痛点1'],
          hiddenRequirements: ['门槛1'],
          scoreBreakdown: [
            { name: '核心技能与工具匹配', score: 26, max: 35, reason: 'ok' },
            { name: '业务场景与经历契合', score: 24, max: 35, reason: 'ok' },
            { name: '求职阶段与资历门槛', score: 12, max: 15, reason: 'ok' },
            { name: '求职偏好与硬性条件', score: 12, max: 15, reason: 'ok' }
          ]
        }
      });
    } else if (sys.includes('资深简历诊断专家')) {
      content = JSON.stringify({
        resumeOrder: { pinTop: '置顶实习A', trimDown: '精简社团' },
        rewrites: [{ section: '实习A', original: '原句', keywords: ['AI'], improved: '改写句[待补充：数据]', pitch: '口语范本', followUp: '追问' }],
        templates: { work: { targetSkill: '产品规划', example: '负责[模块]' }, project: { targetSkill: '落地', example: '搭建[系统]' } },
        selfIntro: { focusNote: '聚焦AI经历', script: '面试官你好...', matchHighlights: ['亮点1'] }
      });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  };
}

for (const driver of ['sqlite', 'file']) {
  test(`[${driver}] 完整闭环：游客配额、双阶段单次扣费、失败回滚、OCR限流、邮箱登录、JWT、卡密叠加`, async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `tdz-${driver}-`));
    const dbPath = path.join(tmpDir, driver === 'sqlite' ? 'test.db' : 'test.json');
    const store = driver === 'sqlite' ? createSqliteStore(dbPath) : createFileStore(dbPath);
    await store.seedVipCards([
      { code: 'ODZ-TEST-M001', days: 30 },
      { code: 'ODZ-TEST-Q002', days: 90 }
    ]);

    const sentCodes = {};
    const mockMode = { fail: false };
    const handlers = createHandlers({
      store,
      sendOtpEmail: async (email, code) => {
        sentCodes[email] = code;
        return { provider: 'mock' };
      },
      fetchImpl: makeMockFetch(mockMode)
    });

    const srv = await startTestServer(handlers);
    const devHeaders = { 'X-Device-Id': 'dev_smoke_1' };

    try {
      // 1. CORS allows Authorization
      const preflight = await fetch(srv.baseUrl + '/api/chat', { method: 'OPTIONS' });
      assert.equal(preflight.status, 204);
      assert.match(preflight.headers.get('access-control-allow-headers') || '', /Authorization/i);

      // 2. Open proxy blocked
      const openProxy = await reqJson(srv.baseUrl, '/api/chat', {
        method: 'POST',
        headers: devHeaders,
        body: { messages: [{ role: 'user', content: 'hack' }] }
      });
      assert.equal(openProxy.status, 400);

      // 3. Initial guest quota = 2
      const q0 = await reqJson(srv.baseUrl, '/api/quota', { headers: devHeaders });
      assert.equal(q0.status, 200);
      assert.equal(q0.json.plan, 'guest');
      assert.equal(q0.json.remaining, 2);

      // 4. Parallel Stage 1 + Stage 2 with shared analysisId charges strictly 1 credit & reconciles matchScore
      const analysisId = 'an_parallel_001';
      const commonPayload = {
        jdText: '负责大模型应用产品规划、需求拆解、跨部门推动落地，要求 2 年以上产品经验。',
        resumeText: '拥有 2 年互联网产品经理经验，主导过 AI 对话助手从 0 到 1 上线。',
        profile: { experienceLevel: '1-3年' },
        experienceLevel: '1-3年'
      };
      const [s1, s2] = await Promise.all([
        reqJson(srv.baseUrl, '/api/chat', { method: 'POST', headers: devHeaders, body: { task: 'stage1', analysisId, payload: commonPayload } }),
        reqJson(srv.baseUrl, '/api/chat', { method: 'POST', headers: devHeaders, body: { task: 'stage2', analysisId, payload: commonPayload } })
      ]);
      assert.equal(s1.status, 200);
      assert.equal(s2.status, 200);
      assert.equal(s1.json.data.matchScore, 74, 'matchScore should reconcile to sum of scoreBreakdown (74)');

      const q1 = await reqJson(srv.baseUrl, '/api/quota', { headers: devHeaders });
      assert.equal(q1.json.remaining, 1, 'Parallel Stage 1 + Stage 2 must consume strictly 1 credit');

      // 5. Upstream failure refunds reserved credit
      mockMode.fail = true;
      const failedCall = await reqJson(srv.baseUrl, '/api/chat', {
        method: 'POST',
        headers: devHeaders,
        body: { task: 'stage1', analysisId: 'an_fail_002', payload: commonPayload }
      });
      assert.equal(failedCall.status, 502);
      const qAfterFail = await reqJson(srv.baseUrl, '/api/quota', { headers: devHeaders });
      assert.equal(qAfterFail.json.remaining, 1, 'Failed AI request must refund credit');
      mockMode.fail = false;

      // 6. Consume last guest credit, then verify 402 NEED_LOGIN
      const sLast = await reqJson(srv.baseUrl, '/api/chat', {
        method: 'POST',
        headers: devHeaders,
        body: { task: 'stage1', analysisId: 'an_last_003', payload: commonPayload }
      });
      assert.equal(sLast.status, 200);
      assert.equal(sLast.json.quota.remaining, 0);

      const blocked = await reqJson(srv.baseUrl, '/api/chat', {
        method: 'POST',
        headers: devHeaders,
        body: { task: 'stage1', analysisId: 'an_over_004', payload: commonPayload }
      });
      assert.equal(blocked.status, 402);
      assert.equal(blocked.json.code, 'NEED_LOGIN');

      // 7. OCR rejects non-image payload and blocks 0-credit guest (no free OCR when trial exhausted)
      const badOcr = await reqJson(srv.baseUrl, '/api/chat', {
        method: 'POST',
        headers: devHeaders,
        body: { task: 'ocr_jd', payload: { images: ['not-an-image'] } }
      });
      assert.equal(badOcr.status, 400);

      const ocrBlocked = await reqJson(srv.baseUrl, '/api/chat', {
        method: 'POST',
        headers: devHeaders,
        body: { task: 'ocr_jd', payload: { images: [TINY_JPEG_DATA_URL] } }
      });
      assert.equal(ocrBlocked.status, 402);
      assert.equal(ocrBlocked.json.code, 'NEED_LOGIN');

      // 8. Email OTP send, cooldown, wrong code, valid login, one-time OTP consumption
      const email = 'alice@example.com';
      const send1 = await reqJson(srv.baseUrl, '/api/auth/send-code', { method: 'POST', body: { email } });
      assert.equal(send1.status, 200);
      assert.match(sentCodes[email], /^\d{6}$/);

      const sendCooldown = await reqJson(srv.baseUrl, '/api/auth/send-code', { method: 'POST', body: { email } });
      assert.equal(sendCooldown.status, 429);

      const badLogin = await reqJson(srv.baseUrl, '/api/auth/login', { method: 'POST', body: { email, code: '000000' } });
      assert.equal(badLogin.status, 400);

      const goodLogin = await reqJson(srv.baseUrl, '/api/auth/login', {
        method: 'POST',
        headers: devHeaders,
        body: { email, code: sentCodes[email] }
      });
      assert.equal(goodLogin.status, 200);
      assert.ok(goodLogin.json.token);
      assert.equal(goodLogin.json.isNewUser, true);
      assert.equal(goodLogin.json.quota.loggedIn, true);
      assert.equal(goodLogin.json.quota.remaining, 3);

      // Replaying OTP must fail
      const replayLogin = await reqJson(srv.baseUrl, '/api/auth/login', {
        method: 'POST',
        body: { email, code: sentCodes[email] }
      });
      assert.equal(replayLogin.status, 400);

      // Tampered JWT must fail
      const badJwt = await reqJson(srv.baseUrl, '/api/chat', {
        method: 'POST',
        headers: { ...devHeaders, Authorization: 'Bearer fake.jwt.token' },
        body: { task: 'stage1', payload: commonPayload }
      });
      assert.equal(badJwt.status, 401);

      // 9. VIP redeem: unauthenticated blocked, single-use enforced, duration stacking works
      const unauthRedeem = await reqJson(srv.baseUrl, '/api/vip/redeem', {
        method: 'POST',
        body: { code: 'ODZ-TEST-M001' }
      });
      assert.equal(unauthRedeem.status, 401);

      const authHeaders = { ...devHeaders, Authorization: `Bearer ${goodLogin.json.token}` };
      const r1 = await reqJson(srv.baseUrl, '/api/vip/redeem', {
        method: 'POST',
        headers: authHeaders,
        body: { code: 'ODZ-TEST-M001' }
      });
      assert.equal(r1.status, 200);
      assert.equal(r1.json.days, 30);
      assert.equal(r1.json.quota.plan, 'pro');

      const r1Dup = await reqJson(srv.baseUrl, '/api/vip/redeem', {
        method: 'POST',
        headers: authHeaders,
        body: { code: 'ODZ-TEST-M001' }
      });
      assert.equal(r1Dup.status, 400);

      const r2 = await reqJson(srv.baseUrl, '/api/vip/redeem', {
        method: 'POST',
        headers: authHeaders,
        body: { code: 'ODZ-TEST-Q002' }
      });
      assert.equal(r2.status, 200);
      const diffDays = Math.round((new Date(r2.json.proExpiresAt) - new Date(r1.json.proExpiresAt)) / 86400000);
      assert.equal(diffDays, 90, 'Second VIP card should stack +90 days');

      // Pro user can analyze freely
      const proCall = await reqJson(srv.baseUrl, '/api/chat', {
        method: 'POST',
        headers: authHeaders,
        body: { task: 'stage1', analysisId: 'an_pro_1', payload: commonPayload }
      });
      assert.equal(proCall.status, 200);
      assert.equal(proCall.json.quota.plan, 'pro');
    } finally {
      await srv.close();
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
}

test('静态服务器路由与 /health / 404 防护验证', async () => {
  const srv = createServer();
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const home = await fetch(baseUrl + '/');
    assert.equal(home.status, 200);
    assert.match(home.headers.get('content-type') || '', /text\/html/);
    const homeHtml = await home.text();
    assert.match(homeHtml, /function initUI\(\)/);
    assert.doesNotMatch(homeHtml, /src="\/app\.js"/);

    const health = await reqJson(baseUrl, '/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.status, 'ok');

    const fav = await fetch(baseUrl + '/favicon.ico');
    assert.equal(fav.status, 404);

    const badApi = await reqJson(baseUrl, '/api/unknown');
    assert.equal(badApi.status, 404);
  } finally {
    await new Promise(r => srv.close(r));
  }
});

test('内置零依赖 SMTP 客户端协议握手与发送验证', async () => {
  const received = [];
  const smtpSrv = net.createServer(sock => {
    let step = 0;
    let inData = false;
    let buf = '';
    sock.write('220 mock.smtp.local ESMTP Ready\r\n');
    sock.on('data', chunk => {
      buf += chunk.toString('utf8');
      if (inData) {
        if (buf.includes('\r\n.\r\n')) {
          received.push('DATA_COMPLETE');
          inData = false;
          buf = '';
          sock.write('250 2.0.0 OK queued\r\n');
        }
        return;
      }
      const lines = buf.split('\r\n');
      buf = lines.pop();
      for (const line of lines) {
        received.push(line);
        if (line.startsWith('EHLO')) sock.write('250-mock.smtp.local\r\n250 AUTH LOGIN\r\n');
        else if (line === 'AUTH LOGIN') { step = 1; sock.write('334 VXNlcm5hbWU6\r\n'); }
        else if (step === 1) { step = 2; sock.write('334 UGFzc3dvcmQ6\r\n'); }
        else if (step === 2) { step = 0; sock.write('235 Authentication successful\r\n'); }
        else if (line.startsWith('MAIL FROM:')) sock.write('250 OK\r\n');
        else if (line.startsWith('RCPT TO:')) sock.write('250 OK\r\n');
        else if (line === 'DATA') { inData = true; sock.write('354 End data with <CR><LF>.<CR><LF>\r\n'); }
        else if (line === 'QUIT') { sock.write('221 Bye\r\n'); sock.end(); }
      }
    });
  });

  await new Promise(r => smtpSrv.listen(0, '127.0.0.1', r));
  const { port } = smtpSrv.address();
  try {
    const res = await sendViaSmtp(
      { to: 'user@example.com', subject: '测试验证码', html: '<b>123456</b>', text: '123456' },
      { host: '127.0.0.1', port, secure: false, user: 'bot@example.com', pass: 'secret123', from: 'bot@example.com' }
    );
    assert.equal(res.provider, 'smtp');
    assert.ok(received.includes('DATA_COMPLETE'));
    assert.ok(received.includes('MAIL FROM:<bot@example.com>'));
    assert.ok(received.includes('RCPT TO:<user@example.com>'));
  } finally {
    await new Promise(r => smtpSrv.close(r));
  }
});

test('提示词升级校验：防锚定、排雷红线、去AI腔、动态时间锚点与防截断上限', () => {
  const { buildTaskSpec, normalizeTaskResult, getShanghaiYearMonth } = require('../lib/prompts');

  const s1 = buildTaskSpec('stage1', {
    jdText: '负责大模型应用产品规划与跨团队推进，要求 2 年以上互联网产品经验。',
    resumeText: '2年互联网产品经理，负责 AI 对话产品从 0 到 1 上线与数据分析。',
    profile: { experienceLevel: '1-3年', avoid: '外包、驻场' }
  });
  assert.doesNotMatch(s1.messages[1].content, /"matchScore":\s*78/);
  assert.match(s1.messages[1].content, /严格评分标尺/);
  assert.match(s1.messages[1].content, /外包、驻场/);

  // Red-flag verdict should NOT be overridden to 推荐投递 even if numeric score >= 80
  const redFlagRes = normalizeTaskResult('stage1', {
    matchScore: 85,
    verdict: '谨慎考虑',
    summary: '【触发排雷】该岗位为外包驻场性质',
    jobAnalysis: {
      scoreBreakdown: [
        { name: 'a', score: 32, max: 35 },
        { name: 'b', score: 33, max: 35 },
        { name: 'c', score: 15, max: 15 },
        { name: 'd', score: 3, max: 15 }
      ]
    }
  });
  assert.equal(redFlagRes.matchScore, 83);
  assert.equal(redFlagRes.verdict, '谨慎考虑');

  const s2 = buildTaskSpec('stage2', {
    jdText: '负责数据分析体系搭建、指标监控与增长实验。',
    resumeText: '在某科技公司实习负责 SQL 取数与周报制作。',
    experienceLevel: '应届毕业生'
  });
  assert.ok(s2.maxTokens >= 4800);
  assert.match(s2.messages[0].content, /英文半角方括号/);
  assert.match(s2.messages[0].content, /强力去 AI 腔/);

  const iv = buildTaskSpec('interview', {
    jdText: '负责增长实验与漏斗转化优化，熟悉 SQL 和 Python。',
    resumeText: '主导过校园电商小程序裂变活动，DAU 提升 30%。',
    company: '星辰科技',
    jobTitle: '增长产品经理',
    experienceLevel: '应届毕业生'
  });
  assert.ok(iv.maxTokens >= 4800);
  assert.match(iv.messages[1].content, /至少 2 道题必须直接点名/);

  const rs = buildTaskSpec('research', { company: '深度求索', role: '产品经理' });
  const ym = getShanghaiYearMonth();
  assert.ok(rs.messages[0].content.includes(ym));
  assert.ok(rs.messages[1].content.includes(ym));
});

test('微信小程序一键登录：jscode2session 换取 openid、送 3 次额度与 Pro 兑换', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tdz-wx-'));
  const store = createSqliteStore(path.join(tmpDir, 'wx.db'));
  await store.seedVipCards([{ code: 'ODZ-WX-0001', days: 30 }]);

  const mockFetch = async url => {
    assert.match(String(url), /api\.weixin\.qq\.com\/sns\/jscode2session/);
    assert.match(String(url), /js_code=mock_wx_code_123/);
    return new Response(JSON.stringify({ openid: 'oX9abcDEF1234567890', session_key: 'sk_mock' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  };

  const handlers = createHandlers({
    store,
    wxAppId: 'wx_test_appid',
    wxAppSecret: 'wx_test_secret',
    fetchImpl: mockFetch
  });

  const srv = http.createServer((req, res) => {
    const p = (req.url || '/').split('?')[0];
    if (p === '/api/auth/wx-login') return handlers.handleWxLogin(req, res);
    if (p === '/api/quota') return handlers.handleQuota(req, res);
    if (p === '/api/vip/redeem') return handlers.handleVipRedeem(req, res);
    res.statusCode = 404; res.end('Not Found');
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;

  try {
    const loginRes = await reqJson(baseUrl, '/api/auth/wx-login', {
      method: 'POST',
      body: { code: 'mock_wx_code_123' }
    });
    assert.equal(loginRes.status, 200);
    assert.ok(loginRes.json.token);
    assert.equal(loginRes.json.provider, 'wechat');
    assert.equal(loginRes.json.isNewUser, true);
    assert.equal(loginRes.json.quota.loggedIn, true);
    assert.equal(loginRes.json.quota.remaining, 3);

    const authHeaders = { Authorization: `Bearer ${loginRes.json.token}` };
    const redeemRes = await reqJson(baseUrl, '/api/vip/redeem', {
      method: 'POST',
      headers: authHeaders,
      body: { code: 'ODZ-WX-0001' }
    });
    assert.equal(redeemRes.status, 200);
    assert.equal(redeemRes.json.quota.plan, 'pro');
  } finally {
    await new Promise(r => srv.close(r));
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('简历文档解析 /api/parse-resume：TXT、DOCX、中文PDF本地解析与复杂PDF百炼兜底', async () => {
  const zlib = require('zlib');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tdz-doc-'));
  const store = createSqliteStore(path.join(tmpDir, 'doc.db'));

  // Build minimal valid ZIP (.docx) in pure Node.js
  function buildTestZip(name, contentStr) {
    const nameBuf = Buffer.from(name, 'utf8');
    const rawBuf = Buffer.from(contentStr, 'utf8');
    const compBuf = zlib.deflateRawSync(rawBuf);
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt32LE(compBuf.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);

    const cdOffset = localHeader.length + nameBuf.length + compBuf.length;
    const cdHeader = Buffer.alloc(46);
    cdHeader.writeUInt32LE(0x02014b50, 0);
    cdHeader.writeUInt16LE(20, 4);
    cdHeader.writeUInt16LE(20, 6);
    cdHeader.writeUInt16LE(8, 10);
    cdHeader.writeUInt32LE(compBuf.length, 20);
    cdHeader.writeUInt32LE(rawBuf.length, 24);
    cdHeader.writeUInt16LE(nameBuf.length, 28);
    cdHeader.writeUInt32LE(0, 42);

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(cdHeader.length + nameBuf.length, 12);
    eocd.writeUInt32LE(cdOffset, 16);

    return Buffer.concat([localHeader, nameBuf, compBuf, cdHeader, nameBuf, eocd]);
  }

  // Build minimal valid PDF with FlateDecode + ToUnicode CMap Chinese text
  function buildChinesePdf(text) {
    const chars = [...text];
    const bfLines = chars.map((ch, i) => {
      const cid = (i + 1).toString(16).toUpperCase().padStart(4, '0');
      const uni = ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0');
      return `<${cid}> <${uni}>`;
    });
    const cmapStr = `begincmap\n${chars.length} beginbfchar\n${bfLines.join('\n')}\nendbfchar\nendcmap`;
    const hexTokens = chars.map((_, i) => (i + 1).toString(16).toUpperCase().padStart(4, '0')).join('');
    const contentStr = `BT /F1 12 Tf <${hexTokens}> Tj ET`;

    const cmapComp = zlib.deflateSync(Buffer.from(cmapStr, 'latin1'));
    const contComp = zlib.deflateSync(Buffer.from(contentStr, 'latin1'));
    return Buffer.concat([
      Buffer.from('%PDF-1.7\n1 0 obj\n<< /Filter /FlateDecode >>\nstream\n', 'latin1'),
      cmapComp,
      Buffer.from('\nendstream\nendobj\n2 0 obj\n<< /Filter /FlateDecode >>\nstream\n', 'latin1'),
      contComp,
      Buffer.from('\nendstream\nendobj\n%%EOF', 'latin1')
    ]);
  }

  let deletedFileId = null;
  const mockFetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith('/files') && init.method === 'POST') {
      return new Response(JSON.stringify({ id: 'file_mock_999' }), { status: 200 });
    }
    if (u.endsWith('/chat/completions')) {
      return new Response(JSON.stringify({
        choices: [{ message: { content: '张三｜5年高级数据分析师，精通 SQL、Python、商业化监控与 ROI 归因建模。' } }]
      }), { status: 200 });
    }
    if (u.includes('/files/file_mock_999') && init.method === 'DELETE') {
      deletedFileId = 'file_mock_999';
      return new Response(JSON.stringify({ deleted: true }), { status: 200 });
    }
    throw new Error('Unexpected fetch: ' + u);
  };

  const handlers = createHandlers({ store, apiKey: 'sk-test-doc', fetchImpl: mockFetch });
  const srv = http.createServer((req, res) => {
    const p = (req.url || '/').split('?')[0];
    if (p === '/api/parse-resume') return handlers.handleParseResume(req, res);
    res.statusCode = 404; res.end('Not Found');
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;

  try {
    // 1. Reject old .doc
    const oldDoc = await reqJson(baseUrl, '/api/parse-resume', {
      method: 'POST',
      body: { fileName: 'resume.doc', base64: Buffer.from('abc').toString('base64') }
    });
    assert.equal(oldDoc.status, 400);
    assert.match(oldDoc.json.error, /\.docx/);

    // 2. Parse DOCX (zero-dependency ZIP)
    const docxXml = `<?xml version="1.0" encoding="UTF-8"?><w:document><w:body><w:p><w:r><w:t>李四 — 高级产品经理</w:t></w:r></w:p><w:p><w:r><w:t>负责商业化增长与 AI 对话产品从 0 到 1 上线，精通 SQL 与数据分析。</w:t></w:r></w:p></w:body></w:document>`;
    const docxBuf = buildTestZip('word/document.xml', docxXml);
    const docxRes = await reqJson(baseUrl, '/api/parse-resume', {
      method: 'POST',
      body: { fileName: '李四_简历.docx', base64: docxBuf.toString('base64') }
    });
    assert.equal(docxRes.status, 200);
    assert.equal(docxRes.json.method, 'local-docx');
    assert.match(docxRes.json.text, /高级产品经理/);
    assert.match(docxRes.json.text, /AI 对话产品/);

    // 3. Parse Chinese PDF locally via FlateDecode + ToUnicode CMap
    const cnPdfBuf = buildChinesePdf('王五三年数据分析师擅长指标体系搭建监控预警与商业化策略归因优化');
    const pdfRes = await reqJson(baseUrl, '/api/parse-resume', {
      method: 'POST',
      body: { fileName: '王五_简历.pdf', base64: cnPdfBuf.toString('base64') }
    });
    assert.equal(pdfRes.status, 200);
    assert.equal(pdfRes.json.method, 'local-pdf');
    assert.match(pdfRes.json.text, /数据分析师/);

    // 4. Scanned PDF falls back seamlessly to DashScope qwen-long + cleans up uploaded file
    const scanPdfBuf = Buffer.from('%PDF-1.7\n1 0 obj << /Subtype /Image >> stream\nIMGDATA\nendstream\nendobj\n%%EOF', 'latin1');
    const aiPdfRes = await reqJson(baseUrl, '/api/parse-resume', {
      method: 'POST',
      body: { fileName: '扫描件.pdf', base64: scanPdfBuf.toString('base64') }
    });
    assert.equal(aiPdfRes.status, 200);
    assert.equal(aiPdfRes.json.method, 'ai-pdf');
    assert.match(aiPdfRes.json.text, /高级数据分析师/);
    assert.equal(deletedFileId, 'file_mock_999');
  } finally {
    await new Promise(r => srv.close(r));
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});



