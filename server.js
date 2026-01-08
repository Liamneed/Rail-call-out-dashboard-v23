require('dotenv').config();
const express = require('express');
const mongoose = require('mongoose');


// ---- Fetch helper (Node 18+ or fallback) ----
let fetchFn = global.fetch;
if (!fetchFn) {
  fetchFn = (...args) =>
    import('node-fetch').then(({ default: fetch }) => fetch(...args));
}

const rateLimit = require('express-rate-limit');
const basicAuth = require('express-basic-auth');
const path = require('path');
const multer = require('multer');
const xlsx = require('xlsx');


// ---- Optional: Autocab Active Drivers Sync ----
const AUTOCAB_SYNC_ENABLED = String(process.env.AUTOCAB_SYNC_ENABLED || '').toLowerCase() === 'true';
const AUTOCAB_BASE_URL = (process.env.AUTOCAB_BASE_URL || 'https://autocab-api.azure-api.net').replace(/\/+$/, '');
const AUTOCAB_SUBSCRIPTION_KEY = String(process.env.AUTOCAB_SUBSCRIPTION_KEY || '');
const AUTOCAB_COMPANY_IDS = String(process.env.AUTOCAB_COMPANY_IDS || '1,2')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);
const AUTOCAB_ACTIVE_STATUS_TYPE = String(process.env.AUTOCAB_ACTIVE_STATUS_TYPE || 'Active');
const AUTOCAB_SYNC_CACHE_SECONDS = Number(process.env.AUTOCAB_SYNC_CACHE_SECONDS || 300);
const AUTOCAB_AUTO_UPDATE_LISTED = String(process.env.AUTOCAB_AUTO_UPDATE_LISTED || 'true').toLowerCase() === 'true';

let autocabCache = { ts: 0, drivers: [] };

async function fetchAutocabActiveDrivers(companyId) {
  if (!AUTOCAB_SUBSCRIPTION_KEY) throw new Error('Missing AUTOCAB_SUBSCRIPTION_KEY');
  const url = `${AUTOCAB_BASE_URL}/driver/v1/drivers/active`;
  const resp = await fetchFn(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-cache',
      'Ocp-Apim-Subscription-Key': AUTOCAB_SUBSCRIPTION_KEY
    },
    body: JSON.stringify({ CompanyId: Number(companyId), ActiveStatusType: AUTOCAB_ACTIVE_STATUS_TYPE })
  });
  if (!resp.ok) {
    const txt = await resp.text().catch(()=>'');
    throw new Error(`Autocab active drivers failed (${resp.status}): ${txt}`);
  }
  return await resp.json();
}

function classifyCompanyIdFromCallsign(callsign) {
  const n = Number(String(callsign || '').replace(/\D/g,''));
  if (!Number.isFinite(n)) return null;
  if (n >= 900 && n <= 999) return 2;
  if (n >= 400 && n <= 499) return 1;
  return null;
}

async function getAutocabDriverOptions(force=false) {
  const now = Date.now();
  const fresh = (now - autocabCache.ts) < (AUTOCAB_SYNC_CACHE_SECONDS * 1000);
  if (!force && fresh && Array.isArray(autocabCache.drivers) && autocabCache.drivers.length) return autocabCache.drivers;

  const results = [];
  for (const cid of AUTOCAB_COMPANY_IDS) {
    const data = await fetchAutocabActiveDrivers(cid);
    const arr = Array.isArray(data) ? data : (data?.Drivers || data?.drivers || []);
    for (const d of arr) {
      const callsign = d.CallSign ?? d.Callsign ?? d.callSign ?? d.callsign ?? d.DriverCallsign ?? d.DriverCallSign ?? '';
      const name = d.Name ?? d.DriverName ?? d.driverName ?? d.FullName ?? d.fullName ?? '';
      const telephone = d.Telephone ?? d.Phone ?? d.Mobile ?? d.mobile ?? d.TelephoneNumber ?? d.telephone ?? '';
      const inferredCompanyId = classifyCompanyIdFromCallsign(callsign) || Number(cid);
      results.push({
        callsign: String(callsign || '').trim(),
        name: String(name || '').trim(),
        telephone: normalizeUKPhone(telephone),
        companyId: inferredCompanyId
      });
    }
  }
  // De-dup by callsign
  const seen = new Set();
  const dedup = [];
  for (const r of results) {
    const key = r.callsign;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    dedup.push(r);
  }
  dedup.sort((a,b)=> {
    const an=Number(a.callsign)||0, bn=Number(b.callsign)||0;
    return an-bn;
  });

  autocabCache = { ts: now, drivers: dedup };
  return dedup;
}

