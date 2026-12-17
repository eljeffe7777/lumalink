// LumaLink server. Run: node server.js   (Node.js 18 or newer, no installs needed)
// - serves the web app (index.html) to any device on your network
// - keeps your Govee API key and schedules on this PC and runs schedules in the background
// - sends commands over the local network (LAN) when a light supports it, otherwise via the Govee cloud
try {
  require('dns').setDefaultResultOrder('ipv4first');
} catch {} // avoids slow IPv6 fallbacks to Govee on some Windows networks
const { spawn } = require('child_process');
const http = require('http'),
  fs = require('fs'),
  path = require('path'),
  dgram = require('dgram'),
  os = require('os'),
  crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const FILE = path.join(__dirname, 'data.json'),
  SONGS = path.join(__dirname, 'songs');
const GOVEE = 'https://openapi.api.govee.com',
  T = 'devices.capabilities.';

/* ---------- Small helpers ---------- */
const LOGF = path.join(__dirname, 'lumalink.log'),
  LOG_MAX = +process.env.LOG_MAX || 1048576;
let logSize = 0;
try {
  logSize = fs.statSync(LOGF).size;
} catch {}
// The window shows a short time; the file (lumalink.log, kept to about 1 MB plus one older copy) has the date too
const logRing = []; // the last lines, for the Status page
const log = (...a) => {
  try {
    logRing.push(new Date().toLocaleTimeString() + ' ' + require('util').format(...a));
    if (logRing.length > 120) logRing.shift();
  } catch {}
  console.log(new Date().toLocaleTimeString(), ...a);
  try {
    const line = new Date().toLocaleString() + ' ' + require('util').format(...a) + '\n';
    if (logSize > LOG_MAX) {
      fs.renameSync(LOGF, path.join(__dirname, 'lumalink.old.log'));
      logSize = 0;
    }
    fs.appendFileSync(LOGF, line);
    logSize += line.length;
  } catch {} // never let logging stop the server
};
const wait = ms => new Promise(r => setTimeout(r, ms));
const hexToInt = hex => parseInt(String(hex).slice(1), 16);
const mins = t => {
  const p = String(t || '0:0').split(':');
  return +p[0] * 60 + +p[1];
};
const nowMins = (n = new Date()) => n.getHours() * 60 + n.getMinutes();
// Today's date as YYYY-MM-DD. Formatting a date is slow and this is asked for on every command, so the
// answer is kept until midnight.
let dayKey = '',
  dayEnds = 0;
function today() {
  if (Date.now() >= dayEnds) {
    const n = new Date();
    dayKey = n.toLocaleDateString('en-CA');
    dayEnds = new Date(n.getFullYear(), n.getMonth(), n.getDate() + 1).getTime();
  }
  return dayKey;
}

/* ---------- Saved settings ---------- */
const freshStats = () => ({ day: today(), total: 0, lan: 0, dev: {} });
let cfg = { key: '', lan: false, razer: {}, schedules: [], groups: [], shows: [], seqs: {}, sceneCache: { scenes: {}, diy: {}, at: 0 }, stats: freshStats() };
const BACKUPS = path.join(__dirname, 'backups');
const readJson = f => JSON.parse(fs.readFileSync(f, 'utf8'));
/* Load the saved settings. If the file is damaged (for example the PC lost power while it was being written),
   keep the damaged copy aside and start from the newest backup instead of silently starting empty. */
function loadSettings() {
  if (!fs.existsSync(FILE)) return;
  try {
    return void Object.assign(cfg, readJson(FILE));
  } catch (e) {
    const aside = path.join(__dirname, 'data.damaged-' + Date.now() + '.json');
    try {
      fs.renameSync(FILE, aside);
    } catch {}
    log(`WARNING: data.json could not be read (${e.message}). The damaged file was kept as ${path.basename(aside)}.`);
  }
  const tries = [path.join(__dirname, 'data.json.bak')];
  try {
    tries.push(...fs.readdirSync(BACKUPS).filter(f => /^data-.*\.json$/.test(f)).sort().reverse().map(f => path.join(BACKUPS, f)));
  } catch {}
  for (const f of tries) {
    try {
      Object.assign(cfg, readJson(f));
      log(`Restored your settings from the backup ${path.relative(__dirname, f)}. Changes made since then are lost.`);
      return;
    } catch {}
  }
  log('WARNING: no usable backup was found, so LumaLink is starting with empty settings.');
}
loadSettings();
/* Writing is done to a temporary file that then replaces data.json, so a crash or power cut can never leave
   half a file. data.json.bak is the version from just before the latest write, and backups/ keeps one copy per day
   for the last 7 days. */
let saveT,
  writing = false,
  dirty = false,
  savedAt = 0;
const snapshot = () => JSON.stringify(cfg, null, 1);
function writeNow(sync) {
  const tmp = FILE + '.tmp',
    text = snapshot();
  dirty = false;
  if (sync) {
    fs.writeFileSync(tmp, text);
    try {
      fs.copyFileSync(FILE, FILE + '.bak');
    } catch {}
    fs.renameSync(tmp, FILE);
    savedAt = Date.now();
    return;
  }
  writing = true;
  fs.writeFile(tmp, text, err => {
    const done = e => {
      writing = false;
      if (e) {
        log('WARNING: could not save data.json:', e.message);
        dirty = true;
        saveT = setTimeout(() => writeNow(), 5000);
      } else {
        savedAt = Date.now();
        if (dirty) save();
      }
    };
    if (err) return done(err);
    fs.copyFile(FILE, FILE + '.bak', () => fs.rename(tmp, FILE, done));
  });
}
const save = () => {
  clearTimeout(saveT);
  dirty = true;
  saveT = setTimeout(() => (writing ? save() : writeNow()), 500);
};
function dailyBackup() {
  try {
    fs.mkdirSync(BACKUPS, { recursive: true });
    const f = path.join(BACKUPS, `data-${today()}.json`);
    if (!fs.existsSync(f) && fs.existsSync(FILE)) {
      fs.copyFileSync(FILE, f);
      log('Daily backup saved:', path.relative(__dirname, f));
    }
    fs.readdirSync(BACKUPS)
      .filter(n => /^data-.*\.json$/.test(n))
      .sort()
      .slice(0, -7)
      .forEach(n => fs.unlinkSync(path.join(BACKUPS, n)));
  } catch (e) {
    log('Could not make the daily backup:', e.message);
  }
}
const findSchedule = id => cfg.schedules.find(s => String(s.id) === String(id));
const findShow = id => (cfg.shows || []).find(x => x.id === id);

/* ---------- The lights we know about ---------- */
let devices = [], // from the Govee account
  devById = new Map(),
  lanDevs = [], // found on the local network
  lanById = new Map();
const setDevices = list => {
  devices = list;
  devById = new Map(list.map(d => [d.device, d]));
};
const capsOf = d => (d && d.capabilities) || [];
const hasCap = (d, instance) => capsOf(d).some(x => x.instance === instance);
const lightsOf = ids => (ids || []).map(id => devById.get(id)).filter(Boolean);
const dimmable = lights => lights.filter(d => hasCap(d, 'brightness'));
const listCaps = (d, none) =>
  capsOf(d)
    .map(x => x.instance)
    .join(', ') || none;

/* ---------- API call counter ---------- */
function roll() {
  if (cfg.stats.day !== today()) cfg.stats = freshStats();
  return cfg.stats;
}
function count(id, lan) {
  const st = roll();
  if (lan) st.lan++;
  else st.total++;
  if (id && !lan) {
    const d = st.dev[id] || (st.dev[id] = { n: 0, ts: [] }),
      now = Date.now();
    d.n++;
    d.ts = d.ts.filter(t => now - t < 60000);
    d.ts.push(now);
  }
  save();
}

/* ---------- Govee cloud ---------- */
const goveeHeaders = () => ({ 'Content-Type': 'application/json', 'Govee-API-Key': cfg.key });
async function govee(p, method = 'GET', body, timeout = 12000) {
  if (!cfg.key) throw new Error('No API key set');
  count(body && body.payload && body.payload.device);
  let r;
  try {
    r = await fetch(GOVEE + p, {
      method,
      headers: goveeHeaders(),
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeout)
    });
  } catch (e) {
    const err = new Error(
      e.name === 'TimeoutError'
        ? `Govee did not answer within ${timeout / 1000} seconds`
        : 'Could not reach Govee: ' + ((e.cause && e.cause.code) || e.message)
    );
    err.retry = true;
    throw err;
  }
  const t = await r.text();
  let j;
  try {
    j = JSON.parse(t);
  } catch {
    j = { message: t };
  }
  if (!r.ok || (j.code && j.code !== 200)) {
    const err = new Error(
      r.status === 429
        ? 'Govee rate limit reached for this light (about 10 commands per minute). Wait a minute and try again.'
        : j.message || j.msg || 'Govee error ' + r.status
    );
    err.retry = r.status >= 500;
    throw err; // 429 is never retried: it would only make the limit worse
  }
  return j;
}

/* Cloud commands: one queue PER LIGHT (so a slow light never holds up the others), a newer change to the
   same setting replaces an older one still waiting (so clicking around scenes doesn't build a backlog),
   and at most 5 requests to Govee at once. */
let active = 0;
const waiters = [];
async function slot(fn) {
  if (active >= 5) await new Promise(r => waiters.push(r));
  active++;
  try {
    return await fn();
  } finally {
    active--;
    const w = waiters.shift();
    if (w) w();
  }
}
async function sendControl(d, type, instance, value) {
  const body = {
    requestId: crypto.randomUUID(),
    payload: { sku: d.sku, device: d.device, capability: { type, instance, value } }
  };
  const t0 = Date.now();
  for (let attempt = 0; ; attempt++) {
    try {
      await slot(() => govee('/router/api/v1/device/control', 'POST', body));
      return Date.now() - t0;
    } catch (e) {
      if (!e.retry || attempt >= 2) throw e;
      await wait(500 * 2 ** attempt); // network trouble or a Govee 5xx: try again
    }
  }
}
const devQ = {};
function cloudControl(d, type, instance, value) {
  return new Promise((resolve, reject) => {
    const q = devQ[d.device] || (devQ[d.device] = { busy: false, pending: new Map() });
    const old = q.pending.get(instance);
    if (old) old.resolve('superseded');
    q.pending.set(instance, { d, type, instance, value, resolve, reject });
    if (!q.busy) drain(q);
  });
}
async function drain(q) {
  q.busy = true;
  while (q.pending.size) {
    const [key, job] = q.pending.entries().next().value;
    q.pending.delete(key);
    try {
      job.resolve(await sendControl(job.d, job.type, job.instance, job.value));
    } catch (e) {
      job.reject(e);
    }
    await wait(150);
  }
  q.busy = false;
}
// Govee's own groups (SameModeGroup etc.) are hidden; LumaLink uses your own groups instead
/* sync boxes (H1167) and the DreamView scene entries are not lights LumaLink controls: they are left out everywhere */
const ignoredDev = d => /^(H1167|DreamView)/i.test((d && d.sku) || '');
const normDevs = l => l.filter(d => !/Group$/.test(d.sku || '') && !ignoredDev(d));
/* Scenes and DIY scenes for every light, fetched from Govee once when the server starts and kept in the saved settings,
   so every page that opens already has them */
