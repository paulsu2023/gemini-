// Gemini 体验 —— Vertex AI 代理服务端
// 职责：持有服务账号凭据（绝不下发到浏览器）、自动适配本地系统代理、转发对话/画图/Omni与Veo视频/语音请求、本地+Google云免费层长期记忆存储
import 'dotenv/config';
import express from 'express';
import crypto from 'node:crypto';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import nodeFetch from 'node-fetch';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { GoogleAuth } from 'google-auth-library';
import { GoogleGenAI } from '@google/genai';
import { MODELS } from './models.js';
import { attachLiveProxy } from './live-proxy.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const ACCESS_PASSWORD = process.env.ACCESS_PASSWORD || 'brysj';
const VIDEO_PASSWORD = process.env.VIDEO_PASSWORD || 'hhrhl';
const DEFAULT_REGION = process.env.VERTEX_REGION || 'us-central1';

// ---------- 代理自动探测与挂载（解决国内 Windows 开启系统代理但未设环境变量导致 Node fetch 超时/断连） ----------
function detectWindowsSystemProxy() {
  if (process.platform !== 'win32') return '';
  try {
    const out = execSync('reg query "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"', { encoding: 'utf8', timeout: 1500 });
    const enabled = /ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(out);
    const server = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(out)?.[1]?.trim();
    if (!enabled || !server) return '';
    const hostPort = server.includes('=') ? (/https=([^;]+)/i.exec(server)?.[1] || server.split(';')[0].split('=')[1]) : server;
    return hostPort.startsWith('http') ? hostPort : `http://${hostPort}`;
  } catch { return ''; }
}
async function setupProxyIfAvailable() {
  let proxyUrl = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || detectWindowsSystemProxy();
  if (!proxyUrl) return;
  try {
    const u = new URL(proxyUrl);
    const ok = await new Promise((resolve) => {
      const sock = net.connect({ host: u.hostname, port: Number(u.port) || 80, timeout: 600 }, () => { sock.destroy(); resolve(true); });
      sock.on('error', () => resolve(false));
      sock.on('timeout', () => { sock.destroy(); resolve(false); });
    });
    if (!ok) return;
    process.env.HTTPS_PROXY = proxyUrl;
    process.env.HTTP_PROXY = proxyUrl;
    const nativeFetch = globalThis.fetch;
    globalThis.fetch = async (input, init = {}) => {
      const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url || '';
      if (/^https?:\/\/(localhost|127\.0\.0\.1)\b/i.test(rawUrl)) return nativeFetch(input, init);
      let url = input;
      let baseOpts = { ...init };
      if (input && typeof input === 'object' && 'url' in input && !(input instanceof URL)) {
        url = input.url;
        baseOpts = {
          method: input.method,
          headers: Object.fromEntries(input.headers.entries()),
          body: input.body ? Buffer.from(await input.arrayBuffer()) : undefined,
          signal: input.signal || init.signal,
          ...init,
        };
      }
      // 每次请求使用独立非复用连接（避免本地 Clash/代理关闭空闲连接导致 TLS 握手断连），并对瞬态断连自动重试 3 次
      let lastErr;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const agent = new HttpsProxyAgent(proxyUrl, { keepAlive: false });
          const res = await nodeFetch(url, { ...baseOpts, agent });
          if (res.body && !res.body.getReader) {
            return new Response(Readable.toWeb(res.body), {
              status: res.status,
              statusText: res.statusText,
              headers: Object.fromEntries(res.headers.entries()),
            });
          }
          return res;
        } catch (err) {
          lastErr = err;
          if (baseOpts.signal?.aborted) throw err;
          const msg = String(err?.message || err);
          if (attempt < 2 && /socket disconnected|ECONNRESET|ETIMEDOUT|socket hang up|EPIPE|network|fetch failed/i.test(msg)) {
            await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
            continue;
          }
          throw err;
        }
      }
      throw lastErr;
    };
    console.log(`🌐 已启用网络代理（含 TLS 防断连自动重试）：${proxyUrl}`);
    return proxyUrl;
  } catch { return ''; }
}
const activeProxyUrl = (await setupProxyIfAvailable()) || '';

// ---------- 凭据加载：优先环境变量（线上部署），其次项目内 credentials/service-account.json ----------
function loadCredentials() {
  const raw = process.env.GOOGLE_CREDENTIALS_JSON;
  if (raw) {
    const text = raw.trim().startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8');
    return JSON.parse(text);
  }
  const candidates = [
    process.env.CREDENTIALS_FILE,
    path.join(__dirname, 'credentials', 'service-account.json'),
    process.env.GOOGLE_APPLICATION_CREDENTIALS,
  ].filter(Boolean);
  const file = candidates.find((f) => fs.existsSync(f));
  if (file) return JSON.parse(fs.readFileSync(file, 'utf8'));
  throw new Error('未找到 Google 服务账号凭据：请设置 GOOGLE_CREDENTIALS_JSON 或把 JSON 放到 credentials/service-account.json');
}
const credentials = loadCredentials();
const PROJECT = process.env.GCP_PROJECT || credentials.project_id;
const MEMORY_BUCKET = process.env.MEMORY_BUCKET || `${PROJECT}-gemini-memory`;
const googleAuth = new GoogleAuth({ credentials, scopes: ['https://www.googleapis.com/auth/cloud-platform'] });

// 按区域缓存客户端（Gemini 3/4/Omni 在 global，Veo 在 us-central1）
const clients = new Map();
function client(location = 'global') {
  if (!clients.has(location)) {
    clients.set(location, new GoogleGenAI({
      vertexai: true, project: PROJECT, location,
      googleAuthOptions: { credentials, scopes: ['https://www.googleapis.com/auth/cloud-platform'] },
    }));
  }
  return clients.get(location);
}
function resolveLocation(model, fallback) {
  const m = MODELS.find((x) => x.id === model);
  if (m?.location) return m.location;
  if (/omni/i.test(model)) return 'global';
  return fallback || 'global';
}

// ---------- 访问密码与朋友昵称登录认证（普通朋友口令 brysj，管理员/视频解锁口令 hhrhl） ----------
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || VIDEO_PASSWORD || 'hhrhl';
const tokenOf = (pwd) => crypto.createHash('sha256').update('gemini-tiyan:' + pwd).digest('hex');
const VALID_TOKEN = ACCESS_PASSWORD ? tokenOf(ACCESS_PASSWORD) : '';

function makeUserToken(nickname = 'default', isAdmin = false) {
  const payload = JSON.stringify({ n: String(nickname).trim() || 'default', a: isAdmin ? 1 : 0 });
  const b64 = Buffer.from(payload, 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', 'gemini-tiyan:' + ACCESS_PASSWORD + ':' + ADMIN_PASSWORD).update(b64).digest('hex');
  return `${b64}.${sig}`;
}

function parseUserToken(token = '') {
  if (!ACCESS_PASSWORD) return { ok: true, nickname: 'default', isAdmin: true };
  if (!token) return { ok: false };
  if (token.includes('.')) {
    const [b64, sig] = token.split('.');
    const expected1 = crypto.createHmac('sha256', 'gemini-tiyan:' + ACCESS_PASSWORD + ':' + ADMIN_PASSWORD).update(b64 || '').digest('hex');
    const expectedLegacy = crypto.createHmac('sha256', 'gemini-tiyan:' + ACCESS_PASSWORD).update(b64 || '').digest('hex');
    const match1 = sig && sig.length === expected1.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected1));
    const matchLegacy = !match1 && sig && sig.length === expectedLegacy.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expectedLegacy));
    if (match1 || matchLegacy) {
      const raw = Buffer.from(b64, 'base64url').toString('utf8') || 'default';
      if (raw.startsWith('{')) {
        try {
          const obj = JSON.parse(raw);
          return { ok: true, nickname: obj.n || 'default', isAdmin: !!obj.a };
        } catch {}
      }
      return { ok: true, nickname: raw, isAdmin: false };
    }
    return { ok: false };
  }
  if (token.length === VALID_TOKEN.length && crypto.timingSafeEqual(Buffer.from(token), Buffer.from(VALID_TOKEN))) {
    return { ok: true, nickname: 'default', isAdmin: false };
  }
  return { ok: false };
}

// 判断是否为本机 localhost / 127.0.0.1 直接访问（本机主人自用免登录、免密码、免视频密码、直享管理员权限）
function isLocalDirectRequest(req) {
  if (process.env.VERCEL || process.env.REQUIRE_VIDEO_PASSWORD === '1') return false;
  if (req.get('cf-ray') || req.get('cf-connecting-ip') || req.get('x-forwarded-for')) return false;
  const host = (req.get('x-forwarded-host') || req.get('host') || '').toLowerCase();
  const origin = (req.get('origin') || req.get('referer') || '').toLowerCase();
  if (origin && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/.test(origin)) return false;
  return /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);
}

function auth(req, res, next) {
  if (isLocalDirectRequest(req)) {
    const headerNick = req.get('x-user-nickname') ? decodeURIComponent(req.get('x-user-nickname')) : '';
    req.userNickname = (headerNick || 'default').trim();
    req.isAdmin = true;
    return next();
  }
  const t = req.get('x-access-token') || req.query.token || '';
  const parsed = parseUserToken(t);
  if (!parsed.ok) return res.status(401).json({ error: '请先输入昵称与访问密码登录' });
  const headerNick = req.get('x-user-nickname') ? decodeURIComponent(req.get('x-user-nickname')) : '';
  req.userNickname = (headerNick || parsed.nickname || 'default').trim();
  req.isAdmin = !!parsed.isAdmin || (req.get('x-admin-password') === ADMIN_PASSWORD);
  const u = usersRegistry.users?.[safeUserKey(req.userNickname)];
  if (u?.blocked && !req.isAdmin) return res.status(403).json({ error: `昵称「${req.userNickname}」已被管理员停用` });
  next();
}

