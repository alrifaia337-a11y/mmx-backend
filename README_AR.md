# 🚀 دليل تشغيل باك-إند MarketMind X (بالعربي، خطوة بخطوة)

## ما هذا؟
خادم كامل بملف واحد (`server.js`) **بلا أي تبعيات** — لا يحتاج `npm install` إطلاقاً.
يوفّر: حسابات وتسجيل دخول (JWT) · باقات وحدود استهلاك يومية · بوابة ذكاء اصطناعي
موجّهة (DeepSeek/Gemini/Claude) مع تخزين مشترك وقاطع تكلفة · إعلانات بمكافأة ·
اشتراكات Stripe · وكيل أسعار لحظية (Twelve Data) مع كاش يحمي حصتك.

---

## 1) التجربة على جهازك (اختياري)
```bash
node server.js
# ثم من متصفح: http://localhost:8080/api/health
```
يعمل فوراً بوضع Demo (بلا مفاتيح) — كل شيء يشتغل والردود التجريبية واضحة.

## 2) الرفع على الإنترنت مجاناً (Railway — الأسهل)
1. أنشئ حساباً في railway.app (تسجيل بجوجل).
2. New Project ← **Empty Project** ← أضف خدمة **GitHub Repo** أو ارفع الملفات مباشرة
   (server.js + package.json فقط).
3. من تبويب **Variables** أضف المتغيرات من ملف `.env.example`
   (على الأقل `JWT_SECRET` بقيمة عشوائية طويلة).
4. Railway يكتشف Node تلقائياً ويشغّل `npm start`.
5. من **Settings ← Networking ← Generate Domain** تحصل على رابط مثل:
   `https://mmx-backend-production.up.railway.app`
6. جرّب: افتح `<الرابط>/api/health` — يجب أن ترى `{"ok":true,...}`.

> البديل المكافئ: Render.com (Web Service ← Node ← نفس الخطوات).
> ⚠️ ملاحظة قاعدة البيانات: SQLite يُخزَّن في ملف داخل الخادم. في Railway أضف
> **Volume** من إعدادات الخدمة وثبّت مساره ثم اضبط `DB_PATH=/data/mmx.db`
> كي لا تنمسح البيانات عند إعادة النشر.

## 3) تفعيل المزوّدين (عند الجاهزية — ليس الآن بالضرورة)
| الخدمة | من أين تحصل على المفتاح | ضعه في |
|---|---|---|
| DeepSeek | platform.deepseek.com ← API Keys | `DEEPSEEK_KEY` |
| Gemini | aistudio.google.com ← Get API key | `GEMINI_KEY` |
| Claude | platform.claude.com ← API Keys | `ANTHROPIC_KEY` |
| Twelve Data | twelvedata.com ← حساب مجاني 800 طلب/يوم | `TWELVEDATA_KEY` |
| Stripe | dashboard.stripe.com ← Developers ← API keys (**Test mode** أولاً) | `STRIPE_SECRET` |

### إعداد Stripe (10 دقائق):
1. Products ← أنشئ 4 منتجات (برونزي/فضي/ذهبي/ماسي) بأسعار اشتراك شهرية.
2. انسخ **Price ID** لكل واحد (يبدأ بـ `price_`) وضعه في
   `STRIPE_PRICE_BRONZE` ... إلخ.
3. Developers ← Webhooks ← Add endpoint:
   `https://<رابط-خادمك>/api/stripe/webhook`
   واختر الأحداث: `checkout.session.completed`,
   `customer.subscription.created/updated/deleted`.
4. انسخ **Signing secret** (whsec_...) إلى `STRIPE_WEBHOOK_SECRET`.

---

## 4) ربط تطبيق MMX3.html بالباك-إند
أضف هذا المتغير في أعلى سكربت التطبيق (أو أخبر Claude ليدمجه لك):
```js
const MMX_API = 'https://<رابط-خادمك>';
let MMX_TOKEN = localStorage.getItem('mmx_token') || '';

async function apiCall(path, body) {
  const r = await fetch(MMX_API + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json',
               ...(MMX_TOKEN ? { Authorization: 'Bearer ' + MMX_TOKEN } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return r.json();
}

// تسجيل:   apiCall('/api/register', {email, password, name})
// دخول:    apiCall('/api/login', {email, password})  ← احفظ .token
// حالة:    apiCall('/api/me')
// ذكاء:    apiCall('/api/ai', {prompt:'حلل BTC', tag:'analysis:BTC:ar'})
// سعر:     apiCall('/api/quote?symbol=AAPL')
// اشتراك:  apiCall('/api/checkout', {plan:'gold'}) ← افتح .url
// مكافأة:  apiCall('/api/ad-reward')  ← بعد اكتمال مشاهدة الإعلان
```
**نقطة `tag` مهمة:** مرّر وسماً موحّداً مثل `analysis:BTC:ar` لكل تحليل أصل شائع —
هكذا يتشارك جميع المستخدمين نتيجة واحدة لمدة 10 دقائق وتنخفض تكلفتك حتى 90%.

---

## 5) واجهات API الكاملة
| المسار | الطريقة | الوصف |
|---|---|---|
| /api/health | GET | حالة الخادم والمزوّدين |
| /api/register | POST | إنشاء حساب `{email,password,name}` |
| /api/login | POST | دخول ← `{token}` |
| /api/me | GET 🔒 | بيانات المستخدم + استهلاك اليوم |
| /api/ai | POST 🔒 | `{prompt, tag?}` ← نص التحليل + المتبقي |
| /api/ad-reward | POST 🔒 | تسجيل مشاهدة إعلان ← طلب AI إضافي |
| /api/quote | GET | `?symbol=AAPL` سعر لحظي (كاش 15ث) |
| /api/checkout | POST 🔒 | `{plan}` ← رابط دفع Stripe |
| /api/stripe/webhook | POST | يستقبله Stripe تلقائياً |

🔒 = يتطلب ترويسة `Authorization: Bearer <token>`

## 6) تعديل الباقات والحدود
كل شيء في أول `server.js` — كائن `PLANS`: عدّل الحدود اليومية، سلسلة النماذج،
سقف التكلفة `costCapUSD` (قاطع الأمان) بحرّية ثم أعد النشر.