let scenesAuto = false,
  scenesLoading = false,
  scenesProg = { done: 0, total: 0, name: '' };
async function loadAllScenes() {
  if (scenesLoading) return;
  scenesLoading = true;
  const list = devices.filter(d => hasCap(d, 'lightScene') || hasCap(d, 'diyScene'));
  cfg.sceneCache = cfg.sceneCache || { scenes: {}, diy: {}, at: 0 };
  log(`Loading scenes for ${list.length} light(s) from Govee...`);
  scenesProg = { done: 0, total: list.length, name: '' };
  let fail = 0,
    total = 0;
  const get = async (d, path, want) => {
    const j = await slot(() => govee(path, 'POST', { requestId: crypto.randomUUID(), payload: { sku: d.sku, device: d.device } })),
      caps = (j.payload && j.payload.capabilities) || [],
      c = caps.find(x => x.instance === want) || caps[0] || {};
    return (c.parameters || {}).options || [];
  };
  for (const d of list) {
    scenesProg.name = d.deviceName || d.sku;
    try {
      if (hasCap(d, 'lightScene')) cfg.sceneCache.scenes[d.device] = await get(d, '/router/api/v1/device/scenes', 'lightScene');
      if (hasCap(d, 'diyScene')) cfg.sceneCache.diy[d.device] = await get(d, '/router/api/v1/device/diy-scenes', 'diyScene');
      total += (cfg.sceneCache.scenes[d.device] || []).length;
    } catch (e) {
      fail++;
      log(`  Could not load scenes for ${d.deviceName || d.sku}: ${e.message}`);
      await wait(1500);
    }
    scenesProg.done++;
    await wait(300);
  }
  cfg.sceneCache.at = Date.now();
  save();
  log(`Scenes loaded: ${total} scene(s) for ${list.length - fail} of ${list.length} light(s)${fail ? `, ${fail} failed` : ''}`);
  scenesLoading = false;
}
/* Remove every trace of the ignored devices (sync boxes, DreamView) from the saved settings, so nothing ever contacts them */
function purgeIgnored(ids) {
  const bad = new Set(ids);
  if (!bad.size) return;
  let n = 0;
  const strip = o => {
    if (Array.isArray(o)) {
      for (let i = o.length - 1; i >= 0; i--) {
        const e = o[i];
        if (bad.has(e) || (e && typeof e === 'object' && bad.has(e.dev))) {
          o.splice(i, 1);
          n++;
        } else strip(e);
      }
    } else if (o && typeof o === 'object')
      for (const k of Object.keys(o)) {
        if (bad.has(k)) {
          delete o[k];
          n++;
        } else strip(o[k]);
      }
  };
  ['groups', 'shows', 'seqs', 'sceneCache', 'schedules'].forEach(k => cfg[k] && strip(cfg[k]));
  (cfg.schedules || []).forEach(sc => {
    if (bad.has(sc.dev)) {
      sc.on = false;
      n++;
      log(`Schedule "${sc.name}" used an ignored device (sync box or DreamView), so it was switched off`);
    }
  });
  bad.forEach(id => {
    if (lightState.delete(id)) n++;
    lastCmd.delete(id);
  });
  saveStates();
  if (n) {
    save();
    log(`Removed ${n} saved entr${n === 1 ? 'y' : 'ies'} for ${bad.size} ignored device(s) (sync boxes and DreamView) from the saved settings`);
  }
}
let refreshing = false,
  lastWait = 0;
async function refreshDevices() {
  if (refreshing) return;
  refreshing = true;
  try {
    const raw = (await govee('/router/api/v1/user/devices')).data || [];
    purgeIgnored(raw.filter(ignoredDev).map(d => d.device));
    setDevices(normDevs(raw));
    log(`Loaded ${devices.length} device(s) from your Govee account`);
    updateLinks().catch(() => {});
    devices.forEach(d => log(`  ${d.deviceName || d.sku} (${d.sku}): ${listCaps(d, 'no controls listed')}`));
    if (!scenesAuto && devices.length) {
      scenesAuto = true;
      loadAllScenes(); // once each time the server starts, so the scene choices are ready without pressing a button
    }
  } catch (e) {
    log('Could not load your lights from Govee:', e.message, '- trying again in 30 seconds');
    setTimeout(refreshDevices, 30000);
  }
  refreshing = false;
}

/* ---------- Local network (LAN) ---------- */
const out = dgram.createSocket('udp4');
out.on('error', () => {});
const ifaces = () =>
  Object.values(os.networkInterfaces())
    .flat()
    .filter(i => i.family === 'IPv4' && !i.internal)
    .map(i => i.address);
/* Every address on each connected network, so a scan can also ask each one directly. Multicast alone is often dropped by
   routers, mesh Wi-Fi and switches, which is the usual reason a light that is on the network is not found. */
function sweepTargets() {
  const toInt = a => a.split('.').reduce((n, b) => n * 256 + +b, 0),
    toIp = n => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.'),
    out = [];
  for (const i of Object.values(os.networkInterfaces()).flat()) {
    if (i.family !== 'IPv4' || i.internal || /^169\.254\./.test(i.address)) continue;
    let mask = toInt(i.netmask),
      me = toInt(i.address),
      size = 2 ** 32 - mask;
    if (size < 4) continue; // a single-address adapter: nothing to sweep
    if (size > 1024) mask = 0xffffff00; // a very large network: sweep only the /24 this PC is on
    const net = (me & mask) >>> 0,
      count = 2 ** 32 - mask;
    const ips = [];
    for (let n = net + 1; n < net + count - 1; n++) if (n !== me) ips.push(toIp(n));
    out.push({ ips, bc: toIp(net + count - 1) });
  }
  return out;
}
const lanSeen = new Map(); // light id -> { d, at }: the last time each light answered a scan
const LAN_GRACE = 10 * 60 * 1000; // a light that misses one scan is kept for this long, because replies over Wi-Fi are sometimes lost
// Lights answer scans at random, and some are slow to reply over weak Wi-Fi, and UDP can drop replies.
// So a scan listens for 15 seconds and asks again every few seconds, on every network adapter, and it also asks
// each light it already knows directly (only to help slow ones answer: a light that does not answer is not kept).
// Every scan starts fresh: the list of lights on the local network is exactly the lights that answered this
// time, so a light that dropped off the Wi-Fi disappears from the list and is controlled over the internet.
const SCAN_GROUP = '239.255.255.250',
  SCAN_MSG = Buffer.from(JSON.stringify({ msg: { cmd: 'scan', data: { account_topic: 'reserved' } } })),
  SCAN_MS = 15000,
  SCAN_PROBES = [0, 1000, 2500, 4000, 6000, 8000, 10000, 12000],
  SWEEP_AT = [500, 4500, 9000]; // when to also ask every address on the network directly
let scannedAt = 0,
  scanInfo = { start: 0, ms: SCAN_MS, found: 0 }, // for the progress bar shown while the server starts
  scanning = null; // a scan already running is shared, because two scans cannot both listen on port 4002
function scan(ms = SCAN_MS) {
  if (scanning) return scanning;
  scanInfo = { start: Date.now(), ms, found: 0 };
  scanning = scanOnce(ms).finally(() => (scanning = null));
  return scanning;
}
function scanOnce(ms) {
  return new Promise(resolve => {
    const found = [],
      s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    let done = false,
      failed = false;
    const finish = () => {
      if (done) return;
      done = true;
      try {
        s.close();
      } catch {}
      if (failed) {
        // the search itself could not run (for example the port was busy): keep what we had rather than claiming every light is gone
        log('LAN scan could not run, so the previous list of lights was kept');
        return resolve(lanDevs);
      }
      const before = new Set(lanDevs.map(x => x.device)),
        now = new Set(found.map(x => x.device)),
        t = Date.now();
      found.forEach(d => lanSeen.set(d.device, { d, at: t }));
      // lights that answered a recent scan but not this one are kept for a few minutes (a lost reply is not a lost light)
      const kept = [...lanSeen.values()].filter(v => !now.has(v.d.device) && t - v.at < LAN_GRACE && !ignoredDev(v.d)).map(v => v.d);
      lanDevs = [...found, ...kept];
      lanById = new Map(lanDevs.map(x => [x.device, x]));
      scannedAt = t;
      updateLinks().catch(() => {});
      const added = lanDevs.filter(x => !before.has(x.device)).length,
        lost = [...before].filter(id => !lanById.has(id)),
        nm = id => (devById.get(id) || {}).deviceName || id;
      log(
        `LAN scan: ${found.length} light(s) answered, ${added} new` +
          (kept.length ? `, ${kept.length} kept from a recent scan (${kept.map(x => nm(x.device)).join(', ')})` : '') +
          (lost.length ? `, ${lost.length} no longer answering (${lost.map(nm).join(', ')})` : '')
      );
      const miss = devices.filter(d => !lanById.has(d.device));
      if (miss.length)
        log(`Not on the local network, so controlled over the internet: ${miss.map(d => d.deviceName || d.sku).join(', ')}. For these, check that the model supports LAN control and that "LAN Control" is switched on for the light in the Govee Home app.`);
      resolve(lanDevs);
    };
    s.on('message', m => {
      try {
        const d = JSON.parse(m).msg.data;
        if (d.ip && !ignoredDev(d) && !found.find(x => x.device === d.device)) {
          found.push(d);
          scanInfo.found = found.length;
        }
      } catch {}
    });
    s.on('error', () => {
      failed = true;
      finish();
    });
    s.bind(4002, async () => {
      const nets = ifaces();
      for (const a of nets) {
        try {
          s.addMembership(SCAN_GROUP, a); // listen on every network adapter (Windows often has several)
        } catch {}
      }
      const probe = async () => {
        for (const a of nets) {
          try {
            s.setMulticastInterface(a);
            await new Promise(r => s.send(SCAN_MSG, 4001, SCAN_GROUP, r));
          } catch {}
        }
        for (const l of lanDevs) {
          try {
            await new Promise(r => s.send(SCAN_MSG, 4001, l.ip, r)); // ask known lights directly too
          } catch {}
        }
      };
      SCAN_PROBES.forEach(t => setTimeout(probe, t));
      const sweep = async () => {
        try {
          s.setBroadcast(true);
        } catch {}
        for (const n of sweepTargets()) {
          if (done) return;
          let c = 0;
          for (const ip of n.ips) {
            if (done) return;
            try {
              s.send(SCAN_MSG, 4001, ip, () => {});
            } catch {}
            if (++c % 40 === 0) await new Promise(r => setTimeout(r, 15));
          }
          try {
            s.send(SCAN_MSG, 4001, n.bc, () => {});
          } catch {}
        }
      };
      SWEEP_AT.forEach(t => setTimeout(sweep, t));
      setTimeout(finish, ms);
    });
  });
}
function toLan(inst, v) {
  if (inst === 'powerSwitch') return { cmd: 'turn', data: { value: v } };
  if (inst === 'brightness') return { cmd: 'brightness', data: { value: +v } };
  if (inst === 'colorRgb')
    return {
      cmd: 'colorwc',
      data: { color: { r: (v >> 16) & 255, g: (v >> 8) & 255, b: v & 255 }, colorTemInKelvin: 0 }
    };
  if (inst === 'colorTemperatureK')
    return { cmd: 'colorwc', data: { color: { r: 0, g: 0, b: 0 }, colorTemInKelvin: +v } };
  return null; // scenes, segments, music mode etc. need the cloud
}
/* ---------- What each light is doing, as far as LumaLink knows ----------
   Every command LumaLink sends (from the page, a schedule or a show) updates this, so the Control page can show
   a live view. "Check lights" asks Govee for the real on/off, brightness and color of each light. */
