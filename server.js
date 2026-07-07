/* =========================================================================
   MarketMind X — Backend (صفر تبعيات: Node.js 22+ فقط، بلا npm install)
   المكوّنات: حسابات JWT + باقات وحدود استهلاك + بوابة AI موجّهة مع تخزين
   مشترك وقاطع تكلفة + Stripe (Checkout + Webhook) + وكيل بيانات الأسعار
   ========================================================================= */
'use strict';
const http = require('http');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

/* ------------------------------ الإعدادات ------------------------------ */
const ENV = process.env;
const CFG = {
  PORT: parseInt(ENV.PORT || '8080', 10),
  JWT_SECRET: ENV.JWT_SECRET || crypto.randomBytes(32).toString('hex'), // ضع قيمة ثابتة في الإنتاج!
  DB_PATH: ENV.DB_PATH || './mmx.db',
  CORS_ORIGIN: ENV.CORS_ORIGIN || '*',            // في الإنتاج: https://app.marketmindx.app
  // مفاتيح مزوّدي AI (اختيارية — بدونها يعمل وضع Demo)
  DEEPSEEK_KEY: ENV.DEEPSEEK_KEY || '',
  GEMINI_KEY: ENV.GEMINI_KEY || '',
  ANTHROPIC_KEY: ENV.ANTHROPIC_KEY || '',
  OPENAI_KEY: ENV.OPENAI_KEY || '',
  // بيانات الأسعار
  TWELVEDATA_KEY: ENV.TWELVEDATA_KEY || '',
  // Stripe (وضع الاختبار أولاً: sk_test_...)
  STRIPE_SECRET: ENV.STRIPE_SECRET || '',
  STRIPE_WEBHOOK_SECRET: ENV.STRIPE_WEBHOOK_SECRET || '',
  // خرائط أسعار Stripe → باقات (Price IDs من لوحة Stripe)
  PRICE_BRONZE: ENV.STRIPE_PRICE_BRONZE || '',
  PRICE_SILVER: ENV.STRIPE_PRICE_SILVER || '',
  PRICE_GOLD: ENV.STRIPE_PRICE_GOLD || '',
  PRICE_DIAMOND: ENV.STRIPE_PRICE_DIAMOND || '',
  APP_URL: ENV.APP_URL || 'https://app.marketmindx.app',
};

/* --------------------------- تعريف الباقات ---------------------------- */
/* dailyAI: طلبات AI يومياً | adBonus: طلبات إضافية بمشاهدة إعلان |
   model: سلسلة التوجيه (الأول الأساسي والبقية fallback) |
   costCapUSD: قاطع التكلفة الشهري للمستخدم (kill-switch) */
const PLANS = {
  free:    { dailyAI: 5,   adBonus: 5,  alerts: 3,   models: ['deepseek','gemini'],            costCapUSD: 0.30 },
  bronze:  { dailyAI: 15,  adBonus: 0,  alerts: 10,  models: ['deepseek','gemini'],            costCapUSD: 1.20 },
  silver:  { dailyAI: 30,  adBonus: 0,  alerts: 25,  models: ['gemini','deepseek'],            costCapUSD: 2.00 },
  gold:    { dailyAI: 60,  adBonus: 0,  alerts: 100, models: ['haiku','gemini','deepseek'],    costCapUSD: 4.00 },
  diamond: { dailyAI: 200, adBonus: 0,  alerts: 1000,models: ['sonnet','haiku','deepseek'],    costCapUSD: 8.00 },
};
/* تكلفة تقديرية للطلب الواحد بالدولار (لعدّاد kill-switch) */
const MODEL_COST = { deepseek: 0.0004, gemini: 0.0025, haiku: 0.0045, sonnet: 0.0135, openai: 0.0125 };

