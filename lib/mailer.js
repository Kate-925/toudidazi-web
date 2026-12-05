const net = require('net');
const tls = require('tls');
const { CONFIG } = require('./config');

function encodeMimeHeader(str) {
  return `=?UTF-8?B?${Buffer.from(String(str), 'utf8').toString('base64')}?=`;
}

function buildOtpEmailHtml(code, ttlMin, appName) {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<body style="margin:0;padding:24px;background:#070B16;font-family:-apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif;color:#F8FAFC;">
  <div style="max-width:480px;margin:0 auto;background:#0F172A;border:1px solid rgba(246,211,138,0.35);border-radius:18px;padding:28px;">
    <div style="font-size:18px;font-weight:800;color:#F6D38A;margin-bottom:12px;">✨ ${appName}</div>
    <p style="font-size:14px;line-height:1.7;color:#CBD5E1;margin:0 0 18px;">
      你正在登录 / 注册账号，本次邮箱验证码为（${ttlMin} 分钟内有效）：
    </p>
    <div style="text-align:center;padding:16px;background:rgba(246,211,138,0.12);border:1px dashed rgba(246,211,138,0.5);border-radius:12px;font-size:30px;font-weight:900;letter-spacing:8px;color:#FEF08A;">
      ${code}
    </div>
    <p style="font-size:12px;color:#94A3B8;margin:18px 0 0;line-height:1.6;">
      如非本人操作，请忽略此邮件。切勿将验证码转发给他人。
    </p>
  </div>
</body>
</html>`;
}

async function sendViaResend({ to, subject, html, text }) {
  const from = CONFIG.emailFrom || `${CONFIG.appName} <onboarding@resend.dev>`;
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${CONFIG.resendApiKey}`
    },
    body: JSON.stringify({ from, to: [to], subject, html, text }),
    signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Resend 发信失败 (${res.status}): ${errText.slice(0, 160)}`);
  }
  return { provider: 'resend' };
}

function extractEmailAddress(fromHeader) {
  const m = String(fromHeader || '').match(/<([^>]+)>/);
  return (m ? m[1] : String(fromHeader || '')).trim();
}

function createSmtpReader(socket) {
  let buffer = '';
  const pending = [];

  const onData = chunk => {
    buffer += chunk.toString('utf8');
    while (pending.length) {
      const lines = buffer.split(/\r?\n/);
      // Keep incomplete trailing fragment in buffer
      let completeIdx = -1;
      for (let i = 0; i < lines.length - 1; i++) {
        if (/^\d{3} /.test(lines[i])) {
          completeIdx = i;
          break;
        }
      }
      if (completeIdx === -1) break;
      const respLines = lines.slice(0, completeIdx + 1);
      buffer = lines.slice(completeIdx + 1).join('\r\n');
      const code = parseInt(respLines[0].slice(0, 3), 10);
      const item = pending.shift();
      item.resolve({ code, text: respLines.join('\n') });
    }
  };

  const onError = err => {
    while (pending.length) pending.shift().reject(err);
  };

  socket.on('data', onData);
  socket.on('error', onError);
  socket.on('close', () => onError(new Error('SMTP 连接已意外关闭')));

  return {
    readResponse(timeoutMs = 15000) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('SMTP 响应超时')), timeoutMs);
        pending.push({
          resolve: v => { clearTimeout(timer); resolve(v); },
          reject: e => { clearTimeout(timer); reject(e); }
        });
        // Trigger check in case data already buffered
        onData(Buffer.alloc(0));
      });
    },
    detach() {
      socket.off('data', onData);
      socket.off('error', onError);
    }
  };
}

async function sendViaSmtp({ to, subject, html, text }, overrides = {}) {
  const host = overrides.host || CONFIG.smtpHost;
  const port = overrides.port || CONFIG.smtpPort || 465;
  const secure = typeof overrides.secure === 'boolean'
    ? overrides.secure
    : (CONFIG.smtpSecure !== null ? CONFIG.smtpSecure : port === 465);
  const user = overrides.user ?? CONFIG.smtpUser;
  const pass = overrides.pass ?? CONFIG.smtpPass;
  const fromRaw = overrides.from || CONFIG.emailFrom || user;
  const envelopeFrom = extractEmailAddress(fromRaw);
  const allowInsecureTls = overrides.rejectUnauthorized === false;

  let socket = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('SMTP 连接超时')), 15000);
    const conn = secure
      ? tls.connect({ host, port, servername: host, rejectUnauthorized: !allowInsecureTls }, () => {
          clearTimeout(timer);
          resolve(conn);
        })
      : net.connect({ host, port }, () => {
          clearTimeout(timer);
          resolve(conn);
        });
    conn.once('error', err => { clearTimeout(timer); reject(err); });
  });

  let reader = createSmtpReader(socket);
  const cmd = async (line, expectedCodes) => {
    socket.write(line + '\r\n');
    const resp = await reader.readResponse();
    if (!expectedCodes.includes(resp.code)) {
      throw new Error(`SMTP 错误 [${resp.code}]: ${resp.text}`);
    }
    return resp;
  };

  try {
    const greeting = await reader.readResponse();
    if (greeting.code !== 220) throw new Error(`SMTP 握手失败: ${greeting.text}`);

    let ehlo = await cmd('EHLO toudidazi.local', [250]);

    if (!secure && /STARTTLS/i.test(ehlo.text)) {
      await cmd('STARTTLS', [220]);
      reader.detach();
      socket = await new Promise((resolve, reject) => {
        const tlsSock = tls.connect({
          socket,
          servername: host,
          rejectUnauthorized: !allowInsecureTls
        }, () => resolve(tlsSock));
        tlsSock.once('error', reject);
      });
      reader = createSmtpReader(socket);
      ehlo = await cmd('EHLO toudidazi.local', [250]);
    }

    if (user && pass) {
      await cmd('AUTH LOGIN', [334]);
      await cmd(Buffer.from(user, 'utf8').toString('base64'), [334]);
      await cmd(Buffer.from(pass, 'utf8').toString('base64'), [235]);
    }

    await cmd(`MAIL FROM:<${envelopeFrom}>`, [250]);
    await cmd(`RCPT TO:<${to}>`, [250, 251]);
    await cmd('DATA', [354]);

    const boundary = 'tdz_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
    const displayFrom = fromRaw.includes('<')
      ? fromRaw
      : `${encodeMimeHeader(CONFIG.appName)} <${envelopeFrom}>`;
    const mimeLines = [
      `From: ${displayFrom}`,
      `To: <${to}>`,
      `Subject: ${encodeMimeHeader(subject)}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: <${boundary}@toudidazi.local>`,
      'MIME-Version: 1.0',
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from(text, 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n'),
      '',
      `--${boundary}`,
      'Content-Type: text/html; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from(html, 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n'),
      '',
      `--${boundary}--`,
      '.'
    ];

    const dataResp = await cmd(mimeLines.join('\r\n'), [250]);
    try { await cmd('QUIT', [221]); } catch {}
    return { provider: 'smtp', info: dataResp.text };
  } finally {
    try { socket.end(); socket.destroy(); } catch {}
  }
}

async function sendOtpEmail(email, code) {
  const ttlMin = Math.max(1, Math.round(CONFIG.otpTtlSec / 60));
  const subject = `[${CONFIG.appName}] 登录验证码：${code}`;
  const text = `你的 ${CONFIG.appName} 登录验证码是：${code}（${ttlMin} 分钟内有效）。如非本人操作请忽略。`;
  const html = buildOtpEmailHtml(code, ttlMin, CONFIG.appName);

  if (CONFIG.resendApiKey) {
    return sendViaResend({ to: email, subject, html, text });
  }
  if (CONFIG.smtpHost) {
    return sendViaSmtp({ to: email, subject, html, text });
  }

  // Dev console fallback when no email service is configured yet
  console.log('\n==================================================');
  console.log(`[DEV MAIL] 收件人: ${email}`);
  console.log(`[DEV MAIL] 6位登录验证码: ${code} (${ttlMin} 分钟内有效)`);
  console.log('[DEV MAIL] 提示: 配置 RESEND_API_KEY 或 SMTP_HOST 后将自动真实发信');
  console.log('==================================================\n');
  return { provider: 'console', devCode: code };
}

module.exports = { sendOtpEmail, sendViaSmtp, sendViaResend };