// 管理员专属权限校验：仅允许本机 localhost 直连，或携带管理员密码 (hhrhl) 的请求访问
function adminAuth(req, res, next) {
  auth(req, res, () => {
    if (req.isAdmin || isLocalDirectRequest(req) || req.get('x-admin-password') === ADMIN_PASSWORD) {
      return next();
    }
    return res.status(403).json({ error: '仅管理员可访问用户管理后台（需管理员口令）', needAdminPassword: true });
  });
}

const app = express();
app.use(express.json({ limit: '100mb' }));
app.use(express.static(path.join(__dirname, 'public')));
// 前端依赖直接从 node_modules 提供，无需 CDN，国内网络也能稳定打开
const nm = (p) => path.join(__dirname, 'node_modules', p);
app.use('/vendor/marked', express.static(nm('marked/lib')));
app.use('/vendor/dompurify', express.static(nm('dompurify/dist')));
app.use('/vendor/hljs', express.static(nm('@highlightjs/cdn-assets')));
app.use('/vendor/katex', express.static(nm('katex/dist')));
app.get('/pricing.js', (req, res) => res.sendFile(path.join(__dirname, 'pricing.js')));

app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/api/config', (req, res) => {
  const isLocal = isLocalDirectRequest(req);
  res.json({
    needPassword: !isLocal && !!ACCESS_PASSWORD,
    requireNickname: !isLocal,
    needVideoPassword: !isLocal,
    isAdmin: isLocal,
    project: PROJECT,
    memoryBucket: MEMORY_BUCKET,
    models: MODELS,
  });
});

const errMsg = (e) => {
  const s = String(e?.message || e);
  try { const j = JSON.parse(s); return j.error?.message || s; } catch { return s; }
};

// ---------- 长期记忆与云端同步（本地 data/ 目录 + Google Cloud Storage US-CENTRAL1 永久免费层） ----------
let LOCAL_MEM_DIR = path.join(__dirname, 'data', 'memories');
try {
  fs.mkdirSync(LOCAL_MEM_DIR, { recursive: true });
} catch {
  LOCAL_MEM_DIR = path.join(os.tmpdir(), 'gemini-tiyan-memories');
  try { fs.mkdirSync(LOCAL_MEM_DIR, { recursive: true }); } catch {}
}
const LOCAL_USERS_FILE = path.join(path.dirname(LOCAL_MEM_DIR), 'users.json');
const LOCAL_USAGE_FILE = path.join(path.dirname(LOCAL_MEM_DIR), 'usage-ledger.json');

function safeUserKey(raw = 'default') {
  const s = String(raw || 'default').trim().toLowerCase().slice(0, 64);
  if (!s) return 'default';
  // 允许中文/字母/数字/下划线/短横线，同时附带短哈希避免碰撞或路径穿越
  const clean = s.replace(/[^a-z0-9_\-\u4e00-\u9fa5]/g, '_');
  const hash = crypto.createHash('sha1').update(s).digest('hex').slice(0, 8);
  return s === 'default' ? 'default' : `${clean}-${hash}`;
}

let bucketReady = false;
async function ensureMemoryBucket(token) {
  if (bucketReady) return;
  const check = await fetch(`https://storage.googleapis.com/storage/v1/b/${ encodeURIComponent(MEMORY_BUCKET) }`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (check.status === 200) { bucketReady = true; return; }
  if (check.status === 404) {
    const create = await fetch(`https://storage.googleapis.com/storage/v1/b?project=${encodeURIComponent(PROJECT)}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: MEMORY_BUCKET,
        location: 'US-CENTRAL1',
        storageClass: 'STANDARD',
        iamConfiguration: { uniformBucketLevelAccess: { enabled: true }, publicAccessPrevention: 'enforced' },
      }),
    });
    if (create.ok || create.status === 409) bucketReady = true;
  }
}

async function gcsReadJson(objectName) {
  const token = await googleAuth.getAccessToken();
  await ensureMemoryBucket(token);
  const url = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(MEMORY_BUCKET)}/o/${encodeURIComponent(objectName)}?alt=media`;
  const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`GCS 读取失败 (${r.status})`);
  return JSON.parse(await r.text());
}

async function gcsWriteJson(objectName, data) {
  const token = await googleAuth.getAccessToken();
  await ensureMemoryBucket(token);
  const url = `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(MEMORY_BUCKET)}/o?uploadType=media&name=${encodeURIComponent(objectName)}`;
  const r = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify(data),
  });
  if (!r.ok) throw new Error(`GCS 写入失败 (${r.status})`);
}

// ---------- 用户登记与用量管理中心（本地 data/users.json + GCS admin/users.json 双重持久化） ----------
let usersRegistry = { users: {}, updatedAt: 0 };
try {
  if (fs.existsSync(LOCAL_USERS_FILE)) usersRegistry = JSON.parse(fs.readFileSync(LOCAL_USERS_FILE, 'utf8'));
} catch {}

function saveLocalUsers() {
  try { fs.writeFileSync(LOCAL_USERS_FILE, JSON.stringify(usersRegistry, null, 2), 'utf8'); } catch {}
}

function mergeUserEntry(a = {}, b = {}) {
  const newerBlock = (b.blockedUpdatedAt || 0) > (a.blockedUpdatedAt || 0) ? b : a;
  const newerAct = (b.lastActiveAt || 0) >= (a.lastActiveAt || 0) ? b : a;
  return {
    nickname: newerAct.nickname || a.nickname || b.nickname || '未命名',
    userKey: a.userKey || b.userKey,
    firstSeenAt: Math.min(a.firstSeenAt || Infinity, b.firstSeenAt || Infinity) === Infinity ? Date.now() : Math.min(a.firstSeenAt || Infinity, b.firstSeenAt || Infinity),
    lastLoginAt: Math.max(a.lastLoginAt || 0, b.lastLoginAt || 0),
    lastActiveAt: Math.max(a.lastActiveAt || 0, b.lastActiveAt || 0),
    loginCount: Math.max(a.loginCount || 0, b.loginCount || 0),
    chatCount: Math.max(a.chatCount || 0, b.chatCount || 0),
    imageCount: Math.max(a.imageCount || 0, b.imageCount || 0),
    videoCount: Math.max(a.videoCount || 0, b.videoCount || 0),
    ttsCount: Math.max(a.ttsCount || 0, b.ttsCount || 0),
    lastModel: newerAct.lastModel || a.lastModel || b.lastModel || '',
    lastPromptPreview: newerAct.lastPromptPreview || a.lastPromptPreview || b.lastPromptPreview || '',
    blocked: !!newerBlock.blocked,
    blockedUpdatedAt: Math.max(a.blockedUpdatedAt || 0, b.blockedUpdatedAt || 0),
  };
}

async function syncUsersFromCloud() {
  try {
    const cloud = await gcsReadJson('admin/users.json');
    if (cloud?.users) {
      const merged = { ...usersRegistry.users };
      const deleted = new Set(cloud.deletedKeys || []);
      for (const [k, v] of Object.entries(cloud.users)) {
        if (deleted.has(k)) continue;
        merged[k] = merged[k] ? mergeUserEntry(merged[k], v) : v;
      }
      usersRegistry.users = merged;
      usersRegistry.deletedKeys = [...deleted];
      usersRegistry.updatedAt = Math.max(usersRegistry.updatedAt || 0, cloud.updatedAt || 0);
      saveLocalUsers();
    }
  } catch {}
  return usersRegistry;
}

let persistTimer = null;
async function persistUsersToCloud(immediate = false) {
  saveLocalUsers();
  if (immediate || process.env.VERCEL) {
    try { await gcsWriteJson('admin/users.json', usersRegistry); } catch {}
    return;
  }
  clearTimeout(persistTimer);
  persistTimer = setTimeout(async () => {
    try { await gcsWriteJson('admin/users.json', usersRegistry); } catch {}
  }, 4000);
}

async function recordUserActivity(rawNickname, event = {}, immediate = false) {
  if (process.env.VERCEL) await syncUsersFromCloud();
  const nickname = String(rawNickname || 'default').trim().slice(0, 32) || 'default';
  const userKey = safeUserKey(nickname);
  if (!usersRegistry.users) usersRegistry.users = {};
  const now = Date.now();
  const cur = usersRegistry.users[userKey] || {
    nickname, userKey, firstSeenAt: now, lastLoginAt: now, lastActiveAt: now,
    loginCount: 0, chatCount: 0, imageCount: 0, videoCount: 0, ttsCount: 0,
    lastModel: '', lastPromptPreview: '', blocked: false, blockedUpdatedAt: 0,
  };
  cur.nickname = nickname;
  cur.lastActiveAt = now;
  if (event.type === 'login') { cur.loginCount = (cur.loginCount || 0) + 1; cur.lastLoginAt = now; }
  if (event.type === 'chat') cur.chatCount = (cur.chatCount || 0) + 1;
  if (event.type === 'image') cur.imageCount = (cur.imageCount || 0) + 1;
  if (event.type === 'video') cur.videoCount = (cur.videoCount || 0) + 1;
  if (event.type === 'tts') cur.ttsCount = (cur.ttsCount || 0) + 1;
  if (event.model) cur.lastModel = event.model;
  if (event.preview) cur.lastPromptPreview = String(event.preview).replace(/\s+/g, ' ').trim().slice(0, 80);
  usersRegistry.users[userKey] = cur;
  usersRegistry.updatedAt = now;
  await persistUsersToCloud(immediate);
  return cur;
}

