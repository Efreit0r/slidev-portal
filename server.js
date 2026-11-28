'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const express = require('express');
const session = require('express-session');
const multer = require('multer');
const nodemailer = require('nodemailer');
const AdmZip = require('adm-zip');

const ROOT = __dirname;
const DATA = path.join(ROOT, 'data');
const DECKS = path.join(DATA, 'decks');
const BUILDS = path.join(DATA, 'builds');
const TMP = path.join(DATA, 'tmp');
const PDFS = path.join(DATA, 'pdfs');
const ASSIGNMENT_FILES = path.join(DATA, 'assignment-files');
const CLI = path.join(ROOT, 'node_modules', '@slidev', 'cli', 'bin', 'slidev.mjs');

const PORT = Number(process.env.PORT || 9010);
const HOST = process.env.HOST || '127.0.0.1';
const BASE_URL = process.env.BASE_URL || '';

for (const dir of [DATA, DECKS, BUILDS, TMP, PDFS, ASSIGNMENT_FILES]) {
  fs.mkdirSync(dir, { recursive: true });
}

function readOrCreateSecret(file, bytes) {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch (e) {
    const value = crypto.randomBytes(bytes).toString('hex');
    fs.writeFileSync(file, value, { mode: 0o600 });
    return value;
  }
}

const sessionSecret = readOrCreateSecret(path.join(DATA, 'session-secret'), 32);

const PUBLIC_URL = process.env.PUBLIC_URL || `http://localhost:${PORT}`;
const USERS_FILE = path.join(DATA, 'users.json');
const MAIL_FILE = path.join(DATA, 'mail.json');
const users = new Map();

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { salt, hash };
}