async function reconcileListedDrivers(hackneys, mpvs) {
  const opts = await getAutocabDriverOptions(false);
  const map = new Map();
  for (const d of opts) map.set(String(d.callsign || ''), d);

  const touched = new Set();
  const queue = [...(hackneys||[]), ...(mpvs||[])];
  let updated = 0;

  for (const qi of queue) {
    const drv = qi?.driverId;
    if (!drv) continue;
    const callsign = String(drv.callsign || '').trim();
    if (!callsign || touched.has(callsign)) continue;
    touched.add(callsign);

    const live = map.get(callsign);
    if (!live) continue;

    let changed = false;
    if (live.name && drv.name !== live.name) { drv.name = live.name; changed = true; }
    if (live.telephone && drv.telephone !== live.telephone) { drv.telephone = live.telephone; changed = true; }

    if (changed) { await drv.save(); updated++; }
  }
  return updated;
}


const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const upload = multer({ storage: multer.memoryStorage() });

// ---- Security ----
app.use(rateLimit({ windowMs: 60 * 1000, max: 120 }));
app.use(basicAuth({
  users: { [process.env.ADMIN_USER || 'admin']: process.env.ADMIN_PASS || 'password' },
  challenge: true
}));

// ---- Mongo ----
mongoose.connect(process.env.MONGO_URI, { })
  .then(() => console.log('Mongo connected'))
  .catch(err => console.error(err));

// ---- Models ----
const Driver = require('./src/models/Driver');
const QueueItem = require('./src/models/QueueItem');
const ActionLog = require('./src/models/ActionLog');

// ---- App settings (persisted, optional) ----
const AppSettingSchema = new mongoose.Schema({
  key: { type: String, unique: true },
  allowImport: { type: Boolean, default: false },
  allowClear: { type: Boolean, default: false },
  controlsVisible: { type: Boolean, default: true },
  updatedAt: { type: Date, default: Date.now }
});
const AppSetting = mongoose.model('AppSetting', AppSettingSchema);

async function getAppSetting() {
  let s = await AppSetting.findOne({ key: 'app' });
  if (!s) {
    s = await AppSetting.create({
      key: 'app',
      allowImport: String(process.env.ALLOW_IMPORT || '').toLowerCase() === 'true',
      allowClear: String(process.env.ALLOW_CLEAR || '').toLowerCase() === 'true',
      controlsVisible: true,
      updatedAt: new Date()
    });
  }
  return s;
}


// ---- Views ----
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'src/views'));
app.use('/static', express.static(path.join(__dirname, 'src/public')));

// ---- Helpers ----
async function logAction(action, listType, driver, meta = {}) {
  await ActionLog.create({
    ts: new Date(),
    action,
    listType,
    driverId: driver._id,
    callsignSnapshot: driver.callsign,
    nameSnapshot: driver.name,
    performedBy: 'Admin',
    meta
  });
}

async function getNextPosition(listType) {
  const max = await QueueItem.findOne({ listType, inList: true }).sort({ position: -1 });
  return max ? max.position + 1 : 1;
}