const lightState = new Map(); // light id -> { on, bri, rgb, kelvin, scene, music, online, at, src }
const STATEF = path.join(__dirname, 'states.json');
try {
  const o = JSON.parse(fs.readFileSync(STATEF, 'utf8'));
  Object.entries(o).forEach(([k, v]) => lightState.set(k, v)); // what we knew before the last restart
} catch {}
let stateSaveT = null;
function saveStates() {
  clearTimeout(stateSaveT);
  stateSaveT = setTimeout(() => {
    try {
      const tmp = STATEF + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(lightState)));
      fs.renameSync(tmp, STATEF);
    } catch {}
  }, 5000);
}
const sameScene = (a, b) => {
  if (a === undefined || b === undefined || a === null || b === null) return false;
  if (JSON.stringify(a) === JSON.stringify(b)) return true;
  const ai = typeof a === 'object' ? a.id : a,
    bi = typeof b === 'object' ? b.id : b;
  return ai !== undefined && ai === bi && (typeof a !== 'object' || typeof b !== 'object' || a.paramId === undefined || b.paramId === undefined || a.paramId === b.paramId);
};
function sceneNameOf(id, kind, value) {
  const sc = cfg.sceneCache || {},
    list = ((kind === 'diy' ? sc.diy : sc.scenes) || {})[id] || [],
    hit = list.find(o => sameScene(o.value, value));
  return hit ? hit.name : '';
}
function trackState(id, instance, value, via) {
  const s = lightState.get(id) || {},
    asColor = rgb => {
      s.rgb = rgb >>> 0;
      s.kelvin = 0;
      s.scene = null;
      s.music = false;
    };
  switch (instance) {
    case 'powerSwitch':
      s.on = value === true || +value === 1;
      break;
    case 'brightness':
      s.bri = +value;
      break;
    case 'colorRgb':
      asColor(+value);
      break;
    case 'segmentedColorRgb':
      if (value && value.rgb !== undefined) asColor(+value.rgb);
      break;
    case 'colorTemperatureK':
      s.kelvin = +value;
      s.rgb = 0;
      s.scene = null;
      s.music = false;
      break;
    case 'lightScene':
    case 'diyScene':
      {
        const kind = instance === 'diyScene' ? 'diy' : 'scene';
        s.scene = { kind, value, name: sceneNameOf(id, kind, value) };
      }
      s.music = false;
      break;
    case 'musicMode':
      s.music = true;
      s.scene = null;
      break;
    default:
      return;
  }
  if (instance !== 'powerSwitch' && s.on === undefined) s.on = true; // a color or scene on a light we know nothing about: assume it is on
  s.at = Date.now();
  s.src = via;
  lightState.set(id, s);
  saveStates();
}
let statesAt = 0;
async function refreshStates() {
  if (!cfg.key) return { ok: false, error: 'No API key set' };
  if (Date.now() - statesAt < 15000) return { ok: false, wait: true };
  statesAt = Date.now();
  let n = 0,
    bad = 0;
  for (const d of devices) {
    try {
      const j = await slot(() =>
          govee('/router/api/v1/device/state', 'POST', { requestId: crypto.randomUUID(), payload: { sku: d.sku, device: d.device } })
        ),
        caps = (j.payload && j.payload.capabilities) || [],
        val = i => {
          const c = caps.find(x => x.instance === i);
          return c && c.state ? c.state.value : undefined;
        },
        s = lightState.get(d.device) || {};
      const pw = val('powerSwitch'),
        br = val('brightness'),
        rgb = val('colorRgb'),
        k = val('colorTemperatureK'),
        on = val('online');
      const sceneV = val('lightScene'),
        diyV = val('diyScene'),
        musicV = val('musicMode');
      const has = v => v !== undefined && v !== null && v !== '' && !(typeof v === 'object' && !Object.keys(v).length);
      if (pw !== undefined) s.on = +pw === 1 || pw === true;
      if (br !== undefined && br !== '') s.bri = +br;
      if (on !== undefined) s.online = on !== false;
      // a scene or music mode the light itself reports wins over what we remember
      if (has(sceneV)) {
        s.scene = { kind: 'scene', value: sceneV, name: sceneNameOf(d.device, 'scene', sceneV) };
        s.music = false;
      } else if (has(diyV)) {
        s.scene = { kind: 'diy', value: diyV, name: sceneNameOf(d.device, 'diy', diyV) };
        s.music = false;
      } else if (has(musicV) && !s.scene) s.music = true;
      if (s.scene && !s.scene.name) s.scene.name = sceneNameOf(d.device, s.scene.kind, s.scene.value);
      if (!s.scene && !s.music) {
        if (+k > 0) {
          s.kelvin = +k;
          s.rgb = 0;
        } else if (+rgb > 0) {
          s.rgb = +rgb;
          s.kelvin = 0;
        }
      }
      s.at = Date.now();
      s.src = 'Govee (checked)';
      s.checked = Date.now();
      lightState.set(d.device, s);
      saveStates();
      n++;
    } catch (e) {
      bad++;
      log(`Could not check ${d.deviceName || d.sku}: ${e.message}`);
    }
  }
  return { ok: true, checked: n, failed: bad };
}
const lastCmd = new Map(); // the last thing sent to each light, for the Status page
function logCmd(d, instance, val, via) {
  const what =
    {
      powerSwitch: val ? 'turned on' : 'turned off',
      brightness: `brightness ${val}%`,
      colorRgb: 'color #' + (val >>> 0).toString(16).padStart(6, '0'),
      colorTemperatureK: `white ${val}K`,
      lightScene: 'scene changed',
      diyScene: 'DIY scene changed',
      segmentedColorRgb: 'color on all segments'
    }[instance] || instance;
  lastCmd.set(d.device, { what, via: String(via), at: Date.now() });
  log(`${(devById.get(d.device) || {}).deviceName || d.sku || d.device}: ${what} (${via})`);
}
/* For lights that only list segment colors (e.g. curtain lights): one color = paint every segment. */
function segmentAll(caps, rgb) {
  const cap = caps.find(x => x.instance === 'segmentedColorRgb') || {};
  const f = ((cap.parameters || {}).fields || []).find(x => x.fieldName === 'segment') || {};
  const max = f.elementRange ? f.elementRange.max : ((f.size && f.size.max) || 15) - 1;
  return [
    T + 'segment_color_setting',
    'segmentedColorRgb',
    { segment: Array.from({ length: max + 1 }, (_, i) => i), rgb }
  ];
}
const needsSegments = (caps, instance) =>
  instance === 'colorRgb' &&
  !caps.some(x => x.instance === 'colorRgb') &&
  caps.some(x => x.instance === 'segmentedColorRgb');

/* Send one change to one light: over the local network when possible, otherwise through the Govee cloud.
   silent === true is used for fast effects: no log lines, and at most about 40 updates a second per setting. */
const flashAt = {};
async function control(d, type, instance, value, silent) {
  if (silent === true) {
    const k = d.device + instance,
      now = Date.now();
    if (now - (flashAt[k] || 0) < 25) return 'skipped';
    flashAt[k] = now;
  }
  const info = devById.get(d.device),
    caps = capsOf(info);
  const listed = caps.find(x => x.instance === instance);
  if (listed && listed.type && listed.type !== type) {
    if (!silent) log(`Using the control type Govee lists for ${instance}: ${listed.type}`);
    type = listed.type;
  }
  const l = cfg.lan && lanById.get(d.device),
    m = l && toLan(instance, value);
  if (m) {
    out.send(JSON.stringify({ msg: { cmd: m.cmd, data: m.data } }), 4003, l.ip);
    count(null, true);
    trackState(d.device, instance, value, 'local network');
    if (!silent) logCmd(d, instance, value, 'local network');
    return 'lan';
  }
  if (needsSegments(caps, instance)) [type, instance, value] = segmentAll(caps, value);
  const ms = await cloudControl(d, type, instance, value);
  if (ms !== 'superseded') trackState(d.device, instance, value, 'internet');
  if (silent) return 'cloud';
  if (ms === 'superseded')
    log(`${(info || {}).deviceName || d.device}: ${instance} change skipped, a newer one replaced it`);
  else logCmd(d, instance, value, `internet, ${ms} ms`);
  return 'cloud';
}

/* ---------- Schedules ---------- */
const runs = {}; // what each schedule is doing right now, by schedule id (also shown in the app)
const runOf = id => runs[id] || (runs[id] = {});
function stepCmd(st) {
  switch (st.type) {
    case 'color':
      return [T + 'color_setting', 'colorRgb', hexToInt(st.val)];
    case 'scene':
      return [T + 'dynamic_scene', 'lightScene', st.val];
    case 'diy':
      return [T + 'dynamic_scene', 'diyScene', st.val];
    case 'brightness':
      return [T + 'range', 'brightness', +st.val];
    case 'temp':
      return [T + 'color_setting', 'colorTemperatureK', +st.val];
    case 'power':
      return [T + 'on_off', 'powerSwitch', st.val === 'on' ? 1 : 0];
  }
}
function note(sid, msg) {
  if (sid !== undefined) runOf(sid).result = msg;
}
/* One light change (color, scene, brightness, temp or power) for a light, a group or all lights.
   Returns how many lights it was sent to. */
