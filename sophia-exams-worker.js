/**
 * sophia-exams — Cloudflare Worker + D1
 * امتحانات صوفيا المشتركة: كل مدرس ينشر امتحاناته من على تليفونه، الطالب يفتح لينك الامتحان بس،
 * والنتايج ترجع للمدرس صاحب الامتحان لوحده.
 *
 * Bindings المطلوبة: DB  (D1 database اسمها sophia-db)
 * مفيش أي مفتاح عام في إعدادات الـWorker: كل مدرس بيولّد مفتاح خاص على جهازه،
 * والـWorker بيخزّن بصمته (sha256) وبها بس بيقدر يشوف نتايج امتحاناته.
 */

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,DELETE,OPTIONS',
  'access-control-allow-headers': 'content-type,x-teacher',
  'access-control-max-age': '86400'
};
const RETENTION_DAYS = 30;
const MAX_QUESTIONS = 120;
const MAX_NAME = 60;
const MIN_KEY = 16;

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...CORS } });
const bad = (msg, status = 400) => json({ ok: false, error: msg }, status);

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function newCode() {
  let s = '';
  const a = new Uint8Array(6);
  crypto.getRandomValues(a);
  for (let i = 0; i < a.length; i++) s += ALPHABET[a[i] % ALPHABET.length];
  return 'SF-' + s;
}
function newToken() {
  const a = new Uint8Array(24);
  crypto.getRandomValues(a);
  return [...a].map(x => x.toString(16).padStart(2, '0')).join('');
}
const normName = s => String(s || '').trim().replace(/\s+/g, ' ').slice(0, MAX_NAME);
const nameKey = s => normName(s).toLowerCase();

/* بصمة مفتاح المدرس: الـWorker مايشوفش المفتاح نفسه، بيشوف بصمته بس */
async function ownerOf(key) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(key)));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}
function teacherKey(request) {
  const k = String(request.headers.get('x-teacher') || '').trim();
  return k.length >= MIN_KEY ? k : '';
}

async function cleanup(env) {
  const cut = Date.now() - RETENTION_DAYS * 86400000;
  await env.DB.prepare('DELETE FROM subs WHERE code IN (SELECT code FROM exams WHERE created_at < ?)').bind(cut).run();
  await env.DB.prepare('DELETE FROM exams WHERE created_at < ?').bind(cut).run();
}

/* ---------------- إنشاء امتحان (مدرس) ---------------- */
async function createExam(request, env) {
  const key = teacherKey(request);
  if (!key) return bad('مفتاح المدرس مطلوب', 401);
  const owner = await ownerOf(key);

  let body;
  try { body = await request.json(); } catch (e) { return bad('JSON غير صالح'); }
  const qs = Array.isArray(body.questions) ? body.questions : [];
  if (!qs.length) return bad('مفيش أسئلة');
  if (qs.length > MAX_QUESTIONS) return bad('عدد الأسئلة أكبر من المسموح');

  const clean = qs.map(q => ({
    q: String(q.q || '').slice(0, 4000),
    o: Array.isArray(q.o) ? q.o.slice(0, 4).map(x => String(x || '').slice(0, 800)) : [],
    t: q.t === 'essay' ? 'essay' : 'mcq',
    m: Number(q.m) > 0 ? Number(q.m) : (q.t === 'essay' ? 2 : 1),
    a: q.t === 'essay' ? String(q.a || '').slice(0, 4000) : Number(q.a) || 0
  }));
  const total = clean.reduce((s, q) => s + q.m, 0);

  const code = newCode();
  const token = newToken();
  await env.DB.prepare(
    'INSERT INTO exams (code, token, title, sub, payload, total, created_at, show_score, owner) VALUES (?,?,?,?,?,?,?,?,?)'
  ).bind(code, token, String(body.title || 'امتحان').slice(0, 200), String(body.sub || '').slice(0, 300),
    JSON.stringify(clean), total, Date.now(), body.showScore === 0 ? 0 : 1, owner).run();

  try { await cleanup(env); } catch (e) {}
  return json({ ok: true, code, token, total, count: clean.length, link: '/x/' + code });
}