/* ----------------------------- قاعدة البيانات -------------------------- */
const db = new DatabaseSync(CFG.DB_PATH);
db.exec(`
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT UNIQUE NOT NULL,
  pass_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  name TEXT DEFAULT '',
  plan TEXT DEFAULT 'free',
  plan_founder INTEGER DEFAULT 0,           -- سعر المؤسسين مثبّت
  stripe_customer TEXT DEFAULT '',
  stripe_sub TEXT DEFAULT '',
  sub_status TEXT DEFAULT '',               -- active / canceled / past_due
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS usage_daily(
  user_id INTEGER NOT NULL,
  day TEXT NOT NULL,                        -- YYYY-MM-DD
  ai_calls INTEGER DEFAULT 0,
  ad_bonus_used INTEGER DEFAULT 0,
  PRIMARY KEY(user_id, day)
);
CREATE TABLE IF NOT EXISTS usage_monthly(
  user_id INTEGER NOT NULL,
  month TEXT NOT NULL,                      -- YYYY-MM
  est_cost_usd REAL DEFAULT 0,
  PRIMARY KEY(user_id, month)
);
CREATE TABLE IF NOT EXISTS ai_cache(
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS quote_cache(
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  expires INTEGER NOT NULL
);
`);

/* ------------------------------- أدوات -------------------------------- */
const now = () => Date.now();
const today = () => new Date().toISOString().slice(0, 10);
const thisMonth = () => new Date().toISOString().slice(0, 7);
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const b64u = (b) => Buffer.from(b).toString('base64url');

function hashPassword(pw, salt) {
  return crypto.scryptSync(pw, salt, 32).toString('hex');
}
function makeJWT(payload, days = 30) {
  const header = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64u(JSON.stringify({ ...payload, exp: Math.floor(now() / 1000) + days * 86400 }));
  const sig = crypto.createHmac('sha256', CFG.JWT_SECRET).update(header + '.' + body).digest('base64url');
  return `${header}.${body}.${sig}`;
}
function verifyJWT(token) {
  try {
    const [h, b, s] = token.split('.');
    const expect = crypto.createHmac('sha256', CFG.JWT_SECRET).update(h + '.' + b).digest('base64url');
    if (!crypto.timingSafeEqual(Buffer.from(s), Buffer.from(expect))) return null;
    const p = JSON.parse(Buffer.from(b, 'base64url').toString());
    if (p.exp < now() / 1000) return null;
    return p;
  } catch { return null; }
}

/* حدّ معدّل بسيط لكل IP (حماية من القصف) */
const rateBuckets = new Map();
function rateLimit(ip, limit = 120, windowMs = 60000) {
  const k = ip; const t = now();
  let b = rateBuckets.get(k);
  if (!b || t - b.start > windowMs) { b = { start: t, count: 0 }; rateBuckets.set(k, b); }
  b.count++;
  return b.count <= limit;
}
setInterval(() => { const t = now(); for (const [k, b] of rateBuckets) if (t - b.start > 120000) rateBuckets.delete(k); }, 60000).unref();

/* ------------------------- مزوّدو الذكاء الاصطناعي ---------------------- */
async function callDeepSeek(prompt, system) {
  const r = await fetch('https://api.deepseek.com/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + CFG.DEEPSEEK_KEY },
    body: JSON.stringify({ model: 'deepseek-chat', max_tokens: 700, messages: [
      { role: 'system', content: system }, { role: 'user', content: prompt }] }),
  });
  if (!r.ok) throw new Error('deepseek:' + r.status);
  const j = await r.json();
  return j.choices?.[0]?.message?.content || '';
}
async function callGemini(prompt, system) {
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${CFG.GEMINI_KEY}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] },
      contents: [{ parts: [{ text: prompt }] }], generationConfig: { maxOutputTokens: 700 } }),
  });
  if (!r.ok) throw new Error('gemini:' + r.status);
  const j = await r.json();
  return j.candidates?.[0]?.content?.parts?.map(p => p.text).join('') || '';
}
async function callAnthropic(model, prompt, system) {
  // مرجع: https://docs.claude.com/en/api/overview
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': CFG.ANTHROPIC_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model, max_tokens: 700,
      system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }], // تخزين مؤقت للبرومبت = ‑90% إدخال مكرر
      messages: [{ role: 'user', content: prompt }] }),
  });
  if (!r.ok) throw new Error('anthropic:' + r.status);
  const j = await r.json();
  return (j.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
}
async function callOpenAI(prompt, system) {
  const r = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + CFG.OPENAI_KEY },
    body: JSON.stringify({ model: 'gpt-5.4-mini', max_tokens: 700, messages: [
      { role: 'system', content: system }, { role: 'user', content: prompt }] }),
  });
  if (!r.ok) throw new Error('openai:' + r.status);
  const j = await r.json();
  return j.choices?.[0]?.message?.content || '';
}
const PROVIDERS = {
  deepseek: { key: () => CFG.DEEPSEEK_KEY, fn: (p, s) => callDeepSeek(p, s) },
  gemini:   { key: () => CFG.GEMINI_KEY,   fn: (p, s) => callGemini(p, s) },
  haiku:    { key: () => CFG.ANTHROPIC_KEY, fn: (p, s) => callAnthropic('claude-haiku-4-5-20251001', p, s) },
  sonnet:   { key: () => CFG.ANTHROPIC_KEY, fn: (p, s) => callAnthropic('claude-sonnet-4-6', p, s) },
  openai:   { key: () => CFG.OPENAI_KEY,   fn: (p, s) => callOpenAI(p, s) },
};