// 启动时后台拉取一次云端用户账本与用量账本，并预热 OAuth2 令牌
syncUsersFromCloud();
googleAuth.getAccessToken().catch(() => {});

// ---------- 模型 Token / 费用消耗账本（本地 data/usage-ledger.json + GCS admin/usage-ledger.json） ----------
const MAX_USAGE_EVENTS = 5000;
let usageLedger = { events: [], updatedAt: 0 };
try {
  if (fs.existsSync(LOCAL_USAGE_FILE)) usageLedger = JSON.parse(fs.readFileSync(LOCAL_USAGE_FILE, 'utf8'));
  if (!Array.isArray(usageLedger.events)) usageLedger.events = [];
} catch { usageLedger = { events: [], updatedAt: 0 }; }

function saveLocalUsage() {
  try { fs.writeFileSync(LOCAL_USAGE_FILE, JSON.stringify(usageLedger, null, 2), 'utf8'); } catch {}
}

let usagePersistTimer = null;
async function persistUsageToCloud(immediate = false) {
  saveLocalUsage();
  if (immediate || process.env.VERCEL) {
    try { await gcsWriteJson('admin/usage-ledger.json', usageLedger); } catch {}
    return;
  }
  clearTimeout(usagePersistTimer);
  usagePersistTimer = setTimeout(async () => {
    try { await gcsWriteJson('admin/usage-ledger.json', usageLedger); } catch {}
  }, 5000);
}

async function syncUsageFromCloud() {
  try {
    const cloud = await gcsReadJson('admin/usage-ledger.json');
    if (Array.isArray(cloud?.events)) {
      const seen = new Set(usageLedger.events.map((e) => e.id));
      for (const e of cloud.events) {
        if (e?.id && !seen.has(e.id)) {
          seen.add(e.id);
          usageLedger.events.push(e);
        }
      }
      usageLedger.events.sort((a, b) => (a.ts || 0) - (b.ts || 0));
      if (usageLedger.events.length > MAX_USAGE_EVENTS) {
        usageLedger.events = usageLedger.events.slice(-MAX_USAGE_EVENTS);
      }
      usageLedger.updatedAt = Math.max(usageLedger.updatedAt || 0, cloud.updatedAt || 0);
      saveLocalUsage();
    }
  } catch {}
  return usageLedger;
}
syncUsageFromCloud();

async function recordUsageEvent(entry = {}, immediate = false) {
  if (process.env.VERCEL) await syncUsageFromCloud();
  const u = entry.usage || {};
  const promptTokens = Number(entry.promptTokens ?? u.promptTokenCount) || 0;
  const outputTokens = Number(entry.outputTokens ?? u.candidatesTokenCount) || 0;
  const thoughtTokens = Number(entry.thoughtTokens ?? u.thoughtsTokenCount) || 0;
  const cachedTokens = Number(entry.cachedTokens ?? u.cachedContentTokenCount) || 0;
  const totalTokens = Number(entry.totalTokens ?? u.totalTokenCount) || (promptTokens + outputTokens + thoughtTokens);
  const item = {
    id: crypto.randomUUID(),
    ts: Date.now(),
    user: String(entry.user || 'default').trim().slice(0, 32) || 'default',
    model: entry.model || 'unknown',
    kind: entry.kind || 'chat',
    ok: entry.ok !== false,
    error: entry.error ? String(entry.error).slice(0, 120) : '',
    ms: Number(entry.ms) || 0,
    promptTokens,
    outputTokens,
    thoughtTokens,
    cachedTokens,
    totalTokens,
    imageCount: Number(entry.imageCount) || 0,
    videoSeconds: Number(entry.videoSeconds) || 0,
    videoCount: Number(entry.videoCount) || 0,
    musicCount: Number(entry.musicCount) || 0,
    resolution: entry.resolution || '',
  };
  usageLedger.events.push(item);
  if (usageLedger.events.length > MAX_USAGE_EVENTS) {
    usageLedger.events = usageLedger.events.slice(-MAX_USAGE_EVENTS);
  }
  usageLedger.updatedAt = item.ts;
  await persistUsageToCloud(immediate);
  return item;
}

// 管理员接口：读取全部模型用量账本
app.get('/api/admin/usage', adminAuth, async (req, res) => {
  try {
    await syncUsageFromCloud();
    res.json({
      events: usageLedger.events || [],
      updatedAt: usageLedger.updatedAt || Date.now(),
      bucket: MEMORY_BUCKET,
    });
  } catch (e) { res.status(500).json({ error: errMsg(e) }); }
});

// 管理员接口：清空服务端用量账本
app.post('/api/admin/usage/clear', adminAuth, async (req, res) => {
  try {
    usageLedger = { events: [], updatedAt: Date.now() };
    await persistUsageToCloud(true);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: errMsg(e) }); }
});

// 管理员接口：全链路系统健康体检（凭据、代理/直连 OAuth2、GCS 免费云桶、可选 1-token 模型联通测试）
app.post('/api/admin/health-check', adminAuth, async (req, res) => {
  const checks = [];
  const tStart = Date.now();
  const pushCheck = (name, ok, detail, ms) => checks.push({ name, ok, detail, ms });

  // 1. 凭据与环境
  pushCheck('服务账号凭据', !!(credentials?.client_email && credentials?.private_key), `${PROJECT} (${credentials?.client_email || '未知'})`, 0);
  pushCheck('访问模式与防护', true, `本机免密:${isLocalDirectRequest(req) ? '是' : '否'} · 代理:${activeProxyUrl || '直连 / TUN 模式'}`, 0);

  // 2. Google OAuth2 令牌延迟
  let token = '';
  const tAuth = Date.now();
  try {
    token = await googleAuth.getAccessToken();
    pushCheck('Google OAuth2 鉴权', !!token, '令牌获取正常', Date.now() - tAuth);
  } catch (e) {
    pushCheck('Google OAuth2 鉴权', false, errMsg(e), Date.now() - tAuth);
  }

  // 3. Google Cloud Storage 免费记忆/账本桶检查
  const tGcs = Date.now();
  try {
    await ensureMemoryBucket(token);
    const data = await gcsReadJson('admin/users.json');
    pushCheck('GCS 云存储桶读写', true, `${MEMORY_BUCKET}（已有 ${Object.keys(data?.users || {}).length} 位用户档案）`, Date.now() - tGcs);
  } catch (e) {
    pushCheck('GCS 云存储桶读写', false, errMsg(e), Date.now() - tGcs);
  }

  // 4. 模型目录可达性（models.list 只读免费调用）
  const tList = Date.now();
  try {
    const pager = await client('global').models.list({ config: { queryBase: true, pageSize: 50 } });
    let count = 0;
    for await (const _m of pager) count++;
    pushCheck('Vertex 模型目录枚举', count > 0, `global 节点返回 ${count} 个可用底座模型`, Date.now() - tList);
  } catch (e) {
    pushCheck('Vertex 模型目录枚举', false, errMsg(e), Date.now() - tList);
  }

  // 5. 可选超低耗真机对话连通测试（仅当勾选 livePing 时用 gemini-3.5-flash-lite 测 1 个极简回复）
  if (req.body?.livePing) {
    const tPing = Date.now();
    try {
      const r = await client('global').models.generateContent({
        model: 'gemini-3.5-flash-lite',
        contents: '回复OK',
        config: { maxOutputTokens: 8, temperature: 0 },
      });
      recordUsageEvent({
        user: req.userNickname,
        model: 'gemini-3.5-flash-lite',
        kind: 'chat',
        ok: true,
        ms: Date.now() - tPing,
        usage: r.usageMetadata,
      });
      pushCheck('Gemini 实机推理测试', true, `gemini-3.5-flash-lite 响应正常（消耗 ${r.usageMetadata?.totalTokenCount || 0} tokens）`, Date.now() - tPing);
    } catch (e) {
      pushCheck('Gemini 实机推理测试', false, errMsg(e), Date.now() - tPing);
    }
  }

  res.json({ ok: checks.every((c) => c.ok), totalMs: Date.now() - tStart, checks });
});

app.post('/api/login', async (req, res) => {
  const nickname = String(req.body?.nickname || '').trim().slice(0, 32);
  const password = String(req.body?.password || '');
  if (!nickname) return res.status(400).json({ error: '请先填写你的昵称（方便为你独立保存记忆与对话）' });
  const isAdmin = password === ADMIN_PASSWORD;
  if (ACCESS_PASSWORD && password !== ACCESS_PASSWORD && !isAdmin) {
    return res.status(401).json({ error: '访问密码错误，请输入正确的口令' });
  }
  await syncUsersFromCloud();
  const userKey = safeUserKey(nickname);
  if (usersRegistry.users?.[userKey]?.blocked && !isAdmin) {
    return res.status(403).json({ error: `昵称「${nickname}」已被管理员停用` });
  }
  const entry = await recordUserActivity(nickname, { type: 'login' }, true);
  res.json({ token: makeUserToken(nickname, isAdmin), nickname: entry.nickname, userKey, isAdmin });
});

