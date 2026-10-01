const Database = require('better-sqlite3');
const path = require('path');
const os = require('os');
const fs = require('fs');

function getDataDir() {
  if (process.platform === 'win32' && process.env.APPDATA) {
    return path.join(process.env.APPDATA, 'SpicyPrompter');
  }
  return path.join(os.homedir(), '.spicyprompter');
}

const DATA_DIR = process.env.NODE_ENV === 'test'
  ? __dirname
  : getDataDir();

if (process.env.NODE_ENV !== 'test') {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

const DB_PATH = process.env.NODE_ENV === 'test'
  ? path.join(__dirname, 'test.db')
  : path.join(DATA_DIR, 'prompts.db');

// One-time migration: move DB from app folder to APPDATA on first run
if (process.env.NODE_ENV !== 'test') {
  const legacy = path.join(__dirname, 'prompts.db');
  if (!fs.existsSync(DB_PATH) && fs.existsSync(legacy)) {
    fs.copyFileSync(legacy, DB_PATH);
    const wal = legacy + '-wal';
    if (fs.existsSync(wal)) fs.copyFileSync(wal, DB_PATH + '-wal');
  }
}

const db = new Database(DB_PATH);

// A one-time data correction. These are migrations, not seed data: running them
// from inside the SEED_VERSION gate meant every release re-applied them and
// undid whatever the user had changed since. Completion is recorded in config
// so each runs exactly once, ever.
function runOnce(key, fn) {
  const done = db.prepare('SELECT value FROM config WHERE key=?').get(key);
  if (done && done.value === '1') return;
  try { fn(); } catch (e) { console.error(key + ' skipped:', e.message); return; }
  db.prepare('INSERT OR REPLACE INTO config (key,value) VALUES (?,?)').run(key, '1');
}

db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS workflows (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    source_url TEXT,
    dependencies TEXT,
    sampler TEXT,
    scheduler TEXT,
    steps INTEGER,
    cfg_scale REAL,
    denoise REAL,
    notes TEXT,
    workflow_json_path TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS prompts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    workflow_id INTEGER REFERENCES workflows(id) ON DELETE SET NULL,
    base_model TEXT,
    environment TEXT,
    scene TEXT,
    positive TEXT,
    negative TEXT,
    loras TEXT,
    trigger_words TEXT,
    tags TEXT,
    image_path TEXT,
    notes TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
`);


// --- Migration system ---
// PRAGMA user_version is SQLite's built-in schema version counter.
// Add new migrations to the end of this array only — never edit existing ones.
const MIGRATIONS = [
  // 1 — columns added during early development
  () => {
    try { db.exec('ALTER TABLE prompts ADD COLUMN category TEXT DEFAULT NULL'); } catch (e) {}
    try { db.exec("CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT)"); } catch (e) {}
    try { db.exec('ALTER TABLE prompts ADD COLUMN starred INTEGER DEFAULT 0'); } catch (e) {}
    try { db.exec('ALTER TABLE prompts ADD COLUMN seed INTEGER DEFAULT NULL'); } catch (e) {}
    try { db.exec('ALTER TABLE prompts ADD COLUMN width INTEGER DEFAULT NULL'); } catch (e) {}
    try { db.exec('ALTER TABLE prompts ADD COLUMN height INTEGER DEFAULT NULL'); } catch (e) {}
    try { db.exec('ALTER TABLE prompts ADD COLUMN guidance REAL DEFAULT NULL'); } catch (e) {}
    try { db.exec('ALTER TABLE prompts ADD COLUMN steps INTEGER DEFAULT NULL'); } catch (e) {}
    try { db.exec('ALTER TABLE prompts ADD COLUMN cfg_scale REAL DEFAULT NULL'); } catch (e) {}
    try { db.exec('ALTER TABLE prompts ADD COLUMN sampler TEXT DEFAULT NULL'); } catch (e) {}
    try { db.exec('ALTER TABLE prompts ADD COLUMN size_preset TEXT DEFAULT NULL'); } catch (e) {}
  },
  // 2 --- presets table
  () => {
    db.exec("CREATE TABLE IF NOT EXISTS presets (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'dataset', config TEXT NOT NULL, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)");
  },
  // 3 --- unique index on presets(name, type)
  () => {
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS presets_name_type ON presets (name, type)');
  },
];

function runMigrations() {
  const version = db.pragma('user_version', { simple: true });
  for (let i = version; i < MIGRATIONS.length; i++) {
    MIGRATIONS[i]();
    db.pragma('user_version = ' + (i + 1));
  }
}

runMigrations();


// llm_categories — create + seed on fresh install
try {
  db.exec(
    "CREATE TABLE IF NOT EXISTS llm_categories (" +
    "  id INTEGER PRIMARY KEY AUTOINCREMENT," +
    "  name TEXT UNIQUE NOT NULL," +
    "  label TEXT NOT NULL," +
    "  subjects TEXT, settings TEXT, clothing TEXT," +
    "  styles TEXT, lighting TEXT," +
    "  emphasis TEXT NOT NULL," +
    "  type TEXT DEFAULT 'scene'," +
    "  mode TEXT," +
    "  solo_compatible INTEGER DEFAULT 0," +
    "  ff_only INTEGER DEFAULT 0," +
    "  multi_required INTEGER DEFAULT 0," +
    "  created_at DATETIME DEFAULT CURRENT_TIMESTAMP," +
    "  updated_at DATETIME" +
    ")"
  );
  // Databases created before these columns existed still need them. The app has
  // read `mode` since 2.0.0 and writes all four from the category editor, so
  // without this the pickers fail with "no such column: mode".
  for (const col of ['mode TEXT', 'solo_compatible INTEGER DEFAULT 0',
                     'ff_only INTEGER DEFAULT 0', 'multi_required INTEGER DEFAULT 0']) {
    try { db.exec('ALTER TABLE llm_categories ADD COLUMN ' + col); } catch (e) {}
  }
  // Seed on a fresh install, and top up when the shipped seed gains entries.
  // Bump SEED_VERSION whenever categories-seed.json changes, so the top-up runs
  // once per release rather than on every start. INSERT OR IGNORE means a
  // category the user edited is never overwritten, and config.deleted_categories
  // means one they deleted is not reinstated — a bump used to bring it back.
  const SEED_VERSION = '7';
  const count = db.prepare('SELECT COUNT(*) as n FROM llm_categories').get().n;
  const seenSeed = (db.prepare('SELECT value FROM config WHERE key=?').get('categories_seed_version') || {}).value;
  if (count === 0 || seenSeed !== SEED_VERSION) {
    const path = require('path');
    const fs = require('fs');
    const seedPath = path.join(__dirname, 'data', 'categories-seed.json');
    // Built-in categories the user deleted must not reappear on a seed bump.
    // The delete route records them; see routes/prompts.js. Declared out here
    // because the flag backfill below reads it too.
    let skipNames = new Set();
    try {
      const delRow = db.prepare('SELECT value FROM config WHERE key=?').get('deleted_categories');
      if (delRow && delRow.value) skipNames = new Set(JSON.parse(delRow.value));
    } catch (e) { /* malformed list: seed everything rather than nothing */ }
    if (fs.existsSync(seedPath)) {
      const rows = JSON.parse(fs.readFileSync(seedPath, 'utf8'));
      const ins = db.prepare(
        'INSERT OR IGNORE INTO llm_categories ' +
        '(name,label,subjects,settings,clothing,styles,lighting,emphasis,type,mode,solo_compatible,ff_only,multi_required) ' +
        'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)'
      );
      const insertAll = db.transaction(function(rows) {
        for (const r of rows) {
          if (skipNames.has(r.name)) continue;
          ins.run(r.name, r.label, r.subjects||'', r.settings||'', r.clothing||'', r.styles||'', r.lighting||'', r.emphasis, r.type||'scene',
                  r.mode||'all', r.solo_compatible?1:0, r.ff_only?1:0, r.multi_required?1:0);
        }
      });
      insertAll(rows);
    }
    // These six were reclassified from style to lighting after they had already
    // shipped. INSERT OR IGNORE never updates an existing row, so installs that
    // already had them kept showing them in the Style picker. Correct them once,
    // and only where they still carry the old type.
    // These four columns never existed in the schema, so every pre-existing row
    // has NULL/0 regardless of what the seed intends. Apply the seed's values
    // once. Safe because nothing could edit them before the category editor
    // gained these fields; from here on the user's choice is preserved.
    runOnce('migr_category_flags', function () {
      const backfill = db.prepare('UPDATE llm_categories SET mode=?, solo_compatible=?, ff_only=?, multi_required=? WHERE name=?');
      const backfillAll = db.transaction(function(rows) {
        for (const r of rows) {
          if (skipNames.has(r.name)) continue;
          backfill.run(r.mode || 'all', r.solo_compatible ? 1 : 0, r.ff_only ? 1 : 0, r.multi_required ? 1 : 0, r.name);
        }
      });
      const path2 = require('path');
      const fs2 = require('fs');
      const sp = path2.join(__dirname, 'data', 'categories-seed.json');
      if (fs2.existsSync(sp)) backfillAll(JSON.parse(fs2.readFileSync(sp, 'utf8')));
    });
    // Clothing values used to carry a location ("topless in bed"). Once
    // padPool() mixes generic settings into a themed category, that contradicts
    // the setting — "stands on a living room sofa ... Topless in bed". The
    // setting owns location now. INSERT OR IGNORE above cannot correct a row
    // that already exists, so rewrite the shipped values once. Matching the
    // exact old token means a value the user edited themselves is left alone.
    runOnce('migr_clothing_location', function () {
      const LOCATION_CLOTHING_FIX = {
        pool:     [['fully nude in pool', 'fully nude']],
        office:   [['topless in office', 'topless'], ['nude at desk', 'nude']],
        gym:      [['nude in locker room', 'nude']],
        car:      [['nude in backseat', 'nude'], ['partially undressed in car', 'partially undressed'], ['topless in passenger seat', 'topless']],
        college:  [['nude in dorm', 'nude'], ['topless in bed', 'topless']],
        teacher:  [['topless in classroom', 'topless']],
        creampie: [['nude lying on bed', 'nude, lying down']],
      };
      const selCloth = db.prepare('SELECT clothing FROM llm_categories WHERE name=?');
      const updCloth = db.prepare('UPDATE llm_categories SET clothing=? WHERE name=?');
      const fixCloth = db.transaction(function () {
        for (const name of Object.keys(LOCATION_CLOTHING_FIX)) {
          const row = selCloth.get(name);
          if (!row || !row.clothing) continue;
          const pairs = LOCATION_CLOTHING_FIX[name];
          let changed = false;
          const out = [];
          for (const raw of row.clothing.split('|')) {
            const t = raw.trim();
            const hit = pairs.find(p => p[0] === t);
            const v = hit ? (changed = true, hit[1]) : t;
            if (!out.includes(v)) out.push(v);   // stripping can collide
          }
          if (changed) updCloth.run(out.join('|'), name);
        }
      });
      fixCloth();
    });
    runOnce('migr_lighting_retype', function () {
      const retype = db.prepare("UPDATE llm_categories SET type='lighting' WHERE name=? AND type='style'");
      for (const n of ['candlelight','golden_hour','low_key','natural_window','neon_light','studio_flash'])
        retype.run(n);
    });
    db.prepare('INSERT OR REPLACE INTO config (key,value) VALUES (?,?)').run('categories_seed_version', SEED_VERSION);
  }
} catch (e) { console.error('llm_categories init error:', e.message); }

// v1.14.0 renamed the dataset preset namespace from 'dataset' to 'sp_dataset'
// but left the existing rows behind, so any preset saved before that release
// stopped appearing in the dropdown. Move them across. A preset of the same
// name already saved under the new type wins, so nothing is overwritten.
runOnce('migr_dataset_presets', function () {
  const orphans = db.prepare("SELECT id, name FROM presets WHERE type='dataset'").all();
  if (orphans.length) {
    const clash = db.prepare("SELECT 1 FROM presets WHERE type='sp_dataset' AND name=?");
    const move  = db.prepare("UPDATE presets SET type='sp_dataset' WHERE id=?");
    db.transaction(function (rows) {
      for (const r of rows) if (!clash.get(r.name)) move.run(r.id);
    })(orphans);
  }
});

module.exports = db;