function normalizeUKPhone(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';

  // Keep digits and a leading +
  let s = raw.replace(/[^\d+]/g, '');
  if (s.startsWith('+')) s = s.slice(1);

  // Convert UK country code to national format
  if (s.startsWith('44')) s = '0' + s.slice(2);

  // If it's 10 digits, assume missing leading 0
  if (s.length === 10) s = '0' + s;

  // If still doesn't look like a UK 11-digit national number, return best-effort digits
  if (s.length !== 11) return s;

  // Common formatting
  if (s.startsWith('07') || s.startsWith('01') || s.startsWith('02')) {
    // 0xxxx xxxxxx
    return s.slice(0, 5) + ' ' + s.slice(5);
  }
  if (s.startsWith('03')) {
    // 03xx xxx xxxx
    return s.slice(0, 4) + ' ' + s.slice(4, 7) + ' ' + s.slice(7);
  }

  return s;
}

function normalizeCallsign(v) {
  return String(v ?? '').trim();
}
function normalizeName(v) {
  return String(v ?? '').trim();
}

async function importRowsToList(listType, rows) {
  let added = 0;
  let skipped = 0;

  for (const r of rows) {
    const callsign = normalizeCallsign(r.callsign);
    const name = normalizeName(r.name);
    const telephone = normalizeUKPhone(r.telephone);

    if (!callsign || !name) { skipped++; continue; }

    let driver = await Driver.findOne({ callsign });
    if (!driver) driver = await Driver.create({ callsign, name, telephone });
    else {
      let changed = false;
      if (name && driver.name !== name) { driver.name = name; changed = true; }
      if (telephone && driver.telephone !== telephone) { driver.telephone = telephone; changed = true; }
      if (changed) await driver.save();
    }

    const exists = await QueueItem.findOne({ listType, driverId: driver._id, inList: true });
    if (exists) { skipped++; continue; }

    const pos = await getNextPosition(listType);
    await QueueItem.create({ listType, driverId: driver._id, position: pos, inList: true });
    added++;
  }

  return { added, skipped };
}

// ---- Pages ----
app.get('/', (req, res) => res.redirect('/dashboard'));



app.get('/dashboard', async (req, res) => {
  const hackneys = await QueueItem.find({ listType: 'HACKNEY', inList: true })
    .populate('driverId')
    .sort({ position: 1 });
  const mpvs = await QueueItem.find({ listType: 'MPV', inList: true })
    .populate('driverId')
    .sort({ position: 1 });
  const logs = await ActionLog.find().sort({ ts: -1 }).limit(100);

  if (AUTOCAB_SYNC_ENABLED && AUTOCAB_AUTO_UPDATE_LISTED) {
    try {
      const updated = await reconcileListedDrivers(hackneys, mpvs);
      if (updated) {
        await ActionLog.create({ ts: new Date(), action: 'AUTOCAB_UPDATE_LISTED', listType: 'SYSTEM', callsignSnapshot: '', nameSnapshot: '', performedBy: 'System', meta: { updated } });
      }
    } catch (e) { /* ignore */ }
  }

  const controlsMasterEnabled = String(process.env.CONTROLS_ENABLED || '').toLowerCase() === 'true';

  if (controlsMasterEnabled) {
    const s = await getAppSetting();
    return res.render('dashboard', {
          hackneys, mpvs, logs,
          allowImport: !!s.allowImport,
          allowClear: !!s.allowClear,
          controlsMasterEnabled,
          controlsVisible: (s.controlsVisible !== false),
          autocabSyncEnabled: AUTOCAB_SYNC_ENABLED
        });
  }

  const allowImport = String(process.env.ALLOW_IMPORT || '').toLowerCase() === 'true';
  const allowClear = String(process.env.ALLOW_CLEAR || '').toLowerCase() === 'true';

  return res.render('dashboard', { hackneys, mpvs, logs, allowImport, allowClear, controlsMasterEnabled, controlsVisible: false, autocabSyncEnabled: AUTOCAB_SYNC_ENABLED });
});




