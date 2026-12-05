# offer · 投递搭子 v2.0 — 全平台部署指南

本版本为**零第三方依赖**的 Node.js 18+ 前后端一体工程，已完成上线必需的架构与安全升级：
- **完整账号与会员体系**：邮箱 6 位验证码登录/自动注册（送 3 次）、HS256 JWT 鉴权、Pro 卡密单次核销与叠加续期。
- **全平台持久化存储**：自动识别部署环境——配置 Upstash Redis 时走分布式原子存储（适合 Vercel / 阿里云 FC），单机 ECS 自动启用 Node 22+ 内置 SQLite（WAL 事务）或 Node 18/20 原子文件存储。
- **防盗刷 & 精准计费**：Prompt 模板全部收口在服务端（杜绝开放式 AI 代理漏洞）；Stage 1 + Stage 2 并发共享 `analysisId` 仅扣 1 次额度，失败/断连自动回滚；每日识图次数按北京时间独立限流。
- **双通道邮件发信**：原生支持 **SMTP（QQ / 163 / 阿里云邮件推送）** 与 **Resend HTTP API**；未配置时自动在服务端控制台打印验证码，方便本地联调。

---

## 目录结构

```text
toudidazi/
├── public/index.html         # 前端单页应用
├── api/                      # Vercel Serverless 路由入口
│   ├── chat.js
│   ├── quota.js
│   ├── auth/send-code.js
│   ├── auth/login.js
│   └── vip/redeem.js
├── lib/                      # 后端核心模块（ECS / FC / Vercel 复用）
│   ├── config.js             # 环境变量与默认值
│   ├── crypto.js             # JWT / OTP 哈希 / 卡密生成
│   ├── http.js               # CORS / 安全 IP / 体积限制解析
│   ├── mailer.js             # SMTP + Resend 双通道发信
│   ├── prompts.js            # 服务端 Prompt 注册表与防注入校验
│   ├── store.js              # Upstash Redis / SQLite / 原子 JSON 存储层
│   └── handlers.js           # 核心业务逻辑
├── scripts/gen-cards.js      # 批量生成 Pro 卡密工具
├── scripts/server.js                 # ECS / 阿里云 FC / 本地启动入口
├── vercel.json               # Vercel 函数超时配置
└── .env.example              # 环境变量配置模板
```

---

## 上线前必改项

1. 打开 `public/index.html`，搜索 `【上线前可修改】`，将卡密购买引导文案（小红书/微信号）改成你的联系信息。
2. 生成强随机 `JWT_SECRET`：
   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```
3. 准备阿里云百炼 `DASHSCOPE_API_KEY`，并选择一种邮件发信方式（QQ 邮箱 SMTP 或 Resend）。
4. 批量生成 Pro 卡密：
   ```bash
   # 生成 20 张 30 天月卡，输出环境变量格式
   node scripts/gen-cards.js --count 20 --days 30
   # 或直接写入已配置的 SQLite / Upstash Redis 数据库
   node scripts/gen-cards.js --count 20 --days 30 --save
   ```

---

## 部署方式一：阿里云轻量应用服务器 / ECS（国内直连·单机最省心）

推荐使用 **Node.js 22+**（自动启用内置 SQLite WAL 数据库，数据持久化在 `./data/toudidazi.db`）。

```bash
cd toudidazi

export DASHSCOPE_API_KEY="sk-你的百炼Key"
export JWT_SECRET="你的强随机密钥"
export SMTP_HOST="smtp.qq.com"
export SMTP_PORT="465"
export SMTP_SECURE="true"
export SMTP_USER="你的邮箱@qq.com"
export SMTP_PASS="你的QQ邮箱授权码"
export EMAIL_FROM="offer · 投递搭子 <你的邮箱@qq.com>"
export VIP_CARDS="ODZ-TEST-0001:30,ODZ-TEST-0002:90"

# 本地/前台运行测试
node scripts/server.js

# 生产守护运行（建议配合 Nginx/Caddy 绑定 HTTPS 域名）
pm2 start scripts/server.js --name toudidazi
```

> Nginx 反向代理记得设置 `client_max_body_size 12m;` 和 `proxy_read_timeout 70s;`，防止多图上传或长分析超时。

---

## 部署方式二：Vercel 一键部署（免备案·自动 HTTPS）

1. 将整个 `toudidazi/` 目录推送到 GitHub，在 Vercel 点击 **Import Project**。
2. **重要**：Serverless 环境不能依赖本地文件持久化，请前往 [Upstash](https://upstash.com) 免费创建一个 Redis 数据库，复制 `UPSTASH_REDIS_REST_URL` 和 `UPSTASH_REDIS_REST_TOKEN`。
3. 在 Vercel **Settings → Environment Variables** 中填入：
   - `DASHSCOPE_API_KEY`
   - `JWT_SECRET`
   - `UPSTASH_REDIS_REST_URL` & `UPSTASH_REDIS_REST_TOKEN`
   - `RESEND_API_KEY` + `EMAIL_FROM`（或 `SMTP_HOST` / `SMTP_USER` / `SMTP_PASS`）
   - `VIP_CARDS`（或本地配置 Upstash 环境变量后执行 `node scripts/gen-cards.js --save` 直接入库）
4. 点击 **Deploy** 即可上线！

---

## 部署方式三：阿里云函数计算 FC（国内直连·无服务器按量计费）

1. 登录 **阿里云函数计算 FC** → 创建 **Web 函数**（运行环境选 **Node.js 20** 或 **Node.js 22**）。
2. 上传 `toudidazi/` 压缩包，启动命令填 `node scripts/server.js`，监听端口填 `9000`，函数执行超时建议设为 `65` 秒。
3. **持久化配置（二选一）**：
   - 配置 `UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN`（推荐，多实例共享）；
   - 或挂载阿里云 NAS 文件系统到 `/mnt/auto`，设置 `DATA_FILE=/mnt/auto/toudidazi.db`。
4. 配置 `DASHSCOPE_API_KEY`、`JWT_SECRET`、SMTP 环境变量及 `VIP_CARDS`，绑定自定义备案域名即可访问。

> 如果前端放在阿里云 OSS 静态托管、后端放在 FC，请将 `public/index.html` 中的 `const API_BASE = ''` 改为你的 FC 域名（如 `'https://api.example.com'`），并在后端环境变量设置 `ALLOW_ORIGIN=https://你的前端域名`。

---

## 常见问题排查

- 访问 `/health` 可查看当前生效的存储引擎（`upstash` / `sqlite` / `file`）和发信通道（`resend` / `smtp` / `console`）。
- 本地测试不想配邮箱时，不设 `RESEND_API_KEY` 和 `SMTP_HOST`，点击「发验证码」后直接在启动终端里看打印的 6 位验证码即可。