// 管理员专属口令校验接口：允许在线已登录用户通过输入管理员密码 (hhrhl) 解锁管理权限
app.post('/api/admin/unlock', auth, (req, res) => {
  const pwd = String(req.body?.password || '').trim();
  if (req.isAdmin || isLocalDirectRequest(req) || pwd === ADMIN_PASSWORD) {
    return res.json({ ok: true, isAdmin: true });
  }
  res.status(403).json({ error: '管理员密码错误' });
});

// 管理员专属接口：查看全部朋友列表及实时用量统计（仅限本机 localhost 或管理员口令 hhrhl 访问）
app.get('/api/admin/users', adminAuth, async (req, res) => {
  try {
    await syncUsersFromCloud();
    const list = Object.values(usersRegistry.users || {}).sort((a, b) => (b.lastActiveAt || 0) - (a.lastActiveAt || 0));
    res.json({
      users: list,
      accessPassword: ACCESS_PASSWORD,
      bucket: MEMORY_BUCKET,
      updatedAt: usersRegistry.updatedAt || Date.now(),
    });
  } catch (e) { res.status(500).json({ error: errMsg(e) }); }
});

// 管理员专属接口：停用/启用或删除某个用户
app.post('/api/admin/user-action', adminAuth, async (req, res) => {
  try {
    const { userKey, action } = req.body || {};
    await syncUsersFromCloud();
    const u = usersRegistry.users?.[userKey];
    if (!u) return res.status(404).json({ error: '未找到该用户' });
    if (action === 'toggleBlock') {
      u.blocked = !u.blocked;
      u.blockedUpdatedAt = Date.now();
      usersRegistry.updatedAt = Date.now();
      await persistUsersToCloud(true);
      return res.json({ ok: true, user: u });
    }
    if (action === 'deleteUser') {
      delete usersRegistry.users[userKey];
      usersRegistry.deletedKeys = [...new Set([...(usersRegistry.deletedKeys || []), userKey])];
      usersRegistry.updatedAt = Date.now();
      await persistUsersToCloud(true);
      return res.json({ ok: true });
    }
    res.status(400).json({ error: '未知操作' });
  } catch (e) { res.status(500).json({ error: errMsg(e) }); }
});

function readLocalMemory(userKey) {
  const f = path.join(LOCAL_MEM_DIR, `${userKey}.json`);
  if (!fs.existsSync(f)) return null;
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; }
}
function writeLocalMemory(userKey, payload) {
  const f = path.join(LOCAL_MEM_DIR, `${userKey}.json`);
  fs.writeFileSync(f, JSON.stringify(payload, null, 2), 'utf8');
}

// 读取记忆（合并本地文件与 Google Cloud 免费存储中较新的版本；非管理员仅允许读取自己昵称的记忆）
app.get('/api/memory', auth, async (req, res) => {
  const targetUser = req.isAdmin ? (req.query.user || req.userNickname) : req.userNickname;
  const userKey = safeUserKey(targetUser);
  const cloud = req.query.cloud !== '0';
  let localData = readLocalMemory(userKey);
  let cloudData = null;
  let cloudOk = false;
  if (cloud) {
    try {
      cloudData = await gcsReadJson(`memories/${userKey}.json`);
      cloudOk = true;
    } catch {}
  }
  const chosen = (cloudData?.updatedAt || 0) > (localData?.updatedAt || 0) ? cloudData : (localData || cloudData || { memories: [], updatedAt: 0 });
  if (chosen && chosen === cloudData) writeLocalMemory(userKey, chosen);
  res.json({
    userKey,
    memories: chosen.memories || [],
    updatedAt: chosen.updatedAt || 0,
    cloudOk,
    bucket: MEMORY_BUCKET,
  });
});

// 保存记忆（同时写本地文件 + Google Cloud Storage 免费桶；非管理员仅允许写入自己昵称的记忆）
app.post('/api/memory', auth, async (req, res) => {
  try {
    const targetUser = req.isAdmin ? (req.body?.user || req.userNickname) : req.userNickname;
    const userKey = safeUserKey(targetUser);
    const memories = Array.isArray(req.body?.memories) ? req.body.memories : [];
    const syncCloud = req.body?.syncCloud !== false;
    const payload = { userKey, memories, updatedAt: Date.now() };
    writeLocalMemory(userKey, payload);
    let cloudOk = false, cloudErr = '';
    if (syncCloud) {
      try {
        await gcsWriteJson(`memories/${userKey}.json`, payload);
        cloudOk = true;
      } catch (e) { cloudErr = errMsg(e); }
    }
    res.json({ ok: true, userKey, updatedAt: payload.updatedAt, cloudOk, cloudErr, bucket: MEMORY_BUCKET });
  } catch (e) { res.status(500).json({ error: errMsg(e) }); }
});

// 从对话自动提炼长期记忆（调用轻量快速的 gemini-3.5-flash-lite）
app.post('/api/memory/extract', auth, async (req, res) => {
  try {
    const { messages = [], existing = [] } = req.body || {};
    const snippet = messages.slice(-8).map((m) => `${m.role === 'user' ? '用户' : 'AI'}：${m.text || ''}`).join('\n');
    const existingList = existing.map((m, i) => `${i + 1}. ${m.content}`).join('\n') || '（暂无）';
    const prompt = `你是一个“用户长期记忆提炼器”。请阅读以下近期对话，判断用户是否透露了值得在未来跨对话中长期记住的个人信息（例如：姓名/称呼、职业/业务领域、技术栈、语言或排版偏好、固定工作流、明确要求“记住…”的事项）。
已有记忆：
${existingList}

近期对话：
${snippet}

规则：
1. 只提取关于【用户本人】的稳定事实、长期偏好或明确指令；不要提取单次临时任务内容或常识。
2. 与“已有记忆”语义重复的不要重复提取。
3. 每条记忆用简短精炼的一句话陈述（例如：“用户从事跨境电商业务，偏好直接给出可落地的方案”）。
4. 若没有任何值得新增的长期记忆，返回空数组。
请严格返回 JSON 格式：{"added": ["记忆1", "记忆2"]}`;

    const t0 = Date.now();
    const r = await client('global').models.generateContent({
      model: 'gemini-3.5-flash-lite',
      contents: prompt,
      config: { responseMimeType: 'application/json', temperature: 0.2 },
    });
    recordUsageEvent({
      user: req.userNickname, model: 'gemini-3.5-flash-lite', kind: 'chat',
      ok: true, ms: Date.now() - t0, usage: r.usageMetadata,
    });
    const parsed = JSON.parse(r.text || '{"added":[]}');
    const added = (Array.isArray(parsed.added) ? parsed.added : []).map((s) => String(s).trim()).filter(Boolean);
    res.json({ added });
  } catch (e) { res.status(500).json({ error: errMsg(e) }); }
});

// 云端同步历史对话（将轻量对话记录同步到 Google Cloud Storage 免费桶；非管理员仅允许读写自己昵称的数据）
app.get('/api/cloud-convs', auth, async (req, res) => {
  try {
    const targetUser = req.isAdmin ? (req.query.user || req.userNickname) : req.userNickname;
    const userKey = safeUserKey(targetUser);
    const data = await gcsReadJson(`convs/${userKey}.json`);
    res.json({ userKey, convs: data?.convs || [], updatedAt: data?.updatedAt || 0 });
  } catch (e) { res.status(500).json({ error: errMsg(e) }); }
});

app.post('/api/cloud-convs', auth, async (req, res) => {
  try {
    const targetUser = req.isAdmin ? (req.body?.user || req.userNickname) : req.userNickname;
    const userKey = safeUserKey(targetUser);
    // 为节省免费额度，云端备份剔除超大体积的 base64 视频/图片二进制，仅保留全部文本对话与设定
    const rawConvs = Array.isArray(req.body?.convs) ? req.body.convs : [];
    const slimConvs = rawConvs.slice(0, 100).map((c) => ({
      ...c,
      messages: (c.messages || []).map((m) => ({
        ...m,
        parts: (m.parts || []).map((p) => (p.inlineData && p.inlineData.data?.length > 120_000)
          ? { text: `[媒体文件 ${p.inlineData.mimeType}，保存在原设备本地]` }
          : p),
      })),
    }));
    const payload = { userKey, convs: slimConvs, updatedAt: Date.now() };
    await gcsWriteJson(`convs/${userKey}.json`, payload);
    res.json({ ok: true, userKey, count: slimConvs.length, updatedAt: payload.updatedAt });
  } catch (e) { res.status(500).json({ error: errMsg(e) }); }
});

// ---------- 对话 / Gemini 原生画图（流式 SSE） ----------
// 历史里的思考文本（thought:true）不回传，但要保留 thoughtSignature（Gemini 3/4 多轮必需）
function cleanContents(contents = []) {
  return contents.map((c) => {
    const parts = [];
    let pendingSig = null;
    for (const p of c.parts || []) {
      if (p.thought) { if (p.thoughtSignature) pendingSig = p.thoughtSignature; continue; }
      const q = { ...p };
      delete q.thought;
      if (pendingSig && !q.thoughtSignature) { q.thoughtSignature = pendingSig; pendingSig = null; }
      parts.push(q);
    }
    if (!parts.length) parts.push({ text: ' ' });
    return { role: c.role, parts };
  }).filter((c) => c.parts.length);
}

