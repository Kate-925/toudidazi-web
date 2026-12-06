const http = require('http');
const fs = require('fs');
const path = require('path');
const { CONFIG } = require('../lib/config');
const { getStore } = require('../lib/store');
const { sendJson } = require('../lib/http');
const {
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
} = require('../lib/handlers');

const ROOT_DIR = path.join(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const INDEX_FILE = fs.existsSync(path.join(PUBLIC_DIR, 'index.html'))
  ? path.join(PUBLIC_DIR, 'index.html')
  : path.join(process.cwd(), 'public', 'index.html');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp'
};

function serveFile(res, filePath, contentType) {
  fs.stat(filePath, (statErr, stat) => {
    if (statErr || !stat.isFile()) {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      return res.end('Not Found');
    }
    res.statusCode = 200;
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Length', stat.size);
    const stream = fs.createReadStream(filePath);
    stream.on('error', err => {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.end('Internal Server Error');
      } else {
        res.destroy(err);
      }
    });
    stream.pipe(res);
  });
}

async function handleRequest(req, res) {
  const urlPath = (req.url || '/').split('?')[0];

  if (urlPath === '/api/chat') return handleChat(req, res);
  if (urlPath === '/api/parse-resume') return handleParseResume(req, res);
  if (urlPath === '/api/quota') return handleQuota(req, res);
  if (urlPath === '/api/auth/send-code') return handleSendCode(req, res);
  if (urlPath === '/api/auth/login') return handleLogin(req, res);
  if (urlPath === '/api/auth/wx-login') return handleWxLogin(req, res);
  if (urlPath === '/api/auth/profile') return handleUpdateProfile(req, res);
  if (urlPath === '/api/vip/redeem') return handleVipRedeem(req, res);
  if (urlPath === '/api/pay/wx-virtual/order') return handleWxVirtualOrder(req, res);
  if (urlPath === '/api/pay/wx-virtual/query') return handleWxVirtualQuery(req, res);
  if (urlPath === '/api/pay/wx-virtual/notify') return handleWxVirtualNotify(req, res);

  if (urlPath === '/health') {
    const store = getStore();
    return sendJson(res, 200, {
      status: 'ok',
      storage: store.driverName,
      emailProvider: CONFIG.resendApiKey ? 'resend' : (CONFIG.smtpHost ? 'smtp' : 'console'),
      timestamp: new Date().toISOString()
    });
  }

  if (urlPath.startsWith('/api/')) {
    return sendJson(res, 404, { error: 'API 路由不存在' });
  }

  if (urlPath === '/' || urlPath === '/index.html') {
    return serveFile(res, INDEX_FILE, 'text/html; charset=utf-8');
  }

  // Safely serve static assets under public/ (prevent directory traversal)
  const safeRel = path.normalize(urlPath).replace(/^(\.\.[/\\])+/, '');
  const fullPath = path.join(PUBLIC_DIR, safeRel);
  if (fullPath.startsWith(PUBLIC_DIR + path.sep)) {
    const ext = path.extname(fullPath).toLowerCase();
    if (MIME_TYPES[ext]) {
      return serveFile(res, fullPath, MIME_TYPES[ext]);
    }
  }

  res.statusCode = 404;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  return res.end('Not Found');
}

function createServer() {
  return http.createServer(handleRequest);
}

if (require.main === module) {
  const store = getStore();
  const server = createServer();
  server.listen(CONFIG.port, '0.0.0.0', () => {
    const mailMode = CONFIG.resendApiKey ? 'Resend API' : (CONFIG.smtpHost ? `SMTP (${CONFIG.smtpHost})` : 'Console 调试模式');
    console.log(`✨ ${CONFIG.appName} 已启动: http://0.0.0.0:${CONFIG.port}`);
    console.log(`   存储引擎: ${store.driverName} | 发信通道: ${mailMode} | 文本模型: ${CONFIG.textModel}`);
  });
}

handleRequest.createServer = createServer;
module.exports = handleRequest;
