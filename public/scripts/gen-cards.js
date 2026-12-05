#!/usr/bin/env node
/**
 * 批量生成 Pro 会员卡密工具
 * 用法：
 *   node scripts/gen-cards.js --count 10 --days 30 --prefix ODZ --save
 *
 * 参数说明：
 *   --count  生成数量（默认 5）
 *   --days   每张卡密有效期天数（默认 30；季卡填 90，年卡填 365）
 *   --prefix 卡密前缀（默认 ODZ）
 *   --save   直接写入当前配置的数据库（SQLite / 文件 / Upstash Redis）
 */

const { generateCardCode } = require('../lib/crypto');
const { getStore } = require('../lib/store');

function parseArgs(argv) {
  const out = { count: 5, days: 30, prefix: 'ODZ', save: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--count' && argv[i + 1]) out.count = Math.max(1, Math.min(500, parseInt(argv[++i], 10) || 5));
    else if (a === '--days' && argv[i + 1]) out.days = Math.max(1, parseInt(argv[++i], 10) || 30);
    else if (a === '--prefix' && argv[i + 1]) out.prefix = String(argv[++i]).replace(/[^a-zA-Z0-9]/g, '').slice(0, 8) || 'ODZ';
    else if (a === '--save') out.save = true;
  }
  return out;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const cards = [];
  for (let i = 0; i < opts.count; i++) {
    cards.push({ code: generateCardCode(opts.prefix), days: opts.days });
  }

  console.log(`\n✨ 已生成 ${cards.length} 张 ${opts.days} 天 Pro 会员卡密：\n`);
  cards.forEach((c, idx) => console.log(`${String(idx + 1).padStart(2, ' ')}. ${c.code}  (${c.days}天)`));

  if (opts.save) {
    const store = getStore();
    const added = await store.seedVipCards(cards);
    console.log(`\n✓ 已写入存储引擎 [${store.driverName}]，新增 ${added} 张可用卡密。`);
    if (typeof store.close === 'function') store.close();
  } else {
    console.log('\n📋 如需通过环境变量 VIP_CARDS 配置，可直接复制下面这行：');
    console.log('VIP_CARDS=' + cards.map(c => `${c.code}:${c.days}`).join(','));
    console.log('\n💡 提示：加上 --save 参数可直接写入 SQLite 或 Upstash Redis 数据库。\n');
  }
}

main().catch(err => {
  console.error('生成卡密失败:', err.message);
  process.exit(1);
});