app.get('/:list(hackneys|mpvs)', async (req, res) => {
  const listParam = String(req.params.list || '').toLowerCase();
  const listType = (listParam === 'hackneys') ? 'HACKNEY' : ((listParam === 'mpvs') ? 'MPV' : null);
  if (!listType) return res.status(400).send('Invalid list. Use hackneys or mpvs.');
  const items = await QueueItem.find({ listType, inList: true })
    .populate('driverId')
    .sort({ position: 1 });
  res.render('list', { listType, items });
});

app.get('/logs', async (req, res) => {
  const logs = await ActionLog.find().sort({ ts: -1 }).limit(300);
  res.render('logs', { logs });
});

// ---- Actions ----

app.post('/add/:list', async (req, res) => {
  const listParam = String(req.params.list || '').toLowerCase();
  const listType = (listParam === 'hackneys') ? 'HACKNEY' : ((listParam === 'mpvs') ? 'MPV' : null);
  if (!listType) return res.status(400).send('Invalid list. Use hackneys or mpvs.');

  const callsign = String(req.body.callsign || '').trim();
  const name = String(req.body.name || '').trim();
  const telephone = normalizeUKPhone(req.body.telephone);

  if (!callsign || !name) return res.status(400).send('Missing callsign or name.');

  let driver = await Driver.findOne({ callsign });
  if (!driver) {
    driver = await Driver.create({ callsign, name, telephone });
  } else {
    let changed = false;
    if (name && driver.name !== name) { driver.name = name; changed = true; }
    if (telephone && driver.telephone !== telephone) { driver.telephone = telephone; changed = true; }
    if (changed) await driver.save();
  }

  const pos = await getNextPosition(listType);
  await QueueItem.create({ listType, driverId: driver._id, position: pos, inList: true });
  await logAction('ADD', listType, driver);

  res.redirect(req.body.next || '/dashboard');
});

app.post('/remove/:id', async (req, res) => {
  const qi = await QueueItem.findById(req.params.id).populate('driverId');
  qi.inList = false;
  await qi.save();
  await logAction('REMOVE', qi.listType, qi.driverId);
  res.redirect(req.body.next || '/dashboard');
});

app.post('/allocate/:id', async (req, res) => {
  const qi = await QueueItem.findById(req.params.id).populate('driverId');
  const next = await getNextPosition(qi.listType);
  const from = qi.position;
  qi.position = next;
  await qi.save();
  await logAction('ALLOCATE', qi.listType, qi.driverId, { from, to: next });
  res.redirect(req.body.next || '/dashboard');
});


// ---- Admin: Clear database (Drivers, Queues, Logs) ----
// Safety:
//  - Requires env ALLOW_CLEAR=true
//  - Requires form field confirm=CLEAR
app.post('/admin/clear', async (req, res) => {
  const controlsEnabled = String(process.env.CONTROLS_ENABLED || '').toLowerCase() === 'true';
  let allow = String(process.env.ALLOW_CLEAR || '').toLowerCase() === 'true';
  if (controlsEnabled) {
    const s = await getAppSetting();
    allow = !!s.allowClear;
  }
  if (!allow) return res.status(403).send('Clearing disabled.');

  const confirm = String(req.body.confirm || '').trim().toUpperCase();
  if (confirm !== 'CLEAR') return res.status(400).send('Confirmation failed. Type CLEAR to confirm.');

  await ActionLog.deleteMany({});
  await QueueItem.deleteMany({});
  await Driver.deleteMany({});

  res.redirect('/dashboard');
});