function fireCue(c, sid) {
  const grp = (cfg.groups || []).find(g => g.id === c.dev);
  const targets =
    c.dev === 'all'
      ? devices
      : grp
        ? devices.filter(d => grp.members.includes(d.device))
        : devices.filter(d => d.device === c.dev);
  if (!targets.length) {
    log(
      `Nothing sent: no lights matched ${c.dev === 'all' ? 'all lights' : grp ? 'group "' + grp.name + '"' : 'the chosen light'}. Is the light list loaded, and does the light or group still exist?`
    );
    note(sid, 'No lights matched');
    return 0;
  }
  const direct = !grp && c.dev !== 'all'; // a light chosen by name is always tried, so Govee can answer for itself
  let sent = 0;
  targets.forEach(d => {
    let val = c.val;
    if (c.type === 'scene' && val && val.byDevice) {
      val = val.byDevice[d.device]; // group scene: each light's own scene
      if (val === undefined) return log(`Skipped ${d.deviceName}: that group scene has no version for it`);
    }
    let cmd = stepCmd({ type: c.type, val });
    if (cmd && needsSegments(capsOf(d), cmd[1])) cmd = segmentAll(d.capabilities, cmd[2]);
    const listed = cmd && hasCap(d, cmd[1]);
    if (!cmd || (!listed && !direct))
      return log(
        `Skipped ${d.deviceName}: it does not list "${c.type}" (it lists: ${listCaps(d, 'nothing')})`
      );
    if (!listed)
      log(`${d.deviceName} does not list "${c.type}", but it was chosen directly, so sending anyway`);
    sent++;
    control(d, ...cmd).catch(e => {
      log(`Light change failed on ${d.deviceName}:`, e.message);
      note(sid, `Failed on ${d.deviceName}: ${e.message}`);
    });
  });
  note(sid, sent ? `Sent to ${sent} light(s)` : 'No selected light supports this change');
  return sent;
}
const powerOff = (dev, sid) => fireCue({ dev, type: 'power', val: 'off' }, sid);
/* the lights a schedule acts on: one, or several ticked in the builder */
const devsOf = sc => (sc.devs && sc.devs.length ? sc.devs : [sc.dev]);
/* What a schedule does when it is done: 'off' powers its lights off, 'keep' leaves them on the last step.
   Schedules saved before this option existed keep their old behaviour (an end time meant lights off). */
const endAct = sc => (sc.endAction === 'off' || sc.endAction === 'keep' ? sc.endAction : sc.mode === 'every' ? (sc.offAtEnd ? 'off' : 'keep') : sc.end ? 'off' : 'keep');
const fireStep = (sc, st) => (st.dev ? [st.dev] : devsOf(sc)).forEach(dev => fireCue({ dev, type: st.type, val: st.val }, sc.id));

const schedTimers = {}; // pending steps per schedule, so they can be cancelled when it is turned off
const timersOf = id => schedTimers[id] || (schedTimers[id] = []);
/* The schedule as it is saved right now (it may have been edited since a run began). */
const liveSched = sc => cfg.schedules.find(x => x.id === sc.id) || sc;
function runSteps(sc, idx) {
  const list = timersOf(sc.id);
  idx.forEach((si, k) =>
    list.push(
      setTimeout(() => {
        const cur = liveSched(sc);
        if (cur.steps && cur.steps[si]) fireStep(cur, cur.steps[si]);
      }, k * (sc.gap || 0) * 1000)
    )
  );
}
/* Used when a schedule is turned off or deleted: nothing of it may keep running. */
function cancelSchedule(sc, why) {
  (schedTimers[sc.id] || []).forEach(clearTimeout);
  delete schedTimers[sc.id];
  delete runs[sc.id];
  if (showRun && showRun.by === sc.id) {
    log(`Schedule ${why}, stopping its show:`, sc.name);
    stopShow();
  }
}
function runSchedule(sc, start) {
  if (sc.mode === 'show') playShow(sc.show, sc.id, !!sc.loop);
  setStop(sc);
  if (sc.mode === 'show') return;
  if (sc.repeat && sc.end) repeatSteps(sc, start || 0);
  else {
    runSteps(
      sc,
      sc.steps.map((_, k) => k)
    );
    // no end time but "power off when done": switch the lights off just after the last step has run
    if (!sc.end && endAct(sc) === 'off' && sc.steps.length) {
      const gap = sc.gap || 0,
        wait = ((sc.steps.length - 1) * gap + Math.max(gap, 10)) * 1000;
      timersOf(sc.id).push(
        setTimeout(() => {
          const owner = cfg.schedules.find(x => x.id === sc.id);
          if (!runs[sc.id] || !owner || !owner.on) return;
          log('Schedule finished, turning the lights off:', sc.name);
          devsOf(sc).forEach(d => powerOff(d, sc.id));
        }, wait)
      );
    }
  }
}
/* Cycle through the steps again and again until the schedule's end time. */
function repeatSteps(sc, start) {
  const r = runOf(sc.id),
    id = (r.loopId = Date.now() + Math.random());
  let i = start || 0;
  const step = () => {
    const cur = runs[sc.id],
      owner = cfg.schedules.find(x => x.id === sc.id);
    if (!cur || cur.loopId !== id || !owner || !owner.on) return; // stopped, turned off or restarted
    if (cur.offAt && Date.now() >= cur.offAt - 500) return; // end time reached: the lights-off step takes over
    if (!owner.repeat || !owner.steps || !owner.steps.length) return; // repeating was turned off: stay on this step
    // the saved schedule, so an edit made while this runs is used from the next step on, in order
    fireStep(owner, owner.steps[i++ % owner.steps.length]);
    cur.i = i;
    const gap = Math.max(6, owner.gap || 0) * 1000; // never faster than Govee's per-light limit allows
    timersOf(sc.id).push(setTimeout(step, gap));
  };
  log(`Repeating the steps of "${sc.name}" until ${sc.end}`);
  step();
}
/* The next time the clock shows hh:mm (tomorrow if it has already passed today). */
function nextAt(hhmm) {
  const n = new Date(),
    e = mins(hhmm),
    t = new Date(n.getFullYear(), n.getMonth(), n.getDate(), Math.floor(e / 60), e % 60, 0);
  if (t <= n) t.setDate(t.getDate() + 1);
  return t.getTime();
}
/* Work out when this schedule ends: a show stops, other schedules turn their lights off. */
function setStop(sc) {
  const r = runOf(sc.id);
  r.stopAt = 0;
  r.offAt = 0;
  if (!sc.end) return;
  if (sc.mode === 'show') r.stopAt = nextAt(sc.end);
  else r.offAt = nextAt(sc.end);
}
/* Everything a show lights up: the lights, groups or "all" of its light changes, plus any light that only
   the sequencer rows use. */
function showTargets(sh) {
  if (!sh) return [];
  const targets = [...new Set((sh.cues || []).map(c => c.dev))],
    covered = new Set();
  for (const dev of targets) {
    const grp = (cfg.groups || []).find(g => g.id === dev);
    if (dev === 'all') devices.forEach(d => covered.add(d.device));
    else if (grp) grp.members.forEach(id => covered.add(id));
    else covered.add(dev);
  }
  for (const ly of (sh.seq && sh.seq.layers) || [])
    for (const id of ly.targets || [])
      if (!covered.has(id)) {
        covered.add(id);
        targets.push(id);
      }
  return targets;
}
/* Stop everything this schedule is doing and power off its lights. */
function stopSchedule(sc) {
  let day = (runs[sc.id] || {}).day;
  const t = mins(sc.time),
    nm = nowMins();
  // don't restart straight away inside its start window
  if (!day && sc.mode !== 'every' && nm >= t && nm < t + 2) day = new Date().toDateString();
  cancelSchedule(sc, 'stopped'); // clears waiting steps, stops its show
  runs[sc.id] = { day, stopped: true };
  const targets = sc.mode === 'show' ? showTargets(findShow(sc.show)) : devsOf(sc);
  const n = targets.reduce((sum, dev) => sum + powerOff(dev), 0);
  runs[sc.id].result = n ? `Stopped. Turned off ${n} light(s)` : 'Stopped (no lights to turn off)';
  log(`Schedule stopped and lights turned off: ${sc.name} (${n} light(s))`);
}

/* ---------- Timed light commands (used by shows and by live playback) ---------- */
let lastLayerErr = 0;
const layerErr = e => {
  if (Date.now() - lastLayerErr > 10000) {
    lastLayerErr = Date.now();
    log(
      'A timed light command failed:',
      e.message,
      '(local network control makes fast effects much quicker)'
    );
  }
};
/* One timed command for one light. kind: c color, b brightness, s scene, d DIY scene, p power.
   A list of values means one value per light (the last one is reused when there are more lights). */
const dark = new Set(), // lights an effect turned off (any other command turns a light on again)
  dimmed = new Set(); // lights an effect left below full brightness
function layerSend(d, j, kind, val) {
  // 'lc' and 'lb' are local-network-only color and brightness (the pulse effect): other lights ignore them
  if (kind === 'lc' || kind === 'lb') {
    if (!(cfg.lan && lanById.has(d.device))) return;
    kind = kind[1];
  }
  const pick = Array.isArray(val) ? val[Math.min(j, val.length - 1)] : val;
  const go = (type, instance, value) => control(d, T + type, instance, value, true).catch(layerErr);
  if (kind === 'p') {
    if (!pick) dark.add(d.device);
    else {
      dark.delete(d.device);
      if (dimmed.delete(d.device)) setTimeout(() => restoreBrightness([d]), 120); // start from full brightness again
    }
  } else dark.delete(d.device);
  if (kind === 'c') go('color_setting', 'colorRgb', hexToInt(pick));
  else if (kind === 'b') {
    if (hasCap(d, 'brightness')) {
      pick < 100 ? dimmed.add(d.device) : dimmed.delete(d.device);
      go('range', 'brightness', pick);
    }
  } else if (kind === 's' || kind === 'd') {
    const sv = pick && pick.byDevice ? pick.byDevice[d.device] : pick, // a group scene holds each light's own scene
      inst = kind === 's' ? 'lightScene' : 'diyScene';
    if (sv !== undefined && sv !== null && hasCap(d, inst)) go('dynamic_scene', inst, sv);
  } else if (kind === 'p') {
    if (hasCap(d, 'powerSwitch')) go('on_off', 'powerSwitch', pick ? 1 : 0);
  }
}
/* Effects that dim the lights: bring them back to full when the show or the live playback ends.
   A light that was turned off is skipped, because a brightness command would switch it back on;
   it gets full brightness again the next time an effect turns it on. */
const restoreBrightness = lights =>
  lights.forEach(d => {
    if (dark.has(d.device)) return;
    dimmed.delete(d.device);
    control(d, T + 'range', 'brightness', 100, 'now').catch(layerErr);
  });
/* When the song ends the engine stops, so a final "lights off" that sat at or after the end would never be
   sent. Send it now, for every row whose last power command was off. */
function sendFinalOffs(layers) {
  layers.forEach(({ tg, cmds }) => {
    const last = cmds.filter(c => c[1] === 'p').pop();
    if (last && !last[2]) tg.forEach((d, j) => layerSend(d, j, 'p', 0));
  });
}
const lanNote = text => (cfg.lan ? '' : ` (local network control is off, so ${text} will be slow)`);