/* ---------------- الطالب يفتح الامتحان (بالكود بس) ---------------- */
async function getExam(code, env) {
  const row = await env.DB.prepare('SELECT title, sub, payload, total, show_score FROM exams WHERE code = ?').bind(code).first();
  if (!row) return bad('الامتحان مش موجود أو انتهت مدته', 404);
  const qs = JSON.parse(row.payload).map(q => ({ q: q.q, o: q.o, t: q.t, m: q.m })); // من غير الإجابات
  return json({ ok: true, title: row.title, sub: row.sub, total: row.total, showScore: !!row.show_score, questions: qs });
}

/* ---------------- تسليم الطالب ---------------- */
async function submit(code, request, env) {
  const row = await env.DB.prepare('SELECT payload, show_score FROM exams WHERE code = ?').bind(code).first();
  if (!row) return bad('الامتحان مش موجود أو انتهت مدته', 404);

  let body;
  try { body = await request.json(); } catch (e) { return bad('JSON غير صالح'); }
  const name = normName(body.name);
  if (name.length < 2) return bad('اكتب اسمك');
  const answers = Array.isArray(body.answers) ? body.answers.slice(0, MAX_QUESTIONS) : [];

  const key = nameKey(name);
  const dup = await env.DB.prepare('SELECT id FROM subs WHERE code = ? AND name_key = ?').bind(code, key).first();
  if (dup) return bad('الاسم ده سلّم الامتحان قبل كده. لو ده مش انت، كلّم المستر.', 409);

  const qs = JSON.parse(row.payload);
  let autoScore = 0, autoTotal = 0, essayCount = 0;
  qs.forEach((q, i) => {
    const ans = answers[i];
    if (q.t === 'mcq') {
      autoTotal += q.m;
      if (Number(ans) === Number(q.a)) autoScore += q.m;
    } else if (String(ans == null ? '' : ans).trim()) {
      essayCount++;
    }
  });

  await env.DB.prepare(
    'INSERT INTO subs (id, code, name, name_key, answers, auto_score, auto_total, essay_count, submitted_at, device) VALUES (?,?,?,?,?,?,?,?,?,?)'
  ).bind(crypto.randomUUID(), code, name, key, JSON.stringify(answers), autoScore, autoTotal, essayCount, Date.now(),
    String(body.device || '').slice(0, 60)).run();

  return json({ ok: true, name, autoScore, autoTotal, essayCount, showScore: !!row.show_score });
}

/* ---------------- نتايج المدرس صاحب الامتحان ---------------- */
async function results(code, request, env) {
  const key = teacherKey(request);
  if (!key) return bad('غير مسموح', 401);
  const owner = await ownerOf(key);
  const exam = await env.DB.prepare('SELECT owner, title, total FROM exams WHERE code = ?').bind(code).first();
  if (!exam) return bad('الامتحان مش موجود', 404);
  if (exam.owner !== owner) return bad('غير مسموح — الامتحان ده مش بتاعك', 403);

  const rows = await env.DB.prepare(
    'SELECT name, auto_score, auto_total, essay_count, submitted_at FROM subs WHERE code = ? ORDER BY submitted_at ASC'
  ).bind(code).all();

  const subs = (rows.results || []).map(r => ({
    name: r.name, score: r.auto_score, total: r.auto_total, essay: r.essay_count, at: r.submitted_at
  }));
  const avg = subs.length ? Math.round(subs.reduce((s, r) => s + (r.total ? (r.score / r.total) * 100 : 0), 0) / subs.length) : 0;
  return json({ ok: true, title: exam.title, total: exam.total, count: subs.length, average: avg, subs });
}