// ---- Admin: Import XLSX into Hackneys or MPVs ----
// Safety:
//  - Requires env ALLOW_IMPORT=true
app.post('/admin/import/:list', upload.single('file'), async (req, res) => {
  const controlsEnabled = String(process.env.CONTROLS_ENABLED || '').toLowerCase() === 'true';
  let allow = String(process.env.ALLOW_IMPORT || '').toLowerCase() === 'true';
  if (controlsEnabled) {
    const s = await getAppSetting();
    allow = !!s.allowImport;
  }
  if (!allow) return res.status(403).send('Import disabled.');

  const listParam = String(req.params.list || '').toLowerCase();
  const listType = (listParam === 'hackneys') ? 'HACKNEY' : ((listParam === 'mpvs') ? 'MPV' : null);
  if (!listType) return res.status(400).send('Invalid list. Use hackneys or mpvs.');
  if (!req.file) return res.status(400).send('No file uploaded.');

  const wb = xlsx.read(req.file.buffer, { type: 'buffer' });
  const sheetName = wb.SheetNames[0];
  const ws = wb.Sheets[sheetName];

  const raw = xlsx.utils.sheet_to_json(ws, { defval: '' });

  function pickField(obj, candidates) {
    const keys = Object.keys(obj || {});
    for (const c of candidates) {
      const hitExact = keys.find(k => k === c);
      if (hitExact) return obj[hitExact];
    }
    for (const c of candidates) {
      const lc = String(c).toLowerCase();
      const hit = keys.find(k => String(k).toLowerCase() === lc);
      if (hit) return obj[hit];
    }
    // contains match
    for (const c of candidates) {
      const lc = String(c).toLowerCase();
      const hit = keys.find(k => String(k).toLowerCase().includes(lc));
      if (hit) return obj[hit];
    }
    return '';
  }


  const rows = raw.map(r => {
    const callsign = pickField(r, [
      'Callsign','CallSign','Driver Callsign','Vehicle Callsign','Car','Car No','CarNo'
    ]);
    const name = pickField(r, [
      'Name','Driver','Driver Name','Full Name','FullName'
    ]);
              const telephone = pickField(r, [
            'Telephone','telephone','Phone','phone','Mobile','mobile','Contact','contact','Tel','tel'
          ]);
          return { callsign, name, telephone };
  });


  const result = await importRowsToList(listType, rows);

  await ActionLog.create({
    ts: new Date(),
    action: 'IMPORT',
    listType,
    callsignSnapshot: '',
    nameSnapshot: '',
    performedBy: 'Admin',
    meta: { added: result.added, skipped: result.skipped, file: req.file.originalname, sheet: sheetName, listParam }
  });

  res.redirect('/dashboard');
});




// ---- Admin: Controls panel visibility (DB) ----
// Requires CONTROLS_ENABLED=true
app.post('/admin/controls/visibility', async (req, res) => {
  const controlsMasterEnabled = String(process.env.CONTROLS_ENABLED || '').toLowerCase() === 'true';
  if (!controlsMasterEnabled) return res.status(403).send('Controls disabled. Set CONTROLS_ENABLED=true to enable.');

  const visible = String(req.body.visible || '').toLowerCase() === 'true';

  const s = await getAppSetting();
  s.controlsVisible = visible;
  s.updatedAt = new Date();
  await s.save();

  await ActionLog.create({
    ts: new Date(),
    action: 'CONTROLS_VISIBILITY',
    listType: 'SYSTEM',
    callsignSnapshot: '',
    nameSnapshot: '',
    performedBy: 'Admin',
    meta: { controlsVisible: visible }
  });

  res.redirect('/dashboard');
});

// ---- Admin: Update settings (persisted) ----
// Requires CONTROLS_ENABLED=true
app.post('/admin/settings', async (req, res) => {
  const controlsEnabled = String(process.env.CONTROLS_ENABLED || '').toLowerCase() === 'true';
  if (!controlsEnabled) return res.status(403).send('Controls disabled. Set CONTROLS_ENABLED=true to enable.');

  const allowImport = String(req.body.allowImport || '').toLowerCase() === 'true';
  const allowClear = String(req.body.allowClear || '').toLowerCase() === 'true';
  const s = await getAppSetting();
  s.allowImport = allowImport;
  s.allowClear = allowClear;  s.updatedAt = new Date();
  await s.save();

  await ActionLog.create({
    ts: new Date(),
    action: 'SETTINGS',
    listType: 'SYSTEM',
    callsignSnapshot: '',
    nameSnapshot: '',
    performedBy: 'Admin',
    meta: { allowImport, allowClear }
  });

  return res.redirect('/dashboard');
});