/* ---------- Music shows: a song plus its light changes, played by this PC ---------- */
const PS_SCRIPT = `param($f)
Add-Type -AssemblyName presentationCore
$p = New-Object System.Windows.Media.MediaPlayer
$p.Open([Uri]$f)
$t = 0
while (-not $p.NaturalDuration.HasTimeSpan -and $t -lt 50) { Start-Sleep -Milliseconds 100; $t++ }
if (-not $p.NaturalDuration.HasTimeSpan) { Write-Output 'ERROR'; exit 1 }
$p.Play()
Write-Output 'STARTED'
while ($p.Position -lt $p.NaturalDuration.TimeSpan) { Start-Sleep -Milliseconds 250 }
Start-Sleep -Milliseconds 500
`;
let showRun = null; // the show playing now: { id, name, by, loop, timers, proc, restore }
function endRun(run) {
  run.timers.forEach(clearTimeout);
  restoreBrightness(run.restore);
  showRun = null;
}
function stopShow() {
  const run = showRun;
  if (!run) return;
  endRun(run);
  try {
    run.proc && run.proc.kill();
  } catch {}
  log('Show stopped:', run.name);
}
function finishShow(run, sh) {
  if (showRun !== run) return;
  sendFinalOffs(run.layers);
  endRun(run);
  const stopAt = run.by && (runs[run.by] || {}).stopAt;
  const owner = (cfg.schedules || []).find(x => x.id === run.by);
  if (run.loop && stopAt && owner && owner.on && Date.now() < stopAt - 1000) {
    log('Repeating show until the end time:', sh.name);
    playShow(sh.id, run.by, true);
  } else log('Show finished:', sh.name);
}
/* Queue one layer on a show: { targets: [device ids], lead: ms, cmds: [[seconds, kind, value], ...] }.
   Returns how many commands were queued. */
function scheduleLayer(run, ly) {
  const cmds = Array.isArray(ly.cmds) ? ly.cmds : [],
    lights = lightsOf(ly.targets);
  if (!lights.length || !cmds.length) return 0;
  const lead = +ly.lead || 0;
  if (cmds.some(c => /^l?b$/.test(c[1]))) run.restore.push(...dimmable(lights));
  run.layers.push({ tg: lights, cmds });
  cmds.forEach(([t, kind, val]) =>
    run.timers.push(
      setTimeout(
        () => {
          if (showRun === run) lights.forEach((d, j) => layerSend(d, j, kind, val));
        },
        Math.max(0, t * 1000 - lead)
      )
    )
  );
  return cmds.length;
}
function playShow(id, by, loop) {
  const sh = findShow(id);
  if (!sh) return log('Scheduled show not found');
  stopShow();
  const run = (showRun = { id: sh.id, name: sh.name, at: Date.now(), by, loop, timers: [], proc: null, restore: [], layers: [] });
  const layers = (sh.seq && Array.isArray(sh.seq.layers) && sh.seq.layers) || null;
  log('Starting show:', sh.name);
  const startLights = () => {
    (sh.cues || []).forEach(c =>
      run.timers.push(setTimeout(() => showRun === run && fireCue(c), Math.max(0, c.t) * 1000))
    );
    // The sequencer: one layer of timed commands per row (sound effects are part of the rows).
    if (layers) {
      const total = layers.reduce((n, ly) => n + scheduleLayer(run, ly), 0);
      log(`Sequence: ${total} light commands in ${layers.length} row(s)${lanNote('fast effects')}`);
    }
  };
  const file = path.join(SONGS, path.basename(sh.file || ''));
  if (process.platform === 'win32' && fs.existsSync(file)) {
    const ps = path.join(os.tmpdir(), 'lumalink-play.ps1');
    fs.writeFileSync(ps, PS_SCRIPT);
    run.proc = spawn(
      'powershell.exe',
      ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', ps, file],
      {
        windowsHide: true
      }
    );
    let started = false;
    const startOnce = () => {
      if (started) return;
      started = true;
      startLights();
    };
    run.proc.stdout.on('data', d => {
      const t = String(d);
      if (t.includes('STARTED')) startOnce();
      if (t.includes('ERROR')) log('Windows could not play this song:', sh.file);
    });
    run.proc.on('exit', () => finishShow(run, sh));
    // if the player never reports that it started, run the lights anyway
    run.timers.push(setTimeout(() => showRun === run && startOnce(), 7000));
  } else {
    log(
      process.platform === 'win32'
        ? 'Song file missing, running lights only'
        : 'Audio playback needs Windows, running lights only'
    );
    startLights();
    const last = Math.max(
      0,
      ...(sh.cues || []).map(c => c.t),
      ...((sh.seq && sh.seq.layers) || []).flatMap(l => (l.cmds || []).map(c => c[0]))
    );
    run.timers.push(setTimeout(() => finishShow(run, sh), (last + 2) * 1000));
  }
}

/* ---------- Scheduler: checks every second what is due, and stops/ends schedules ---------- */
let resumed = false; // true once the first pass after start-up has picked up any schedule that was mid-evening
function tick() {
  const now = Date.now();
  // end times: turn the lights off, or stop the show this schedule started
  for (const sc of cfg.schedules) {
    const r = runs[sc.id];
    if (!sc.on || !r) continue;
    if (r.offAt && now >= r.offAt) {
      r.offAt = 0;
      r.loopId = null;
      if (endAct(sc) === 'off') {
        log('End time reached, turning the lights off:', sc.name);
        devsOf(sc).forEach(d => powerOff(d, sc.id));
      } else log('End time reached, leaving the lights on their last step:', sc.name);
    }
    if (r.stopAt && now >= r.stopAt) {
      r.stopAt = 0;
      if (showRun && showRun.by === sc.id) {
        log('End time reached:', sc.name);
        stopShow();
      }
    }
  }
  if (cfg.key && !devices.length) {
    if (now - lastWait > 60000) {
      lastWait = now;
      log('Schedules are waiting for your light list from Govee...');
    }
    return;
  }
  const n = new Date(),
    nm = nowMins(n),
    dk = n.toDateString(),
    ymd = today();
  for (const sc of cfg.schedules) {
    if (!sc.on || (sc.mode !== 'show' && (!sc.steps || !sc.steps.length)) || !sc.days.includes(n.getDay()))
      continue;
    if ((sc.dFrom && ymd < sc.dFrom) || (sc.dTo && ymd > sc.dTo)) continue; // outside the chosen dates
    const r = runOf(sc.id);
    if (sc.mode === 'at' || sc.mode === 'show') {
      const t = mins(sc.time);
      if (nm >= t && nm < t + 2 && r.day !== dk) {
        r.day = dk;
        r.last = Date.now();
        log('Running schedule:', sc.name);
        runSchedule(sc);
      } else if (!resumed && sc.repeat && sc.end && r.day !== dk && nm >= t + 2 && nm < mins(sc.end) && mins(sc.end) > t) {
        // the server was restarted in the middle of this schedule's evening: pick the cycle up where it would be now
        const gapMs = Math.max(6, sc.gap || 0) * 1000,
          began = new Date(n.getFullYear(), n.getMonth(), n.getDate(), Math.floor(t / 60), t % 60, 0).getTime(),
          at = Math.floor((Date.now() - began) / gapMs) % sc.steps.length;
        r.day = dk;
        r.last = Date.now();
        log('Resuming schedule after restart:', sc.name);
        runSchedule(sc, at);
      }
      continue;
    }
    // "repeat every N minutes" inside a time window
    const f = mins(sc.from),
      u = mins(sc.to),
      inWin = f <= u ? nm >= f && nm <= u : nm >= f || nm <= u;
    if (!inWin) {
      if (r.next && endAct(sc) === 'off') {
        log('End of time window, turning the lights off:', sc.name);
        devsOf(sc).forEach(d => powerOff(d));
      }
      r.next = 0;
      r.stopped = false;
      continue;
    }
    if (r.stopped) continue; // stopped by hand: stays quiet until its next window
    if (!r.next || Date.now() >= r.next) {
      const i = (r.i || 0) % sc.steps.length;
      r.i = i + 1;
      r.next = Date.now() + sc.every * 60000;
      r.last = Date.now();
      log('Running schedule:', sc.name, `(step ${i + 1})`);
      runSteps(sc, [i]);
    }
  }
  resumed = true;
}

/* ---------- Live light effects: the browser plays the song, this PC does the exact timing ---------- */
/* One clock, several layers (the sequencer rows), each with its own lights and commands. */
let live = null; // { layers: [{ cmds, tg, lead, idx }], base, pos, timer, restore: [devices] }
const liveNow = () => live.pos + (performance.now() - live.base) / 1000;
function livePump() {
  const L = live;
  if (!L) return;
  clearTimeout(L.timer);
  L.timer = null;
  const now = liveNow();
  let next = Infinity;
  for (const ly of L.layers) {
    while (ly.idx < ly.cmds.length && ly.cmds[ly.idx][0] - ly.lead <= now + 0.002) {
      const [t, kind, val] = ly.cmds[ly.idx++];
      if (now - (t - ly.lead) > 0.25) continue; // far too late to look right (this PC was busy): skip it
      ly.tg.forEach((d, j) => layerSend(d, j, kind, val));
    }
    if (ly.idx < ly.cmds.length) next = Math.min(next, ly.cmds[ly.idx][0] - ly.lead);
  }
  if (next < Infinity) L.timer = setTimeout(livePump, Math.max(1, (next - liveNow()) * 1000));
}
/* (Re)start from this point of the song. */
function liveSeek(position) {
  live.pos = position;
  live.base = performance.now();
  live.layers.forEach(ly => {
    ly.idx = ly.cmds.findIndex(c => c[0] - ly.lead >= position - 0.01);
    if (ly.idx < 0) ly.idx = ly.cmds.length;
  });
  livePump();
}
function stopLive(restore, ended) {
  if (!live) return;
  clearTimeout(live.timer);
  if (ended) sendFinalOffs(live.layers.map(l => ({ tg: l.tg, cmds: l.cmds })));
  if (restore) restoreBrightness(live.restore);
  live = null;
}
function startLive(b) {
  stopLive(false);
  // (the old single-layer form still works)
  const src = Array.isArray(b.layers) ? b.layers : [{ targets: b.targets, lead: b.lead, cmds: b.cmds }];
  const layers = src
    .map(l => ({
      tg: lightsOf(l.targets),
      lead: (+l.lead || 0) / 1000,
      cmds: Array.isArray(l.cmds) ? l.cmds : [],
      idx: 0
    }))
    .filter(l => l.tg.length && l.cmds.length);
  if (!layers.length) return false;
  const restore = [
    ...new Set(layers.filter(l => l.cmds.some(c => /^l?b$/.test(c[1]))).flatMap(l => dimmable(l.tg)))
  ];
  live = { layers, restore, timer: null, base: performance.now(), pos: 0 };
  liveSeek(+b.position || 0);
  log(
    `Live light effects started: ${layers.reduce((a, l) => a + l.cmds.length, 0)} light commands in ${layers.length} layer(s)${lanNote('these')}`
  );
  return true;
}