const STUDIO_TOOLS = [{
  functionDeclarations: [
    {
      name: 'generate_image',
      description: 'Generate a new image or edit an existing image when the user asks to draw, paint, design, illustrate, or modify a picture.',
      parameters: {
        type: 'OBJECT',
        properties: {
          prompt: { type: 'STRING', description: 'Detailed visual prompt describing subject, composition, lighting, and style.' },
          model: {
            type: 'STRING',
            description: 'Optional image model ID. Choose based on user request or explicit mention: gemini-nano-banana-2.1 (default fast high-quality ~$0.034), gemini-3-pro-image (best quality / 2K / 4K / posters ~$0.134), gemini-3.1-flash-image (fast ~$0.067), gemini-3.1-flash-lite-image (budget ~$0.034), gemini-2.5-flash-image (~$0.039).',
          },
          imageSize: { type: 'STRING', description: 'Optional resolution: 1K, 2K, or 4K.' },
          aspectRatio: { type: 'STRING', description: 'Optional aspect ratio like 1:1, 16:9, 9:16, 3:4, 4:3.' },
          useReferenceImage: { type: 'BOOLEAN', description: 'Set true if editing or referencing an image already uploaded or generated in the conversation.' },
        },
        required: ['prompt'],
      },
    },
    {
      name: 'generate_video',
      description: 'Generate a video clip when the user asks to create, shoot, or animate a video.',
      parameters: {
        type: 'OBJECT',
        properties: {
          prompt: { type: 'STRING', description: 'Detailed video scene, camera motion, lighting, and audio/ambience prompt.' },
          model: {
            type: 'STRING',
            description: 'Optional video model ID. Choose based on user request or explicit mention: gemini-omni-1.2-flash (default, up to 15s with audio ~$0.07/s), gemini-omni-1.1-flash-preview (~$0.07/s), veo-3.1-generate-001 (top cinema quality $0.40/s), veo-3.1-fast-generate-001 (fast $0.10/s), veo-3.1-lite-generate-001 (most affordable $0.05/s).',
          },
          durationSeconds: { type: 'NUMBER', description: 'Optional video duration in seconds (4, 6, 8, 10, or 15).' },
          useReferenceImage: { type: 'BOOLEAN', description: 'Set true if animating an uploaded or previously generated image.' },
        },
        required: ['prompt'],
      },
    },
    {
      name: 'generate_music',
      description: 'Compose a song or instrumental track when the user asks to create music, BGM, soundtrack, or a song.',
      parameters: {
        type: 'OBJECT',
        properties: {
          prompt: { type: 'STRING', description: 'Rich musical prompt describing genre, mood, instruments, tempo/BPM, and vibe.' },
          model: {
            type: 'STRING',
            description: 'Optional music model ID. Choose based on user request or explicit mention: lyria-3-pro-preview (full song up to 3 min with vocals/lyrics $0.08), lyria-3-clip-preview (30s clip/BGM with vocals/lyrics $0.04), lyria-002 (30s 48kHz pure instrumental WAV $0.06).',
          },
          instrumental: { type: 'BOOLEAN', description: 'True for pure instrumental without vocals; false if vocals/singing are desired.' },
          lyrics: { type: 'STRING', description: 'Optional lyrics if the user provided or wants specific lyrics.' },
        },
        required: ['prompt'],
      },
    },
    {
      name: 'generate_speech',
      description: 'Convert text into spoken audio (TTS) when the user asks to read text aloud, read text from an image/comic/book, dub, or create a voiceover. Supports BOTH single-speaker (`text`) AND multi-speaker cast (`segments` with distinct voices for narrator, male, female, and named characters).',
      parameters: {
        type: 'OBJECT',
        properties: {
          text: { type: 'STRING', description: 'For single-speaker reading only: the exact text to be spoken aloud.' },
          voice: { type: 'STRING', description: 'Optional single-speaker voice ID (e.g. Kore, Aoede, Leda, Puck, Charon, Fenrir, Orus, Zephyr).' },
          style: { type: 'STRING', description: 'Optional single-speaker speaking tone or style instruction (e.g. 温柔舒缓、新闻播报).' },
          segments: {
            type: 'ARRAY',
            description: 'PREFERRED whenever the text or uploaded image contains multiple speakers/roles (such as 旁白/narrator, 男生/male, 女生/female, or story/comic characters). Split every line in exact reading order and assign each role a distinct matching voice.',
            items: {
              type: 'OBJECT',
              properties: {
                role: { type: 'STRING', description: 'Role name, e.g. 旁白, 男生, 女生, 小明, 女孩' },
                voice: { type: 'STRING', description: 'Voice ID matching role gender & vibe: Charon (沉稳旁白/磁性男), Puck (阳光少年/男), Fenrir (低沉有力男), Orus (成熟干练男), Aoede (温柔知性女), Leda (甜美少女/女), Kore (清晰专业女), Zephyr (明亮活泼女).' },
                text: { type: 'STRING', description: 'Exact line to be spoken aloud by this role. NEVER include the role name prefix (like "男生：" or "旁白：") inside this text.' },
                style: { type: 'STRING', description: 'Optional tone/emotion for this line (e.g. 旁白舒缓、开心惊喜、低声害羞、严肃).' },
              },
              required: ['role', 'voice', 'text'],
            },
          },
          model: {
            type: 'STRING',
            description: 'Optional TTS model ID: gemini-3.8-flash-tts (default natural expressiveness), gemini-3.8-flash-lite-tts (fast/low-cost), gemini-2.5-pro-tts (high-precision Pro TTS), gemini-2.5-flash-tts.',
          },
        },
      },
    },
  ],
}];

const STUDIO_SYS_NOTE = '你正运行在「全能综合模式」下。普通问答、写作、编程、分析请直接文字回复；当用户要求画图/改图、生成视频、创作音乐/歌曲或语音朗读/配音时，请直接调用对应工具（generate_image / generate_video / generate_music / generate_speech），可同时调用多个工具。特别注意朗读/配音任务：如果用户上传的图片（如绘本、漫画、对话截图、书页）或提供的文字中包含多个角色（如旁白、男生、女生、不同人物对话），你必须仔细识别图/文中的每一句台词，使用 generate_speech 的 segments 数组按顺序拆分角色并分配不同性别/气质的音色（例如旁白用 Charon、男生用 Puck 或 Fenrir、女生用 Aoede 或 Leda，且每个角色全程保持固定音色、segments.text 里不要带「男生：」等前缀）。关于工具的 model 参数：用户点名了具体模型时务必传对应 ID，否则自主挑选最合适的模型。调用工具前可简短说明一句，不要假装已经生成媒体文件。';

function buildConfig(body) {
  const s = body.settings || {};
  const model = body.model || '';
  const cfg = {};
  const sysParts = [];
  if (body.systemInstruction?.trim()) sysParts.push(body.systemInstruction.trim());
  if (body.studioTools) sysParts.push(STUDIO_SYS_NOTE);
  if (sysParts.length) cfg.systemInstruction = sysParts.join('\n\n');
  for (const k of ['temperature', 'topP', 'topK', 'maxOutputTokens', 'seed', 'presencePenalty', 'frequencyPenalty']) {
    if (s[k] !== undefined && s[k] !== null && s[k] !== '') cfg[k] = Number(s[k]);
  }
  if (s.stopSequences?.length) cfg.stopSequences = s.stopSequences;
  if (body.kind !== 'image') {
    const isG4 = /^gemini-4-/i.test(model);
    const noMinimal = isG4 || /pro/i.test(model);
    let level = s.thinkingLevel && s.thinkingLevel !== 'auto' ? s.thinkingLevel.toUpperCase() : (isG4 ? 'LOW' : null);
    if (level === 'MINIMAL' && noMinimal) level = 'LOW';
    if (level === 'XHIGH' && !isG4) level = 'HIGH';
    if (level) cfg.thinkingConfig = { thinkingLevel: level };
    if (s.includeThoughts) cfg.thinkingConfig = { ...(cfg.thinkingConfig || {}), includeThoughts: true };
  } else if (s.includeThoughts) {
    cfg.thinkingConfig = { includeThoughts: true };
  }
  if (s.jsonMode && !body.studioTools) cfg.responseMimeType = 'application/json';
  if (body.studioTools) {
    cfg.tools = STUDIO_TOOLS;
  } else {
    const tools = [];
    if (s.googleSearch) tools.push({ googleSearch: {} });
    if (s.urlContext) tools.push({ urlContext: {} });
    if (s.codeExecution) tools.push({ codeExecution: {} });
    if (tools.length) cfg.tools = tools;
  }
  if (body.kind === 'image') {
    cfg.responseModalities = ['TEXT', 'IMAGE'];
    const ic = {};
    if (s.aspectRatio && s.aspectRatio !== 'auto') ic.aspectRatio = s.aspectRatio;
    if (s.imageSize && s.imageSize !== 'auto') ic.imageSize = s.imageSize;
    if (Object.keys(ic).length) cfg.imageConfig = ic;
  }
  if (s.safetyOff) {
    cfg.safetySettings = ['HARM_CATEGORY_HARASSMENT', 'HARM_CATEGORY_HATE_SPEECH', 'HARM_CATEGORY_SEXUALLY_EXPLICIT', 'HARM_CATEGORY_DANGEROUS_CONTENT']
      .map((category) => ({ category, threshold: 'BLOCK_ONLY_HIGH' }));
  }
  return cfg;
}