const AI_SYSTEM = 'You are MarketMind X AI, a concise financial markets assistant. Reply in the same language as the user. Provide clear analysis with a short disclaimer that this is not financial advice. Keep answers under 300 words.';

/* بوابة AI: حدود ← قاطع تكلفة ← تخزين مشترك ← توجيه مع fallback */
async function aiGateway(user, prompt, cacheTag) {
  const plan = PLANS[user.plan] || PLANS.free;
  const day = today(), month = thisMonth();

  // 1) عدّاد اليوم
  db.prepare('INSERT OR IGNORE INTO usage_daily(user_id,day) VALUES(?,?)').run(user.id, day);
  const u = db.prepare('SELECT ai_calls, ad_bonus_used FROM usage_daily WHERE user_id=? AND day=?').get(user.id, day);
  const allowed = plan.dailyAI + Math.min(u.ad_bonus_used, plan.adBonus);
  if (u.ai_calls >= allowed) {
    return { ok: false, error: 'limit', message: 'تم بلوغ حد الطلبات اليومي لباقتك', remaining: 0 };
  }

  // 2) قاطع التكلفة الشهري (kill-switch): تجاوز السقف ← أرخص نموذج فقط
  db.prepare('INSERT OR IGNORE INTO usage_monthly(user_id,month) VALUES(?,?)').run(user.id, month);
  const m = db.prepare('SELECT est_cost_usd FROM usage_monthly WHERE user_id=? AND month=?').get(user.id, month);
  let chain = plan.models.slice();
  if (m.est_cost_usd >= plan.costCapUSD) chain = ['deepseek', 'gemini'];

  // 3) التخزين المشترك (نفس السؤال الشائع = إجابة واحدة للجميع 10 دقائق)
  const ck = 'ai:' + sha((cacheTag || prompt).toLowerCase().trim());
  const hit = db.prepare('SELECT value FROM ai_cache WHERE key=? AND expires>?').get(ck, now());
  if (hit) {
    db.prepare('UPDATE usage_daily SET ai_calls=ai_calls+1 WHERE user_id=? AND day=?').run(user.id, day);
    return { ok: true, text: hit.value, cached: true, remaining: allowed - u.ai_calls - 1 };
  }

  // 4) التوجيه مع fallback
  let text = '', used = '';
  for (const name of chain) {
    const prov = PROVIDERS[name];
    if (!prov || !prov.key()) continue;
    try { text = await prov.fn(prompt, AI_SYSTEM); used = name; break; }
    catch (e) { console.error('AI fail', name, e.message); }
  }
  if (!text) {
    // وضع Demo: لا مفاتيح مفعّلة بعد — رد تجريبي حتى لا يتعطل التطوير
    text = '🔧 (وضع تجريبي) لم تُفعَّل مفاتيح AI في الخادم بعد. أضف DEEPSEEK_KEY أو غيره في متغيرات البيئة.';
    used = 'demo';
  }

  // 5) تسجيل الاستهلاك والتكلفة والتخزين
  db.prepare('UPDATE usage_daily SET ai_calls=ai_calls+1 WHERE user_id=? AND day=?').run(user.id, day);
  db.prepare('UPDATE usage_monthly SET est_cost_usd=est_cost_usd+? WHERE user_id=? AND month=?')
    .run(MODEL_COST[used] || 0, user.id, month);
  db.prepare('INSERT OR REPLACE INTO ai_cache(key,value,expires) VALUES(?,?,?)')
    .run(ck, text, now() + 10 * 60 * 1000);
  return { ok: true, text, model: used, remaining: allowed - u.ai_calls - 1 };
}