// ---- Admin: Download XLSX templates ----
// Note: these are safe to expose; they contain no data.
app.get('/admin/template/:list', async (req, res) => {
  const list = String(req.params.list || '').toLowerCase();
  if (list !== 'hackneys' && list !== 'mpvs') return res.status(404).send('Not found');

  const wb = xlsx.utils.book_new();
  const ws = xlsx.utils.json_to_sheet([
    { Callsign: '401', Name: 'John Smith', Telephone: '07xxxxxxxxx' },
    { Callsign: '402', Name: 'Jane Doe', Telephone: '07xxxxxxxxx' }
  ]);
  xlsx.utils.book_append_sheet(wb, ws, 'Template');

  const buf = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });
  const filename = list === 'hackneys' ? 'hackneys-import-template.xlsx' : 'mpvs-import-template.xlsx';

  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  return res.send(buf);
});


const PORT = process.env.PORT || 3000;

// ---- API: Autocab driver options for dashboard ----
app.get('/api/autocab/drivers', async (req, res) => {
  if (!AUTOCAB_SYNC_ENABLED) return res.json({ enabled: false, drivers: [] });
  try {
    const force = String(req.query.force || '').toLowerCase() === 'true';
    const drivers = await getAutocabDriverOptions(force);
    return res.json({ enabled: true, drivers });
  } catch (e) {
    return res.status(500).json({ enabled: true, error: String(e.message || e), drivers: [] });
  }
});

// ---- Admin: Sync Autocab drivers into local DB (optional) ----
app.post('/admin/autocab/sync', async (req, res) => {
  if (!AUTOCAB_SYNC_ENABLED) return res.status(403).send('Autocab sync disabled.');
  try {
    const drivers = await getAutocabDriverOptions(true);
    let upserted = 0;
    for (const d of drivers) {
      if (!d.callsign || !d.name) continue;
      const existing = await Driver.findOne({ callsign: d.callsign });
      if (!existing) {
        await Driver.create({ callsign: d.callsign, name: d.name, telephone: d.telephone });
        upserted++;
      } else {
        let changed = false;
        if (d.name && existing.name !== d.name) { existing.name = d.name; changed = true; }
        if (d.telephone && existing.telephone !== d.telephone) { existing.telephone = d.telephone; changed = true; }
        if (changed) { await existing.save(); upserted++; }
      }
    }
    await ActionLog.create({
      ts: new Date(),
      action: 'AUTOCAB_SYNC',
      listType: 'SYSTEM',
      callsignSnapshot: '',
      nameSnapshot: '',
      performedBy: 'Admin',
      meta: { upserted }
    });
    return res.redirect('/dashboard');
  } catch (e) {
    return res.status(500).send(String(e.message || e));
  }
});


app.post('/admin/autocab/update-listed', async (req, res) => {
  if (!AUTOCAB_SYNC_ENABLED) return res.status(403).send('Autocab sync disabled.');
  try {
    const hackneys = await QueueItem.find({ listType: 'HACKNEY', inList: true }).populate('driverId').sort({ position: 1 });
    const mpvs = await QueueItem.find({ listType: 'MPV', inList: true }).populate('driverId').sort({ position: 1 });
    const updated = await reconcileListedDrivers(hackneys, mpvs);
    await ActionLog.create({
      ts: new Date(),
      action: 'AUTOCAB_UPDATE_LISTED',
      listType: 'SYSTEM',
      callsignSnapshot: '',
      nameSnapshot: '',
      performedBy: 'Admin',
      meta: { updated }
    });
    return res.redirect('/dashboard');
  } catch (e) {
    return res.status(500).send(String(e.message || e));
  }
});

app.listen(PORT, () => console.log('Running on', PORT));