app.post('/api/chat', auth, async (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const abort = new AbortController();
  res.on('close', () => abort.abort());

  const t0 = Date.now();
  const kind = req.body.kind === 'image' ? 'image' : 'chat';
  let imageCount = 0;
  try {
    const { model } = req.body;
    const lastUserPart = [...(req.body.contents || [])].reverse().find((c) => c.role === 'user')?.parts?.find((p) => p.text)?.text || '';
    const location = resolveLocation(model, req.body.location);
    const config = { ...buildConfig(req.body), abortSignal: abort.signal };
    const cleaned = cleanContents(req.body.contents);

    let usage = null, grounding = null, finishReason = null, emitted = false, lastErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const stream = await client(location).models.generateContentStream({
          model, contents: cleaned, config,
        });
        for await (const chunk of stream) {
          const cand = chunk.candidates?.[0];
          for (const p of cand?.content?.parts || []) {
            emitted = true;
            if (p.functionCall) {
              send('toolCall', p.functionCall);
              continue;
            }
            if (!p.thought && p.inlineData?.mimeType?.startsWith('image/')) imageCount++;
            send('part', p);
          }
          if (cand?.groundingMetadata) grounding = cand.groundingMetadata;
          if (cand?.finishReason) finishReason = cand.finishReason;
          if (chunk.usageMetadata) usage = chunk.usageMetadata;
          if (chunk.promptFeedback?.blockReason) send('error', { message: '请求被安全策略拦截：' + chunk.promptFeedback.blockReason });
        }
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        const msg = String(err?.message || err);
        if (!emitted && !abort.signal.aborted && attempt < 2 && /socket disconnected|ECONNRESET|ETIMEDOUT|socket hang up|oauth2|fetch failed/i.test(msg)) {
          await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
          continue;
        }
        throw err;
      }
    }
    if (lastErr) throw lastErr;
    send('done', { usage, grounding, finishReason });
    const p1 = recordUserActivity(req.userNickname, { type: kind, model, preview: lastUserPart });
    const p2 = recordUsageEvent({
      user: req.userNickname, model, kind, ok: true, ms: Date.now() - t0, usage, imageCount,
    });
    if (process.env.VERCEL) await Promise.allSettled([p1, p2]);
  } catch (e) {
    if (!abort.signal.aborted) {
      const m = errMsg(e);
      send('error', { message: m });
      const pErr = recordUsageEvent({
        user: req.userNickname, model: req.body?.model, kind, ok: false, error: m, ms: Date.now() - t0,
      });
      if (process.env.VERCEL) await Promise.allSettled([pErr]);
    }
  } finally {
    res.end();
  }
});

// ---------- 语音合成 TTS ----------
function pcmToWav(pcm, rate = 24000, channels = 1, bits = 16) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * channels * bits / 8, 28); h.writeUInt16LE(channels * bits / 8, 32);
  h.writeUInt16LE(bits, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}
// 严格按 RIFF 块结构提取纯音频 data 块，丢弃尾部 C2PA/SynthID/LIST 等非音频元数据块（避免拼接时出现爆音杂音）
function extractWavPcm(buf, fallbackRate = 24000) {
  let rate = fallbackRate || 24000;
  let channels = 1;
  let bits = 16;
  if (
    buf.length >= 12
    && buf.subarray(0, 4).toString('ascii') === 'RIFF'
    && buf.subarray(8, 12).toString('ascii') === 'WAVE'
  ) {
    let offset = 12;
    let pcm = null;
    while (offset + 8 <= buf.length) {
      const id = buf.subarray(offset, offset + 4).toString('ascii');
      const size = buf.readUInt32LE(offset + 4);
      const bodyStart = offset + 8;
      const bodyEnd = Math.min(buf.length, bodyStart + size);
      if (id === 'fmt ' && bodyEnd - bodyStart >= 16) {
        channels = buf.readUInt16LE(bodyStart + 2) || 1;
        rate = buf.readUInt32LE(bodyStart + 4) || rate;
        bits = buf.readUInt16LE(bodyStart + 14) || 16;
      } else if (id === 'data') {
        pcm = buf.subarray(bodyStart, bodyEnd);
      }
      offset = bodyStart + size + (size % 2);
      if (size === 0 && id === '\0\0\0\0') break;
    }
    if (pcm) {
      const frameBytes = Math.max(2, channels * Math.round(bits / 8));
      const alignedLen = pcm.length - (pcm.length % frameBytes);
      return { pcm: pcm.subarray(0, alignedLen), rate, channels, bits };
    }
  }
  const alignedLen = buf.length - (buf.length % 2);
  return { pcm: buf.subarray(0, alignedLen), rate, channels, bits };
}
// 对每段 16-bit PCM 首尾做 5ms 线性淡入淡出，消除角色拼接边界的直流台阶咔嗒声
function applyShortFade(pcm, rate = 24000, channels = 1, bits = 16, fadeMs = 5) {
  if (bits !== 16 || pcm.length < 4) return pcm;
  const out = Buffer.from(pcm);
  const frameBytes = channels * 2;
  const totalFrames = Math.floor(out.length / frameBytes);
  const fadeFrames = Math.min(Math.round((rate * fadeMs) / 1000), Math.floor(totalFrames / 2));
  if (fadeFrames <= 1) return out;
  for (let i = 0; i < fadeFrames; i++) {
    const gain = i / fadeFrames;
    for (let ch = 0; ch < channels; ch++) {
      const inOff = (i * channels + ch) * 2;
      out.writeInt16LE(Math.round(out.readInt16LE(inOff) * gain), inOff);
      const outOff = ((totalFrames - 1 - i) * channels + ch) * 2;
      out.writeInt16LE(Math.round(out.readInt16LE(outOff) * gain), outOff);
    }
  }
  return out;
}
async function synthesizeTtsSegment(location, model, text, voice = 'Kore', style = '') {
  const cleanStyle = String(style || '').trim();
  const partIn = cleanStyle ? { text, speechMetadata: { style: cleanStyle } } : { text };
  const r = await client(location).models.generateContent({
    model,
    contents: [{ role: 'user', parts: [partIn] }],
    config: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice || 'Kore' } } } },
  });
  const part = r.candidates?.[0]?.content?.parts?.find((p) => p.inlineData);
  if (!part) throw new Error('模型没有返回音频');
  const { mimeType, data } = part.inlineData;
  const rawBuf = Buffer.from(data, 'base64');
  const rate = Number(/rate=(\d+)/.exec(mimeType)?.[1] || 24000);
  const isPcm = /L16|pcm/i.test(mimeType);
  return { rawBuf, rate, isPcm, mimeType, usage: r.usageMetadata || null };
}

app.post('/api/tts', auth, async (req, res) => {
  const t0 = Date.now();
  try {
    const { model = 'gemini-3.8-flash-tts', text = '', voice = 'Kore', style = '', segments } = req.body;
    const loc = resolveLocation(model, req.body.location);

    // 多角色分角配音模式：按顺序并行合成各角色台词并用自然停顿无缝拼接为一条完整 WAV
    if (Array.isArray(segments) && segments.length > 0) {
      const valid = segments
        .map((s) => ({
          role: String(s?.role || '旁白').trim(),
          voice: String(s?.voice || voice || 'Kore').trim(),
          text: String(s?.text || '').trim(),
          style: String(s?.style || '').trim(),
        }))
        .filter((s) => s.text)
        .slice(0, 30);
      if (!valid.length) throw new Error('分角台词为空');

      const results = new Array(valid.length);
      const CONCURRENCY = 3;
      for (let i = 0; i < valid.length; i += CONCURRENCY) {
        const batch = valid.slice(i, i + CONCURRENCY);
        const batchRes = await Promise.all(
          batch.map((seg) => synthesizeTtsSegment(loc, model, seg.text, seg.voice, seg.style)),
        );
        batchRes.forEach((r, idx) => { results[i + idx] = r; });
      }

      const extracted = results.map((r) => extractWavPcm(r.rawBuf, r.rate));
      const rate = extracted[0]?.rate || 24000;
      const channels = extracted[0]?.channels || 1;
      const bits = extracted[0]?.bits || 16;
      const bytesPerFrame = channels * Math.round(bits / 8);
      const gap = Buffer.alloc(Math.round(rate * 0.28) * bytesPerFrame); // 280ms 角色切换自然停顿
      const pcmParts = [];
      const totalUsage = { promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 };
      results.forEach((r, idx) => {
        if (idx > 0) pcmParts.push(gap);
        const seg = extracted[idx];
        pcmParts.push(applyShortFade(seg.pcm, seg.rate, seg.channels, seg.bits, 5));
        if (r.usage) {
          totalUsage.promptTokenCount += r.usage.promptTokenCount || 0;
          totalUsage.candidatesTokenCount += r.usage.candidatesTokenCount || 0;
          totalUsage.totalTokenCount += r.usage.totalTokenCount || 0;
        }
      });

      const wavData = pcmToWav(Buffer.concat(pcmParts), rate, channels, bits).toString('base64');
      const preview = valid.map((s) => `${s.role}:${s.text}`).join(' / ').slice(0, 120);
      const p1 = recordUserActivity(req.userNickname, { type: 'tts', model, preview });
      const p2 = recordUsageEvent({ user: req.userNickname, model, kind: 'tts', ok: true, ms: Date.now() - t0, usage: totalUsage });
      if (process.env.VERCEL) await Promise.allSettled([p1, p2]);
      return res.json({ mimeType: 'audio/wav', data: wavData, usage: totalUsage, segmentCount: valid.length });
    }

    // 单人朗读模式
    const one = await synthesizeTtsSegment(loc, model, text, voice, style);
    const data = one.isPcm ? pcmToWav(one.rawBuf, one.rate).toString('base64') : one.rawBuf.toString('base64');
    const mimeType = one.isPcm ? 'audio/wav' : one.mimeType;
    const p1 = recordUserActivity(req.userNickname, { type: 'tts', model, preview: text });
    const p2 = recordUsageEvent({ user: req.userNickname, model, kind: 'tts', ok: true, ms: Date.now() - t0, usage: one.usage });
    if (process.env.VERCEL) await Promise.allSettled([p1, p2]);
    res.json({ mimeType, data, usage: one.usage });
  } catch (e) {
    const m = errMsg(e);
    const pErr = recordUsageEvent({ user: req.userNickname, model: req.body?.model, kind: 'tts', ok: false, error: m, ms: Date.now() - t0 });
    if (process.env.VERCEL) await Promise.allSettled([pErr]);
    res.status(500).json({ error: m });
  }
});