/* --------------------------- وكيل بيانات الأسعار ------------------------ */
async function getQuote(symbol) {
  const ck = 'q:' + symbol.toUpperCase();
  const hit = db.prepare('SELECT value FROM quote_cache WHERE key=? AND expires>?').get(ck, now());
  if (hit) return JSON.parse(hit.value);
  if (!CFG.TWELVEDATA_KEY) return { symbol, demo: true, note: 'أضف TWELVEDATA_KEY لتفعيل الأسعار الحية' };
  const r = await fetch(`https://api.twelvedata.com/quote?symbol=${encodeURIComponent(symbol)}&apikey=${CFG.TWELVEDATA_KEY}`);
  const j = await r.json();
  const out = { symbol: j.symbol, name: j.name, price: parseFloat(j.close), change: parseFloat(j.percent_change), currency: j.currency, ts: now() };
  db.prepare('INSERT OR REPLACE INTO quote_cache(key,value,expires) VALUES(?,?,?)')
    .run(ck, JSON.stringify(out), now() + 15 * 1000); // كاش 15 ثانية = طلب واحد للمزود مهما كثر المستخدمون
  return out;
}

/* -------------------------------- Stripe ------------------------------- */
const PRICE_TO_PLAN = () => ({
  [CFG.PRICE_BRONZE]: 'bronze', [CFG.PRICE_SILVER]: 'silver',
  [CFG.PRICE_GOLD]: 'gold', [CFG.PRICE_DIAMOND]: 'diamond',
});
async function stripeCreateCheckout(user, plan) {
  const priceId = { bronze: CFG.PRICE_BRONZE, silver: CFG.PRICE_SILVER, gold: CFG.PRICE_GOLD, diamond: CFG.PRICE_DIAMOND }[plan];
  if (!priceId || !CFG.STRIPE_SECRET) return { error: 'Stripe غير مُهيّأ بعد (مفاتيح test لاحقاً)' };
  const form = new URLSearchParams({
    mode: 'subscription',
    'line_items[0][price]': priceId, 'line_items[0][quantity]': '1',
    success_url: CFG.APP_URL + '?sub=success', cancel_url: CFG.APP_URL + '?sub=cancel',
    client_reference_id: String(user.id), customer_email: user.email,
  });
  const r = await fetch('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST', headers: { Authorization: 'Bearer ' + CFG.STRIPE_SECRET, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  });
  const j = await r.json();
  if (j.error) return { error: j.error.message };
  return { url: j.url };
}
function verifyStripeSig(payload, sigHeader) {
  try {
    const parts = Object.fromEntries(sigHeader.split(',').map(kv => kv.split('=')));
    const signed = parts.t + '.' + payload;
    const expect = crypto.createHmac('sha256', CFG.STRIPE_WEBHOOK_SECRET).update(signed).digest('hex');
    return crypto.timingSafeEqual(Buffer.from(parts.v1), Buffer.from(expect));
  } catch { return false; }
}
function handleStripeEvent(ev) {
  const map = PRICE_TO_PLAN();
  if (ev.type === 'checkout.session.completed') {
    const s = ev.data.object;
    const uid = parseInt(s.client_reference_id, 10);
    db.prepare('UPDATE users SET stripe_customer=?, stripe_sub=?, sub_status=? WHERE id=?')
      .run(s.customer || '', s.subscription || '', 'active', uid);
  }
  if (ev.type === 'customer.subscription.updated' || ev.type === 'customer.subscription.created') {
    const sub = ev.data.object;
    const priceId = sub.items?.data?.[0]?.price?.id;
    const plan = map[priceId];
    if (plan) db.prepare('UPDATE users SET plan=?, sub_status=? WHERE stripe_sub=? OR stripe_customer=?')
      .run(plan, sub.status, sub.id, sub.customer);
  }
  if (ev.type === 'customer.subscription.deleted') {
    const sub = ev.data.object;
    db.prepare("UPDATE users SET plan='free', sub_status='canceled' WHERE stripe_sub=?").run(sub.id);
  }
}