/* ---------- Per-LED test (Govee's unofficial local "razer" mode) ----------
   Govee lights can be put into a mode (the one Razer Chroma and the Govee Desktop app use) where the PC sends a list of
   colors and the light spreads them along its length, instead of one color for the whole light. The light never
   answers, so the only way to know whether a model supports it is to try it and look. This test shows two patterns for
   a few seconds, then LumaLink asks you what you saw and remembers the answer for that light.
   A packet is: BB 00 <number of data bytes> <command> <data...> <XOR of all the bytes before it>, sent as base64 in
   {"msg":{"cmd":"razer","data":{"pt":...}}} to port 4003. Command B1 turns the mode on (data 01) or off (data 00).
   Command B0 sets colors: <0 = separate blocks, 1 = smooth blend> <number of colors> <R G B for each color>.
   The light drops out of the mode by itself about a minute after the last packet, so a stopped test cannot get stuck. */
const razerPkt = (cmd, data) => {
  const b = Buffer.from([0xbb, 0x00, data.length, cmd, ...data]);
  let x = 0;
  for (const v of b) x ^= v;
  return Buffer.concat([b, Buffer.from([x])]);
};
const razerSend = (ip, buf) =>
  out.send(JSON.stringify({ msg: { cmd: 'razer', data: { pt: buf.toString('base64') } } }), 4003, ip);
const razerOn = (ip, on) => razerSend(ip, razerPkt(0xb1, [on ? 1 : 0]));
const razerColors = (ip, blend, colors) => razerSend(ip, razerPkt(0xb0, [blend ? 1 : 0, colors.length, ...colors.flat()]));
const RZ_RESULTS = ['full', 'blocks', 'none', 'odd'];
let probe = null; // the test now running: { id, name, ip, phase, text, steps, endsAt, stop, done }
const RZ_RGB = [
  [255, 0, 0],
  [0, 255, 0],
  [0, 0, 255]
];
const sleepP = (ms, p) =>
  new Promise(res => {
    const t = setTimeout(res, ms);
    p.wake = () => (clearTimeout(t), res());
  });
async function runProbe(p) {
  const was = { ...(lightState.get(p.id) || {}) };
  const ip = p.ip;
  const alive = () => probe === p && !p.stop;
  try {
    if (was.on === false) {
      out.send(JSON.stringify({ msg: { cmd: 'turn', data: { value: 1 } } }), 4003, ip);
      p.text = 'Turning the light on for the test…';
      await sleepP(1200, p);
    }
    const phases = [
      { blend: false, text: 'Test 1 of 2: you should see three blocks of color along the light: red, green and blue.' },
      { blend: true, text: 'Test 2 of 2: you should see a smooth blend from red through green to blue.' }
    ];
    razerOn(ip, true);
    await sleepP(350, p);
    razerOn(ip, true); // sent twice because the light never confirms, and a lost packet would hide a working light
    for (let i = 0; i < phases.length && alive(); i++) {
      p.phase = i + 1;
      p.text = phases[i].text;
      p.endsAt = Date.now() + 6000;
      for (let t = 0; t < 12 && alive(); t++) {
        if (t % 6 === 0) razerOn(ip, true);
        razerColors(ip, phases[i].blend, RZ_RGB);
        await sleepP(500, p);
      }
    }
  } finally {
    razerOn(ip, false);
    await sleepP(300, p).catch(() => {});
    razerOn(ip, false);
    await sleepP(900, p).catch(() => {});
    // put back what the light was doing, as far as LumaLink knows
    if (was.on === false) out.send(JSON.stringify({ msg: { cmd: 'turn', data: { value: 0 } } }), 4003, ip);
    else if (was.rgb)
      out.send(
        JSON.stringify({ msg: { cmd: 'colorwc', data: { color: { r: (was.rgb >> 16) & 255, g: (was.rgb >> 8) & 255, b: was.rgb & 255 }, colorTemInKelvin: 0 } } }),
        4003,
        ip
      );
    else if (was.kelvin)
      out.send(JSON.stringify({ msg: { cmd: 'colorwc', data: { color: { r: 0, g: 0, b: 0 }, colorTemInKelvin: +was.kelvin } } }), 4003, ip);
    p.done = true;
    p.phase = 0;
    p.text = p.stop ? 'Test stopped.' : 'Test finished.';
    log(`Per-LED test ${p.stop ? 'stopped' : 'finished'}: ${p.name}`);
  }
}
const razerStatus = () => ({
  results: cfg.razer || {},
  probe: probe && {
    id: probe.id,
    name: probe.name,
    phase: probe.phase,
    text: probe.text,
    done: !!probe.done,
    secsLeft: probe.done ? 0 : Math.max(0, Math.ceil((probe.endsAt - Date.now()) / 1000))
  }
});

/* ---------- Saving settings sent by the app ---------- */
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
function logSchedules() {
  cfg.schedules.forEach(sc =>
    log(
      `  Schedule "${sc.name}" [${sc.on ? 'on' : 'OFF'}] ${sc.mode === 'every' ? `every ${sc.every} min, ${sc.from}-${sc.to}` : sc.mode === 'show' ? `show at ${sc.time}` : `at ${sc.time}`} (${(sc.days || []).map(d => DAYS[d]).join(' ')})`
    )
  );
}
function saveShows(shows) {
  const keep = new Set(shows.map(x => x.file));
  (cfg.shows || []).forEach(x => {
    if (keep.has(x.file)) return;
    fs.unlink(path.join(SONGS, path.basename(x.file || '')), () => {}); // remove songs no show uses
    log('Removed unused song:', x.file);
  });
  cfg.shows = shows;
  log(`Shows saved (${shows.length} total)`);
}
function saveSchedules(list) {
  const before = cfg.schedules,
    was = Object.fromEntries(before.map(s => [s.id, JSON.stringify(s)]));
  cfg.schedules = list;
  before.forEach(o => {
    const nw = list.find(x => x.id === o.id);
    if (!nw) cancelSchedule(o, 'deleted');
    else if (o.on && !nw.on) {
      log('Schedule turned off:', o.name);
      cancelSchedule(o, 'turned off');
    }
  });
  log(`Schedules saved (${list.length} total, ${list.filter(s => s.on).length} on)`);
  // An edited schedule starts fresh, unless it is running right now: then it carries on with the edit.
  list.forEach(s => {
    if (was[s.id] === JSON.stringify(s)) return;
    const old = before.find(o => o.id === s.id);
    if (old && runs[s.id] && keepRunning(old, s)) return;
    delete runs[s.id];
  });
  logSchedules();
}
/* Is this schedule in the middle of a run that an edit should not interrupt? */
function isRunning(sc) {
  const r = runs[sc.id];
  if (!r || r.stopped) return false;
  if (sc.mode === 'show') return !!(showRun && showRun.by === sc.id);
  if (sc.mode === 'every') return !!r.next;
  return !!(r.loopId || (schedTimers[sc.id] || []).length);
}
/* Today's clock time hh:mm as a timestamp. */
const atToday = hhmm => {
  const n = new Date(),
    e = mins(hhmm);
  return new Date(n.getFullYear(), n.getMonth(), n.getDate(), Math.floor(e / 60), e % 60, 0).getTime();
};
/* Keep a running schedule going after it was edited. The lights stay on the step they are on; the next step
   (and every one after it, in order) comes from the edited list. Returns false when the edit means it should
   start fresh instead: it was not running, it changed kind, or it no longer runs today. */
function keepRunning(old, s) {
  if (!isRunning(old) || !s.on || old.mode !== s.mode) return false;
  const n = new Date(),
    ymd = today();
  if (!s.days.includes(n.getDay()) || (s.dFrom && ymd < s.dFrom) || (s.dTo && ymd > s.dTo)) return false;
  if (s.mode !== 'show' && (!s.steps || !s.steps.length)) return false;
  const r = runs[s.id];
  // lights taken out of a schedule that powers its lights off at the end are switched off now
  if (s.mode !== 'show' && endAct(s) === 'off') {
    const keep = new Set(devsOf(s).concat((s.steps || []).map(x => x.dev).filter(Boolean)));
    devsOf(old)
      .filter(d => d && !keep.has(d))
      .forEach(d => powerOff(d, s.id));
  }
  if (s.mode === 'every') {
    if (s.every !== old.every) r.next = (r.last || Date.now()) + s.every * 60000;
    r.i = (r.i || 0) % s.steps.length;
  } else if (s.end !== old.end) {
    // a new end time: today's, or the end of now if that time has already passed this evening
    const key = s.mode === 'show' ? 'stopAt' : 'offAt';
    if (!s.end) r[key] = 0;
    else {
      const sameDay = mins(s.end) > mins(s.time),
        t = sameDay ? atToday(s.end) : nextAt(s.end);
      r[key] = Math.max(t, Date.now() + 1000);
    }
  }
  log(`Schedule edited while running, carrying on with the changes: ${s.name}`);
  return true;
}
function saveConfig(b) {
  if (typeof b.key === 'string' && b.key.trim()) {
    cfg.key = b.key.trim();
    log('Govee API key saved');
    refreshDevices();
  }
  if (typeof b.lan === 'boolean') {
    if (cfg.lan !== b.lan) log(`Local network control turned ${b.lan ? 'on' : 'off'}`);
    cfg.lan = b.lan;
    if (b.lan && !lanDevs.length) scan();
  }
  if (Array.isArray(b.groups)) {
    cfg.groups = b.groups;
    log(`Groups saved (${b.groups.length} total)`);
  }
  if (Array.isArray(b.shows)) saveShows(b.shows);
  if (Array.isArray(b.schedules)) saveSchedules(b.schedules);
  save();
}

/* ---------- Govee product pages ----------
   Every light's model number (like H70D2) links to its page on Govee's website. Those pages have names that cannot
   be worked out from the model number, so the server looks each model up once on Govee's store, checks that the page
   really mentions the model, and remembers it in product-links.json. New lights found later are looked up the same way. */