// 音色试听端点：优先命中核心 30 音色静态 MP3，其次命中本地/临时缓存，未命中时实时用 gemini-3.8-flash-tts 生成短句并缓存
const LOCAL_TTS_CACHE_DIR = path.join(path.dirname(LOCAL_MEM_DIR), 'tts-samples');
try { fs.mkdirSync(LOCAL_TTS_CACHE_DIR, { recursive: true }); } catch {}
const EXT_VOICE_MAP = (() => {
  try {
    const arr = JSON.parse(fs.readFileSync(path.join(__dirname, 'public', 'tts-extended-voices.json'), 'utf8'));
    return new Map(arr.map((v) => [v.id, v]));
  } catch { return new Map(); }
})();
function sampleTextForVoice(voiceId, meta) {
  const lang = (meta?.lang || '').toLowerCase();
  const rawName = meta?.name && !/[\u4e00-\u9fa5]/.test(meta.name) ? meta.name : '';
  if (lang.startsWith('zh')) return `你好，我是${meta?.name || voiceId}，很高兴为你提供中文语音服务。`;
  if (lang.startsWith('yue')) return `你好，我系${meta?.name || voiceId}，好开心可以同你倾偈。`;
  if (lang.startsWith('ja')) return rawName ? `こんにちは、${rawName}です。自然な日本語でお話しします。` : 'こんにちは、AI音声の試聴サンプルをお届けします。';
  if (lang.startsWith('ko')) return rawName ? `안녕하세요, ${rawName}입니다. 반갑습니다.` : '안녕하세요, 자연스러운 한국어 음성 샘플입니다.';
  return rawName ? `Hello, I am ${rawName}, pleased to speak with you today.` : 'Hello, this is a voice preview sample, pleased to speak with you today.';
}

app.get('/api/tts-sample/:voice', auth, async (req, res) => {
  const voiceId = String(req.params.voice || '').trim().slice(0, 80);
  if (!/^[a-zA-Z0-9_-]+$/.test(voiceId)) return res.status(400).json({ error: '无效的音色 ID' });
  const coreMp3 = path.join(__dirname, 'public', 'tts-samples', `${voiceId}.mp3`);
  if (fs.existsSync(coreMp3)) return res.sendFile(coreMp3);
  const cachedWav = path.join(LOCAL_TTS_CACHE_DIR, `${voiceId}.wav`);
  if (fs.existsSync(cachedWav)) return res.sendFile(cachedWav);

  const t0 = Date.now();
  try {
    const meta = EXT_VOICE_MAP.get(voiceId);
    const r = await client('global').models.generateContent({
      model: 'gemini-3.8-flash-tts',
      contents: sampleTextForVoice(voiceId, meta),
      config: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voiceId } } } },
    });
    const part = r.candidates?.[0]?.content?.parts?.find((p) => p.inlineData);
    if (!part) throw new Error('未能生成试听音频');
    let buf = Buffer.from(part.inlineData.data, 'base64');
    let mime = part.inlineData.mimeType || 'audio/wav';
    if (/L16|pcm/i.test(mime)) {
      const rate = Number(/rate=(\d+)/.exec(mime)?.[1] || 24000);
      buf = pcmToWav(buf, rate);
      mime = 'audio/wav';
    }
    try { fs.writeFileSync(cachedWav, buf); } catch {}
    const p = recordUsageEvent({ user: req.userNickname, model: 'gemini-3.8-flash-tts', kind: 'tts', ok: true, ms: Date.now() - t0, usage: r.usageMetadata });
    if (process.env.VERCEL) await Promise.allSettled([p]);
    res.setHeader('Content-Type', mime);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.send(buf);
  } catch (e) {
    res.status(500).json({ error: errMsg(e) });
  }
});

// ---------- 视频生成：同时支持 Gemini Omni (Interactions API) 与 Veo 3.1 (generateVideos) ----------
const videoOps = new Map(); // id -> { kind: 'omni'|'veo', op?, result?, error?, done?, location, createdAt }

function isOmniVideoModel(model = '') {
  const m = MODELS.find((x) => x.id === model);
  return m?.api === 'interactions' || /omni/i.test(model);
}

// 音乐生成：通道 A（Lyria 3 走 Vertex AI global Interactions API，支持歌词/人声/图生音乐）；通道 B（Lyria 2 走 us-central1 :predict）
app.post('/api/music', auth, async (req, res) => {
  const t0 = Date.now();
  try {
    const { model = 'lyria-3-clip-preview', prompt = '', images = [], settings = {} } = req.body;
    const cleanPrompt = String(prompt || '').trim();
    if (!cleanPrompt && !images.length) return res.status(400).json({ error: '请输入音乐描述或上传参考图片' });
    recordUserActivity(req.userNickname, { type: 'music', model, preview: cleanPrompt });
    const tok = await googleAuth.getAccessToken();
    const isLyria3 = /lyria-3/i.test(model);

    if (isLyria3) {
      let fullPrompt = cleanPrompt;
      if (settings.instrumental) fullPrompt += '\n[Instrumental only, no vocals]';
      else if (settings.lyrics?.trim()) fullPrompt += `\nLyrics:\n${settings.lyrics.trim()}`;
      if (settings.negativePrompt?.trim()) fullPrompt += `\n[Avoid: ${settings.negativePrompt.trim()}]`;
      fullPrompt = fullPrompt.trim();

      const input = images.length
        ? [
            ...images.map((img) => ({ type: 'image', data: img.data, mime_type: img.mimeType })),
            ...(fullPrompt ? [{ type: 'text', text: fullPrompt }] : []),
          ]
        : fullPrompt;

      const url = `https://aiplatform.googleapis.com/v1beta1/projects/${encodeURIComponent(PROJECT)}/locations/global/interactions`;
      const resp = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, input, response_modalities: ['audio', 'text'] }),
      });
      const raw = await resp.text();
      if (!resp.ok) throw new Error(raw);
      const data = JSON.parse(raw);
      const outputs = Array.isArray(data.outputs) ? data.outputs : [];
      const audios = outputs
        .filter((o) => o?.type === 'audio' && o.data)
        .map((o) => ({ mimeType: o.mime_type || 'audio/mpeg', data: o.data }));
      const texts = outputs
        .filter((o) => o?.type === 'text' && o.text && o.text.trim() !== '<instrumental>')
        .map((o) => o.text.trim());
      if (!audios.length) throw new Error(texts.join('\n') || '模型未返回音频（可能触发版权或安全策略过滤）');
      recordUsageEvent({ user: req.userNickname, model, kind: 'music', ok: true, ms: Date.now() - t0, musicCount: audios.length });
      return res.json({ audios, texts });
    }

    // 通道 B：Lyria 2 (lyria-002) 纯音乐 WAV，走 us-central1 :predict
    const loc = resolveLocation(model, 'us-central1');
    const instance = { prompt: cleanPrompt || 'Warm instrumental background music' };
    if (settings.negativePrompt?.trim()) instance.negative_prompt = settings.negativePrompt.trim();
    const parameters = {};
    if (settings.seed !== undefined && settings.seed !== '' && settings.seed !== null) {
      instance.seed = Number(settings.seed);
    } else if (Number(settings.sampleCount) > 1) {
      parameters.sample_count = Math.min(4, Number(settings.sampleCount));
    }
    const url = `https://${loc}-aiplatform.googleapis.com/v1/projects/${encodeURIComponent(PROJECT)}/locations/${encodeURIComponent(loc)}/publishers/google/models/${encodeURIComponent(model)}:predict`;
    const resp = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ instances: [instance], parameters }),
    });
    const raw = await resp.text();
    if (!resp.ok) throw new Error(raw);
    const data = JSON.parse(raw);
    const audios = (data.predictions || [])
      .filter((p) => p?.bytesBase64Encoded)
      .map((p) => ({ mimeType: p.mimeType || 'audio/wav', data: p.bytesBase64Encoded }));
    if (!audios.length) throw new Error('模型未返回音频（提示词可能触发安全过滤，建议改用英文纯音乐描述）');
    recordUsageEvent({ user: req.userNickname, model, kind: 'music', ok: true, ms: Date.now() - t0, musicCount: audios.length });
    res.json({ audios, texts: [] });
  } catch (e) {
    const m = errMsg(e);
    recordUsageEvent({ user: req.userNickname, model: req.body?.model || 'lyria-3-clip-preview', kind: 'music', ok: false, error: m, ms: Date.now() - t0 });
    res.status(500).json({ error: m });
  }
});

