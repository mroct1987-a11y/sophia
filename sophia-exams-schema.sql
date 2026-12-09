-- sophia-exams · جداول قاعدة البيانات D1
-- التنفيذ: Cloudflare → Storage & Databases → D1 → sophia-db → Console → الصق الأمر ده → Execute

CREATE TABLE IF NOT EXISTS exams (
  code        TEXT PRIMARY KEY,                  -- كود الامتحان زي SF-7K2Q9M
  token       TEXT NOT NULL,                     -- توكن الامتحان (يتحفظ على جهاز المدرس)
  owner       TEXT NOT NULL DEFAULT '',          -- بصمة sha256 لمفتاح المدرس (صاحب الامتحان)
  title       TEXT NOT NULL,
  sub         TEXT,
  payload     TEXT NOT NULL,                     -- الأسئلة والإجابات (JSON)
  total       INTEGER NOT NULL,
  created_at  INTEGER NOT NULL,                  -- ميلي ثانية
  show_score  INTEGER NOT NULL DEFAULT 1         -- هل الدرجة تظهر للطالب
);

CREATE TABLE IF NOT EXISTS subs (
  id           TEXT PRIMARY KEY,
  code         TEXT NOT NULL,                    -- كود الامتحان
  name         TEXT NOT NULL,                    -- اسم الطالب
  name_key     TEXT NOT NULL,                    -- الاسم بعد التطبيع (لمنع التسليم مرتين)
  answers      TEXT NOT NULL,                    -- إجابات الطالب (JSON)
  auto_score   INTEGER NOT NULL,                 -- درجة الاختياري
  auto_total   INTEGER NOT NULL,
  essay_count  INTEGER NOT NULL,                 -- عدد الأسئلة المقالية
  submitted_at INTEGER NOT NULL,
  device       TEXT
);

CREATE INDEX IF NOT EXISTS idx_exams_owner   ON exams (owner);
CREATE INDEX IF NOT EXISTS idx_exams_created ON exams (created_at);
CREATE INDEX IF NOT EXISTS idx_subs_code     ON subs (code);
CREATE UNIQUE INDEX IF NOT EXISTS idx_subs_code_name ON subs (code, name_key);

-- ============================================================
-- لو كنت عملت الجداول قبل كده بنسخة قديمة (من غير عمود owner)،
-- شغّل السطرين دول مرة واحدة بس في الكونسول، وبعدهم امسح الامتحانات القديمة:
--
-- ALTER TABLE exams ADD COLUMN owner TEXT NOT NULL DEFAULT '';
-- DELETE FROM subs;
-- DELETE FROM exams;
-- ============================================================