const SHOP = (process.env.GOVEE_SHOP || 'https://us.govee.com').replace(/\/$/, '');
const LINKF = path.join(__dirname, 'product-links.json');
let productLinks = {}; // model -> { url, title, at } when found, { none: true, at } when Govee has no page, { retry: true, at } when the shop could not be reached
try {
  productLinks = JSON.parse(fs.readFileSync(LINKF, 'utf8')) || {};
} catch {}
const saveLinks = () => {
  try {
    const tmp = LINKF + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(productLinks, null, 1));
    fs.renameSync(tmp, LINKF);
  } catch {}
};
const shopGet = async (p, ms = 10000) => {
  const r = await fetch(SHOP + p, {
    headers: { 'User-Agent': 'Mozilla/5.0 LumaLink', Accept: 'application/json,text/html,*/*' },
    signal: AbortSignal.timeout(ms)
  });
  if (!r.ok) throw Object.assign(new Error('HTTP ' + r.status), { status: r.status });
  return r.text();
};
const handleOf = u => {
  const m = /\/products\/([a-z0-9][a-z0-9-_%.]*)/i.exec(String(u || ''));
  return m ? m[1].toLowerCase() : null;
};
async function candidatesFor(sku) {
  const out = [],
    add = h => h && !out.includes(h) && out.push(h);
  try {
    const j = JSON.parse(await shopGet('/search/suggest.json?q=' + encodeURIComponent(sku) + '&resources%5Btype%5D=product&resources%5Blimit%5D=8'));
    (((j.resources || {}).results || {}).products || []).forEach(x => add(handleOf(x.url)));
  } catch (e) {
    if (e.status === undefined && !/JSON|Unexpected/.test(e.message)) throw e; // the shop could not be reached at all
  }
  if (!out.length) {
    const html = await shopGet('/search?type=product&q=' + encodeURIComponent(sku));
    for (const m of html.matchAll(/href="[^"]*\/products\/([a-z0-9][a-z0-9-_%.]*)/gi)) add(m[1].toLowerCase());
  }
  return out.slice(0, 8);
}
async function findProductLink(sku) {
  const want = sku.toLowerCase(),
    good = [];
  for (const h of await candidatesFor(sku)) {
    let text = '';
    try {
      text = await shopGet('/products/' + h + '.json');
    } catch (e) {
      try {
        text = await shopGet('/products/' + h);
      } catch {
        continue;
      }
    }
    if (text.toLowerCase().includes(want)) {
      let title = '';
      try {
        title = (JSON.parse(text).product || {}).title || '';
      } catch {
        title = (/<title>([^<]*)/i.exec(text) || [])[1] || '';
      }
      good.push({ h, title: title.replace(/\s*[|–-]\s*Govee.*$/i, '').trim() });
    }
  }
  // the page for the light itself, not a refurbished, bundle or accessory page
  good.sort((a, b) => /refurb|bundle|pack|adapter|cable|accessor/.test(a.h) - /refurb|bundle|pack|adapter|cable|accessor/.test(b.h));
  return good[0] ? { url: SHOP + '/products/' + good[0].h, title: good[0].title } : null;
}
let linkBusy = false;
async function updateLinks() {
  if (linkBusy) return;
  linkBusy = true;
  try {
    const skus = [...new Set([...devices, ...lanDevs].map(d => d && d.sku).filter(s => s && !/Group$/.test(s)))],
      now = Date.now();
    for (const sku of skus) {
      const e = productLinks[sku];
      if (e && e.url) continue;
      if (e && e.none && now - e.at < 7 * 864e5) continue; // Govee has no page for it: look again in a week
      if (e && e.retry && now - e.at < 3 * 36e5) continue; // the shop did not answer: try again in a few hours
      try {
        const r = await findProductLink(sku);
        productLinks[sku] = r ? { ...r, at: now } : { none: true, at: now };
        log(r ? `Found the Govee page for ${sku}: ${r.url}` : `No Govee product page found for ${sku}; its link will search Govee's website instead`);
      } catch (err) {
        productLinks[sku] = { retry: true, at: now };
        log(`Could not look up the Govee page for ${sku} (${err.message}); will try again later`);
      }
      saveLinks();
      await new Promise(r => setTimeout(r, 600));
    }
  } finally {
    linkBusy = false;
  }
}
setInterval(() => updateLinks().catch(() => {}), 10 * 60000).unref(); // picks up lights added to the account or found on the network later

/* ---------- HTTP ---------- */
const STARTED = Date.now();
const OK = { ok: true };
const notFound = error => ({ status: 404, error });
/* The app's API. Each entry is "METHOD /path" ("*" = any method). A handler gets the JSON body and
   returns what to answer; { status, ... } sets a status other than 200. */