function verifyPassword(user, password) {
  if (!user) return false;
  const expected = Buffer.from(user.hash, 'hex');
  const actual = crypto.scryptSync(password, user.salt, 64);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function saveUsers() {
  const list = [...users.values()];
  fs.writeFileSync(USERS_FILE, JSON.stringify(list, null, 2), { mode: 0o600 });
}

function loadUsers() {
  if (fs.existsSync(USERS_FILE)) {
    try {
      const list = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
      for (const user of list) {
        if (user && user.username) users.set(user.username, user);
      }
      return;
    } catch (e) {
      console.error('Не удалось прочитать users.json:', e.message);
    }
  }
  const authFile = path.join(DATA, 'auth.json');
  let admin = null;
  if (fs.existsSync(authFile)) {
    try {
      const legacy = JSON.parse(fs.readFileSync(authFile, 'utf8'));
      admin = {
        username: legacy.username,
        fullName: 'Администратор',
        email: '',
        role: 'admin',
        salt: legacy.salt,
        hash: legacy.hash,
        createdAt: new Date().toISOString(),
      };
    } catch (e) {}
  }
  if (!admin) {
    const username = process.env.PORTAL_USER || 'admin';
    const password = process.env.PORTAL_PASSWORD || 'admin';
    const { salt, hash } = hashPassword(password);
    admin = {
      username,
      fullName: 'Администратор',
      email: '',
      role: 'admin',
      salt,
      hash,
      createdAt: new Date().toISOString(),
    };
  }
  users.set(admin.username, admin);
  saveUsers();
}

function findUser(username) {
  return users.get(username) || null;
}

function currentUser(req) {
  return req.session && req.session.user ? findUser(req.session.user) : null;
}

function isValidUsername(username) {
  return /^[A-Za-z0-9._-]{3,32}$/.test(username);
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

let mailConfig = null;
try {
  mailConfig = JSON.parse(fs.readFileSync(MAIL_FILE, 'utf8'));
} catch (e) {}

let mailTransport = null;
if (mailConfig && mailConfig.host && mailConfig.user) {
  mailTransport = nodemailer.createTransport({
    host: mailConfig.host,
    port: Number(mailConfig.port) || 465,
    secure: mailConfig.secure !== false,
    auth: { user: mailConfig.user, pass: mailConfig.pass },
  });
}

function mailConfigured() {
  return !!mailTransport;
}

async function sendCredentialsEmail(user, password) {
  if (!mailTransport) throw new Error('SMTP не настроен');
  const from = mailConfig.from || mailConfig.user;
  const name = user.fullName || user.username;
  const subject = 'Доступ к порталу презентаций Slidev';
  const text = `Здравствуйте, ${name}!

Вам создан доступ к порталу презентаций Slidev.

Адрес портала: ${PUBLIC_URL}
Логин: ${user.username}
Пароль: ${password}

После входа рекомендуем сменить пароль в разделе «Аккаунт».

-- 
Портал презентаций Slidev`;
  const html = `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.6;color:#1f2933">
<p>Здравствуйте, ${escapeHtml(name)}!</p>
<p>Вам создан доступ к порталу презентаций Slidev.</p>
<table style="border-collapse:collapse;margin:16px 0">
<tr><td style="padding:4px 12px 4px 0;color:#64748b">Адрес</td><td><a href="${PUBLIC_URL}">${PUBLIC_URL}</a></td></tr>
<tr><td style="padding:4px 12px 4px 0;color:#64748b">Логин</td><td><b>${escapeHtml(user.username)}</b></td></tr>
<tr><td style="padding:4px 12px 4px 0;color:#64748b">Пароль</td><td><b>${escapeHtml(password)}</b></td></tr>
</table>
<p>После входа рекомендуем сменить пароль в разделе «Аккаунт».</p>
<p style="color:#64748b;font-size:13px">— Портал презентаций Slidev</p>
</div>`;
  return mailTransport.sendMail({ from, to: user.email, subject, text, html });
}

loadUsers();

const GROUPS_FILE = path.join(DATA, 'groups.json');
const DECK_GROUPS_FILE = path.join(DATA, 'deck-groups.json');
const DECK_OWNERS_FILE = path.join(DATA, 'deck-owners.json');
let groups = [];
let deckGroups = {};
let deckOwners = {};

function saveGroups() {
  fs.writeFileSync(GROUPS_FILE, JSON.stringify(groups, null, 2), { mode: 0o600 });
  try { fs.chmodSync(GROUPS_FILE, 0o600); } catch (e) {}
}

function saveDeckGroups() {
  fs.writeFileSync(DECK_GROUPS_FILE, JSON.stringify(deckGroups, null, 2), { mode: 0o600 });
  try { fs.chmodSync(DECK_GROUPS_FILE, 0o600); } catch (e) {}
}

function loadGroups() {
  try {
    const list = JSON.parse(fs.readFileSync(GROUPS_FILE, 'utf8'));
    if (Array.isArray(list)) {
      groups = list.filter((g) => g && typeof g.id === 'string' && typeof g.name === 'string');
    }
  } catch (e) {}
  const admin = primaryAdmin();
  let changed = false;
  for (const group of groups) {
    if (!group.owner && admin) {
      group.owner = admin.username;
      changed = true;
    }
  }
  if (changed) saveGroups();
  try {
    const map = JSON.parse(fs.readFileSync(DECK_GROUPS_FILE, 'utf8'));
    if (map && typeof map === 'object' && !Array.isArray(map)) {
      for (const [slug, groupId] of Object.entries(map)) {
        if (typeof slug === 'string' && typeof groupId === 'string') deckGroups[slug] = groupId;
      }
    }
  } catch (e) {}
}

function findGroup(id) {
  return groups.find((group) => group.id === id) || null;
}

function normalizeGroupName(name) {
  return String(name || '').trim().replace(/\s+/g, ' ').slice(0, 80);
}

function groupNameExists(name, exceptId, owner) {
  const needle = name.toLocaleLowerCase('ru');
  return groups.some((group) => group.id !== exceptId && group.owner === owner && group.name.toLocaleLowerCase('ru') === needle);
}

function primaryAdmin() {
  const admins = [...users.values()].filter((user) => user.role === 'admin');
  admins.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
  return admins[0] || null;
}

function saveDeckOwners() {
  fs.writeFileSync(DECK_OWNERS_FILE, JSON.stringify(deckOwners, null, 2), { mode: 0o600 });
  try { fs.chmodSync(DECK_OWNERS_FILE, 0o600); } catch (e) {}
}

function loadDeckOwners() {
  try {
    const map = JSON.parse(fs.readFileSync(DECK_OWNERS_FILE, 'utf8'));
    if (map && typeof map === 'object' && !Array.isArray(map)) {
      for (const [slug, owner] of Object.entries(map)) {
        if (typeof slug === 'string' && typeof owner === 'string') deckOwners[slug] = owner;
      }
    }
  } catch (e) {}
  const admin = primaryAdmin();
  let changed = false;
  for (const deck of listDecks()) {
    if (!deckOwners[deck.slug] && admin) {
      deckOwners[deck.slug] = admin.username;
      changed = true;
    }
  }
  for (const slug of Object.keys(deckOwners)) {
    if (!deckExists(slug)) {
      delete deckOwners[slug];
      changed = true;
    }
  }
  if (changed) saveDeckOwners();
}

loadGroups();
loadDeckOwners();

const SHARES_FILE = path.join(DATA, 'shares.json');
const shares = new Map();

function loadShares() {
  try {
    const list = JSON.parse(fs.readFileSync(SHARES_FILE, 'utf8'));
    for (const share of list) {
      if (share && share.token && share.slug) shares.set(share.token, share);
    }
  } catch (e) {}
}

function saveShares() {
  const list = [...shares.values()];
  fs.writeFileSync(SHARES_FILE, JSON.stringify(list, null, 2), { mode: 0o600 });
}

function pruneShares() {
  const now = Date.now();
  let changed = false;
  for (const [token, share] of shares) {
    if (share.expiresAt && Date.parse(share.expiresAt) <= now) {
      shares.delete(token);
      changed = true;
    }
  }
  if (changed) saveShares();
}

const VISITS_FILE = path.join(DATA, 'visits.json');
let visits = { total: 0, days: {} };

function loadVisits() {
  try {
    const data = JSON.parse(fs.readFileSync(VISITS_FILE, 'utf8'));
    if (!data || typeof data !== 'object') return;
    if (data.days && typeof data.days === 'object' && !Array.isArray(data.days)) {
      for (const [day, count] of Object.entries(data.days)) {
        if (/^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(Number(count))) {
          visits.days[day] = Math.max(0, Math.floor(Number(count)));
        }
      }
    }
    const sum = Object.values(visits.days).reduce((total, count) => total + count, 0);
    visits.total = Number.isFinite(Number(data.total)) ? Math.max(0, Math.floor(Number(data.total))) : sum;
  } catch (e) {}
}

function saveVisits() {
  try {
    fs.writeFileSync(VISITS_FILE, JSON.stringify(visits, null, 2), { mode: 0o600 });
    try { fs.chmodSync(VISITS_FILE, 0o600); } catch (e) {}
  } catch (e) {
    console.error('Не удалось сохранить статистику посещений:', e.message);
  }
}

function localDayKey(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function trackDeckView(req) {
  if (req.method !== 'GET') return;
  const ua = String(req.headers['user-agent'] || '');
  if (!ua || /bot|crawler|spider|headless|phantom|preview|facebookexternalhit|telegrambot|slurp|bingpreview|curl|wget|python/i.test(ua)) return;
  const accept = String(req.headers.accept || '');
  if (accept && !accept.includes('text/html')) return;
  const purpose = String(req.headers['sec-purpose'] || req.headers.purpose || '');
  if (/prefetch|prerender/i.test(purpose)) return;
  const day = localDayKey();
  visits.total = (Number(visits.total) || 0) + 1;
  visits.days[day] = (Number(visits.days[day]) || 0) + 1;
  saveVisits();
}

function addDays(date, days) {
  const result = new Date(date);
  result.setDate(result.getDate() + days);
  return result;
}

function visitStats() {
  const now = new Date();
  const daily = [];
  let month = 0;
  for (let i = 29; i >= 0; i--) {
    const date = addDays(now, -i);
    const key = localDayKey(date);
    const count = Number(visits.days[key]) || 0;
    month += count;
    daily.push({ key, label: date.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' }), count });
  }

  const monthly = [];
  let half = 0;
  for (let i = 5; i >= 0; i--) {
    const date = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const prefix = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
    let count = 0;
    for (const [key, value] of Object.entries(visits.days)) {
      if (key.startsWith(prefix + '-')) count += Number(value) || 0;
    }
    half += count;
    monthly.push({ key: prefix, label: date.toLocaleDateString('ru-RU', { month: 'short' }), count });
  }

  return {
    all: Number(visits.total) || 0,
    half,
    month,
    daily,
    monthly,
  };
}

function visitStatsHtml() {
  const stats = visitStats();
  const dailyMax = Math.max(1, ...stats.daily.map((item) => item.count));
  const monthlyMax = Math.max(1, ...stats.monthly.map((item) => item.count));
  const format = (value) => Number(value).toLocaleString('ru-RU');
  const bar = (item, max) => {
    const height = Math.round((item.count / max) * 100);
    return `<span class="vbar" style="--h:${height}%" data-label="${escapeHtml(item.label)} · ${format(item.count)}"><i></i></span>`;
  };
  const dailyBars = stats.daily.map((item) => bar(item, dailyMax)).join('');
  const monthlyBars = stats.monthly.map((item) => bar(item, monthlyMax)).join('');

  return `<section class="card visit-stats">
  <h2>Активность посещения</h2>
  <p class="visit-note">Просмотры презентаций на портале. Счётчик ведётся с момента запуска сайта.</p>
  <div class="visit-nums">
    <div class="visit-num"><b>${format(stats.all)}</b><span>за всё время</span></div>
    <div class="visit-num"><b>${format(stats.half)}</b><span>за полгода</span></div>
    <div class="visit-num"><b>${format(stats.month)}</b><span>за месяц</span></div>
  </div>
  <div class="visit-charts">
    <div class="visit-chart">
      <h3>По дням · последние 30 дней</h3>
      <div class="vbars">${dailyBars}</div>
    </div>
    <div class="visit-chart">
      <h3>По месяцам · последние 6 месяцев</h3>
      <div class="vbars monthly">${monthlyBars}</div>
    </div>
  </div>
</section>`;
}

loadVisits();

function shareForSlug(slug) {
  for (const share of shares.values()) {
    if (share.slug === slug) return share;
  }
  return null;
}

function validShareToken(token, slug) {
  const share = token ? shares.get(token) : null;
  if (!share) return null;
  if (slug && share.slug !== slug) return null;
  if (share.startsAt && Date.parse(share.startsAt) > Date.now()) return null;
  if (share.expiresAt && Date.parse(share.expiresAt) <= Date.now()) {
    shares.delete(token);
    saveShares();
    return null;
  }
  return share;
}

function getCookie(req, name) {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    if (part.slice(0, index).trim() === name) {
      try {
        return decodeURIComponent(part.slice(index + 1).trim());
      } catch (e) {
        return part.slice(index + 1).trim();
      }
    }
  }
  return null;
}

function findShareForRequest(req, slug) {
  const raw = getCookie(req, 'slidev.share');
  if (!raw) return null;
  for (const token of raw.split(',')) {
    const share = validShareToken(token.trim(), slug);
    if (share) return share;
  }
  return null;
}

loadShares();
pruneShares();

const ASSIGNMENTS_FILE = path.join(DATA, 'assignments.json');
let assignments = {};

function saveAssignments() {
  fs.writeFileSync(ASSIGNMENTS_FILE, JSON.stringify(assignments, null, 2), { mode: 0o600 });
  try { fs.chmodSync(ASSIGNMENTS_FILE, 0o600); } catch (e) {}
}

function loadAssignments() {
  try {
    const map = JSON.parse(fs.readFileSync(ASSIGNMENTS_FILE, 'utf8'));
    if (map && typeof map === 'object' && !Array.isArray(map)) {
      assignments = map;
    }
  } catch (e) {}
}

function assignmentFor(slug) {
  const entry = assignments[slug];
  if (!entry || typeof entry !== 'object') return null;
  return entry;
}

function assignmentFilesDir(slug) {
  return path.join(ASSIGNMENT_FILES, slug);
}

function storedNameSafe(name) {
  return String(name || '').replace(/[^A-Za-z0-9._-]/g, '');
}

function assignmentFilePath(slug, storedName) {
  const safe = storedNameSafe(storedName);
  if (!safe) return null;
  const dir = assignmentFilesDir(slug);
  const target = path.join(dir, safe);
  if (path.dirname(target) !== dir) return null;
  return target;
}

loadAssignments();

const SITES_FILE = path.join(DATA, 'sites.json');
let sites = {};

function loadSites() {
  try {
    const map = JSON.parse(fs.readFileSync(SITES_FILE, 'utf8'));
    if (map && typeof map === 'object' && !Array.isArray(map)) {
      sites = map;
    }
  } catch (e) {}
  let changed = false;
  for (const site of Object.values(sites)) {
    if (Array.isArray(site.published)) {
      const obj = {};
      for (const slug of site.published) obj[slug] = null;
      site.published = obj;
      changed = true;
    }
  }
  if (changed) saveSites();
}

function saveSites() {
  fs.writeFileSync(SITES_FILE, JSON.stringify(sites, null, 2), { mode: 0o600 });
  try { fs.chmodSync(SITES_FILE, 0o600); } catch (e) {}
}

const RESERVED_SLUGS = new Set([
  'login', 'logout', 'account', 'groups', 'admin', 'share', 'watch', 'p',
  'decks', 'status', 'healthz', 'sites', 'upload', 'static', 'assets',
]);

function normalizeSiteSlug(input) {
  return String(input || '')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

function findSite(slug) {
  if (!slug) return null;
  const needle = String(slug).toLowerCase();
  for (const site of Object.values(sites)) {
    if (site && String(site.slug).toLowerCase() === needle) return site;
  }
  return null;
}

function siteDecks(site) {
  const out = [];
  if (!site || !Array.isArray(site.modules)) return out;
  for (const mod of site.modules) {
    for (const slug of mod.decks || []) {
      if (typeof slug === 'string' && !out.includes(slug)) out.push(slug);
    }
  }
  return out;
}

function sitePublishedSet(site) {
  const set = new Set();
  const raw = site && site.published;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return set;
  const now = Date.now();
  let changed = false;
  for (const [slug, until] of Object.entries(raw)) {
    if (until && Date.parse(until) <= now) {
      delete raw[slug];
      changed = true;
    } else {
      set.add(slug);
    }
  }
  if (changed) saveSites();
  return set;
}

function sitePublishedInfo(site, slug) {
  const raw = site && site.published;
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && Object.prototype.hasOwnProperty.call(raw, slug)) {
    const until = raw[slug] || null;
    return { active: !(until && Date.parse(until) <= Date.now()), until };
  }
  return { active: false, until: null };
}

function sitesForDeck(slug) {
  return Object.values(sites).filter((site) => siteAllDecks(site).includes(slug));
}

function deckPublishedAnywhere(slug) {
  for (const site of Object.values(sites)) {
    if (sitePublishedSet(site).has(slug)) return true;
  }
  return false;
}

function canManageSite(user, site) {
  if (!user || !site) return false;
  if (user.role === 'admin') return true;
  return site.owner === user.username;
}

loadSites();

function decodeUploadName(name) {
  try {
    const decoded = Buffer.from(String(name || ''), 'latin1').toString('utf8');
    return decoded.includes('\uFFFD') ? String(name) : decoded;
  } catch (e) {
    return String(name || '');
  }
}

function safeSlug(input) {
  let slug = String(input || '')
    .normalize('NFC')
    .replace(/\.(md|markdown|zip)$/i, '')
    .replace(/[\s]+/g, '-')
    .replace(/[\/\\?%*:|"<>#\u0000-\u001f]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.\-]+|[.\-]+$/g, '')
    .slice(0, 120);
  if (!slug) slug = 'presentation-' + Date.now();
  return slug;
}

function isFileSafe(target) {
  try {
    return fs.statSync(target).isFile();
  } catch (e) {
    return false;
  }
}

function isDirSafe(target) {
  try {
    return fs.statSync(target).isDirectory();
  } catch (e) {
    return false;
  }
}

function findDeckEntry(slug) {
  const flat = path.join(DECKS, slug + '.md');
  if (isFileSafe(flat)) return { type: 'file', entry: flat, dir: DECKS };
  const dir = path.join(DECKS, slug);
  if (isDirSafe(dir)) {
    for (const name of ['slides.md', 'presentation.md', 'index.md']) {
      const candidate = path.join(dir, name);
      if (isFileSafe(candidate)) return { type: 'project', entry: candidate, dir };
    }
    let found = null;
    try {
      found = fs.readdirSync(dir).find((name) => isFileSafe(path.join(dir, name)) && /\.(md|markdown)$/i.test(name));
    } catch (e) {}
    if (found) return { type: 'project', entry: path.join(dir, found), dir };
  }
  return null;
}

function deckPath(slug) {
  const deck = findDeckEntry(slug);
  return deck ? deck.entry : path.join(DECKS, slug + '.md');
}

function deckExists(slug) {
  return !!findDeckEntry(slug);
}

function removeDeckFiles(slug) {
  try { fs.rmSync(path.join(DECKS, slug + '.md'), { force: true }); } catch (e) {}
  try { fs.rmSync(path.join(DECKS, slug), { recursive: true, force: true }); } catch (e) {}
}

function copyDirRecursive(source, target) {
  fs.mkdirSync(target, { recursive: true });
  for (const item of fs.readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, item.name);
    const to = path.join(target, item.name);
    if (item.isDirectory()) copyDirRecursive(from, to);
    else if (item.isFile()) fs.copyFileSync(from, to);
  }
}

function ensureProjectViteConfig(dir) {
  for (const name of ['vite.config.js', 'vite.config.mjs', 'vite.config.ts', 'vite.config.mts']) {
    if (fs.existsSync(path.join(dir, name))) return;
  }
  const allowPath = path.join(ROOT, 'node_modules').replace(/\\/g, '/');
  const config = `import { defineConfig } from 'vite'

export default defineConfig({
  server: {
    fs: {
      allow: ['${allowPath}'],
    },
  },
})
`;
  try {
    fs.writeFileSync(path.join(dir, 'vite.config.ts'), config);
  } catch (e) {}
}

function extractZipProject(zipPath, slug) {
  const zip = new AdmZip(zipPath);
  const tmp = fs.mkdtempSync(path.join(TMP, 'zip-'));
  const maxTotal = 350 * 1024 * 1024;
  let total = 0;
  try {
    for (const entry of zip.getEntries()) {
      const raw = String(entry.entryName || '').replace(/\\/g, '/');
      if (!raw || raw.endsWith('/')) continue;
      if (raw.startsWith('/') || raw.split('/').includes('..')) continue;
      if (raw.startsWith('__MACOSX/') || /(^|\/)\.DS_Store$/.test(raw)) continue;
      const mode = (entry.attr >>> 16) & 0o170000;
      if (mode === 0o120000) continue;
      total += Number(entry.header && entry.header.size) || 0;
      if (total > maxTotal) throw new Error('Архив слишком большой после распаковки');
      const dest = path.join(tmp, raw);
      const rel = path.relative(tmp, dest);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, entry.getData());
    }

    const candidates = [];
    (function walk(dir, depth) {
      if (depth > 4) return;
      let items = [];
      try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
      for (const item of items) {
        if (item.name === 'node_modules' || item.name.startsWith('.')) continue;
        const full = path.join(dir, item.name);
        if (item.isDirectory()) walk(full, depth + 1);
        else if (item.isFile() && /\.(md|markdown)$/i.test(item.name)) {
          candidates.push({
            name: item.name.toLowerCase(),
            dir,
            depth: path.relative(tmp, full).split(path.sep).length,
          });
        }
      }
    })(tmp, 0);

    if (!candidates.length) throw new Error('В архиве не найден .md файл презентации');
    const preferred = ['slides.md', 'presentation.md', 'index.md'];
    candidates.sort((a, b) => {
      const ai = preferred.indexOf(a.name);
      const bi = preferred.indexOf(b.name);
      const av = ai === -1 ? 99 : ai;
      const bv = bi === -1 ? 99 : bi;
      if (av !== bv) return av - bv;
      return a.depth - b.depth;
    });

    const projectRoot = candidates[0].dir;
    const dest = path.join(DECKS, slug);
    removeDeckFiles(slug);
    if (projectRoot === tmp) {
      fs.renameSync(tmp, dest);
    } else {
      fs.mkdirSync(dest, { recursive: true });
      copyDirRecursive(projectRoot, dest);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    ensureProjectViteConfig(dest);
    if (!findDeckEntry(slug)) throw new Error('В архиве не найден файл презентации');
  } catch (e) {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e2) {}
    if (e.message === 'В архиве не найден файл презентации') {
      try { fs.rmSync(path.join(DECKS, slug), { recursive: true, force: true }); } catch (e2) {}
    }
    throw e;
  }
}

function buildDir(slug) {
  return path.join(BUILDS, slug);
}

function statusPath(slug) {
  return path.join(buildDir(slug), '.portal-status.json');
}

function readStatus(slug) {
  try {
    return JSON.parse(fs.readFileSync(statusPath(slug), 'utf8'));
  } catch (e) {
    return { status: fs.existsSync(path.join(buildDir(slug), 'index.html')) ? 'ok' : 'none' };
  }
}

function writeStatus(slug, data) {
  fs.mkdirSync(buildDir(slug), { recursive: true });
  fs.writeFileSync(statusPath(slug), JSON.stringify({ ...data, updatedAt: new Date().toISOString() }, null, 2));
}

const BUILD_STATS_FILE = path.join(DATA, 'build-stats.json');
let buildDurations = [];
try {
  const stats = JSON.parse(fs.readFileSync(BUILD_STATS_FILE, 'utf8'));
  if (Array.isArray(stats.durations)) buildDurations = stats.durations.filter((n) => Number.isFinite(n) && n > 0);
} catch (e) {}

function saveBuildStats() {
  fs.writeFileSync(BUILD_STATS_FILE, JSON.stringify({ durations: buildDurations.slice(-50) }, null, 2), { mode: 0o600 });
}

function averageBuildMs() {
  if (!buildDurations.length) return 20000;
  const recent = buildDurations.slice(-10);
  return Math.round(recent.reduce((sum, value) => sum + value, 0) / recent.length);
}

function estimateBuildMs(slug) {
  const status = readStatus(slug);
  if (status) {
    if (Number.isFinite(status.durationMs) && status.durationMs > 0) return status.durationMs;
    if (Number.isFinite(status.estimatedMs) && status.estimatedMs > 0) return status.estimatedMs;
  }
  return averageBuildMs();
}

function formatDuration(ms) {
  const seconds = Math.max(0, Math.round(Number(ms) / 1000));
  if (seconds < 60) return seconds + ' сек';
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return minutes + ' мин' + (rest ? ' ' + rest + ' сек' : '');
}

function formatShareTime(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function stripAnsi(value) {
  return String(value || '').replace(/\u001b\[[0-9;]*m/g, '');
}

function extractBuildError(stdout, stderr, fallback) {
  const text = stripAnsi([stderr || '', stdout || ''].join('\n'));
  const lines = text.split('\n').map((line) => line.trimEnd()).filter(Boolean);
  const primary = lines.filter((line) =>
    /UNRESOLVED_IMPORT|Could not resolve|Module not found|Build failed|ENOENT|SyntaxError|ParseError|Transform failed|Unknown layout/i.test(line)
  );
  const secondary = lines.filter((line) => /\b(error|failed)\b/i.test(line) && !/^\s*at\s/.test(line));
  const picked = [...new Set([...primary, ...secondary])].slice(0, 12);
  return (picked.length ? picked.join('\n') : lines.slice(-10).join('\n')) || fallback || 'build failed';
}

function extractTitle(slug) {
  try {
    const text = fs.readFileSync(deckPath(slug), 'utf8').slice(0, 8192);
    const title = text.match(/^\s*title:\s*(.+?)\s*$/m);
    if (title) return title[1].replace(/["']/g, '').trim();
    const heading = text.match(/^\s*#\s+(.+?)\s*$/m);
    if (heading) return heading[1].replace(/[*_`]/g, '').trim();
  } catch (e) {}
  return slug;
}

function deckRouterMode(slug) {
  try {
    const text = fs.readFileSync(deckPath(slug), 'utf8').slice(0, 8192);
    const frontmatter = text.match(/^(?:\uFEFF)?---\r?\n([\s\S]*?)\r?\n---/);
    if (frontmatter) {
      const mode = frontmatter[1].match(/^\s*routerMode:\s*['"]?(history|hash)['"]?\s*$/mi);
      if (mode) return mode[1].toLowerCase();
    }
  } catch (e) {}
  return 'history';
}

function presenterToken(slug) {
  return crypto.createHmac('sha256', sessionSecret).update('presenter:' + slug).digest('hex').slice(0, 32);
}

function presenterTokenMatches(slug, value) {
  if (typeof value !== 'string' || !value) return false;
  const expected = Buffer.from(presenterToken(slug));
  const actual = Buffer.from(value);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function presenterUrl(slug) {
  const base = '/p/' + encodeURIComponent(slug) + '/';
  const token = presenterToken(slug);
  return deckRouterMode(slug) === 'hash'
    ? `${base}?presenter=${token}#/presenter`
    : `${base}presenter/1?presenter=${token}`;
}

function injectPresenterGuard(html, slug) {
  const base = '/p/' + encodeURIComponent(slug) + '/';
  const target = deckRouterMode(slug) === 'hash' ? base + '#/1' : base + '1';
  const guard = `<style>button[title="Presenter Mode"]{display:none!important}</style><script data-presenter-guard>(function(){var target=${JSON.stringify(target)},base=${JSON.stringify(base.replace(/\/$/, ''))};function blocked(u){try{var x=new URL(u,location.href),p=x.pathname,h=x.hash,rest=p.indexOf(base)===0?p.slice(base.length):p;rest=rest.replace(/^\\//,'');return /^presenter(\\/|$)/.test(rest)||/^notes(\\/|$)/.test(rest)||h==='#/presenter'||h.indexOf('#/presenter/')===0||h==='#/notes'||h.indexOf('#/notes/')===0}catch(e){return false}}function check(){if(blocked(location.href))location.replace(target)}var push=history.pushState;history.pushState=function(s,t,u){if(u&&blocked(u)){location.replace(target);return}return push.apply(this,arguments)};var replace=history.replaceState;history.replaceState=function(s,t,u){if(u&&blocked(u)){location.replace(target);return}return replace.apply(this,arguments)};check();addEventListener('hashchange',check);addEventListener('popstate',check);var block={'o':1,'\`':1,'g':1,'p':1,'c':1,'i':1};addEventListener('keydown',function(e){var k=(e.key||'').toLowerCase();if(block[k]&&!e.ctrlKey&&!e.metaKey&&!e.altKey){e.stopImmediatePropagation();e.preventDefault()}},true)})()</script>`;
  return html.includes('data-presenter-guard') ? html : html.replace('</head>', guard + '</head>');
}

const pdfJobs = new Map();

function pdfPath(slug) {
  return path.join(PDFS, slug + '.pdf');
}

function removePdf(slug) {
  try { fs.rmSync(pdfPath(slug), { force: true }); } catch (e) {}
}

function generatePdf(slug) {
  if (pdfJobs.has(slug)) return pdfJobs.get(slug);
  const target = pdfPath(slug);
  const job = new Promise((resolve, reject) => {
    fs.mkdirSync(PDFS, { recursive: true });
    const output = path.join(TMP, 'pdf-' + slug + '-' + Date.now() + '.pdf');
    const env = {
      ...process.env,
      NODE_ENV: 'development',
      ...(process.env.PLAYWRIGHT_BROWSERS_PATH ? { PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH } : {}),
    };
    execFile(
      process.execPath,
      [CLI, 'export', deckPath(slug), '--format', 'pdf', '--output', output, '--timeout', '90000'],
      { cwd: ROOT, maxBuffer: 20 * 1024 * 1024, env },
      (err, stdout, stderr) => {
        if (err) {
          try { fs.rmSync(output, { force: true }); } catch (e) {}
          reject(new Error(extractBuildError(stdout, stderr, err.message)));
          return;
        }
        try {
          fs.renameSync(output, target);
          resolve(target);
        } catch (e) {
          try { fs.rmSync(output, { force: true }); } catch (e2) {}
          reject(e);
        }
      }
    );
  });
  const tracked = job.finally(() => pdfJobs.delete(slug));
  pdfJobs.set(slug, tracked);
  return tracked;
}

function listDecks() {
  let names = [];
  try {
    names = fs.readdirSync(DECKS);
  } catch (e) {
    return [];
  }
  const slugs = new Set();
  for (const name of names) {
    if (name.startsWith('.')) continue;
    const full = path.join(DECKS, name);
    if (isFileSafe(full) && /\.(md|markdown)$/i.test(name)) {
      slugs.add(name.replace(/\.(md|markdown)$/i, ''));
    } else if (isDirSafe(full)) {
      const deck = findDeckEntry(name);
      if (deck && deck.type === 'project') slugs.add(name);
    }
  }
  return [...slugs]
    .map((slug) => {
      const deck = findDeckEntry(slug);
      let updatedAt = new Date(0);
      if (deck) {
        try { updatedAt = fs.statSync(deck.entry).mtime; } catch (e) {}
        if (deck.type === 'project') {
          try {
            const dirTime = fs.statSync(deck.dir).mtime;
            if (dirTime > updatedAt) updatedAt = dirTime;
          } catch (e) {}
        }
      }
      return {
        slug,
        title: extractTitle(slug),
        updatedAt,
        status: readStatus(slug),
        groupId: deckGroups[slug] || null,
      };
    })
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

function deckOwner(slug) {
  return deckOwners[slug] || null;
}

function canManageDeck(user, slug) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  return deckOwner(slug) === user.username;
}

function visibleDecksFor(user) {
  const all = listDecks();
  if (!user || user.role === 'admin') return all;
  return all.filter((deck) => deckOwner(deck.slug) === user.username);
}

function canManageGroup(user, groupId) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  const group = findGroup(groupId);
  return !!group && group.owner === user.username;
}

function visibleGroupsFor(user) {
  if (!user || user.role === 'admin') return groups;
  return groups.filter((group) => group.owner === user.username);
}

const queue = [];
let building = false;

function enqueueBuild(slug) {
  let added = false;
  if (!queue.includes(slug) && !(building && currentSlug === slug)) {
    queue.push(slug);
    added = true;
  }
  if (added && building) {
    writeStatus(slug, { status: 'queued', queuedAt: new Date().toISOString(), estimatedMs: estimateBuildMs(slug) });
  }
  processQueue();
}

let currentSlug = null;

function processQueue() {
  if (building || queue.length === 0) return;
  building = true;
  currentSlug = queue.shift();
  const slug = currentSlug;
  const source = deckPath(slug);
  const out = buildDir(slug);
  const startedAt = new Date();
  const estimateMs = estimateBuildMs(slug);

  try {
    fs.rmSync(out, { recursive: true, force: true });
  } catch (e) {}
  removePdf(slug);
  writeStatus(slug, { status: 'building', error: null, startedAt: startedAt.toISOString(), estimatedMs: estimateMs });

  execFile(
    process.execPath,
    [CLI, 'build', source, '--out', out, '--base', `${BASE_URL}/p/${encodeURIComponent(slug)}/`],
    { cwd: ROOT, maxBuffer: 20 * 1024 * 1024, env: { ...process.env, NODE_ENV: 'production' } },
    (err, stdout, stderr) => {
      const durationMs = Date.now() - startedAt.getTime();
      const timing = {
        startedAt: startedAt.toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs,
        estimatedMs: estimateMs,
      };
      if (err) {
        const detail = extractBuildError(stdout, stderr, err.message);
        writeStatus(slug, { status: 'error', error: detail, ...timing });
        console.error(`[build:${slug}] failed за ${formatDuration(durationMs)}\n${detail}`);
      } else {
        writeStatus(slug, { status: 'ok', error: null, ...timing });
        buildDurations.push(durationMs);
        saveBuildStats();
        console.log(`[build:${slug}] ok за ${formatDuration(durationMs)}`);
      }
      building = false;
      currentSlug = null;
      processQueue();
    }
  );
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);
app.use(express.urlencoded({ extended: false }));
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(ROOT, 'public')));
app.use(
  session({
    name: 'slidev.sid',
    secret: sessionSecret,
    resave: false,
    saveUninitialized: false,
    rolling: true,
    cookie: { httpOnly: true, sameSite: 'lax', maxAge: 7 * 24 * 60 * 60 * 1000, secure: false },
  })
);

const upload = multer({
  dest: TMP,
  limits: { fileSize: 60 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (/\.(md|markdown|zip)$/i.test(file.originalname)) cb(null, true);
    else cb(new Error('Можно загружать только .md или .zip до 60 МБ'));
  },
});

const assignmentUpload = multer({
  dest: TMP,
  limits: { fileSize: 60 * 1024 * 1024 },
});

function requireAuth(req, res, next) {
  const user = currentUser(req);
  const slug = req.params && req.params.slug;
  const allowPresenter = !!(slug && presenterTokenMatches(slug, req.query && req.query.presenter));
  req.allowPresenter = allowPresenter;
  const isPresenterPath =
    req.path === '/presenter' ||
    req.path.startsWith('/presenter/') ||
    req.path === '/notes' ||
    req.path.startsWith('/notes/');
  const denyPresenter = () =>
    res
      .status(403)
      .send(
        layout(
          'Только для докладчика',
          '<div class="card"><h1>Режим докладчика недоступен</h1><p>Откройте режим докладчика из панели управления презентациями.</p></div>',
          null
        )
      );
  if (user) {
    req.currentUser = user;
    if (isPresenterPath && !allowPresenter) return denyPresenter();
    return next();
  }
  if (slug) {
    const share = findShareForRequest(req, slug);
    if (share) {
      if (isPresenterPath && !allowPresenter) return denyPresenter();
      return next();
    }
    if (req.originalUrl.startsWith('/p/') && deckPublishedAnywhere(slug)) {
      if (isPresenterPath && !allowPresenter) return denyPresenter();
      return next();
    }
  }
  if (req.path.startsWith('/p/') || req.path.startsWith('/decks/')) {
    return res.redirect('/login?next=' + encodeURIComponent(req.originalUrl));
  }
  return res.redirect('/login');
}

function requireAdmin(req, res, next) {
  const user = currentUser(req);
  if (!user) return res.redirect('/login');
  if (user.role !== 'admin') {
    return res
      .status(403)
      .send(layout('Доступ запрещён', '<div class="card"><h1>Недостаточно прав</h1><p>Раздел доступен только администратору.</p></div>', user));
  }
  req.currentUser = user;
  next();
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function layout(title, body, user, refreshSeconds) {
  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${refreshSeconds ? `<meta http-equiv="refresh" content="${refreshSeconds}">` : ''}
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif; background: #f4f6f8; color: #1f2933; }
  header { background: #0f172a; color: #fff; }
  .bar { max-width: 1040px; margin: 0 auto; padding: 14px 20px; display: flex; align-items: center; gap: 16px; }
  .brand { font-weight: 700; font-size: 18px; color: #fff; text-decoration: none; }
  .brand span { color: #38bdf8; }
  .spacer { flex: 1; }
  .user { font-size: 14px; opacity: .8; }
  .navlink { color: #cbd5e1; text-decoration: none; font-size: 14px; padding: 7px 10px; border-radius: 6px; }
  .navlink:hover { background: rgba(255,255,255,.1); color: #fff; }
  main { max-width: 1040px; margin: 28px auto 60px; padding: 0 20px; }
  h1 { font-size: 24px; margin: 0 0 18px; }
  h2 { font-size: 17px; margin: 28px 0 12px; }
  .card { background: #fff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 18px; }
  .grid { display: grid; gap: 14px; }
  .deck { display: flex; align-items: center; gap: 16px; background: #fff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 16px 18px; }
  .deck .meta { flex: 1; min-width: 0; }
  .deck .name { font-weight: 600; font-size: 16px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .num-label { display: inline-block; min-width: 26px; margin-right: 6px; color: #9f2d20; font-weight: 800; font-variant-numeric: tabular-nums; }
  .deck .sub { color: #64748b; font-size: 13px; margin-top: 4px; }
  .build-timer { color: #475569; font-size: 13px; font-variant-numeric: tabular-nums; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; }
  .badge.ok { background: #dcfce7; color: #166534; }
  .badge.building { background: #fef9c3; color: #854d0e; }
  .badge.error, .badge.none { background: #fee2e2; color: #991b1b; }
  .btn { display: inline-block; border: 0; border-radius: 8px; padding: 9px 14px; font-size: 14px; font-weight: 600; cursor: pointer; text-decoration: none; color: #fff; background: #2563eb; }
  .btn:hover { background: #1d4ed8; }
  .btn.secondary { background: #e2e8f0; color: #0f172a; }
  .btn.secondary:hover { background: #cbd5e1; }
  .btn.danger { background: #dc2626; }
  .btn.danger:hover { background: #b91c1c; }
  .btn.small { padding: 6px 10px; font-size: 13px; }
  .btn:disabled { opacity: .5; cursor: default; }
  .group-title { display: flex; align-items: center; gap: 9px; }
  .group-count { display: inline-block; min-width: 24px; padding: 1px 8px; border-radius: 999px; background: #e2e8f0; color: #475569; font-size: 12px; font-weight: 700; text-align: center; }
  .group-section { margin: 0; }
  .group-section > summary { list-style: none; cursor: pointer; user-select: none; }
  .group-section > summary::-webkit-details-marker { display: none; }
  .group-section > summary::before { content: '▸'; display: inline-block; margin-right: 2px; color: #64748b; font-size: 13px; transition: transform 0.15s ease; }
  .group-section[open] > summary::before { transform: rotate(90deg); }
  .group-section > .grid { margin-top: 14px; }
  .group-select { width: auto; max-width: 190px; padding: 6px 8px; font-size: 13px; }
  .group-sort-bar { display: flex; align-items: center; gap: 8px; margin-top: 10px; color: #64748b; font-size: 12px; }
  .group-sort-bar label { font-weight: 600; }
  .group-sort { width: auto; max-width: 210px; padding: 5px 8px; border: 1px solid #cbd5e1; border-radius: 7px; background: #fff; font-size: 13px; color: #1f2933; }
  .quiz-table { width: 100%; border-collapse: collapse; margin-top: 8px; font-size: 13px; }
  .quiz-table th, .quiz-table td { padding: 7px 9px; border-bottom: 1px solid #e2e8f0; text-align: left; vertical-align: top; }
  .quiz-table th { color: #64748b; font-weight: 600; background: #f8fafc; }
  .quiz-table tr:last-child td { border-bottom: 0; }
  form.inline { display: inline; }
  .inline-input { width: 170px !important; padding: 6px 9px !important; font-size: 13px !important; }
  .upload { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; }
  input[type=file] { font-size: 14px; }
  .msg { padding: 10px 14px; border-radius: 8px; margin-bottom: 16px; font-size: 14px; }
  .msg.ok { background: #dcfce7; color: #166534; }
  .msg.err { background: #fee2e2; color: #991b1b; }
  .empty { text-align: center; color: #64748b; padding: 40px 0; }
  .login { max-width: 380px; margin: 10vh auto; }
  .login h1 { text-align: center; }
  .login-layout { display: grid; grid-template-columns: minmax(0, 380px) minmax(0, 1fr); gap: 22px; align-items: start; margin-top: 6vh; }
  .login-layout .login { max-width: none; margin: 0; }
  .visit-stats h2 { margin-top: 0; }
  .visit-note { margin: -4px 0 0; color: #64748b; font-size: 13px; line-height: 1.5; }
  .visit-nums { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; margin-top: 16px; }
  .visit-num { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 9px; padding: 12px 14px; }
  .visit-num b { display: block; color: #0f172a; font-size: 26px; line-height: 1.1; font-variant-numeric: tabular-nums; }
  .visit-num span { display: block; margin-top: 4px; color: #64748b; font-size: 11px; font-weight: 700; letter-spacing: .07em; text-transform: uppercase; }
  .visit-charts { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 18px; margin-top: 18px; }
  .visit-chart h3 { margin: 0 0 8px; color: #475569; font-size: 12px; font-weight: 700; letter-spacing: .04em; text-transform: uppercase; }
  .vbars { display: flex; align-items: flex-end; gap: 3px; height: 72px; padding-top: 6px; border-bottom: 1px solid #e2e8f0; }
  .vbars.monthly { gap: 8px; }
  .vbar { position: relative; flex: 1; height: 100%; min-width: 3px; display: flex; align-items: flex-end; }
  .vbar i { display: block; width: 100%; height: max(2px, var(--h)); border-radius: 3px 3px 0 0; background: #60a5fa; transition: background .15s ease; }
  .vbar:hover i { background: #2563eb; }
  .vbar::after { content: attr(data-label); position: absolute; left: 50%; bottom: calc(100% + 4px); z-index: 2; transform: translateX(-50%); padding: 3px 6px; border-radius: 4px; background: #0f172a; color: #fff; font-size: 11px; line-height: 1.2; white-space: nowrap; opacity: 0; pointer-events: none; transition: opacity .15s ease; }
  .vbar:hover::after { opacity: 1; }
  @media (max-width: 860px) { .login-layout { grid-template-columns: 1fr; margin-top: 4vh; } .login-layout .login { max-width: 420px; margin: 0 auto; } .visit-charts { grid-template-columns: 1fr; } }
  @media (max-width: 520px) { .visit-nums { grid-template-columns: 1fr; } }
  label { display: block; font-size: 14px; font-weight: 600; margin: 12px 0 6px; }
  input[type=text], input[type=password], input[type=email], input[type=datetime-local], select { width: 100%; padding: 10px 12px; border: 1px solid #cbd5e1; border-radius: 8px; font-size: 15px; }
  input[type=text]:focus, input[type=password]:focus, input[type=email]:focus, input[type=datetime-local]:focus, select:focus { outline: 2px solid #93c5fd; border-color: #2563eb; }
  .form-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 0 16px; }
  @media (max-width: 640px) { .form-grid { grid-template-columns: 1fr; } .deck { flex-wrap: wrap; } }
  .login .btn { width: 100%; margin-top: 18px; }
  .logout { background: transparent; border: 1px solid rgba(255,255,255,.35); color: #fff; }
  .logout:hover { background: rgba(255,255,255,.1); }
  .error-text { white-space: pre-wrap; font-family: ui-monospace, monospace; font-size: 12px; color: #991b1b; margin-top: 8px; }
</style>
</head>
<body>
<header><div class="bar">
  <a class="brand" href="/">slidev<span>.portal</span></a>
  <div class="spacer"></div>
  ${user ? `<a class="navlink" href="/account">${escapeHtml(user.fullName || user.username)}</a><a class="navlink" href="/groups">Группы</a><a class="navlink" href="/quizzes">Квизы</a><a class="navlink" href="/sites">Сайт</a>${user.role === 'admin' ? '<a class="navlink" href="/admin/users">Пользователи</a>' : ''}<form class="inline" method="post" action="/logout"><button class="btn small logout" type="submit">Выйти</button></form>` : ''}
</div></header>
<main>${body}</main>
</body>
</html>`;
}

app.get('/healthz', (req, res) => res.type('text').send('ok'));

app.get('/status', requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    averageMs: averageBuildMs(),
    decks: visibleDecksFor(req.currentUser).map((deck) => ({ slug: deck.slug, status: deck.status })),
  });
});

app.get('/login', (req, res) => {
  if (currentUser(req)) return res.redirect('/');
  const error = req.query.error ? '<div class="msg err">Неверный логин или пароль</div>' : '';
  const next = typeof req.query.next === 'string' ? req.query.next : '/';
  res.set('Cache-Control', 'no-store');
  res.send(
    layout(
      'Вход',
      `<div class="login-layout">
  <div class="login card">
    <h1>Вход в презентации</h1>
    ${error}
    <form method="post" action="/login">
      <input type="hidden" name="next" value="${escapeHtml(next)}">
      <label for="username">Логин</label>
      <input id="username" type="text" name="username" autocomplete="username" autofocus required>
      <label for="password">Пароль</label>
      <input id="password" type="password" name="password" autocomplete="current-password" required>
      <button class="btn" type="submit">Войти</button>
    </form>
  </div>
  ${visitStatsHtml()}
</div>`
    )
  );
});

app.post('/login', (req, res) => {
  const { username, password, next } = req.body || {};
  const user = typeof username === 'string' ? findUser(username.trim()) : null;
  if (user && verifyPassword(user, password)) {
    req.session.regenerate((err) => {
      if (err) return res.status(500).send('session error');
      req.session.user = user.username;
      const target = typeof next === 'string' && next.startsWith('/') && !next.startsWith('//') ? next : '/';
      res.redirect(target);
    });
    return;
  }
  res.redirect('/login?error=1');
});

app.post('/logout', (req, res) => {
  req.session.destroy(() => res.redirect('/login'));
});

app.get('/account', requireAuth, (req, res) => {
  const user = req.currentUser;
  const messages = { changed: '<div class="msg ok">Пароль изменён.</div>' };
  const errors = {
    current: 'Текущий пароль указан неверно.',
    short: 'Новый пароль должен быть не короче 6 символов.',
    mismatch: 'Новый пароль и подтверждение не совпадают.',
    same: 'Новый пароль должен отличаться от текущего.',
  };
  const msg = messages[req.query.msg] || '';
  const err = errors[req.query.error] ? `<div class="msg err">${errors[req.query.error]}</div>` : '';
  res.send(
    layout(
      'Аккаунт',
      `<h1>Аккаунт</h1>
${msg}${err}
<div class="card">
  <h2 style="margin-top:0">Данные</h2>
  <p style="margin:6px 0"><b>ФИО:</b> ${escapeHtml(user.fullName || '—')}</p>
  <p style="margin:6px 0"><b>Логин:</b> ${escapeHtml(user.username)}</p>
  <p style="margin:6px 0"><b>E-mail:</b> ${escapeHtml(user.email || '—')}</p>
  <p style="margin:6px 0"><b>Роль:</b> ${user.role === 'admin' ? 'администратор' : 'пользователь'}</p>
</div>
<div class="card" style="margin-top:16px">
  <h2 style="margin-top:0">Сменить пароль</h2>
  <form method="post" action="/account/password">
    <label for="current">Текущий пароль</label>
    <input id="current" type="password" name="current" autocomplete="current-password" required>
    <label for="newpass">Новый пароль</label>
    <input id="newpass" type="password" name="password" autocomplete="new-password" minlength="6" required>
    <label for="confirm">Повторите новый пароль</label>
    <input id="confirm" type="password" name="confirm" autocomplete="new-password" minlength="6" required>
    <button class="btn" type="submit" style="margin-top:16px">Сменить пароль</button>
  </form>
</div>`,
      user
    )
  );
});

app.post('/account/password', requireAuth, (req, res) => {
  const user = req.currentUser;
  const { current, password, confirm } = req.body || {};
  if (!verifyPassword(user, current)) return res.redirect('/account?error=current');
  if (typeof password !== 'string' || password.length < 6) return res.redirect('/account?error=short');
  if (password !== confirm) return res.redirect('/account?error=mismatch');
  if (password === current) return res.redirect('/account?error=same');
  const { salt, hash } = hashPassword(password);
  user.salt = salt;
  user.hash = hash;
  users.set(user.username, user);
  saveUsers();
  res.redirect('/account?msg=changed');
});

app.get('/admin/users', requireAdmin, (req, res) => {
  const user = req.currentUser;
  const list = [...users.values()].sort((a, b) => a.username.localeCompare(b.username));
  const messages = {
    created: '<div class="msg ok">Пользователь добавлен.</div>',
    deleted: '<div class="msg ok">Пользователь удалён.</div>',
  };
  const errors = {
    exists: 'Пользователь с таким логином уже существует.',
    invalid: 'Проверьте ФИО и логин (логин: 3–32 символа, латиница, цифры, . _ -).',
    email: 'Укажите корректный e-mail.',
    short: 'Пароль должен быть не короче 6 символов.',
    nouser: 'Пользователь не найден.',
    selfdelete: 'Нельзя удалить самого себя.',
    lastadmin: 'Нельзя удалить последнего администратора.',
  };
  let notice = messages[req.query.msg] || '';
  if (req.query.msg === 'created' && req.query.mail === 'ok') {
    notice = `<div class="msg ok">Пользователь добавлен, письмо с логином и паролем отправлено на ${escapeHtml(req.query.to || 'e-mail')}.</div>`;
  } else if (req.query.msg === 'created' && req.query.mail === 'fail') {
    notice = '<div class="msg err">Пользователь добавлен, но письмо отправить не удалось. Передайте логин и пароль вручную.</div>';
  } else if (req.query.msg === 'pwchanged') {
    notice =
      req.query.mail === 'ok'
        ? `<div class="msg ok">Пароль изменён, письмо отправлено на ${escapeHtml(req.query.to || 'e-mail')}.</div>`
        : '<div class="msg err">Пароль изменён, но письмо отправить не удалось.</div>';
  }
  const err = errors[req.query.error] ? `<div class="msg err">${errors[req.query.error]}</div>` : '';
  const mailWarning = mailConfigured()
    ? ''
    : '<div class="msg err">SMTP не настроен: письма отправляться не будут. Проверьте data/mail.json.</div>';

  const rows = list
    .map((u) => {
      const isSelf = u.username === user.username;
      const resetForm = `<form class="inline" method="post" action="/admin/users/${encodeURIComponent(u.username)}/password">
  <input class="inline-input" type="password" name="password" minlength="6" placeholder="новый пароль" required>
  <button class="btn small secondary" type="submit">Сменить</button>
</form>`;
      const deleteForm = isSelf
        ? ''
        : `<form class="inline" method="post" action="/admin/users/${encodeURIComponent(u.username)}/delete" onsubmit="return confirm('Удалить пользователя ${escapeHtml(u.username)}?')"><button class="btn small danger" type="submit">Удалить</button></form>`;
      const roleForm = isSelf
        ? ''
        : `<form class="inline" method="post" action="/admin/users/${encodeURIComponent(u.username)}/role">
  <select name="role" class="group-select" onchange="this.form.submit()" title="Права">
    <option value="user"${u.role !== 'admin' ? ' selected' : ''}>Пользователь</option>
    <option value="admin"${u.role === 'admin' ? ' selected' : ''}>Администратор</option>
  </select>
  <noscript><button class="btn small secondary" type="submit">OK</button></noscript>
</form>`;
      return `<div class="deck">
  <div class="meta">
    <div class="name">${escapeHtml(u.fullName || u.username)} ${u.role === 'admin' ? '<span class="badge ok">админ</span>' : ''}${isSelf ? ' <span class="badge building">это вы</span>' : ''}</div>
    <div class="sub">логин: ${escapeHtml(u.username)} · e-mail: ${escapeHtml(u.email || '—')}</div>
  </div>
  ${resetForm}
  ${roleForm}
  ${deleteForm}
</div>`;
    })
    .join('');

  res.send(
    layout(
      'Пользователи',
      `<h1>Пользователи</h1>
${notice}${err}${mailWarning}
<div class="card">
  <h2 style="margin-top:0">Добавить пользователя</h2>
  <form method="post" action="/admin/users">
    <div class="form-grid">
      <div>
        <label for="fullName">ФИО</label>
        <input id="fullName" type="text" name="fullName" required>
      </div>
      <div>
        <label for="username">Логин</label>
        <input id="username" type="text" name="username" pattern="[A-Za-z0-9._-]{3,32}" title="3–32 символа: латиница, цифры, точка, подчёркивание, дефис" required>
      </div>
      <div>
        <label for="email">E-mail</label>
        <input id="email" type="email" name="email" required>
      </div>
      <div>
        <label for="password">Пароль</label>
        <input id="password" type="password" name="password" autocomplete="new-password" minlength="6" required>
      </div>
      <div>
        <label for="role">Права</label>
        <select id="role" name="role">
          <option value="user" selected>Пользователь</option>
          <option value="admin">Администратор</option>
        </select>
      </div>
    </div>
    <p class="sub">Пароль сохраняется только в виде хеша, а сотруднику отправляется письмо с логином и паролем.</p>
    <button class="btn" type="submit">Добавить и отправить письмо</button>
  </form>
</div>
<h2>Список (${list.length})</h2>
<div class="grid">${rows || '<div class="card empty">Пользователей нет.</div>'}</div>`,
      user
    )
  );
});

app.post('/admin/users', requireAdmin, async (req, res) => {
  const fullName = String(req.body.fullName || '').trim();
  const username = String(req.body.username || '').trim();
  const email = String(req.body.email || '').trim();
  const password = String(req.body.password || '');
  if (fullName.length < 2 || !isValidUsername(username)) return res.redirect('/admin/users?error=invalid');
  if (findUser(username)) return res.redirect('/admin/users?error=exists');
  if (!isValidEmail(email)) return res.redirect('/admin/users?error=email');
  if (password.length < 6) return res.redirect('/admin/users?error=short');
  const { salt, hash } = hashPassword(password);
  const role = String(req.body.role || '') === 'admin' ? 'admin' : 'user';
  const account = {
    username,
    fullName,
    email,
    role,
    salt,
    hash,
    createdAt: new Date().toISOString(),
  };
  users.set(username, account);
  saveUsers();
  let mail = 'fail';
  try {
    await sendCredentialsEmail(account, password);
    mail = 'ok';
  } catch (e) {
    console.error('Не удалось отправить письмо для', username + ':', e.message);
  }
  res.redirect('/admin/users?msg=created&mail=' + mail + '&u=' + encodeURIComponent(username) + '&to=' + encodeURIComponent(email));
});

app.post('/admin/users/:username/password', requireAdmin, async (req, res) => {
  const target = findUser(req.params.username);
  if (!target) return res.redirect('/admin/users?error=nouser');
  const password = String(req.body.password || '');
  if (password.length < 6) return res.redirect('/admin/users?error=short');
  const { salt, hash } = hashPassword(password);
  target.salt = salt;
  target.hash = hash;
  users.set(target.username, target);
  saveUsers();
  let mail = 'fail';
  try {
    await sendCredentialsEmail(target, password);
    mail = 'ok';
  } catch (e) {
    console.error('Не удалось отправить письмо для', target.username + ':', e.message);
  }
  res.redirect('/admin/users?msg=pwchanged&mail=' + mail + '&to=' + encodeURIComponent(target.email || ''));
});

app.post('/admin/users/:username/delete', requireAdmin, (req, res) => {
  const target = findUser(req.params.username);
  if (!target) return res.redirect('/admin/users?error=nouser');
  if (target.username === req.currentUser.username) return res.redirect('/admin/users?error=selfdelete');
  if (target.role === 'admin' && [...users.values()].filter((u) => u.role === 'admin').length <= 1) {
    return res.redirect('/admin/users?error=lastadmin');
  }
  users.delete(target.username);
  saveUsers();
  res.redirect('/admin/users?msg=deleted');
});

app.post('/admin/users/:username/role', requireAdmin, (req, res) => {
  const target = findUser(req.params.username);
  if (!target) return res.redirect('/admin/users?error=nouser');
  if (target.username === req.currentUser.username) return res.redirect('/admin/users?error=selfdelete');
  const role = String(req.body.role || '') === 'admin' ? 'admin' : 'user';
  if (target.role === 'admin' && role !== 'admin' && [...users.values()].filter((u) => u.role === 'admin').length <= 1) {
    return res.redirect('/admin/users?error=lastadmin');
  }
  if (target.role !== role) {
    target.role = role;
    users.set(target.username, target);
    saveUsers();
  }
  res.redirect('/admin/users');
});

app.get('/watch/:token', (req, res) => {
  pruneShares();
  const raw = shares.get(req.params.token);
  if (raw && raw.startsAt && Date.parse(raw.startsAt) > Date.now()) {
    const end = formatShareTime(raw.expiresAt);
    return res
      .status(403)
      .send(
        layout(
          'Доступ ещё не открыт',
          `<div class="card"><h1>Доступ ещё не открыт</h1><p>Ссылка начнёт работать ${escapeHtml(formatShareTime(raw.startsAt))}${end ? ' и будет действовать до ' + escapeHtml(end) : ''}.</p></div>`,
          null
        )
      );
  }
  const share = validShareToken(req.params.token);
  if (!share) {
    return res
      .status(410)
      .send(
        layout(
          'Ссылка недоступна',
          '<div class="card"><h1>Доступ к презентации закрыт</h1><p>Ссылка истекла или докладчик закрыл доступ.</p></div>',
          null
        )
      );
  }
  if (!fs.existsSync(path.join(buildDir(share.slug), 'index.html'))) {
    return res
      .status(404)
      .send(layout('Нет сборки', '<div class="card"><h1>Презентация ещё не собрана</h1></div>', null));
  }
  const existing = (getCookie(req, 'slidev.share') || '')
    .split(',')
    .map((token) => token.trim())
    .filter(Boolean);
  const tokens = [...new Set([...existing, share.token])];
  res.cookie('slidev.share', tokens.join(','), {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    maxAge: 7 * 24 * 60 * 60 * 1000,
  });
  res.redirect('/p/' + encodeURIComponent(share.slug) + '/');
});

app.get('/share/:slug', requireAdmin, (req, res) => {
  pruneShares();
  const slug = safeSlug(req.params.slug);
  if (!fs.existsSync(deckPath(slug))) return res.redirect('/');
  const share = shareForSlug(slug);
  const title = extractTitle(slug);
  const messages = {
    started: 'Доступ открыт. Ссылку можно отправлять студентам.',
    scheduled: 'Доступ запланирован. Ссылка начнёт работать в указанное время.',
    stopped: 'Доступ закрыт.',
    activated: 'Презентация активирована на сайте курса — студенты её видят и могут открыть.',
    deactivated: 'Презентация выключена на сайте курса.',
  };
  const msg = messages[req.query.msg] ? `<div class="msg ok">${messages[req.query.msg]}</div>` : '';
  const errors = {
    invalidtime: 'Укажите корректные дату и время начала и окончания.',
    startpast: 'Начало не может быть в прошлом.',
    endbeforestart: 'Окончание должно быть позже начала.',
  };
  const err = errors[req.query.error] ? `<div class="msg err">${errors[req.query.error]}</div>` : '';
  const publicUrl = `${req.protocol}://${req.get('host')}/watch/${share ? share.token : ''}`;

  let current = '';
  if (share) {
    const start = formatShareTime(share.startsAt);
    const end = formatShareTime(share.expiresAt);
    const future = share.startsAt && Date.parse(share.startsAt) > Date.now();
    let when;
    if (future) when = `Откроется ${start}${end ? ', закроется ' + end : ''}.`;
    else if (start && end) when = `Действует с ${start} до ${end}.`;
    else if (end) when = `Действует до ${end}.`;
    else if (start) when = `Действует с ${start} до ручного закрытия.`;
    else when = 'Действует до ручного закрытия.';
    current = `<div class="card">
  <h2 style="margin-top:0">${future ? 'Доступ запланирован' : 'Доступ сейчас открыт'}</h2>
  <p class="sub" style="margin-top:0">${escapeHtml(when)}</p>
  <div class="upload">
    <input id="shareUrl" type="text" readonly value="${escapeHtml(publicUrl)}" style="flex:1;min-width:260px;padding:10px 12px;border:1px solid #cbd5e1;border-radius:8px;font-size:14px">
    <button class="btn" type="button" onclick="const i=document.getElementById('shareUrl');i.select();navigator.clipboard&&navigator.clipboard.writeText(i.value);this.textContent='Скопировано'">Копировать</button>
  </div>
  <p class="sub">По этой ссылке студенты смотрят презентацию без пароля, в обычном режиме (без докладчика).</p>
  <form method="post" action="/share/${encodeURIComponent(slug)}/stop"><button class="btn danger" type="submit">${future ? 'Отменить доступ' : 'Закрыть доступ'}</button></form>
</div>`;
  }

  const siteSections = sitesForDeck(slug)
    .map((site) => {
      const info = sitePublishedInfo(site, slug);
      let state;
      if (!info.active) state = '<span class="badge none">не активна на сайте</span>';
      else if (info.until) state = `<span class="badge ok">активна до ${escapeHtml(formatShareTime(info.until))}</span>`;
      else state = '<span class="badge ok">активна (постоянно)</span>';
      const deactivateForm = info.active
        ? `<form class="inline" method="post" action="/sites/${encodeURIComponent(site.slug)}/publish/${encodeURIComponent(slug)}"><input type="hidden" name="back" value="share"><button class="btn danger" type="submit">Выключить на сайте</button></form>`
        : '';
      return `<div class="card" style="margin-top:16px">
  <h2 style="margin-top:0">Показ на сайте «${escapeHtml(site.title)}»</h2>
  <p class="sub" style="margin-top:0">Страница: <a href="/${encodeURIComponent(site.slug)}" target="_blank" rel="noopener">${escapeHtml(PUBLIC_URL)}/${escapeHtml(site.slug)}</a></p>
  <p class="sub">Состояние: ${state}</p>
  <form method="post" action="/sites/${encodeURIComponent(site.slug)}/publish-timed/${encodeURIComponent(slug)}">
    <input type="hidden" name="back" value="share">
    <label for="site-duration-${escapeHtml(site.slug)}">Сколько будет активна на сайте</label>
    <select id="site-duration-${escapeHtml(site.slug)}" name="duration" style="width:100%;padding:10px 12px;border:1px solid #cbd5e1;border-radius:8px;font-size:15px">
      <option value="15">15 минут</option>
      <option value="30">30 минут</option>
      <option value="60" selected>1 час</option>
      <option value="120">2 часа</option>
      <option value="240">4 часа</option>
      <option value="10080">1 неделя</option>
      <option value="20160">2 недели</option>
      <option value="43200">1 месяц</option>
      <option value="0">Пока я сам не выключу</option>
    </select>
    <p class="sub">Студенты увидят лекцию на странице курса и смогут её открыть, пока она активна.</p>
    <button class="btn" type="submit">Активировать на сайте</button>
  </form>
  ${deactivateForm}
</div>`;
    })
    .join('');

  res.send(
    layout(
      'Доступ: ' + title,
      `<h1>Доступ для студентов</h1>
<p style="margin-top:-10px"><a href="/">← К списку презентаций</a></p>
${msg}${err}
<div class="card">
  <h2 style="margin-top:0">${escapeHtml(title)}</h2>
  <p class="sub" style="margin-top:0">Презентация: ${escapeHtml(slug)}</p>
</div>
${current}
<div class="card">
  <h2 style="margin-top:0">${share ? 'Открыть заново с новым сроком' : 'Открыть доступ студентам'}</h2>
  <form method="post" action="/share/${encodeURIComponent(slug)}/start">
    <label for="duration">Сколько будет доступна ссылка</label>
    <select id="duration" name="duration" style="width:100%;padding:10px 12px;border:1px solid #cbd5e1;border-radius:8px;font-size:15px">
      <option value="15">15 минут</option>
      <option value="30">30 минут</option>
      <option value="60" selected>1 час</option>
      <option value="120">2 часа</option>
      <option value="240">4 часа</option>
      <option value="10080">1 неделя</option>
      <option value="20160">2 недели</option>
      <option value="43200">1 месяц</option>
      <option value="0">Пока я сам не закрою доступ</option>
    </select>
    <p class="sub">${share ? 'Новая ссылка заменит текущую — старая перестанет работать.' : 'После открытия доступа появится ссылка, которую можно отправить студентам.'}</p>
    <button class="btn" type="submit">${share ? 'Перезапустить доступ' : 'Открыть доступ'}</button>
  </form>
</div>
<div class="card">
  <h2 style="margin-top:0">Запланировать по дате и времени</h2>
  <form method="post" action="/share/${encodeURIComponent(slug)}/start">
    <input type="hidden" name="mode" value="schedule">
    <div class="form-grid">
      <div>
        <label for="startsAt">Начало доступа</label>
        <input id="startsAt" type="datetime-local" name="startsAt" required>
      </div>
      <div>
        <label for="endsAt">Завершение доступа</label>
        <input id="endsAt" type="datetime-local" name="endsAt" required>
      </div>
    </div>
    <p class="sub">Ссылка сама откроется в указанное время и перестанет работать после завершения. Можно отправить её заранее.</p>
    <button class="btn" type="submit">Запланировать доступ</button>
  </form>
</div>
${siteSections}`,
      req.currentUser
    )
  );
});

app.post('/share/:slug/start', requireAdmin, (req, res) => {
  const slug = safeSlug(req.params.slug);
  const shareUrl = '/share/' + encodeURIComponent(slug);
  if (!fs.existsSync(deckPath(slug))) return res.redirect('/');

  let startsAt = null;
  let expiresAt = null;
  const scheduled = req.body.mode === 'schedule';
  if (scheduled) {
    const start = new Date(String(req.body.startsAt || ''));
    const end = new Date(String(req.body.endsAt || ''));
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
      return res.redirect(shareUrl + '?error=invalidtime');
    }
    const now = Date.now();
    if (start.getTime() < now - 5 * 60000) return res.redirect(shareUrl + '?error=startpast');
    if (end.getTime() <= Math.max(start.getTime(), now)) {
      return res.redirect(shareUrl + '?error=endbeforestart');
    }
    startsAt = new Date(Math.max(start.getTime(), now)).toISOString();
    expiresAt = end.toISOString();
  } else {
    let minutes = parseInt(req.body.duration, 10);
    if (!Number.isFinite(minutes) || minutes < 0) minutes = 60;
    if (minutes > 525600) minutes = 525600;
    expiresAt = minutes > 0 ? new Date(Date.now() + minutes * 60000).toISOString() : null;
  }

  for (const [token, share] of shares) {
    if (share.slug === slug) shares.delete(token);
  }
  const token = crypto.randomBytes(24).toString('hex');
  shares.set(token, {
    token,
    slug,
    createdAt: new Date().toISOString(),
    startsAt,
    expiresAt,
    createdBy: req.currentUser.username,
  });
  saveShares();
  res.redirect(shareUrl + '?msg=' + (scheduled ? 'scheduled' : 'started'));
});

app.post('/share/:slug/stop', requireAdmin, (req, res) => {
  const slug = safeSlug(req.params.slug);
  for (const [token, share] of shares) {
    if (share.slug === slug) shares.delete(token);
  }
  saveShares();
  res.redirect('/share/' + encodeURIComponent(slug) + '?msg=stopped');
});

app.get('/', requireAuth, (req, res) => {
  pruneShares();
  const user = req.currentUser;
  const isAdmin = user.role === 'admin';
  const decks = visibleDecksFor(user);
  const visibleGroups = visibleGroupsFor(user);
  for (const deck of decks) {
    if (deck.status.status === 'none') enqueueBuild(deck.slug);
  }
  const messages = {
    uploaded: 'Презентация загружена, идёт сборка.',
    rebuilt: 'Сборка запущена.',
    deleted: 'Презентация удалена.',
    grouped: 'Группа презентации изменена.',
  };
  const msg = messages[req.query.msg] ? `<div class="msg ok">${messages[req.query.msg]}</div>` : '';
  const errors = {
    upload: 'Не удалось загрузить файл. Нужен .md или ZIP-проект до 60 МБ.',
    slugtaken: 'Это имя уже занято ZIP-проектом. Загрузите ZIP или переименуйте файл.',
    groupnotfound: 'Группа не найдена. Обновите страницу и попробуйте снова.',
    decknotfound: 'Презентация не найдена.',
    pdf: 'Не удалось сформировать PDF. Проверьте, что презентация собирается без ошибок.',
  };
  const err = errors[req.query.error] ? `<div class="msg err">${errors[req.query.error]}</div>` : '';

  function renderDeck(d) {
    const status = d.status || {};
    const isBuilding = status.status === 'building';
    const isQueued = status.status === 'queued';
    const isActive = isBuilding || isQueued;
    const label = status.status === 'ok' ? 'готово' : isBuilding ? 'собирается' : isQueued ? 'в очереди' : status.status === 'error' ? 'ошибка сборки' : 'не собрано';
    const badgeClass = isActive ? 'building' : status.status || 'none';
    const estimate = Number(status.estimatedMs) > 0 ? Number(status.estimatedMs) : averageBuildMs();
    const timer = isBuilding
      ? `<span class="build-timer" data-start="${Date.parse(status.startedAt) || Date.now()}" data-est="${estimate}">0 сек · примерно ${formatDuration(estimate)}</span>`
      : isQueued
        ? `<span class="build-timer">в очереди · примерно ${formatDuration(estimate)}</span>`
        : '';
    let timingText = '';
    if (status.status === 'ok' && Number.isFinite(status.durationMs)) timingText = ` · собрано за ${formatDuration(status.durationMs)}`;
    if (status.status === 'error' && Number.isFinite(status.durationMs)) timingText = ` · заняло ${formatDuration(status.durationMs)}`;
    const title = status.error ? `<div class="error-text">${escapeHtml(status.error)}</div>` : '';
    const share = isAdmin ? shareForSlug(d.slug) : null;
    let shareBadge = '';
    if (share) {
      const future = share.startsAt && Date.parse(share.startsAt) > Date.now();
      if (future) {
        const end = formatShareTime(share.expiresAt);
        shareBadge = ` · <span class="badge building">запланирован: ${escapeHtml(formatShareTime(share.startsAt))}${end ? ' — ' + escapeHtml(end) : ''}</span>`;
      } else if (share.expiresAt) {
        shareBadge = ` · <span class="badge ok">доступ до ${escapeHtml(formatShareTime(share.expiresAt))}</span>`;
      } else {
        shareBadge = ' · <span class="badge ok">доступ открыт</span>';
      }
    }
    const assignment = assignmentFor(d.slug);
    const hasAssignment = assignment && (assignment.text || (assignment.files && assignment.files.length));
    const assignmentBadge = hasAssignment ? ' · <span class="badge ok">есть задание</span>' : '';
    const ownerName = deckOwner(d.slug);
    const ownerBadge = isAdmin && ownerName && ownerName !== user.username
      ? ` · <span class="badge building">${escapeHtml(ownerName)}</span>`
      : '';
    const groupSelect = visibleGroups.length
      ? `<form class="inline" method="post" action="/decks/${encodeURIComponent(d.slug)}/group">
  <select name="groupId" class="group-select" onchange="this.form.submit()" title="Группа презентации">
    <option value="">Без группы</option>
    ${visibleGroups.map((g) => `<option value="${escapeHtml(g.id)}"${deckGroups[d.slug] === g.id ? ' selected' : ''}>${escapeHtml(g.name)}</option>`).join('')}
  </select>
  <noscript><button class="btn small secondary" type="submit">OK</button></noscript>
</form>`
      : '';
    const shareButton = isAdmin
      ? `<a class="btn small secondary" href="/share/${encodeURIComponent(d.slug)}">${share ? 'Настроить доступ' : 'Поделиться'}</a>`
      : '';
    const manageButtons = canManageDeck(user, d.slug)
      ? `<form class="inline" method="post" action="/decks/${encodeURIComponent(d.slug)}/rebuild"><button class="btn small secondary" type="submit">Пересобрать</button></form>
  <form class="inline" method="post" action="/decks/${encodeURIComponent(d.slug)}/delete" onsubmit="return confirm('Удалить презентацию?')"><button class="btn small danger" type="submit">Удалить</button></form>`
      : '';
    const num = deckNumber(d.slug);
    const numLabel = /^\d{2}$/.test(num) ? `<span class="num-label">${num}</span>` : '';
    return `<div class="deck" data-slug="${escapeHtml(d.slug)}" data-title="${escapeHtml(d.title)}" data-num="${/^\d{2}$/.test(num) ? num : ''}" data-updated="${d.updatedAt.getTime()}" data-group-id="${escapeHtml(deckGroups[d.slug] || '')}" data-status-value="${escapeHtml(status.status || 'none')}"${isActive ? ' data-building="1"' : ''}>
  <div class="meta">
    <div class="name">${numLabel}${escapeHtml(d.title)}</div>
    <div class="sub">${escapeHtml(d.slug)} · изменено ${d.updatedAt.toLocaleString('ru-RU')} · <span class="badge ${escapeHtml(badgeClass)}">${label}</span>${timer ? ' · ' + timer : ''}${timingText}${shareBadge}${assignmentBadge}${ownerBadge}</div>
    ${title}
  </div>
  <a class="btn small" href="/p/${encodeURIComponent(d.slug)}/">Открыть</a>
  <a class="btn small secondary" href="${presenterUrl(d.slug)}" target="_blank" rel="noopener" title="Открыть режим докладчика">Presenter</a>
  <a class="btn small secondary" href="/decks/${encodeURIComponent(d.slug)}/pdf" title="Скачать презентацию в PDF">PDF</a>
  <a class="btn small secondary" href="/decks/${encodeURIComponent(d.slug)}/task" title="Задание к лекции">Задание</a>
  ${groupSelect}
  ${shareButton}
  ${manageButtons}
</div>`;
  }

  const sortBar = (count) => count > 0
    ? `<div class="group-sort-bar"><label>Сортировка</label><select class="group-sort" title="Сортировка презентаций в группе">
      <option value="num">По номеру</option>
      <option value="title">По названию</option>
      <option value="updated">По дате изменения</option>
      <option value="status">По статусу сборки</option>
    </select></div>`
    : '';
  const decksByGroup = new Map(visibleGroups.map((group) => [group.id, []]));
  const ungrouped = [];
  for (const deck of decks) {
    const groupId = deckGroups[deck.slug];
    if (groupId && decksByGroup.has(groupId)) decksByGroup.get(groupId).push(deck);
    else ungrouped.push(deck);
  }
  let items = '';
  if (visibleGroups.length) {
    items += visibleGroups
      .map((group) => {
        const list = decksByGroup.get(group.id) || [];
        const owner = isAdmin && group.owner && group.owner !== user.username ? ` · <span class="badge building">${escapeHtml(group.owner)}</span>` : '';
        return `<details class="group-section" data-group="g-${escapeHtml(group.id)}" data-group-id="${escapeHtml(group.id)}">
<summary class="group-title">${escapeHtml(group.name)} <span class="group-count" data-count="${list.length}">${list.length}</span>${owner}</summary>
${sortBar(list.length)}
<div class="grid">${list.map(renderDeck).join('') || '<div class="card empty">В этой группе пока нет презентаций.</div>'}</div>
</details>`;
      })
      .join('\n');
    if (ungrouped.length) {
      items += `\n<details class="group-section" data-group="ungrouped" data-group-id="">
<summary class="group-title">Без группы <span class="group-count" data-count="${ungrouped.length}">${ungrouped.length}</span></summary>
${sortBar(ungrouped.length)}
<div class="grid">${ungrouped.map(renderDeck).join('')}</div>
</details>`;
    }
  } else {
    items = `<details class="group-section" data-group="list" data-group-id="">
<summary class="group-title">Список <span class="group-count" data-count="${decks.length}">${decks.length}</span></summary>
${sortBar(decks.length)}
<div class="grid">${decks.map(renderDeck).join('') || '<div class="card empty">Пока нет презентаций.</div>'}</div>
</details>`;
  }

  const groupOptions = visibleGroups
    .map((group) => `<option value="${escapeHtml(group.id)}">${escapeHtml(group.name)}</option>`)
    .join('');
  const uploadCard = `<div class="card">
  <h2 style="margin-top:0">Добавить презентацию</h2>
  <form class="upload" method="post" action="/upload" enctype="multipart/form-data">
    <input type="file" name="file" accept=".md,.markdown,.zip" required>
    ${visibleGroups.length ? `<select name="groupId" class="group-select" title="Группа"><option value="">Без группы</option>${groupOptions}</select>` : ''}
    <button class="btn" type="submit">Загрузить и собрать</button>
    <span class="sub">Markdown-файл или ZIP-проект Slidev (md + фото + компоненты), до 60 МБ${visibleGroups.length ? '' : '. Группы создаются в разделе «Группы»'}</span>
  </form>
</div>`;

  const filterCard = `<div class="card">
  <h2 style="margin-top:0">Поиск и фильтр</h2>
  <div class="upload">
    <input id="deckSearch" type="search" placeholder="Поиск по названию или адресу…" autocomplete="off" style="flex:1;min-width:240px;padding:10px 12px;border:1px solid #cbd5e1;border-radius:8px;font-size:15px">
    <select id="deckGroupFilter" class="group-select" title="Группа"><option value="">Все группы</option>${groupOptions}${visibleGroups.length ? '<option value="__none">Без группы</option>' : ''}</select>
    <select id="deckStatusFilter" class="group-select" title="Статус сборки">
      <option value="">Любой статус</option>
      <option value="ok">Готово</option>
      <option value="active">Собирается / в очереди</option>
      <option value="error">Ошибка сборки</option>
      <option value="none">Не собрано</option>
    </select>
    <button id="deckFilterReset" class="btn secondary" type="button">Сбросить</button>
    <span class="sub" id="deckFilterSummary">Всего: ${decks.length}</span>
  </div>
</div>`;

  res.set('Cache-Control', 'no-store');
  res.send(
    layout(
      'Презентации',
      `<h1>Презентации</h1>
${msg}${err}
${uploadCard}
${filterCard}
${items}
<script>
(function () {
  var known = new Map();
  document.querySelectorAll('[data-building="1"]').forEach(function (el) {
    known.set(el.dataset.slug, el.dataset.statusValue);
  });
  function fmt(ms) {
    var s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return s + ' сек';
    var m = Math.floor(s / 60), r = s % 60;
    return m + ' мин' + (r ? ' ' + r + ' сек' : '');
  }
  function tick() {
    document.querySelectorAll('.build-timer[data-start]').forEach(function (el) {
      var start = Number(el.dataset.start || 0);
      if (!start) return;
      var est = Number(el.dataset.est || 0);
      var text = fmt(Date.now() - start);
      if (est) text += ' · примерно ' + fmt(est);
      el.textContent = text;
    });
  }
  tick();
  if (known.size) {
    setInterval(tick, 1000);
    setInterval(function () {
      fetch('/status', { cache: 'no-store' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (data) {
          if (!data) return;
          var now = new Map();
          data.decks.forEach(function (d) {
            if (d.status && (d.status.status === 'building' || d.status.status === 'queued')) now.set(d.slug, d.status.status);
          });
          var changed = now.size !== known.size;
          if (!changed) {
            known.forEach(function (value, slug) { if (now.get(slug) !== value) changed = true; });
          }
          if (changed) location.reload();
        })
        .catch(function () {});
    }, 3000);
  }
})();
</script>
<script>
(function () {
  var KEY = 'slidev.groups';
  var search = document.getElementById('deckSearch');
  var groupSel = document.getElementById('deckGroupFilter');
  var statusSel = document.getElementById('deckStatusFilter');
  var resetBtn = document.getElementById('deckFilterReset');
  var summary = document.getElementById('deckFilterSummary');
  var sections = Array.prototype.slice.call(document.querySelectorAll('.group-section[data-group]'));
  var openState = {};
  try { openState = JSON.parse(localStorage.getItem(KEY) || '{}'); } catch (e) { openState = {}; }
  function saveOpen() {
    try { localStorage.setItem(KEY, JSON.stringify(openState)); } catch (e) {}
  }
  var suppressUntil = 0;
  function suppress() { suppressUntil = Date.now() + 400; }
  function setOpen(sec, value) {
    suppress();
    if (value) sec.setAttribute('open', '');
    else sec.removeAttribute('open');
  }
  sections.forEach(function (sec) {
    var id = sec.dataset.group;
    if (typeof openState[id] === 'boolean') setOpen(sec, openState[id]);
    sec.addEventListener('toggle', function () {
      if (Date.now() < suppressUntil) return;
      openState[id] = sec.open;
      saveOpen();
    });
  });
  function restoreOpen() {
    sections.forEach(function (sec) {
      var id = sec.dataset.group;
      if (typeof openState[id] === 'boolean') setOpen(sec, openState[id]);
    });
  }
  if (!search || !groupSel || !statusSel) return;
  var totalAll = sections.reduce(function (sum, sec) {
    var count = sec.querySelector('.group-count');
    return sum + Number((count && count.dataset.count) || 0);
  }, 0);
  function norm(value) { return String(value || '').toLowerCase(); }
  function matchesStatus(el, filter) {
    var status = el.dataset.statusValue || 'none';
    if (!filter) return true;
    if (filter === 'active') return status === 'building' || status === 'queued';
    return status === filter;
  }
  function apply() {
    var query = norm(search.value.trim());
    var groupFilter = groupSel.value;
    var statusFilter = statusSel.value;
    var anyFilter = !!query || !!groupFilter || !!statusFilter;
    var found = 0;
    sections.forEach(function (sec) {
      var sectionGroup = sec.dataset.groupId || '';
      var decks = Array.prototype.slice.call(sec.querySelectorAll('.deck'));
      var shown = 0;
      decks.forEach(function (el) {
        var ok = true;
        if (query) {
          var haystack = norm(el.dataset.title) + ' ' + norm(el.dataset.slug);
          if (haystack.indexOf(query) === -1) ok = false;
        }
        if (ok && groupFilter) {
          ok = groupFilter === '__none' ? !el.dataset.groupId : el.dataset.groupId === groupFilter;
        }
        if (ok && statusFilter) ok = matchesStatus(el, statusFilter);
        el.style.display = ok ? '' : 'none';
        if (ok) shown++;
      });
      found += shown;
      var countEl = sec.querySelector('.group-count');
      if (countEl) {
        var total = Number(countEl.dataset.count || decks.length);
        countEl.textContent = anyFilter ? shown + '/' + total : String(total);
      }
      var showSection = shown > 0;
      if (groupFilter && groupFilter !== '__none' && sectionGroup !== groupFilter) showSection = false;
      if (groupFilter === '__none' && sectionGroup) showSection = false;
      sec.style.display = showSection ? '' : 'none';
      if (showSection && anyFilter) setOpen(sec, true);
    });
    if (summary) summary.textContent = anyFilter ? ('Найдено: ' + found + ' из ' + totalAll) : ('Всего: ' + totalAll);
  }
  var timer;
  search.addEventListener('input', function () {
    clearTimeout(timer);
    timer = setTimeout(apply, 120);
  });
  groupSel.addEventListener('change', apply);
  statusSel.addEventListener('change', apply);
  resetBtn.addEventListener('click', function () {
    search.value = '';
    groupSel.value = '';
    statusSel.value = '';
    apply();
    restoreOpen();
  });
  apply();
})();
</script>
<script>
(function () {
  var KEY = 'slidev.groupSort';
  function load() { try { return JSON.parse(localStorage.getItem(KEY) || '{}'); } catch (e) { return {}; } }
  function save(map) { try { localStorage.setItem(KEY, JSON.stringify(map)); } catch (e) {} }
  function num(value) { return /^\\d+$/.test(String(value || '')) ? parseInt(value, 10) : null; }
  function cmp(a, b, mode) {
    var an = num(a.dataset.num);
    var bn = num(b.dataset.num);
    var at = (a.dataset.title || '').toLowerCase();
    var bt = (b.dataset.title || '').toLowerCase();
    function byTitle() { return at.localeCompare(bt, 'ru'); }
    if (mode === 'title') return byTitle();
    if (mode === 'updated') return (Number(b.dataset.updated) || 0) - (Number(a.dataset.updated) || 0) || byTitle();
    if (mode === 'status') {
      var rank = { error: 0, building: 1, queued: 2, none: 3, ok: 4 };
      var ra = rank[a.dataset.statusValue];
      var rb = rank[b.dataset.statusValue];
      if (ra == null) ra = 9;
      if (rb == null) rb = 9;
      if (ra !== rb) return ra - rb;
      if (an !== null && bn !== null) return an - bn;
      if (an !== null) return -1;
      if (bn !== null) return 1;
      return byTitle();
    }
    if (an !== null && bn !== null) return an - bn || byTitle();
    if (an !== null) return -1;
    if (bn !== null) return 1;
    return byTitle();
  }
  var saved = load();
  Array.prototype.forEach.call(document.querySelectorAll('.group-section[data-group]'), function (sec) {
    var grid = sec.querySelector('.grid');
    var select = sec.querySelector('.group-sort');
    if (!grid || !select) return;
    var id = sec.dataset.group;
    var mode = typeof saved[id] === 'string' ? saved[id] : 'num';
    if (['num', 'title', 'updated', 'status'].indexOf(mode) === -1) mode = 'num';
    select.value = mode;
    function applySort() {
      var decks = Array.prototype.slice.call(grid.querySelectorAll('.deck'));
      if (decks.length < 2) return;
      decks.sort(function (a, b) { return cmp(a, b, select.value); });
      decks.forEach(function (el) { grid.appendChild(el); });
    }
    select.addEventListener('change', function () {
      saved[id] = select.value;
      save(saved);
      applySort();
    });
    applySort();
  });
})();
</script>`,
      user
    )
  );
});

app.post('/upload', requireAuth, (req, res) => {
  upload.single('file')(req, res, (err) => {
    if (err || !req.file) {
      if (req.file) {
        try { fs.unlinkSync(req.file.path); } catch (e) {}
      }
      return res.redirect('/?error=upload');
    }
    const original = decodeUploadName(req.file.originalname);
    const slug = safeSlug(original);
    const isZip = /\.zip$/i.test(original);
    try {
      if (isZip) {
        extractZipProject(req.file.path, slug);
        try { fs.unlinkSync(req.file.path); } catch (e) {}
      } else {
        const existing = findDeckEntry(slug);
        if (existing && existing.type === 'project') {
          try { fs.unlinkSync(req.file.path); } catch (e) {}
          return res.redirect('/?error=slugtaken');
        }
        const target = path.join(DECKS, slug + '.md');
        fs.renameSync(req.file.path, target);
        fs.chmodSync(target, 0o644);
      }
      deckOwners[slug] = req.currentUser.username;
      saveDeckOwners();
      if (Object.prototype.hasOwnProperty.call(req.body || {}, 'groupId')) {
        const groupId = String(req.body.groupId || '');
        if (groupId && canManageGroup(req.currentUser, groupId)) deckGroups[slug] = groupId;
        else delete deckGroups[slug];
        saveDeckGroups();
      }
      removePdf(slug);
      enqueueBuild(slug);
      res.redirect('/?msg=uploaded');
    } catch (e) {
      try { fs.unlinkSync(req.file.path); } catch (e2) {}
      console.error('Ошибка загрузки:', e.message);
      res.redirect('/?error=upload');
    }
  });
});

app.post('/decks/:slug/rebuild', requireAuth, (req, res) => {
  const slug = safeSlug(req.params.slug);
  if (!canManageDeck(req.currentUser, slug)) return res.redirect('/?error=decknotfound');
  if (fs.existsSync(deckPath(slug))) enqueueBuild(slug);
  res.redirect('/?msg=rebuilt');
});

app.post('/decks/:slug/delete', requireAuth, (req, res) => {
  const slug = safeSlug(req.params.slug);
  if (!canManageDeck(req.currentUser, slug)) return res.redirect('/?error=decknotfound');
  removeDeckFiles(slug);
  removePdf(slug);
  if (deckGroups[slug]) {
    delete deckGroups[slug];
    saveDeckGroups();
  }
  if (deckOwners[slug]) {
    delete deckOwners[slug];
    saveDeckOwners();
  }
  if (assignments[slug]) {
    delete assignments[slug];
    saveAssignments();
  }
  try { fs.rmSync(assignmentFilesDir(slug), { recursive: true, force: true }); } catch (e) {}
  try { fs.rmSync(buildDir(slug), { recursive: true, force: true }); } catch (e) {}
  for (const [token, share] of shares) {
    if (share.slug === slug) shares.delete(token);
  }
  saveShares();
  res.redirect('/?msg=deleted');
});

app.post('/decks/:slug/group', requireAuth, (req, res) => {
  const slug = safeSlug(req.params.slug);
  if (!findDeckEntry(slug)) return res.redirect('/?error=decknotfound');
  if (!canManageDeck(req.currentUser, slug)) return res.redirect('/?error=decknotfound');
  const groupId = String(req.body.groupId || '');
  if (groupId && !canManageGroup(req.currentUser, groupId)) return res.redirect('/?error=groupnotfound');
  if (groupId) deckGroups[slug] = groupId;
  else delete deckGroups[slug];
  saveDeckGroups();
  res.redirect('/?msg=grouped');
});

app.get('/decks/:slug/pdf', requireAuth, async (req, res) => {
  const slug = safeSlug(req.params.slug);
  const deck = findDeckEntry(slug);
  if (!deck) return res.redirect('/?error=decknotfound');
  if (!canManageDeck(req.currentUser, slug)) return res.redirect('/?error=decknotfound');
  const target = pdfPath(slug);
  try {
    let fresh = false;
    try {
      fresh = fs.statSync(target).mtimeMs >= fs.statSync(deck.entry).mtimeMs;
    } catch (e) {}
    if (!fresh) await generatePdf(slug);
    const name = (extractTitle(slug) || slug).replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 80) || slug;
    res.download(target, name + '.pdf');
  } catch (e) {
    console.error('Не удалось сделать PDF для', slug + ':', e.message);
    res.redirect('/?error=pdf');
  }
});

app.get('/groups', requireAuth, (req, res) => {
  const user = req.currentUser;
  const isAdmin = user.role === 'admin';
  const decks = visibleDecksFor(user);
  const visibleGroups = visibleGroupsFor(user);
  const messages = {
    created: '<div class="msg ok">Группа создана.</div>',
    renamed: '<div class="msg ok">Группа переименована.</div>',
    deleted: '<div class="msg ok">Группа удалена. Презентации из неё остались без группы.</div>',
  };
  const errors = {
    name: 'Укажите название группы (до 80 символов).',
    exists: 'Группа с таким названием уже существует.',
    notfound: 'Группа не найдена.',
  };
  const notice = messages[req.query.msg] || '';
  const err = errors[req.query.error] ? `<div class="msg err">${errors[req.query.error]}</div>` : '';
  const rows = visibleGroups
    .map((group) => {
      const count = decks.filter((deck) => deck.groupId === group.id).length;
      const owner = isAdmin && group.owner && group.owner !== user.username ? ` <span class="badge building">${escapeHtml(group.owner)}</span>` : '';
      return `<div class="deck">
  <div class="meta">
    <div class="name">${escapeHtml(group.name)}${owner}</div>
    <div class="sub">презентаций: ${count}</div>
  </div>
  <form class="inline" method="post" action="/groups/${encodeURIComponent(group.id)}/rename">
    <input class="inline-input" type="text" name="name" value="${escapeHtml(group.name)}" maxlength="80" required>
    <button class="btn small secondary" type="submit">Переименовать</button>
  </form>
  <form class="inline" method="post" action="/groups/${encodeURIComponent(group.id)}/delete" onsubmit="return confirm('Удалить группу? Презентации останутся, но станут без группы.')"><button class="btn small danger" type="submit">Удалить</button></form>
</div>`;
    })
    .join('');

  res.send(
    layout(
      'Группы',
      `<h1>Группы</h1>
${notice}${err}
<div class="card">
  <h2 style="margin-top:0">Создать группу</h2>
  <form class="upload" method="post" action="/groups">
    <input type="text" name="name" maxlength="80" placeholder="Например, Программирование в Linux" required style="flex:1;min-width:260px">
    <button class="btn" type="submit">Создать</button>
  </form>
  <p class="sub">Например, отдельный предмет — отдельная группа. Презентации можно переносить между группами прямо в списке. Удаление группы не удаляет презентации.</p>
</div>
<h2>Группы (${visibleGroups.length})</h2>
<div class="grid">${rows || '<div class="card empty">Групп пока нет.</div>'}</div>`,
      user
    )
  );
});

app.post('/groups', requireAuth, (req, res) => {
  const name = normalizeGroupName(req.body.name);
  if (!name) return res.redirect('/groups?error=name');
  if (groupNameExists(name, undefined, req.currentUser.username)) return res.redirect('/groups?error=exists');
  groups.push({ id: crypto.randomBytes(6).toString('hex'), name, owner: req.currentUser.username, createdAt: new Date().toISOString() });
  saveGroups();
  res.redirect('/groups?msg=created');
});

app.post('/groups/:id/rename', requireAuth, (req, res) => {
  const group = findGroup(req.params.id);
  if (!group || !canManageGroup(req.currentUser, group.id)) return res.redirect('/groups?error=notfound');
  const name = normalizeGroupName(req.body.name);
  if (!name) return res.redirect('/groups?error=name');
  if (groupNameExists(name, group.id, group.owner)) return res.redirect('/groups?error=exists');
  group.name = name;
  saveGroups();
  res.redirect('/groups?msg=renamed');
});

app.post('/groups/:id/delete', requireAuth, (req, res) => {
  const group = findGroup(req.params.id);
  if (!group || !canManageGroup(req.currentUser, group.id)) return res.redirect('/groups?error=notfound');
  groups = groups.filter((item) => item.id !== group.id);
  let changed = false;
  for (const [slug, groupId] of Object.entries(deckGroups)) {
    if (groupId === group.id) {
      delete deckGroups[slug];
      changed = true;
    }
  }
  saveGroups();
  if (changed) saveDeckGroups();
  res.redirect('/groups?msg=deleted');
});

app.get('/decks/:slug/task', requireAuth, (req, res) => {
  const user = req.currentUser;
  const slug = safeSlug(req.params.slug);
  if (!findDeckEntry(slug) || !canManageDeck(user, slug)) return res.redirect('/?error=decknotfound');
  const title = extractTitle(slug);
  const assignment = assignmentFor(slug) || { text: '', files: [] };
  const messages = { saved: '<div class="msg ok">Задание сохранено.</div>' };
  const errors = { upload: 'Не удалось сохранить файлы. Проверьте размер (до 60 МБ каждый).' };
  const msg = messages[req.query.msg] || '';
  const err = errors[req.query.error] ? `<div class="msg err">${errors[req.query.error]}</div>` : '';
  const files = (assignment.files || [])
    .map((file) => {
      const size = Number(file.size) > 0 ? Math.max(1, Math.round(Number(file.size) / 1024)) + ' КБ' : '';
      return `<div class="deck">
  <div class="meta">
    <div class="name">${escapeHtml(file.name)}</div>
    <div class="sub">${size ? size + ' · ' : ''}добавлен ${escapeHtml(formatShareTime(file.createdAt))}</div>
  </div>
  <a class="btn small secondary" href="/decks/${encodeURIComponent(slug)}/task/file/${encodeURIComponent(file.storedName)}">Скачать</a>
  <form class="inline" method="post" action="/decks/${encodeURIComponent(slug)}/task/delete-file" onsubmit="return confirm('Удалить файл?')"><input type="hidden" name="storedName" value="${escapeHtml(file.storedName)}"><button class="btn small danger" type="submit">Удалить</button></form>
</div>`;
    })
    .join('');
  res.send(
    layout(
      'Задание: ' + title,
      `<h1>Задание к лекции</h1>
<p style="margin-top:-10px"><a href="/">← К списку презентаций</a></p>
${msg}${err}
<div class="card">
  <h2 style="margin-top:0">${escapeHtml(title)}</h2>
  <p class="sub" style="margin-top:0">Презентация: ${escapeHtml(slug)}</p>
</div>
<div class="card" style="margin-top:16px">
  <h2 style="margin-top:0">Текст задания</h2>
  <form method="post" action="/decks/${encodeURIComponent(slug)}/task">
    <textarea name="text" rows="6" style="width:100%;padding:10px 12px;border:1px solid #cbd5e1;border-radius:8px;font-size:15px;font-family:inherit">${escapeHtml(assignment.text || '')}</textarea>
    <button class="btn" type="submit" style="margin-top:12px">Сохранить текст</button>
  </form>
</div>
<div class="card" style="margin-top:16px">
  <h2 style="margin-top:0">Файлы задания</h2>
  <form class="upload" method="post" action="/decks/${encodeURIComponent(slug)}/task/files" enctype="multipart/form-data">
    <input type="file" name="files" multiple required>
    <button class="btn" type="submit">Загрузить файлы</button>
    <span class="sub">Любые файлы (PDF, DOCX, изображения и т.д.), до 60 МБ каждый.</span>
  </form>
  <div class="grid" style="margin-top:14px">${files || '<div class="card empty">Файлов пока нет.</div>'}</div>
</div>`,
      user
    )
  );
});

app.post('/decks/:slug/task', requireAuth, (req, res) => {
  const user = req.currentUser;
  const slug = safeSlug(req.params.slug);
  if (!findDeckEntry(slug) || !canManageDeck(user, slug)) return res.redirect('/?error=decknotfound');
  const entry = assignmentFor(slug) || { text: '', files: [] };
  entry.text = String(req.body.text || '').trim().slice(0, 20000);
  entry.files = entry.files || [];
  assignments[slug] = entry;
  saveAssignments();
  res.redirect('/decks/' + encodeURIComponent(slug) + '/task?msg=saved');
});

app.post('/decks/:slug/task/files', requireAuth, (req, res) => {
  const user = req.currentUser;
  const slug = safeSlug(req.params.slug);
  if (!findDeckEntry(slug) || !canManageDeck(user, slug)) return res.redirect('/?error=decknotfound');
  assignmentUpload.array('files', 20)(req, res, (err) => {
    const entry = assignmentFor(slug) || { text: '', files: [] };
    entry.files = entry.files || [];
    if (!err && req.files && req.files.length) {
      const dir = assignmentFilesDir(slug);
      fs.mkdirSync(dir, { recursive: true });
      for (const file of req.files) {
        const original = decodeUploadName(file.originalname) || 'file';
        const ext = path.extname(original).replace(/[^A-Za-z0-9.]/g, '').slice(0, 20);
        const storedName = crypto.randomBytes(8).toString('hex') + ext;
        fs.renameSync(file.path, path.join(dir, storedName));
        entry.files.push({ name: original, storedName, size: file.size || 0, createdAt: new Date().toISOString() });
      }
      assignments[slug] = entry;
      saveAssignments();
    } else if (err) {
      for (const file of req.files || []) {
        try { fs.unlinkSync(file.path); } catch (e) {}
      }
    }
    res.redirect('/decks/' + encodeURIComponent(slug) + '/task' + (err ? '?error=upload' : '?msg=saved'));
  });
});

app.post('/decks/:slug/task/delete-file', requireAuth, (req, res) => {
  const user = req.currentUser;
  const slug = safeSlug(req.params.slug);
  if (!findDeckEntry(slug) || !canManageDeck(user, slug)) return res.redirect('/?error=decknotfound');
  const storedName = String(req.body.storedName || '');
  const entry = assignmentFor(slug);
  if (entry && Array.isArray(entry.files)) {
    entry.files = entry.files.filter((file) => file.storedName !== storedName);
    assignments[slug] = entry;
    saveAssignments();
  }
  const target = assignmentFilePath(slug, storedName);
  if (target) {
    try { fs.unlinkSync(target); } catch (e) {}
  }
  res.redirect('/decks/' + encodeURIComponent(slug) + '/task?msg=saved');
});

app.get('/decks/:slug/task/file/:storedName', requireAuth, (req, res) => {
  const user = req.currentUser;
  const slug = safeSlug(req.params.slug);
  if (!canManageDeck(user, slug)) return res.redirect('/?error=decknotfound');
  const storedName = String(req.params.storedName || '');
  const target = assignmentFilePath(slug, storedName);
  if (!target || !fs.existsSync(target)) {
    return res.status(404).send(layout('Файл не найден', '<div class="card"><h1>Файл не найден</h1></div>', user));
  }
  const entry = assignmentFor(slug);
  const meta = entry && Array.isArray(entry.files) ? entry.files.find((file) => file.storedName === storedName) : null;
  res.download(target, (meta && meta.name) || storedName);
});

app.use('/p/:slug', requireAuth, (req, res, next) => {
  const slug = safeSlug(req.params.slug);
  const user = req.currentUser;
  if (user && user.role !== 'admin' && deckOwner(slug) !== user.username) {
    return res
      .status(403)
      .send(
        layout(
          'Доступ запрещён',
          '<div class="card"><h1>Доступ запрещён</h1><p>У вас нет доступа к этой презентации.</p></div>',
          user
        )
      );
  }
  const dir = buildDir(slug);
  const indexFile = path.join(dir, 'index.html');
  if (!fs.existsSync(indexFile)) {
    return res.status(404).send(layout('Нет сборки', `<div class="card"><h1>Презентация ещё не собрана</h1><p><a class="btn" href="/">К списку</a></p></div>`, req.currentUser));
  }
  const isIndex = req.path === '/' || req.path === '';
  if (isIndex) {
    let html = fs.readFileSync(indexFile, 'utf8');
    if (!req.allowPresenter) html = injectPresenterGuard(html, slug);
    trackDeckView(req);
    res.type('html').send(html);
    return;
  }
  express.static(dir, { index: 'index.html', fallthrough: true })(req, res, () => {
    let html = fs.readFileSync(indexFile, 'utf8');
    if (!req.allowPresenter) html = injectPresenterGuard(html, slug);
    trackDeckView(req);
    res.type('html').send(html);
  });
});

function siteAllDecks(site) {
  const out = [];
  if (site && Array.isArray(site.modules)) {
    for (const mod of site.modules) {
      for (const slug of mod.decks || []) {
        if (typeof slug === 'string' && !out.includes(slug)) out.push(slug);
      }
    }
  }
  for (const [slug, gid] of Object.entries(deckGroups)) {
    if (site && gid === site.groupId && !out.includes(slug)) out.push(slug);
  }
  return out;
}

function siteModules(site) {
  const mods = site && Array.isArray(site.modules) && site.modules.length
    ? site.modules.map((mod) => ({ title: mod.title, decks: [...(mod.decks || [])] }))
    : [{ title: 'Лекции', decks: [] }];
  const covered = new Set();
  for (const mod of mods) for (const slug of mod.decks) covered.add(slug);
  const extra = [];
  for (const [slug, gid] of Object.entries(deckGroups)) {
    if (site && gid === site.groupId && !covered.has(slug)) extra.push(slug);
  }
  extra.sort();
  if (extra.length) mods.push({ title: 'Другие', decks: extra });
  return mods;
}

function deckNumber(slug) {
  const m = String(slug || '').match(/^(\d{2})/);
  return m ? m[1] : '·';
}

function publicSiteHtml(site) {
  const pub = sitePublishedSet(site);
  const all = siteAllDecks(site);
  const openTotal = all.filter((slug) => pub.has(slug)).length;
  const total = all.length;
  const progress = total ? Math.round((openTotal / total) * 100) : 0;
  const firstOpen = all.find((slug) => pub.has(slug));
  const title = site.title || site.slug;
  const subtitle = site.subtitle || '';
  const kicker = site.kicker || 'Онлайн-презентации';
  const intro = site.intro || 'Выберите открытую лекцию. Внутри работают стрелки ← →, интерактивные демо и блок «Проверь себя».';
  const hint = site.hint || 'Выберите открытую лекцию. Внутри работают стрелки ← →, интерактивные демо и блок «Проверь себя».';
  const footerLead = site.footerLead || 'Санкт-Петербургский государственный университет.';
  const footerText = site.footerText || 'Портал интерактивных презентаций. Нажмите на лекцию, чтобы открыть её.';
  const logoSrc = site.logo || '/spbu-logo.png';
  const logoAlt = site.logoAlt || 'Санкт-Петербургский государственный университет';

  const lockIcon = `<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="10" width="16" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg>`;

  const modulesHtml = siteModules(site)
    .map((mod) => {
      const decks = (mod.decks || []).filter((slug) => deckExists(slug));
      const numbers = decks.map((slug) => deckNumber(slug)).filter((num) => num !== '·');
      const range = numbers.length > 1 ? `${numbers[0]}–${numbers[numbers.length - 1]}` : numbers[0] || '';
      const openCount = decks.filter((slug) => pub.has(slug)).length;
      const meta = decks.length ? [range, `открыто ${openCount} из ${decks.length}`].filter(Boolean).join(' · ') : 'скоро';
      const cards = decks
        .map((slug, index) => {
          const num = deckNumber(slug) === '·' ? String(index + 1).padStart(2, '0') : deckNumber(slug);
          const t = escapeHtml(extractTitle(slug));
          const info = sitePublishedInfo(site, slug);
          if (info.active) {
            const untilText = info.until ? ` <span class="badge until">до ${escapeHtml(formatShareTime(info.until))}</span>` : '';
            return `        <a class="card is-open" href="/p/${encodeURIComponent(slug)}/">
          <span class="num">${num}</span>
          <span class="body"><span class="title">${t}</span><span class="badge">Открыта</span>${untilText}</span>
          <span class="arrow">→</span>
        </a>`;
          }
          return `        <div class="card is-locked" aria-disabled="true">
          <span class="num">${num}</span>
          <span class="body"><span class="title">${t}</span><span class="badge badge-locked">Закрыта</span></span>
          <span class="lock">${lockIcon}</span>
        </div>`;
        })
        .join('\n');
      const cardsHtml = cards || `        <div class="card is-soon" aria-disabled="true">
          <span class="num">—</span>
          <span class="body"><span class="title">Материалы готовятся</span><span class="badge badge-soon">Скоро</span></span>
          <span class="lock">${lockIcon}</span>
        </div>`;
      return `      <section class="module">
        <div class="module-head">
          <h2>${escapeHtml(mod.title)}</h2>
          <span>${escapeHtml(meta)}</span>
        </div>
        <div class="grid">
${cardsHtml}
        </div>
      </section>`;
    })
    .join('\n');

  const continueHref = firstOpen ? `/p/${encodeURIComponent(firstOpen)}/` : '#';
  const continueLabel = firstOpen
    ? deckNumber(firstOpen) === '·'
      ? 'Продолжить обучение →'
      : `Продолжить: лекция ${deckNumber(firstOpen)} →`
    : 'Лекции ещё не открыты';
  const nextHint = firstOpen
    ? hint
    : 'Лекции появятся здесь, когда преподаватель включит их.';

  const videoSection = site.video
    ? `      <section class="video-block" aria-label="Видео">
        <video controls preload="metadata" playsinline>
          <source src="/media/${escapeHtml(site.video)}" type="video/mp4">
          Ваш браузер не поддерживает встроенное видео.
        </video>
      </section>`
    : '';

  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  :root {
    --terracotta: #9f2d20; --terracotta-dark: #7d2118; --graphite: #181818;
    --paper: #fbf9f7; --gray: #a8adb4; --turquoise: #93cfbd; --muted: #5f6064; --line: #e8e9eb;
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--paper); color: var(--graphite); font-family: 'Open Sans', 'Segoe UI', system-ui, -apple-system, sans-serif; -webkit-font-smoothing: antialiased; }
  .hero { position: relative; overflow: hidden; padding: clamp(1.8rem,4vw,3rem) clamp(1.2rem,5vw,6rem) clamp(2.4rem,5vw,3.6rem); color: #fff; background: radial-gradient(circle at 88% 8%, rgb(159 45 32 / 40%) 0 17%, transparent 18%), linear-gradient(128deg, #181818 0 68%, #242122 68% 100%); }
  .hero::after { content: ''; position: absolute; right: -6rem; top: -8rem; width: 28rem; height: 28rem; border: 1.2rem solid rgb(159 45 32 / 45%); border-radius: 50%; pointer-events: none; }
  .hero-inner { position: relative; z-index: 1; display: grid; grid-template-columns: minmax(0,1.25fr) minmax(16rem,0.75fr); gap: clamp(1.6rem,4vw,3.5rem); align-items: end; max-width: 78rem; margin: 0 auto; }
  .logo { width: clamp(9rem,18vw,13rem); height: auto; display: block; }
  .kicker { display: inline-block; margin: 1.6rem 0 0.9rem; padding: 0.28rem 0.7rem; border: 1px solid rgb(255 255 255 / 45%); border-radius: 999px; font-size: 0.68rem; font-weight: 600; letter-spacing: 0.12em; text-transform: uppercase; color: #f0d9d4; }
  h1 { max-width: 16ch; margin: 0; font-size: clamp(2.4rem,5.2vw,4.1rem); line-height: 1.02; letter-spacing: -0.02em; }
  .lead { max-width: 42rem; margin: 1rem 0 0; color: #ded9d7; font-size: clamp(0.95rem,1.2vw,1.05rem); line-height: 1.6; }
  .panel { padding: 1.3rem 1.4rem 1.4rem; border: 1px solid rgb(255 255 255 / 16%); border-radius: 0.8rem; background: rgb(255 255 255 / 7%); }
  .panel-label { display: block; color: #d8cfcb; font-size: 0.66rem; font-weight: 700; letter-spacing: 0.14em; text-transform: uppercase; }
  .panel-count { display: block; margin-top: 0.35rem; font-size: 2.1rem; font-weight: 800; line-height: 1; }
  .panel-count span { color: var(--gray); font-size: 1.05rem; font-weight: 600; }
  .bar { height: 0.45rem; margin: 1rem 0 1.1rem; border-radius: 999px; background: rgb(255 255 255 / 16%); overflow: hidden; }
  .bar i { display: block; height: 100%; border-radius: inherit; background: var(--turquoise); }
  .cta { display: inline-flex; align-items: center; gap: 0.4rem; padding: 0.62rem 1rem; border-radius: 0.45rem; background: var(--terracotta); color: #fff; font-size: 0.86rem; font-weight: 700; text-decoration: none; }
  .cta:hover { background: var(--terracotta-dark); }
  .next-hint { margin: 0.85rem 0 0; color: #cfc7c4; font-size: 0.76rem; line-height: 1.45; }
  main { max-width: 78rem; margin: 0 auto; padding: clamp(1.6rem,4vw,2.6rem) clamp(1.2rem,4vw,2rem) 2.6rem; }
  .intro { display: flex; flex-wrap: wrap; gap: 0.5rem 1.4rem; justify-content: space-between; margin: 0 0 0.4rem; color: var(--muted); font-size: 0.88rem; line-height: 1.5; }
  .module { margin-top: 2.1rem; }
  .module:first-of-type { margin-top: 1.2rem; }
  .module-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0.4rem 0.9rem; margin-bottom: 0.9rem; padding-bottom: 0.55rem; border-bottom: 1px solid var(--line); }
  .module-head h2 { margin: 0; color: var(--terracotta); font-size: 0.86rem; font-weight: 800; letter-spacing: 0.15em; text-transform: uppercase; }
  .module-head span { color: var(--muted); font-size: 0.78rem; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(19rem, 1fr)); gap: 0.75rem; }
  .card { display: grid; grid-template-columns: auto minmax(0,1fr) auto; align-items: center; gap: 0.85rem; min-height: 4.2rem; padding: 0.85rem 1rem; border: 1px solid var(--line); border-left: 5px solid var(--gray); border-radius: 0.55rem; background: #fff; color: inherit; text-decoration: none; box-shadow: 0 3px 14px rgb(24 24 24 / 5%); }
  .is-open { border-left-color: var(--terracotta); }
  .is-open:hover { transform: translateY(-2px); border-color: #dcd7d4; border-left-color: var(--terracotta); box-shadow: 0 8px 22px rgb(24 24 24 / 9%); }
  .is-open:hover .arrow { color: var(--terracotta); transform: translateX(2px); }
  .num { min-width: 2rem; color: var(--terracotta); font-size: 1.22rem; font-weight: 800; letter-spacing: -0.02em; }
  .body { display: grid; gap: 0.3rem; min-width: 0; }
  .title { font-size: 0.92rem; font-weight: 600; line-height: 1.35; }
  .badge { justify-self: start; padding: 0.1rem 0.45rem; border-radius: 999px; background: #e7f5f0; color: #2f6b5b; font-size: 0.62rem; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; }
  .badge.until { background: #fde7e5; color: #9f2d20; }
  .arrow { color: var(--gray); font-size: 1.1rem; }
  .is-locked { background: #f5f3f1; border-left-color: var(--gray); box-shadow: none; cursor: default; }
  .is-locked .num, .is-locked .title { color: #77797d; }
  .is-locked .num { color: var(--gray); }
  .badge-locked { background: #ececee; color: #77797d; }
  .badge-soon { background: #e7f5f0; color: #2f6b5b; }
  .is-soon { background: #f5f3f1; border-left-color: var(--turquoise); box-shadow: none; cursor: default; }
  .is-soon .title { color: #77797d; }
  .lock { display: inline-flex; color: var(--gray); }
  .video-block { margin-top: 2.6rem; padding-top: 1.8rem; border-top: 1px solid var(--line); }
  .video-block video { display: block; width: 100%; max-width: 56rem; margin: 0 auto; border-radius: 0.7rem; background: #000; box-shadow: 0 10px 30px rgb(24 24 24 / 12%); }
  footer { max-width: 78rem; margin: 0 auto; padding: 1.2rem clamp(1.2rem,4vw,2rem) 2.6rem; border-top: 1px solid var(--line); color: var(--muted); font-size: 0.78rem; line-height: 1.55; }
  footer b { color: var(--terracotta); }
  @media (max-width: 860px) { .hero-inner { grid-template-columns: minmax(0,1fr); align-items: start; } .panel { max-width: 26rem; } h1 { max-width: none; } }
</style>
</head>
<body>
<header class="hero">
  <div class="hero-inner">
    <div>
      <img class="logo" src="${escapeHtml(logoSrc)}" alt="${escapeHtml(logoAlt)}">
      <div class="kicker">${escapeHtml(kicker)}</div>
      <h1>${escapeHtml(title)}</h1>
      <p class="lead">${escapeHtml(subtitle)}</p>
    </div>
    <div class="panel">
      <span class="panel-label">Открыто лекций</span>
      <span class="panel-count">${openTotal} <span>из ${total}</span></span>
      <div class="bar"><i style="width:${progress}%"></i></div>
      <a class="cta" href="${continueHref}">${continueLabel}</a>
      <p class="next-hint">${nextHint}</p>
    </div>
  </div>
</header>
<main>
  <p class="intro">
    <span>${escapeHtml(intro)}</span>
    <span>${openTotal} из ${total} лекций доступны</span>
  </p>
${modulesHtml}
${videoSection}
</main>
<footer>
  <b>${escapeHtml(footerLead)}</b>
  ${escapeHtml(footerText)}
</footer>
</body>
</html>`;
}

app.get('/sites', requireAuth, (req, res) => {
  const user = req.currentUser;
  const isAdmin = user.role === 'admin';
  const visible = Object.values(sites).filter((site) => isAdmin || site.owner === user.username);
  const messages = {
    created: '<div class="msg ok">Сайт создан.</div>',
    deleted: '<div class="msg ok">Сайт удалён.</div>',
    saved: '<div class="msg ok">Сайт сохранён.</div>',
  };
  const errors = {
    slug: 'Укажите короткий адрес (латиница, цифры, дефис).',
    slugtaken: 'Этот адрес уже занят.',
    reserved: 'Этот адрес зарезервирован.',
    title: 'Укажите название сайта.',
    group: 'Группа не найдена или недоступна.',
  };
  const notice = messages[req.query.msg] || '';
  const err = errors[req.query.error] ? `<div class="msg err">${errors[req.query.error]}</div>` : '';
  const groupOptions = visibleGroupsFor(user)
    .map((group) => `<option value="${escapeHtml(group.id)}">${escapeHtml(group.name)}</option>`)
    .join('');
  const rows = visible
    .map((site) => {
      const open = siteAllDecks(site).filter((slug) => sitePublishedSet(site).has(slug)).length;
      const total = siteAllDecks(site).length;
      const owner = isAdmin && site.owner !== user.username ? ` · <span class="badge building">${escapeHtml(site.owner)}</span>` : '';
      return `<div class="deck">
  <div class="meta">
    <div class="name">${escapeHtml(site.title)}${owner}</div>
    <div class="sub">${escapeHtml(PUBLIC_URL)}/${escapeHtml(site.slug)} · открыто ${open} из ${total}</div>
  </div>
  <a class="btn small" href="/${encodeURIComponent(site.slug)}" target="_blank" rel="noopener">Открыть</a>
  <a class="btn small secondary" href="/sites/${encodeURIComponent(site.slug)}">Управлять</a>
  <form class="inline" method="post" action="/sites/${encodeURIComponent(site.slug)}/delete" onsubmit="return confirm('Удалить сайт?')"><button class="btn small danger" type="submit">Удалить</button></form>
</div>`;
    })
    .join('');

  res.send(
    layout(
      'Сайты',
      `<h1>Сайты</h1>
${notice}${err}
<div class="card">
  <h2 style="margin-top:0">Создать сайт</h2>
  <form class="upload" method="post" action="/sites">
    <input type="text" name="slug" placeholder="Адрес, напр. diskoteka" pattern="[a-z0-9-]{2,60}" title="2–60 символов: латиница, цифры, дефис" required style="flex:1;min-width:170px">
    <input type="text" name="title" placeholder="Название, напр. Мой курс" maxlength="80" required style="flex:1;min-width:240px">
    ${groupOptions ? `<select name="groupId" class="group-select" title="Группа"><option value="">Без группы</option>${groupOptions}</select>` : ''}
    <button class="btn" type="submit">Создать</button>
  </form>
  <p class="sub">Студенты открывают сайт по адресу ${escapeHtml(PUBLIC_URL)}/адрес без пароля. На странице управления можно включать и выключать лекции.</p>
</div>
<h2>Сайты (${visible.length})</h2>
<div class="grid">${rows || '<div class="card empty">Сайтов пока нет.</div>'}</div>`,
      user
    )
  );
});

app.post('/sites', requireAuth, (req, res) => {
  const user = req.currentUser;
  const slug = normalizeSiteSlug(req.body.slug);
  const title = String(req.body.title || '').trim().slice(0, 80);
  const groupId = String(req.body.groupId || '');
  if (!slug || slug.length < 2) return res.redirect('/sites?error=slug');
  if (RESERVED_SLUGS.has(slug)) return res.redirect('/sites?error=reserved');
  if (findSite(slug)) return res.redirect('/sites?error=slugtaken');
  if (!title) return res.redirect('/sites?error=title');
  if (groupId && !canManageGroup(user, groupId)) return res.redirect('/sites?error=group');
  const site = {
    slug,
    title,
    subtitle: '',
    owner: user.username,
    groupId,
    createdAt: new Date().toISOString(),
    modules: [],
    published: [],
  };
  sites[slug] = site;
  saveSites();
  res.redirect('/sites?msg=created');
});

app.get('/sites/:slug', requireAuth, (req, res) => {
  const user = req.currentUser;
  const site = findSite(req.params.slug);
  if (!site || !canManageSite(user, site)) return res.redirect('/sites');
  const pub = sitePublishedSet(site);
  const messages = {
    saved: '<div class="msg ok">Сайт сохранён.</div>',
    published: '<div class="msg ok">Изменения применены.</div>',
    activated: '<div class="msg ok">Лекция активирована на сайте.</div>',
    deactivated: '<div class="msg ok">Лекция выключена на сайте.</div>',
  };
  const notice = messages[req.query.msg] || '';
  const publicUrl = `${PUBLIC_URL}/${site.slug}`;
  const modulesRows = siteModules(site)
    .map((mod) => {
      const cards = (mod.decks || [])
        .filter((slug) => deckExists(slug))
        .map((slug) => {
          const info = sitePublishedInfo(site, slug);
          const on = info.active;
          const untilText = info.until ? ` · активна до ${formatShareTime(info.until)}` : '';
          return `<div class="deck">
  <div class="meta">
    <div class="name">${escapeHtml(deckNumber(slug))} · ${escapeHtml(extractTitle(slug))}</div>
    <div class="sub">${escapeHtml(slug)}${on ? untilText : ''}</div>
  </div>
  <form class="inline" method="post" action="/sites/${encodeURIComponent(site.slug)}/publish/${encodeURIComponent(slug)}">
    <button class="btn small ${on ? 'danger' : ''}" type="submit">${on ? 'Выключить' : 'Включить'}</button>
  </form>
</div>`;
        })
        .join('');
      return `<h2 class="group-title">${escapeHtml(mod.title)}</h2>
<div class="grid">${cards || '<div class="card empty">В этом разделе нет лекций.</div>'}</div>`;
    })
    .join('\n');

  res.send(
    layout(
      'Сайт: ' + site.title,
      `<h1>Сайт «${escapeHtml(site.title)}»</h1>
<p style="margin-top:-10px"><a href="/sites">← К сайтам</a></p>
${notice}
<div class="card">
  <h2 style="margin-top:0">Адрес для студентов</h2>
  <div class="upload">
    <input id="siteUrl" type="text" readonly value="${escapeHtml(publicUrl)}" style="flex:1;min-width:260px;padding:10px 12px;border:1px solid #cbd5e1;border-radius:8px;font-size:14px">
    <button class="btn" type="button" onclick="const i=document.getElementById('siteUrl');i.select();navigator.clipboard&&navigator.clipboard.writeText(i.value);this.textContent='Скопировано'">Копировать</button>
    <a class="btn secondary" href="${escapeHtml(publicUrl)}" target="_blank" rel="noopener">Открыть</a>
  </div>
  <p class="sub">Страница открывается без пароля. Включённые лекции видны и запускаются студентами.</p>
</div>
<div class="card" style="margin-top:16px">
  <h2 style="margin-top:0">Название, подзаголовок и видео</h2>
  <form class="upload" method="post" action="/sites/${encodeURIComponent(site.slug)}">
    <input type="text" name="title" value="${escapeHtml(site.title)}" maxlength="80" required style="flex:1;min-width:220px">
    <input type="text" name="subtitle" value="${escapeHtml(site.subtitle || '')}" maxlength="200" placeholder="Подзаголовок" style="flex:1;min-width:260px">
    <input type="text" name="video" value="${escapeHtml(site.video || '')}" maxlength="120" placeholder="Видеофайл из public/media/, напр. intro.mp4" style="flex:1;min-width:240px">
    <button class="btn" type="submit">Сохранить</button>
  </form>
  <p class="sub">Видео показывается внизу публичной страницы. Оставьте поле пустым, чтобы убрать видео.</p>
</div>
<h2>Лекции — включайте и выключайте</h2>
${modulesRows}`,
      user
    )
  );
});

app.post('/sites/:slug', requireAuth, (req, res) => {
  const user = req.currentUser;
  const site = findSite(req.params.slug);
  if (!site || !canManageSite(user, site)) return res.redirect('/sites');
  site.title = String(req.body.title || '').trim().slice(0, 80) || site.title;
  site.subtitle = String(req.body.subtitle || '').trim().slice(0, 200);
  site.video = String(req.body.video || '').trim().replace(/^\/+/, '').slice(0, 120);
  saveSites();
  res.redirect('/sites/' + encodeURIComponent(site.slug) + '?msg=saved');
});

app.post('/sites/:slug/publish/:deck', requireAuth, (req, res) => {
  const user = req.currentUser;
  const site = findSite(req.params.slug);
  if (!site || !canManageSite(user, site)) return res.redirect('/sites');
  const deck = safeSlug(req.params.deck);
  if (!siteAllDecks(site).includes(deck)) return res.redirect('/sites/' + encodeURIComponent(site.slug));
  if (!site.published || typeof site.published !== 'object' || Array.isArray(site.published)) site.published = {};
  const info = sitePublishedInfo(site, deck);
  if (info.active) delete site.published[deck];
  else site.published[deck] = null;
  saveSites();
  const back = req.body.back === 'share' ? '/share/' + encodeURIComponent(deck) : '/sites/' + encodeURIComponent(site.slug);
  res.redirect(back + '?msg=' + (info.active ? 'deactivated' : 'published'));
});

app.post('/sites/:slug/publish-timed/:deck', requireAuth, (req, res) => {
  const user = req.currentUser;
  const site = findSite(req.params.slug);
  if (!site || !canManageSite(user, site)) return res.redirect('/sites');
  const deck = safeSlug(req.params.deck);
  if (!siteAllDecks(site).includes(deck)) return res.redirect('/sites/' + encodeURIComponent(site.slug));
  let minutes = parseInt(req.body.duration, 10);
  if (!Number.isFinite(minutes) || minutes < 0) minutes = 60;
  if (minutes > 525600) minutes = 525600;
  if (!site.published || typeof site.published !== 'object' || Array.isArray(site.published)) site.published = {};
  site.published[deck] = minutes > 0 ? new Date(Date.now() + minutes * 60000).toISOString() : null;
  saveSites();
  const back = req.body.back === 'share' ? '/share/' + encodeURIComponent(deck) : '/sites/' + encodeURIComponent(site.slug);
  res.redirect(back + '?msg=activated');
});

app.post('/sites/:slug/delete', requireAuth, (req, res) => {
  const user = req.currentUser;
  const site = findSite(req.params.slug);
  if (!site || !canManageSite(user, site)) return res.redirect('/sites');
  delete sites[site.slug];
  saveSites();
  res.redirect('/sites?msg=deleted');
});

require('./quiz.js')(app, {
  DATA,
  ROOT,
  requireAuth,
  currentUser,
  canManageDeck,
  findDeckEntry,
  escapeHtml,
  layout,
});

app.get('/:slug', (req, res) => {
  const site = findSite(req.params.slug);
  if (!site) {
    return res
      .status(404)
      .send(
        layout(
          'Не найдено',
          '<div class="card"><h1>Страница не найдена</h1><p>Такой страницы нет на портале.</p><p><a class="btn" href="/login">Войти</a></p></div>',
          null
        )
      );
  }
  res.set('Cache-Control', 'no-store');
  res.send(publicSiteHtml(site));
});

for (const slug of fs.existsSync(BUILDS) ? fs.readdirSync(BUILDS) : []) {
  const st = readStatus(slug);
  if (st.status === 'building') writeStatus(slug, { status: 'error', error: 'Сборка была прервана перезапуском сервиса.' });
}

app.listen(PORT, HOST, () => {
  console.log(`slidev-portal listening on http://${HOST}:${PORT}`);
});