/* ---------------- امتحاناتي (لو المدرس غيّر تليفونه) ---------------- */
async function myExams(request, env) {
  const key = teacherKey(request);
  if (!key) return bad('غير مسموح', 401);
  const owner = await ownerOf(key);
  const rows = await env.DB.prepare('SELECT code, title, created_at FROM exams WHERE owner = ? ORDER BY created_at DESC').bind(owner).all();
  const exams = (rows.results || []).map(r => ({ code: r.code, title: r.title, at: r.created_at }));
  return json({ ok: true, count: exams.length, exams });
}

/* ---------------- حذف امتحان (صاحبه بس) ---------------- */
async function remove(code, request, env) {
  const key = teacherKey(request);
  if (!key) return bad('غير مسموح', 401);
  const owner = await ownerOf(key);
  const exam = await env.DB.prepare('SELECT owner FROM exams WHERE code = ?').bind(code).first();
  if (!exam) return bad('الامتحان مش موجود', 404);
  if (exam.owner !== owner) return bad('غير مسموح — الامتحان ده مش بتاعك', 403);
  await env.DB.prepare('DELETE FROM subs WHERE code = ?').bind(code).run();
  await env.DB.prepare('DELETE FROM exams WHERE code = ?').bind(code).run();
  return json({ ok: true, deleted: true });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    try {
      if (path === '/api/health') return json({ ok: true, service: 'sophia-exams', v: 2 });

      if (path === '/api/exam' && request.method === 'POST') return await createExam(request, env);
      if (path === '/api/my' && request.method === 'POST') return await myExams(request, env);

      let m = path.match(/^\/api\/exam\/([A-Za-z0-9\-]+)\/submit$/);
      if (m && request.method === 'POST') return await submit(m[1], request, env);

      m = path.match(/^\/api\/exam\/([A-Za-z0-9\-]+)\/results$/);
      if (m && request.method === 'GET') return await results(m[1], request, env);

      m = path.match(/^\/api\/exam\/([A-Za-z0-9\-]+)$/);
      if (m && request.method === 'GET') return await getExam(m[1], env);
      if (m && request.method === 'DELETE') return await remove(m[1], request, env);

      m = path.match(/^\/x\/([A-Za-z0-9\-]+)$/);
      if (m) return new Response(STUDENT_PAGE.replace(/__CODE__/g, m[1]), {
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }
      });

      if (path === '/' || path === '') return new Response('sophia-exams · OK', { headers: { 'content-type': 'text/plain; charset=utf-8' } });
      return bad('مش موجود', 404);
    } catch (e) {
      return bad('خطأ في السيرفر: ' + (e && e.message ? e.message : 'unknown'), 500);
    }
  }
};