app.post('/api/video', auth, async (req, res) => {
  try {
    if (!isLocalDirectRequest(req)) {
      const vpwd = String(req.body?.videoPassword || req.get('x-video-password') || '').trim();
      if (vpwd !== VIDEO_PASSWORD) {
        return res.status(403).json({
          error: '线上环境已限制视频生成，请输入视频专属密码解锁',
          needVideoPassword: true,
        });
      }
    }
    const { model, prompt = '', image, lastFrame, images = [], settings = {} } = req.body;
    recordUserActivity(req.userNickname, { type: 'video', model, preview: prompt });
    const id = crypto.randomUUID();

    // 通道 A：Gemini Omni 视频模型（Vertex AI Interactions API，global 区域）
    if (isOmniVideoModel(model)) {
      const location = resolveLocation(model, 'global');
      const specParts = [];
      if (settings.aspectRatio) specParts.push(`aspect ratio ${settings.aspectRatio}`);
      if (settings.durationSeconds) specParts.push(`duration ${settings.durationSeconds} seconds`);
      if (settings.resolution) specParts.push(`${settings.resolution} resolution`);
      if (settings.generateAudio === false) specParts.push('silent video without audio');
      else specParts.push('with synchronized audio');
      let fullPrompt = prompt.trim();
      if (specParts.length) fullPrompt = `${fullPrompt}\n[Output specification: ${specParts.join(', ')}]`.trim();
      if (settings.negativePrompt?.trim()) fullPrompt += `\n[Negative constraints: avoid ${settings.negativePrompt.trim()}]`;

      const refImgs = images.length ? images : [image, lastFrame].filter(Boolean);
      const input = refImgs.length
        ? [
            ...refImgs.map((img) => ({ type: 'image', data: img.data, mimeType: img.mimeType, mime_type: img.mimeType })),
            ...(fullPrompt ? [{ type: 'text', text: fullPrompt }] : []),
          ]
        : fullPrompt;

      const jobMeta = {
        user: req.userNickname,
        model,
        durationSeconds: Number(settings.durationSeconds) || 8,
        resolution: settings.resolution || '720p',
        count: 1,
      };
      const job = { kind: 'omni', done: false, videos: null, error: null, createdAt: Date.now(), meta: jobMeta };
      videoOps.set(id, job);

      // 后台异步执行 Interactions API 视频生成，前端统一通过 /api/video/:id 轮询进度
      (async () => {
        try {
          const params = { model, input };
          if (settings.seed) params.generation_config = { seed: Number(settings.seed) };
          const r = await client(location).interactions.create(params);
          const vids = [];
          if (r.output_video?.data || r.output_video?.uri) {
            vids.push({ mimeType: r.output_video.mime_type || 'video/mp4', data: r.output_video.data, uri: r.output_video.uri });
          } else {
            for (const step of r.steps || []) {
              for (const c of step.content || []) {
                if (c.type === 'video' && (c.data || c.uri)) {
                  vids.push({ mimeType: c.mime_type || 'video/mp4', data: c.data, uri: c.uri });
                }
              }
            }
          }
          if (!vids.length) {
            const errStep = (r.steps || []).find((s) => s.error)?.error?.message;
            job.error = errStep || r.output_text || '模型未返回视频（可能被安全策略过滤）';
            recordUsageEvent({ user: jobMeta.user, model, kind: 'video', ok: false, error: job.error, ms: Date.now() - job.createdAt });
          } else {
            job.videos = vids;
            recordUsageEvent({
              user: jobMeta.user, model, kind: 'video', ok: true, ms: Date.now() - job.createdAt,
              usage: r.usage || r.usageMetadata,
              videoCount: vids.length,
              videoSeconds: jobMeta.durationSeconds * vids.length,
              resolution: jobMeta.resolution,
            });
          }
        } catch (e) {
          job.error = errMsg(e);
          recordUsageEvent({ user: jobMeta.user, model, kind: 'video', ok: false, error: job.error, ms: Date.now() - job.createdAt });
        } finally {
          job.done = true;
        }
      })();

      return res.json({ id });
    }

    // 通道 B：Veo 3.1 视频模型（Vertex AI generateVideos Long-Running Operation，us-central1 区域）
    const location = resolveLocation(model, req.body.location || DEFAULT_REGION);
    const config = { numberOfVideos: Number(settings.numberOfVideos) || 1 };
    if (settings.aspectRatio) config.aspectRatio = settings.aspectRatio;
    if (settings.durationSeconds) config.durationSeconds = Number(settings.durationSeconds);
    if (settings.resolution) config.resolution = settings.resolution;
    if (settings.generateAudio !== undefined) config.generateAudio = !!settings.generateAudio;
    if (settings.negativePrompt) config.negativePrompt = settings.negativePrompt;
    if (settings.enhancePrompt !== undefined) config.enhancePrompt = !!settings.enhancePrompt;
    if (settings.personGeneration) config.personGeneration = settings.personGeneration;
    if (settings.seed) config.seed = Number(settings.seed);
    if (lastFrame) config.lastFrame = { imageBytes: lastFrame.data, mimeType: lastFrame.mimeType };
    const params = { model, prompt, config };
    if (image) params.image = { imageBytes: image.data, mimeType: image.mimeType };
    const op = await client(location).models.generateVideos(params);
    videoOps.set(id, {
      kind: 'veo', op, location, createdAt: Date.now(),
      meta: {
        user: req.userNickname, model,
        durationSeconds: Number(settings.durationSeconds) || 8,
        resolution: settings.resolution || '720p',
        count: config.numberOfVideos,
      },
    });
    res.json({ id });
  } catch (e) { res.status(500).json({ error: errMsg(e) }); }
});

app.get('/api/video/:id', auth, async (req, res) => {
  const job = videoOps.get(req.params.id);
  if (!job) return res.status(404).json({ error: '任务不存在（服务可能已重启）' });
  const elapsed = Math.round((Date.now() - job.createdAt) / 1000);
  try {
    if (job.kind === 'omni') {
      if (!job.done) return res.json({ done: false, elapsed });
      videoOps.delete(req.params.id);
      if (job.error) return res.json({ done: true, error: job.error });
      return res.json({ done: true, videos: job.videos });
    }
    job.op = await client(job.location).operations.getVideosOperation({ operation: job.op });
    if (!job.op.done) return res.json({ done: false, elapsed });
    videoOps.delete(req.params.id);
    if (job.op.error) {
      const m = job.op.error.message || JSON.stringify(job.op.error);
      recordUsageEvent({ user: job.meta?.user, model: job.meta?.model, kind: 'video', ok: false, error: m, ms: elapsed * 1000 });
      return res.json({ done: true, error: m });
    }
    const r = job.op.response || {};
    const videos = (r.generatedVideos || []).map((g) => ({
      mimeType: g.video?.mimeType || 'video/mp4', data: g.video?.videoBytes, uri: g.video?.uri,
    }));
    if (!videos.length) {
      const why = r.raiMediaFilteredReasons?.join('；') || '没有返回视频（可能被安全过滤）';
      recordUsageEvent({ user: job.meta?.user, model: job.meta?.model, kind: 'video', ok: false, error: why, ms: elapsed * 1000 });
      return res.json({ done: true, error: why });
    }
    recordUsageEvent({
      user: job.meta?.user, model: job.meta?.model, kind: 'video', ok: true, ms: elapsed * 1000,
      videoCount: videos.length,
      videoSeconds: (job.meta?.durationSeconds || 8) * videos.length,
      resolution: job.meta?.resolution || '720p',
    });
    res.json({ done: true, videos });
  } catch (e) { res.status(500).json({ error: errMsg(e) }); }
});

// 清理超过 1 小时未领取的视频任务
setInterval(() => {
  for (const [id, j] of videoOps) if (Date.now() - j.createdAt > 3600_000) videoOps.delete(id);
}, 600_000).unref();

// ---------- 模型发现：列出 Model Garden 里的 Google 模型，方便尝鲜新模型 ----------
app.get('/api/discover', auth, async (req, res) => {
  try {
    const loc = req.query.location || 'global';
    const names = [];
    const pager = await client(loc).models.list({ config: { queryBase: true, pageSize: 100 } });
    for await (const m of pager) names.push(m.name.split('/').pop());
    res.json({ location: loc, models: names.sort() });
  } catch (e) { res.status(500).json({ error: errMsg(e) }); }
});

if (!process.env.VERCEL) {
  const httpServer = http.createServer(app);
  attachLiveProxy(httpServer, {
    client, resolveLocation, isLocalDirectRequest, parseUserToken, recordUsageEvent, recordUserActivity,
  });
  httpServer.listen(PORT, () => {
    console.log(`✨ Gemini 体验已启动：http://localhost:${PORT}  （项目 ${PROJECT}${ACCESS_PASSWORD ? '，已开启访问密码' : ''}，已开启 Live 实时语音）`);
  });
}

export default app;
