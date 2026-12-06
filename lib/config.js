const path = require('path');
const crypto = require('crypto');

function parsePositiveInt(val, fallback, min = 0) {
  const n = parseInt(String(val ?? ''), 10);
  if (!Number.isFinite(n) || n < min) return fallback;
  return n;
}

function parseVipCards(raw) {
  const map = {};
  String(raw || '')
    .split(/[\n,]/)
    .forEach(entry => {
      const trimmed = entry.trim();
      if (!trimmed) return;
      const [codeRaw, daysRaw] = trimmed.split(':');
      const code = (codeRaw || '').trim().toUpperCase();
      if (!code) return;
      const days = Math.max(1, parseInt(daysRaw || '30', 10) || 30);
      map[code] = { days };
    });
  return map;
}

const isServerless = Boolean(process.env.VERCEL || process.env.FC_FUNCTION_NAME || process.env.AWS_LAMBDA_FUNCTION_NAME);

let resolvedJwtSecret = (process.env.JWT_SECRET || '').trim();
if (!resolvedJwtSecret) {
  // Derive deterministic fallback from DASHSCOPE_API_KEY when present so single-node restarts keep sessions,
  // otherwise generate an ephemeral secret and warn loudly.
  if (process.env.DASHSCOPE_API_KEY) {
    resolvedJwtSecret = crypto
      .createHash('sha256')
      .update('toudidazi-jwt-fallback:' + process.env.DASHSCOPE_API_KEY)
      .digest('hex');
  } else {
    resolvedJwtSecret = crypto.randomBytes(32).toString('hex');
  }
  if (process.env.NODE_ENV !== 'test') {
    console.warn('[CONFIG WARNING] 未设置 JWT_SECRET 环境变量，建议上线前配置独立强随机密钥！');
  }
}