/* ---------------- صفحة الطالب ---------------- */
const STUDENT_PAGE = `<!doctype html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#26104A">
<title>صوفيا · امتحان</title>
<style>
:root{--vi1:#6C3DB5;--vi2:#4A2189;--vi3:#26104A;--cream:#FBF3E4;--c2:#FFFAF2;--c3:#FBEFDD;--ink:#3A1E5C;--mut:#8B78A6;--ico:#5B2D91;--gold:#D9B45A;--cline:#F3E4CB}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
body{margin:0;background:var(--cream);color:var(--ink);font-family:"Segoe UI",Tahoma,Arial,sans-serif;min-height:100vh}
.head{position:relative;background:linear-gradient(160deg,#6C3DB5 0%,#4A2189 45%,#26104A 100%);padding:26px 18px 46px;overflow:hidden}
.head .glow{position:absolute;top:-60px;left:50%;transform:translateX(-50%);width:260px;height:260px;border-radius:50%;background:radial-gradient(circle,rgba(217,180,90,.22),transparent 65%)}
.head h1{margin:0;font-size:21px;color:#F4E7D2;position:relative}
.head p{margin:6px 0 0;font-size:12px;color:#B7A6CC;position:relative}
.head .arc{position:absolute;left:0;right:0;bottom:-2px;width:100%;display:block}
.wrap{max-width:520px;margin:0 auto;padding:0 14px 26px}
.card{background:linear-gradient(180deg,var(--c2),var(--c3));border:1.5px solid var(--cline);border-radius:18px;padding:16px;margin-bottom:12px;
 box-shadow:0 12px 26px rgba(74,35,128,.10),inset 0 2px 0 #fff}
h2{font-size:17px;margin:0 0 8px}
p{line-height:1.85;font-size:14px;color:var(--mut);margin:8px 0}
.badge{display:inline-block;font-size:11px;border:1px solid #E3D2B6;color:var(--ico);border-radius:999px;padding:3px 10px;margin-inline-end:6px;background:#fff}
input[type=text],textarea{width:100%;padding:12px;border-radius:12px;border:1.4px solid #E3D2B6;background:#fff;color:var(--ink);font-size:15px;font-family:inherit;outline:none}
input[type=text]:focus,textarea:focus{border-color:#C9A227}
.btn{display:block;width:100%;padding:14px;border:0;border-radius:14px;background:linear-gradient(180deg,#F1D08A,#D2A445);
 color:#2A1240;font-weight:700;font-size:15px;margin-top:12px;cursor:pointer;font-family:inherit}
.btn.ghost{background:transparent;border:1.4px solid #E3D2B6;color:var(--ico)}
.btn[disabled]{opacity:.55}
.opt{display:flex;gap:9px;align-items:center;border:1.4px solid var(--cline);background:#fff;border-radius:12px;padding:11px;margin-bottom:8px;cursor:pointer;font-size:14.5px;color:var(--ink)}
.opt.on{border-color:#C9A227;background:#FFF7E6}
.k{width:24px;height:24px;border-radius:8px;border:1px solid #E3D2B6;display:grid;place-items:center;font-size:12px;color:var(--ico);flex:0 0 auto;background:#FFF9F0}
.q{font-size:16px;line-height:1.95;margin:0 0 12px;color:var(--ink)}
textarea{min-height:130px}
.err{color:#c0392b;font-size:13px;margin-top:8px}
.center{text-align:center}
.tick{width:64px;height:64px;border-radius:50%;border:2px solid #2e8b62;display:grid;place-items:center;margin:20px auto 10px;font-size:30px;color:#2e8b62}
.muted{font-size:12px;color:#9b8ab4}
.foot{text-align:center;font-size:11px;color:#A794BC;margin-top:16px}
</style></head>
<body>
<div class="head"><div class="glow"></div>
 <h1>صوفيا · الفلسفة والمنطق</h1><p>الصف الأول الثانوي</p>
 <svg class="arc" viewBox="0 0 1080 200" preserveAspectRatio="none" style="height:40px"><path d="M0 120 C260 -10 540 20 760 70 C900 100 1000 90 1080 40 L1080 200 L0 200Z" fill="#FBF3E4"/><path d="M0 120 C260 -10 540 20 760 70 C900 100 1000 90 1080 40" fill="none" stroke="#D9B45A" stroke-width="5"/></svg>
</div>
<div class="wrap" id="app"><div class="card center"><p>جاري التحميل…</p></div></div>
<script>
const CODE = '__CODE__';
const $ = s => document.querySelector(s);
let EX = null, IDX = 0, ANS = [], NAME = '';
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const LET = ['أ','ب','ج','د'];
const ar = n => String(n).replace(/[0-9]/g, d => '٠١٢٣٤٥٦٧٨٩'[d]);

function intro() {
  $('#app').innerHTML = '<div class="card"><h2>' + esc(EX.title) + '</h2>' +
    '<div><span class="badge">' + ar(EX.questions.length) + ' سؤال</span><span class="badge">' + ar(EX.total) + ' درجة</span></div>' +
    '<p>' + esc(EX.sub || '') + '</p>' +
    '<input id="nm" type="text" placeholder="اكتب اسمك زي ما هو في الفصل">' +
    '<button class="btn" id="go">ابدأ الامتحان</button><div class="err" id="e"></div></div>' +
    '<p class="muted center">محتاج نت وقت الحل والتسليم.</p>';
  $('#go').onclick = () => {
    const v = ($('#nm').value || '').trim();
    if (v.length < 2) { $('#e').textContent = 'اكتب اسمك'; return; }
    NAME = v; IDX = 0; ANS = new Array(EX.questions.length).fill(null); q();
  };
}

function q() {
  const it = EX.questions[IDX];
  let body = '';
  if (it.t === 'essay') {
    body = '<textarea id="ta" placeholder="اكتب إجابتك">' + esc(ANS[IDX] || '') + '</textarea>';
  } else {
    body = (it.o || []).map((o, i) => '<div class="opt ' + (ANS[IDX] === i ? 'on' : '') + '" data-i="' + i + '">' +
      '<span class="k">' + (LET[i] || i + 1) + '</span><span>' + esc(o) + '</span></div>').join('');
  }
  $('#app').innerHTML = '<div class="card"><div><span class="badge">سؤال ' + ar(IDX + 1) + ' / ' + ar(EX.questions.length) +
    '</span><span class="badge">' + ar(it.m) + ' درجة</span></div>' +
    '<p class="q" style="margin-top:12px">' + esc(it.q) + '</p>' + body +
    '<button class="btn" id="nx">' + (IDX === EX.questions.length - 1 ? 'تسليم الامتحان' : 'التالي') + '</button></div>' +
    (IDX ? '<button class="btn ghost" id="pv">السابق</button>' : '');
  document.querySelectorAll('.opt').forEach(el => el.onclick = () => {
    ANS[IDX] = Number(el.getAttribute('data-i'));
    document.querySelectorAll('.opt').forEach(x => x.classList.remove('on'));
    el.classList.add('on');
  });
  const ta = $('#ta');
  $('#nx').onclick = () => {
    if (ta) ANS[IDX] = ta.value;
    if (IDX < EX.questions.length - 1) { IDX++; q(); } else send();
  };
  if ($('#pv')) $('#pv').onclick = () => { if (ta) ANS[IDX] = ta.value; IDX--; q(); };
}

async function send() {
  $('#app').innerHTML = '<div class="card center"><p>بيتم التسليم…</p></div>';
  try {
    const r = await fetch('/api/exam/' + CODE + '/submit', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: NAME, answers: ANS })
    });
    const d = await r.json();
    if (!r.ok) { $('#app').innerHTML = '<div class="card center"><p class="err">' + esc(d.error || 'مش قادر أسلّم') + '</p><button class="btn ghost" id="b">رجوع</button></div>'; $('#b').onclick = () => q(); return; }
    let scoreLine = '';
    if (d.showScore) {
      scoreLine = '<p>درجة الاختياري: <b>' + ar(d.autoScore) + ' من ' + ar(d.autoTotal) + '</b></p>' +
        (d.essayCount ? '<p class="muted">' + ar(d.essayCount) + ' سؤال مقالي · راجع المعلم</p>' : '');
    } else {
      scoreLine = '<p class="muted">الدرجة هتظهر للمعلم.</p>';
    }
    $('#app').innerHTML = '<div class="card center"><div class="tick">✓</div><h2>وصلت إجاباتك للمستر</h2>' +
      '<p>' + esc(d.name) + '</p>' + scoreLine + '</div><p class="foot">تطوير Our Goal · 01229080711</p>';
  } catch (e) {
    $('#app').innerHTML = '<div class="card center"><p class="err">النت فصل. جرّب تسلّم تاني.</p><button class="btn" id="b">إعادة المحاولة</button></div>';
    $('#b').onclick = send;
  }
}

fetch('/api/exam/' + CODE).then(r => r.json()).then(d => {
  if (!d.ok) { $('#app').innerHTML = '<div class="card center"><p class="err">' + esc(d.error || 'الامتحان مش موجود') + '</p></div>'; return; }
  EX = d; intro();
}).catch(() => { $('#app').innerHTML = '<div class="card center"><p class="err">مش قادر أفتح الامتحان. اتأكد من النت.</p></div>'; });
</script></body></html>`;