const routes = {
  'GET /api/config': () => ({
    hasKey: !!cfg.key,
    lan: cfg.lan,
    schedules: cfg.schedules,
    groups: cfg.groups,
    shows: cfg.shows || [],
    playing: showRun ? { id: showRun.id, name: showRun.name } : null,
    runs
  }),
  'POST /api/config': b => {
    saveConfig(b);
    return OK;
  },
  /* Each song's sequencer rows and Beat Match setup, so every browser sees the same ones.
     The key is the song's name and size. The newest edit (its ts) wins. */
  'GET /api/links': () => ({
    links: Object.fromEntries(Object.entries(productLinks).filter(([, v]) => v.url).map(([k, v]) => [k, { url: v.url, title: v.title }])),
    pending: [...new Set([...devices, ...lanDevs].map(d => d.sku).filter(Boolean))].filter(k => !productLinks[k] || productLinks[k].retry).length
  }),
  'GET /api/seqs': () => ({ seqs: cfg.seqs || {} }),
  'POST /api/seqs': b => {
    cfg.seqs = cfg.seqs || {};
    let n = 0;
    Object.entries(b.items || {}).forEach(([k, s]) => {
      if (!s || typeof s !== 'object') return;
      const old = cfg.seqs[k];
      if (!old || (s.ts || 0) >= (old.ts || 0)) {
        cfg.seqs[k] = s;
        n++;
      }
    });
    if (n) {
      log(`Sequences saved (${n} song${n > 1 ? 's' : ''}, ${Object.keys(cfg.seqs).length} total)`);
      save();
    }
    return { ok: true, saved: n };
  },
  '* /api/stats': () => {
    const st = roll(),
      now = Date.now();
    return {
      total: st.total,
      lan: st.lan,
      devices: Object.keys(st.dev).map(id => ({
        name: (devById.get(id) || {}).deviceName || id,
        recent: st.dev[id].ts.filter(t => now - t < 60000).length,
        today: st.dev[id].n
      }))
    };
  },
  '* /api/stats/reset': () => {
    log('API call counters reset');
    cfg.stats = freshStats();
    save();
    return OK;
  },
  'POST /api/lights/refresh': () => refreshStates(),
  'POST /api/control': async b => {
    if (!b.device || !b.type || !b.instance || b.value === undefined)
      return { status: 400, error: 'This command is incomplete: it needs a light, a setting and a value' };
    return { via: await control({ sku: b.sku, device: b.device }, b.type, b.instance, b.value, !!b.silent) };
  },
  '* /api/health': () => ({
    ok: true,
    startedAt: STARTED,
    uptimeMinutes: Math.round((Date.now() - STARTED) / 60000),
    lastSavedAt: savedAt || null,
    lights: devices.length,
    lanLights: lanDevs.length,
    schedules: cfg.schedules.length,
    shows: (cfg.shows || []).length,
    playing: showRun ? showRun.name : null
  }),
  '* /api/status': () => {
    const now = Date.now(),
      st = roll(),
      ids = new Set(),
      addDev = dev => {
        const grp = (cfg.groups || []).find(g => g.id === dev);
        if (dev === 'all') devices.forEach(d => ids.add(d.device));
        else if (grp) grp.members.forEach(id => ids.add(id));
        else if (dev) ids.add(dev);
      };
    const lanIds = new Set(lanDevs.map(x => x.device)),
      lanBy = new Map(lanDevs.map(x => [x.device, x]));
    // what is running: the show, schedules that are mid-run, and the lights each one is using
    const used = new Map(); // light id -> [what is using it]
    const use = (list, label) => list.forEach(id => used.set(id, [...(used.get(id) || []), label]));
    const running = [];
    if (showRun) {
      const sh = findShow(showRun.id);
      ids.clear();
      showTargets(sh).forEach(addDev);
      const lights = [...ids];
      use(lights, 'Show: ' + showRun.name);
      const by = showRun.by && cfg.schedules.find(x => x.id === showRun.by);
      running.push({
        kind: 'show',
        name: showRun.name,
        since: showRun.at,
        startedBy: by ? 'Schedule: ' + by.name : 'Started by hand',
        loop: !!showRun.loop,
        endsAt: by && (runs[by.id] || {}).stopAt || 0,
        lights
      });
    }
    const schedules = cfg.schedules.map(sc => {
      const r = runs[sc.id] || {},
        n = new Date(),
        nm = nowMins(n);
      let active = false,
        note = '';
      if (sc.mode === 'show') active = !!(showRun && showRun.by === sc.id);
      else if (sc.mode === 'every') {
        const f = mins(sc.from),
          u = mins(sc.to),
          inWin = f <= u ? nm >= f && nm <= u : nm >= f || nm <= u;
        active = sc.on && inWin && !r.stopped && !!r.next;
        if (active) note = 'next step ' + new Date(r.next).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      } else active = !!(r.loopId || (r.offAt && r.offAt > now));
      // the next time it starts
      let nextAtMs = 0;
      if (sc.on && (sc.mode === 'at' || sc.mode === 'show' || sc.mode === 'every')) {
        const t = mins(sc.mode === 'every' ? sc.from : sc.time);
        for (let k = 0; k < 9 && !nextAtMs; k++) {
          const d = new Date(n.getFullYear(), n.getMonth(), n.getDate() + k, Math.floor(t / 60), t % 60, 0),
            ymd = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
          if (k === 0 && d.getTime() <= now) continue;
          if (!(sc.days || []).includes(d.getDay())) continue;
          if ((sc.dFrom && ymd < sc.dFrom) || (sc.dTo && ymd > sc.dTo)) continue;
          nextAtMs = d.getTime();
        }
      }
      if (active && sc.mode !== 'show') {
        ids.clear();
        devsOf(sc).forEach(addDev);
        (sc.steps || []).forEach(x => x.dev && addDev(x.dev));
        const lights = [...ids];
        use(lights, 'Schedule: ' + sc.name);
        running.push({ kind: 'schedule', name: sc.name, since: r.last || 0, startedBy: 'Schedule', endsAt: r.offAt || 0, note, lights });
      }
      return {
        id: sc.id,
        name: sc.name,
        mode: sc.mode,
        on: !!sc.on,
        time: sc.mode === 'every' ? sc.from + '–' + sc.to : sc.time,
        active,
        next: nextAtMs,
        last: r.last || 0,
        result: r.result || ''
      };
    });
    if (live) {
      ids.clear();
      (live.restore || []).forEach(d => d && d.device && ids.add(d.device));
      const lights = [...ids];
      use(lights, 'Live effects (from the page)');
      running.push({ kind: 'live', name: 'Live light effects', since: 0, startedBy: 'The Music tab', lights });
    }
    const lights = devices.map(d => {
      const c = lastCmd.get(d.device),
        l = lanBy.get(d.device);
      return {
        id: d.device,
        name: d.deviceName || d.sku,
        sku: d.sku,
        lan: lanIds.has(d.device),
        ip: l ? l.ip : '',
        usedBy: used.get(d.device) || [],
        lastWhat: c ? c.what : '',
        lastVia: c ? c.via : '',
        lastAt: c ? c.at : 0,
        state: lightState.get(d.device) || null,
        callsToday: (st.dev[d.device] || {}).n || 0,
        callsMinute: ((st.dev[d.device] || {}).ts || []).filter(t => now - t < 60000).length
      };
    });
    const sc = cfg.sceneCache || {};
    return {
      now,
      statesAt,
      server: {
        startedAt: STARTED,
        uptimeSec: Math.round((now - STARTED) / 1000),
        port: PORT,
        node: process.version,
        platform: process.platform,
        memoryMB: Math.round(process.memoryUsage().rss / 1048576),
        lastSavedAt: savedAt || 0,
        addresses: ifaces(),
        hasKey: !!cfg.key,
        audio: process.platform === 'win32'
      },
      api: { today: st.total, limit: 10000, lanToday: st.lan },
      lan: {
        enabled: !!cfg.lan,
        scanning: !!scanning,
        scannedAt,
        found: lanDevs.length,
        total: devices.length,
        missing: devices.filter(d => !lanById.has(d.device)).map(d => d.deviceName || d.sku)
      },
      scenes: {
        loading: !!scenesLoading,
        at: sc.at || 0,
        lights: Object.keys(sc.scenes || {}).length,
        diyLights: Object.keys(sc.diy || {}).length
      },
      counts: { lights: devices.length, groups: (cfg.groups || []).length, shows: (cfg.shows || []).length, schedules: cfg.schedules.length, songs: (() => { try { return fs.readdirSync(SONGS).length; } catch { return 0; } })() },
      running,
      schedules,
      lights,
      log: logRing.slice(-40)
    };
  },
  '* /api/lan/status': () => ({
    lan: cfg.lan,
    known: lanDevs.map(x => x.device),
    lights: lanDevs.map(x => ({ device: x.device, ip: x.ip, sku: x.sku })),
    scannedAt,
    scanning: !!scanning
  }),
  '* /api/startup': () => {
    const young = Date.now() - STARTED < 180000, // the bar is only for the first minutes after the server starts
      lanOn = !!scanning && young;
    return {
      young,
      lan: {
        active: lanOn,
        pct: lanOn ? Math.min(1, (Date.now() - scanInfo.start) / scanInfo.ms) : 1,
        found: scanInfo.found,
        total: devices.length
      },
      scenes: {
        active: scenesLoading || (young && !!cfg.key && !scenesAuto),
        waiting: !scenesAuto && !scenesLoading,
        done: scenesProg.done,
        total: scenesProg.total,
        name: scenesProg.name
      }
    };
  },
  'GET /api/scenes': () => ({ ...(cfg.sceneCache || { scenes: {}, diy: {}, at: 0 }), loading: scenesLoading }),
  'POST /api/scenes/reload': () => {
    loadAllScenes();
    return OK;
  },
  'POST /api/scenes': b => {
    // the page loaded scenes itself (the "Load all scenes" button): keep them for the next page load too
    cfg.sceneCache = cfg.sceneCache || { scenes: {}, diy: {}, at: 0 };
    Object.assign(cfg.sceneCache.scenes, b.scenes || {});
    Object.assign(cfg.sceneCache.diy, b.diy || {});
    cfg.sceneCache.at = Date.now();
    save();
    return OK;
  },
  '* /api/lan/scan': () => scan(),
  '* /api/razer': () => razerStatus(),
  'POST /api/razer/probe': b => {
    const d = devById.get(b.device),
      l = lanById.get(b.device);
    if (!d) return notFound('That light was not found');
    if (!cfg.lan) return { status: 400, error: 'Turn on local network control first (LAN Light Settings at the top of the page). This test only works over the local network.' };
    if (!l || !l.ip) return { status: 400, error: 'This light was not found on the local network. Check that "LAN Control" is switched on for it in the Govee Home app, then use Refresh LAN lights.' };
    if (probe && !probe.done) return { status: 409, error: `A test is already running on ${probe.name}` };
    if (live || showRun) return { status: 409, error: 'Stop the running show or live light effects first, so the test is not mixed with them' };
    probe = { id: b.device, name: d.deviceName || d.sku, ip: l.ip, phase: 0, text: 'Starting…', endsAt: Date.now() + 14000, stop: false, done: false };
    log(`Per-LED test started: ${probe.name} (${l.ip})`);
    runProbe(probe).catch(e => {
      log('Per-LED test error:', e.message);
      if (probe) probe.done = true;
    });
    return razerStatus();
  },
  'POST /api/razer/stop': () => {
    if (probe && !probe.done) {
      probe.stop = true;
      if (probe.wake) probe.wake();
    }
    return OK;
  },
  'POST /api/razer/result': b => {
    const d = devById.get(b.device);
    if (!d) return notFound('That light was not found');
    cfg.razer = cfg.razer || {};
    if (b.result === 'forget') delete cfg.razer[b.device];
    else if (RZ_RESULTS.includes(b.result)) {
      cfg.razer[b.device] = { result: b.result, at: Date.now(), sku: d.sku, name: d.deviceName || d.sku };
      log(`Per-LED test result for ${d.deviceName || d.sku}: ${b.result}`);
    } else return { status: 400, error: 'Unknown result' };
    save();
    return razerStatus();
  },
  'POST /api/shows/play': b => {
    playShow(b.id);
    return OK;
  },
  'POST /api/shows/stop': () => {
    stopShow();
    return OK;
  },
  'POST /api/schedules/run': b => {
    const sc = findSchedule(b.id);
    if (!sc) return notFound('Schedule not found');
    runOf(sc.id).last = Date.now();
    log('Run now:', sc.name);
    runSchedule(sc);
    return OK;
  },
  'POST /api/schedules/stop': b => {
    const sc = findSchedule(b.id);
    if (!sc) return notFound('Schedule not found');
    stopSchedule(sc);
    return OK;
  },
  'POST /api/live/start': b => ({ ok: startLive(b) }),
  'POST /api/live/sync': b => {
    if (live) liveSeek(+b.position || 0);
    return { ok: !!live };
  },
  'POST /api/live/stop': b => {
    if (live) {
      log('Live light effects stopped');
      stopLive(b.restore !== false, !!b.ended);
    }
    return OK;
  }
};
const json = (res, code, obj) => {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
};
const parseJson = raw => {
  try {
    return JSON.parse(raw || '{}');
  } catch {
    return {};
  }
};
/* Pass a request straight through to Govee using the stored key (the app uses this to list lights and scenes). */
async function passThrough(req, res, raw) {
  if (!cfg.key) return json(res, 400, { message: 'No API key set on the server yet' });
  const target = req.url.slice(2),
    b = raw ? parseJson(raw) : undefined;
  count(b && b.payload && b.payload.device);
  const r = await fetch(GOVEE + target, {
    method: req.method,
    headers: goveeHeaders(),
    body: raw ? raw : undefined,
    signal: AbortSignal.timeout(20000)
  });
  if (!r.ok) log('Govee request failed:', target.split('?')[0], '(status ' + r.status + ')');
  res.writeHead(r.status, { 'Content-Type': 'application/json' });
  res.end(await r.text());
}
const SONG_TYPES = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac'
};
/* Song upload for scheduled shows. */
function saveSong(url, buf) {
  const name = path.basename(decodeURIComponent(url.slice(11))).replace(/[\\/:*?"<>|]/g, '_');
  fs.mkdirSync(SONGS, { recursive: true });
  fs.writeFileSync(path.join(SONGS, name), buf);
  log(`Song uploaded: ${name} (${(buf.length / 1048576).toFixed(1)} MB)`);
  return { file: name };
}
async function handle(req, res) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const buf = Buffer.concat(chunks),
    url = req.url.split('?')[0],
    isSong = url.startsWith('/api/songs/'),
    raw = isSong ? '' : buf.toString();

  if (url === '/' || url === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(fs.readFileSync(path.join(__dirname, 'index.html')));
  }
  if (url.startsWith('/g/')) return passThrough(req, res, raw);
  if (isSong && req.method === 'PUT') return json(res, 200, saveSong(url, buf));
  if (isSong && req.method === 'GET') {
    const file = path.join(SONGS, path.basename(decodeURIComponent(url.slice(11))));
    if (!fs.existsSync(file)) return json(res, 404, { error: 'That song is not on the PC' });
    res.writeHead(200, { 'Content-Type': SONG_TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream' });
    return res.end(fs.readFileSync(file));
  }

  const route = routes[req.method + ' ' + url] || routes['* ' + url];
  if (!route) return json(res, 404, { error: 'Not found' });
  const answer = await route(parseJson(raw));
  if (answer && answer.status) {
    const { status, ...rest } = answer;
    return json(res, status, rest);
  }
  json(res, 200, answer);
}
/* A stray error in one part (a bad reply from Govee, say) is logged and the server keeps running, so schedules
   are not lost. If it ever does stop, start-lumalink.bat starts it again. */
process.on('uncaughtException', e => log('Unexpected error (the server kept running):', (e && e.stack) || e));
process.on('unhandledRejection', e => log('Unexpected error (the server kept running):', (e && e.stack) || e));
let leaving = false;
function leave(why) {
  if (leaving) return;
  leaving = true;
  try {
    clearTimeout(saveT);
    writeNow(true); // write any change that was still waiting
  } catch (e) {
    log('WARNING: could not save on the way out:', e.message);
  }
  log('LumaLink stopped' + (why ? ' (' + why + ')' : ''));
  process.exit(0);
}
['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'].forEach(sig => process.on(sig, () => leave(sig)));
const web = http.createServer((req, res) =>
  handle(req, res).catch(e => {
    log('Request failed:', req.url.split('?')[0], '-', e.message);
    json(res, 500, { error: e.message });
  })
);
web.on('error', e => {
  if (e.code === 'EADDRINUSE') {
    log(`Port ${PORT} is already in use. Is LumaLink already running? Close the other window, or start this one with another port.`);
    process.exit(2); // tells start-lumalink.bat not to try again
  }
  log('The web server stopped:', e.message);
  process.exit(1);
});
web.listen(PORT, '0.0.0.0', () => {
  log(`LumaLink is running. Open  http://localhost:${PORT}  on this PC`);
  ifaces().forEach(a => log(`From a phone or other device on your Wi-Fi:  http://${a}:${PORT}`));
  log(
    `Loaded saved settings: ${cfg.schedules.length} schedule(s), ${(cfg.groups || []).length} group(s), ${(cfg.shows || []).length} show(s)`
  );
  log(
    cfg.key
      ? 'Govee API key found, loading your lights...'
      : 'No Govee API key yet. Open the app and enter it.'
  );
  logSchedules();
  if (cfg.key) refreshDevices();
  scan(); // look for lights on the local network as soon as the server starts, even before local control is switched on
  // lights are often slow to join the Wi-Fi after the PC starts, so look again shortly after startup
  [45000, 120000].forEach(t => setTimeout(() => scan(), t));
  setInterval(() => cfg.key && refreshDevices(), 30 * 60000);
  setInterval(() => scan(), 10 * 60000);
  setInterval(tick, 1000);
  dailyBackup();
  setInterval(dailyBackup, 60 * 60000);
});