const CONFIG = {
  port: parsePositiveInt(process.env.PORT, 9000, 1),
  isServerless,
  nodeEnv: process.env.NODE_ENV || 'development',

  // AI 上游配置（阿里云百炼 / 任意 OpenAI 兼容接口）
  apiBaseUrl: (process.env.API_BASE_URL || 'https://dashscope.aliyuncs.com/compatible-mode/v1').replace(/\/+$/, ''),
  apiKey: (process.env.DASHSCOPE_API_KEY || '').trim(),
  textModel: (process.env.TEXT_MODEL || 'qwen-plus').trim(),
  visionBaseUrl: (process.env.VISION_BASE_URL || 'https://dashscope.aliyuncs.com/compatible-mode/v1').replace(/\/+$/, ''),
  visionModel: (process.env.VISION_MODEL || 'qwen-vl-plus').trim(),
  enableSearch: process.env.ENABLE_SEARCH !== 'false',
  enableThinking: process.env.ENABLE_THINKING === 'true',
  upstreamTimeoutMs: parsePositiveInt(process.env.UPSTREAM_TIMEOUT_MS, 54000, 5000),

  // 额度与风控配置
  guestTrialCount: parsePositiveInt(process.env.GUEST_TRIAL_COUNT, 2, 0),
  userFreeBonus: parsePositiveInt(process.env.USER_FREE_BONUS, 3, 0),
  maxDailyOcr: parsePositiveInt(process.env.MAX_DAILY_OCR, 200, 10),
  maxDailyOcrGuest: parsePositiveInt(process.env.MAX_DAILY_OCR_GUEST, 200, 10),
  maxBodyBytes: parsePositiveInt(
    process.env.MAX_BODY_BYTES,
    process.env.VERCEL ? 4 * 1024 * 1024 : 10 * 1024 * 1024,
    256 * 1024
  ),

  // 鉴权与安全
  jwtSecret: resolvedJwtSecret,
  jwtTtlSec: parsePositiveInt(process.env.JWT_TTL_SECONDS, 30 * 24 * 3600, 300),
  otpTtlSec: parsePositiveInt(process.env.OTP_TTL_SECONDS, 600, 60),
  otpCooldownSec: parsePositiveInt(process.env.OTP_COOLDOWN_SECONDS, 60, 10),
  otpMaxAttempts: parsePositiveInt(process.env.OTP_MAX_ATTEMPTS, 5, 1),
  otpIpHourlyLimit: parsePositiveInt(process.env.OTP_IP_HOURLY_LIMIT, 12, 1),
  allowOrigin: (process.env.ALLOW_ORIGIN || '*').trim(),
  trustProxy: process.env.TRUST_PROXY !== 'false',
  allowDevOtpEcho: process.env.ALLOW_DEV_OTP_IN_RESPONSE === 'true',

  // 持久化存储配置
  storageDriver: (process.env.STORAGE_DRIVER || 'auto').trim().toLowerCase(),
  upstashUrl: (process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, ''),
  upstashToken: (process.env.UPSTASH_REDIS_REST_TOKEN || '').trim(),
  dataFile: (process.env.DATA_FILE || (isServerless ? '/tmp/toudidazi.db' : path.join(process.cwd(), 'data', 'toudidazi.db'))).trim(),

  // 邮件发信配置（Resend API / SMTP 双支持）
  resendApiKey: (process.env.RESEND_API_KEY || '').trim(),
  smtpHost: (process.env.SMTP_HOST || '').trim(),
  smtpPort: parsePositiveInt(process.env.SMTP_PORT, 465, 1),
  smtpSecure: process.env.SMTP_SECURE ? process.env.SMTP_SECURE === 'true' : null,
  smtpUser: (process.env.SMTP_USER || '').trim(),
  smtpPass: (process.env.SMTP_PASS || '').trim(),
  emailFrom: (process.env.EMAIL_FROM || process.env.SMTP_USER || '').trim(),
  appName: (process.env.APP_NAME || 'offer · 投递搭子').trim(),

  // 微信小程序一键登录配置（微信公众平台 → 开发设置）
  wxAppId: (process.env.WX_APPID || '').trim(),
  wxAppSecret: (process.env.WX_APPSECRET || '').trim(),

  // 微信小程序虚拟支付配置（微信公众平台 → 虚拟支付 → 基本配置）
  wxXpayOfferId: (process.env.WX_XPAY_OFFER_ID || '').trim(),
  wxXpayAppKey: (process.env.WX_XPAY_APPKEY || '').trim(),
  wxXpayEnv: parsePositiveInt(process.env.WX_XPAY_ENV, 0, 0), // 0=现网（iOS 必须为 0），1=沙箱（仅安卓）
  wxXpayProductMonth: (process.env.WX_XPAY_PRODUCT_MONTH || 'pro_month_30').trim(),
  wxXpayProductQuarter: (process.env.WX_XPAY_PRODUCT_QUARTER || 'pro_quarter_90').trim(),
  wxXpayMsgToken: (process.env.WX_XPAY_MSG_TOKEN || '').trim(),
  wxXpayEncodingAesKey: (process.env.WX_XPAY_ENCODING_AES_KEY || '').trim(),

  // 会员套餐定义（金额单位：分，必须与微信公众平台「道具管理」价格一致）
  getVipPlans() {
    return {
      month: {
        id: 'month',
        name: 'Pro 月卡（30天）',
        days: 30,
        priceFen: 1990,
        priceYuan: '19.9',
        productId: (process.env.WX_XPAY_PRODUCT_MONTH || this.wxXpayProductMonth || 'pro_month_30').trim()
      },
      quarter: {
        id: 'quarter',
        name: 'Pro 季卡（90天）',
        days: 90,
        priceFen: 3990,
        priceYuan: '39.9',
        productId: (process.env.WX_XPAY_PRODUCT_QUARTER || this.wxXpayProductQuarter || 'pro_quarter_90').trim()
      }
    };
  },

  // 环境变量内置卡密（同时支持与数据库卡密共存）
  getEnvVipCards() {
    return parseVipCards(process.env.VIP_CARDS || process.env.REDEEM_CODES || '');
  }
};

module.exports = { CONFIG, parseVipCards };