/* ------------------------------ خادم HTTP ------------------------------ */
function send(res, code, obj, extra = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': CFG.CORS_ORIGIN,
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    ...extra,
  });
  res.end(body);
}
function readBody(req, raw = false) {
  return new Promise((resolve, reject) => {
    let data = ''; let size = 0;
    req.on('data', c => { size += c.length; if (size > 1e6) { reject(new Error('too big')); req.destroy(); } data += c; });
    req.on('end', () => { if (raw) return resolve(data); try { resolve(data ? JSON.parse(data) : {}); } catch { resolve({}); } });
    req.on('error', reject);
  });
}
function authUser(req) {
  const h = req.headers.authorization || '';
  const tok = h.startsWith('Bearer ') ? h.slice(7) : '';
  const p = tok && verifyJWT(tok);
  if (!p) return null;
  return db.prepare('SELECT id,email,name,plan,plan_founder,sub_status FROM users WHERE id=?').get(p.uid) || null;
}
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const server = http.createServer(async (req, res) => {
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  if (req.method === 'OPTIONS') return send(res, 204, {});
  if (!rateLimit(ip)) return send(res, 429, { error: 'كثرة طلبات — انتظر دقيقة' });
  const url = new URL(req.url, 'http://x');
  const path = url.pathname;

  try {
    /* ---------- عام ---------- */
    if (path === '/api/health') return send(res, 200, { ok: true, ts: now(), providers: {
      deepseek: !!CFG.DEEPSEEK_KEY, gemini: !!CFG.GEMINI_KEY, anthropic: !!CFG.ANTHROPIC_KEY,
      openai: !!CFG.OPENAI_KEY, twelvedata: !!CFG.TWELVEDATA_KEY, stripe: !!CFG.STRIPE_SECRET } });

    /* ---------- الحسابات ---------- */
    if (path === '/api/register' && req.method === 'POST') {
      const { email, password, name } = await readBody(req);
      if (!EMAIL_RE.test(email || '')) return send(res, 400, { error: 'بريد غير صالح' });
      if (!password || password.length < 8) return send(res, 400, { error: 'كلمة المرور 8 أحرف على الأقل' });
      const salt = crypto.randomBytes(16).toString('hex');
      try {
        const r = db.prepare('INSERT INTO users(email,pass_hash,salt,name,created_at) VALUES(?,?,?,?,?)')
          .run(email.toLowerCase(), hashPassword(password, salt), salt, (name || '').slice(0, 60), now());
        const token = makeJWT({ uid: Number(r.lastInsertRowid) });
        return send(res, 200, { ok: true, token, plan: 'free' });
      } catch { return send(res, 409, { error: 'البريد مسجّل مسبقاً' }); }
    }
    if (path === '/api/login' && req.method === 'POST') {
      const { email, password } = await readBody(req);
      const u = db.prepare('SELECT * FROM users WHERE email=?').get((email || '').toLowerCase());
      if (!u || hashPassword(password || '', u.salt) !== u.pass_hash)
        return send(res, 401, { error: 'بيانات دخول خاطئة' });
      return send(res, 200, { ok: true, token: makeJWT({ uid: u.id }), plan: u.plan, name: u.name });
    }
    if (path === '/api/me') {
      const u = authUser(req); if (!u) return send(res, 401, { error: 'unauthorized' });
      const plan = PLANS[u.plan] || PLANS.free;
      const d = db.prepare('SELECT ai_calls, ad_bonus_used FROM usage_daily WHERE user_id=? AND day=?').get(u.id, today()) || { ai_calls: 0, ad_bonus_used: 0 };
      return send(res, 200, { ok: true, user: { email: u.email, name: u.name, plan: u.plan, founder: !!u.plan_founder },
        usage: { used: d.ai_calls, limit: plan.dailyAI + Math.min(d.ad_bonus_used, plan.adBonus), adBonusAvailable: plan.adBonus - d.ad_bonus_used } });
    }

    /* ---------- إعلانات بمكافأة (المجاني) ---------- */
    if (path === '/api/ad-reward' && req.method === 'POST') {
      const u = authUser(req); if (!u) return send(res, 401, { error: 'unauthorized' });
      const plan = PLANS[u.plan] || PLANS.free;
      db.prepare('INSERT OR IGNORE INTO usage_daily(user_id,day) VALUES(?,?)').run(u.id, today());
      const d = db.prepare('SELECT ad_bonus_used FROM usage_daily WHERE user_id=? AND day=?').get(u.id, today());
      if (d.ad_bonus_used >= plan.adBonus) return send(res, 400, { error: 'استنفدت مكافآت اليوم' });
      db.prepare('UPDATE usage_daily SET ad_bonus_used=ad_bonus_used+1 WHERE user_id=? AND day=?').run(u.id, today());
      return send(res, 200, { ok: true, bonusRemaining: plan.adBonus - d.ad_bonus_used - 1 });
    }

    /* ---------- بوابة الذكاء الاصطناعي ---------- */
    if (path === '/api/ai' && req.method === 'POST') {
      const u = authUser(req); if (!u) return send(res, 401, { error: 'unauthorized' });
      const { prompt, tag } = await readBody(req);
      if (!prompt || prompt.length > 4000) return send(res, 400, { error: 'prompt مطلوب (حتى 4000 حرف)' });
      const out = await aiGateway(u, prompt, tag);
      return send(res, out.ok ? 200 : 429, out);
    }

    /* ---------- الأسعار ---------- */
    if (path === '/api/quote') {
      const symbol = url.searchParams.get('symbol') || '';
      if (!/^[A-Za-z0-9:._\/-]{1,20}$/.test(symbol)) return send(res, 400, { error: 'symbol غير صالح' });
      return send(res, 200, await getQuote(symbol));
    }

    /* ---------- Stripe ---------- */
    if (path === '/api/checkout' && req.method === 'POST') {
      const u = authUser(req); if (!u) return send(res, 401, { error: 'unauthorized' });
      const { plan } = await readBody(req);
      if (!PLANS[plan] || plan === 'free') return send(res, 400, { error: 'باقة غير صالحة' });
      const out = await stripeCreateCheckout(u, plan);
      return send(res, out.error ? 400 : 200, out);
    }
    if (path === '/api/stripe/webhook' && req.method === 'POST') {
      const raw = await readBody(req, true);
      if (CFG.STRIPE_WEBHOOK_SECRET && !verifyStripeSig(raw, req.headers['stripe-signature'] || ''))
        return send(res, 400, { error: 'bad signature' });
      handleStripeEvent(JSON.parse(raw));
      return send(res, 200, { received: true });
    }

    return send(res, 404, { error: 'not found' });
  } catch (e) {
    console.error('ERR', path, e.message);
    return send(res, 500, { error: 'خطأ داخلي' });
  }
});

server.listen(CFG.PORT, () => {
  console.log(`✅ MMX Backend يعمل على المنفذ ${CFG.PORT}`);
  console.log(`   المزوّدون المفعّلون:`, Object.entries({ DeepSeek: CFG.DEEPSEEK_KEY, Gemini: CFG.GEMINI_KEY, Anthropic: CFG.ANTHROPIC_KEY, TwelveData: CFG.TWELVEDATA_KEY, Stripe: CFG.STRIPE_SECRET }).filter(([, v]) => v).map(([k]) => k).join(', ') || 'لا شيء (وضع Demo)');
});
