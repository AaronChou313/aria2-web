/**
 * AriaDeck — a dependency-free web console for aria2.
 *
 * The browser only ever talks to this server. aria2's JSON-RPC endpoint stays
 * bound to 127.0.0.1 and is protected by a per-boot random secret.
 */
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
if (typeof process.loadEnvFile === 'function') {
  try {
    process.loadEnvFile(path.join(ROOT, '.env'));
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('读取 .env 失败：', error.message);
  }
}
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data'));
const SESSION_FILE = path.join(DATA_DIR, 'aria2.session');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const LOG_FILE = path.join(DATA_DIR, 'aria2.log');
const ARIA2_BIN = process.env.ARIA2_BIN || 'aria2c';
const HOST = process.env.HOST || '0.0.0.0';
const PREFERRED_PORT = Number(process.env.PORT || 6800);
const WEB_PASSWORD = process.env.WEB_PASSWORD || '';
const MAX_BODY = 2 * 1024 * 1024;
const MAX_TORRENT = 20 * 1024 * 1024;

const DEFAULT_SETTINGS = {
  dir: process.env.DOWNLOAD_DIR || path.join(os.homedir(), 'Downloads', 'AriaDeck'),
  'max-concurrent-downloads': '5',
  'max-overall-download-limit': '0',
  'max-overall-upload-limit': '0',
  split: '8',
  'max-connection-per-server': '8',
  'seed-time': '0',
};

const LIST_KEYS = [
  'gid', 'status', 'totalLength', 'completedLength', 'uploadLength',
  'downloadSpeed', 'uploadSpeed', 'connections', 'numSeeders', 'seeder',
  'dir', 'files', 'bittorrent', 'errorCode', 'errorMessage', 'followedBy',
  'following', 'belongsTo', 'infoHash', 'verifiedLength',
  'verifyIntegrityPending', 'queuePosition',
];

const DETAIL_KEYS = [
  ...LIST_KEYS,
  'pieceLength', 'numPieces', 'bitfield',
];

let settings = { ...DEFAULT_SETTINGS };
let rpcPort = 0;
let rpcSeq = 0;
let aria2Proc = null;
let aria2Ready = false;
let aria2Version = null;
let shuttingDown = false;
let restartTimer = null;
let restartCount = 0;
let webPort = 0;
const rpcSecret = crypto.randomBytes(24).toString('hex');
const taskKinds = new Map();

class HttpError extends Error {
  constructor(status, message, code = 'HTTP_ERROR') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

class RpcError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'RpcError';
    this.rpcCode = code;
  }
}

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

function log(...args) {
  console.log(`[${new Date().toISOString()}]`, ...args);
}

function expandHome(input) {
  const value = String(input || '').trim();
  if (value === '~') return os.homedir();
  if (value.startsWith('~/')) return path.join(os.homedir(), value.slice(2));
  return value;
}

async function ensureDownloadDir(input) {
  if (typeof input !== 'string' || !input.trim()) {
    throw new HttpError(400, '下载目录不能为空', 'INVALID_DIR');
  }
  if (input.includes('\0')) {
    throw new HttpError(400, '下载目录包含无效字符', 'INVALID_DIR');
  }
  const resolved = path.resolve(expandHome(input));
  if (resolved === path.parse(resolved).root) {
    throw new HttpError(400, '不能直接使用文件系统根目录', 'INVALID_DIR');
  }
  await fsp.mkdir(resolved, { recursive: true });
  const stat = await fsp.stat(resolved);
  if (!stat.isDirectory()) {
    throw new HttpError(400, '下载目录不是一个文件夹', 'INVALID_DIR');
  }
  return resolved;
}

function normalizeSpeed(value, label = '速度限制') {
  const raw = String(value ?? '0').trim().toUpperCase().replace(/\s+/g, '');
  if (!/^(0|[1-9]\d*)(\.\d+)?[KM]?$/.test(raw)) {
    throw new HttpError(400, `${label}格式无效，请使用 0、500K 或 5M 这样的值`, 'INVALID_SPEED');
  }
  return raw;
}

function normalizeInteger(value, min, max, label) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new HttpError(400, `${label}必须是 ${min}–${max} 之间的整数`, 'INVALID_NUMBER');
  }
  return String(n);
}

function isMagnet(uri) {
  return /^magnet:/i.test(uri);
}

function isHttpLike(uri) {
  return /^(https?|ftp|sftp):/i.test(uri);
}

function validateUri(uri) {
  if (uri.length > 8192) {
    throw new HttpError(400, '链接过长', 'INVALID_URI');
  }
  if (!isMagnet(uri) && !isHttpLike(uri)) {
    throw new HttpError(400, `不支持的链接协议：${uri.slice(0, 24)}`, 'INVALID_URI');
  }
  return uri;
}

function sanitizeFilename(value) {
  if (value === undefined || value === null || String(value).trim() === '') return '';
  const name = String(value).trim();
  if (name.includes('\0') || name.includes('/') || name.includes('\\') || name === '.' || name === '..') {
    throw new HttpError(400, '文件名不能包含路径分隔符', 'INVALID_FILENAME');
  }
  return path.basename(name).slice(0, 240);
}

function normalizeHeaders(value) {
  if (!value) return [];
  const lines = Array.isArray(value)
    ? value.map((v) => String(v))
    : String(value).split(/\r?\n/);
  const headers = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.length > 4096 || !trimmed.includes(':') || /[\r\n]/.test(trimmed)) {
      throw new HttpError(400, `无效的请求头：${trimmed.slice(0, 60)}`, 'INVALID_HEADER');
    }
    headers.push(trimmed);
    if (headers.length > 20) {
      throw new HttpError(400, '自定义请求头不能超过 20 条', 'INVALID_HEADER');
    }
  }
  return headers;
}

function buildTaskOptions(body) {
  const options = {};
  if (body.dir !== undefined && String(body.dir).trim() !== '') {
    options.dir = String(body.dir).trim();
  }
  if (body.out !== undefined) {
    const out = sanitizeFilename(body.out);
    if (out) options.out = out;
  }
  if (body.paused === true || body.paused === 'true') options.pause = 'true';

  const advanced = body.options && typeof body.options === 'object' ? body.options : body;
  if (advanced.split !== undefined && advanced.split !== '') {
    options.split = normalizeInteger(advanced.split, 1, 16, '连接数');
  }
  if (advanced.maxConnectionPerServer !== undefined && advanced.maxConnectionPerServer !== '') {
    options['max-connection-per-server'] = normalizeInteger(
      advanced.maxConnectionPerServer, 1, 16, '单服务器连接数',
    );
  }
  if (advanced.maxDownloadLimit !== undefined && advanced.maxDownloadLimit !== '') {
    options['max-download-limit'] = normalizeSpeed(advanced.maxDownloadLimit, '单任务限速');
  }
  if (advanced.userAgent !== undefined && String(advanced.userAgent).trim()) {
    options['user-agent'] = String(advanced.userAgent).trim().slice(0, 1024);
  }
  if (advanced.referer !== undefined && String(advanced.referer).trim()) {
    options.referer = String(advanced.referer).trim().slice(0, 2048);
  }
  if (advanced.header) {
    const headers = normalizeHeaders(advanced.header);
    if (headers.length) options.header = headers;
  }
  return options;
}

async function persistSettings() {
  const tmp = `${SETTINGS_FILE}.tmp`;
  await fsp.writeFile(tmp, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
  await fsp.rename(tmp, SETTINGS_FILE);
}

async function loadSettings() {
  await fsp.mkdir(DATA_DIR, { recursive: true });
  let saved = {};
  try {
    saved = JSON.parse(await fsp.readFile(SETTINGS_FILE, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') log('读取设置失败，使用默认值：', error.message);
  }
  if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      if (saved[key] !== undefined) settings[key] = String(saved[key]);
    }
  }
  settings.dir = await ensureDownloadDir(settings.dir);
  settings['max-concurrent-downloads'] = normalizeInteger(
    settings['max-concurrent-downloads'], 1, 50, '并发任务数',
  );
  settings.split = normalizeInteger(settings.split, 1, 16, '连接数');
  settings['max-connection-per-server'] = normalizeInteger(
    settings['max-connection-per-server'], 1, 16, '单服务器连接数',
  );
  settings['seed-time'] = normalizeInteger(settings['seed-time'], 0, 10080, '做种时间');
  settings['max-overall-download-limit'] = normalizeSpeed(
    settings['max-overall-download-limit'], '全局下载限速',
  );
  settings['max-overall-upload-limit'] = normalizeSpeed(
    settings['max-overall-upload-limit'], '全局上传限速',
  );
  await persistSettings();
}

/* ------------------------------------------------------------------ */
/* aria2 process + RPC                                                 */
/* ------------------------------------------------------------------ */

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

function aria2Args() {
  const args = [
    '--enable-rpc=true',
    `--rpc-listen-port=${rpcPort}`,
    '--rpc-listen-all=false',
    '--rpc-allow-origin-all=false',
    '--rpc-max-request-size=40M',
    `--rpc-secret=${rpcSecret}`,
    `--dir=${settings.dir}`,
    `--max-concurrent-downloads=${settings['max-concurrent-downloads']}`,
    `--max-overall-download-limit=${settings['max-overall-download-limit']}`,
    `--max-overall-upload-limit=${settings['max-overall-upload-limit']}`,
    `--split=${settings.split}`,
    `--max-connection-per-server=${settings['max-connection-per-server']}`,
    `--seed-time=${settings['seed-time']}`,
    '--continue=true',
    '--file-allocation=none',
    '--auto-file-renaming=true',
    '--allow-overwrite=false',
    '--remote-time=true',
    '--content-disposition-default-utf8=true',
    '--follow-torrent=true',
    '--bt-save-metadata=true',
    '--check-integrity=false',
    '--max-tries=5',
    '--retry-wait=5',
    '--connect-timeout=20',
    '--timeout=30',
    '--disk-cache=64M',
    '--summary-interval=0',
    '--download-result=hide',
    '--log-level=notice',
    `--log=${LOG_FILE}`,
    `--input-file=${SESSION_FILE}`,
    `--save-session=${SESSION_FILE}`,
    '--save-session-interval=30',
    '--force-save=true',
    `--stop-with-process=${process.pid}`,
  ];
  return args;
}

async function waitForAria2(timeoutMs = 20000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (aria2Proc?.spawnError) {
      throw new Error(`无法启动 aria2c：${aria2Proc.spawnError.message}`);
    }
    if (!aria2Proc || aria2Proc.exitCode !== null || aria2Proc.signalCode) {
      throw new Error('aria2 进程提前退出，请查看 data/aria2.log');
    }
    try {
      const version = await rpc('aria2.getVersion', [], 1500);
      aria2Version = version;
      return;
    } catch {
      await sleep(250);
    }
  }
  throw new Error('等待 aria2 RPC 就绪超时，请查看 data/aria2.log');
}

async function launchAria2({ initial = false } = {}) {
  rpcPort = await getFreePort();
  aria2Ready = false;
  aria2Version = null;

  const args = aria2Args();
  log(`启动 aria2 (RPC 127.0.0.1:${rpcPort})`);
  const proc = spawn(ARIA2_BIN, args, {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  aria2Proc = proc;

  proc.stdout.setEncoding('utf8');
  proc.stderr.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    const text = String(chunk).trim();
    if (text) process.stdout.write(`[aria2] ${text}\n`);
  });
  proc.stderr.on('data', (chunk) => {
    const text = String(chunk).trim();
    if (text) process.stderr.write(`[aria2] ${text}\n`);
  });
  proc.on('error', (error) => {
    proc.spawnError = error;
    log('无法启动 aria2：', error.message);
  });
  proc.on('exit', (code, signal) => {
    if (proc !== aria2Proc) return;
    aria2Ready = false;
    if (shuttingDown) return;
    log(`aria2 已退出 (code=${code}, signal=${signal || '-'})`);
    scheduleRestart();
  });

  try {
    await waitForAria2();
  } catch (error) {
    if (initial) throw error;
    log(error.message);
    scheduleRestart();
    return;
  }
  aria2Ready = true;
  restartCount = 0;
  log(`aria2 ${aria2Version?.version || ''} 已就绪`);
  if (settings.dir) await fsp.mkdir(settings.dir, { recursive: true }).catch(() => {});
}

function scheduleRestart() {
  if (shuttingDown || restartTimer) return;
  if (restartCount >= 5) {
    log('aria2 连续启动失败，已停止自动重启。请检查 data/aria2.log 后重启服务。');
    return;
  }
  restartCount += 1;
  restartTimer = setTimeout(async () => {
    restartTimer = null;
    try {
      await launchAria2();
    } catch (error) {
      log('aria2 重启失败：', error.message);
      scheduleRestart();
    }
  }, 2000);
}

async function rpc(method, params = [], timeoutMs = 12000) {
  if (!rpcPort) throw new RpcError('下载引擎尚未启动', 'NOT_READY');
  const response = await fetch(`http://127.0.0.1:${rpcPort}/jsonrpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: ++rpcSeq,
      method,
      params: [`token:${rpcSecret}`, ...params],
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new RpcError(`aria2 RPC 请求失败 (HTTP ${response.status})`, 'RPC_HTTP');
  }
  const payload = await response.json();
  if (payload.error) {
    throw new RpcError(payload.error.message || 'aria2 RPC 调用失败', payload.error.code);
  }
  return payload.result;
}

let saveTimer = null;
function saveSessionSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    rpc('aria2.saveSession').catch(() => {});
  }, 700);
  saveTimer.unref?.();
}

/* ------------------------------------------------------------------ */
/* status helpers                                                      */
/* ------------------------------------------------------------------ */

function simplifyTask(task) {
  const files = Array.isArray(task.files) ? task.files : [];
  const first = files[0];
  const magnet = (first?.uris || []).some((entry) => isMagnet(entry.uri || ''));
  const remembered = taskKinds.get(task.gid);
  const kind = remembered || (task.bittorrent || task.infoHash ? 'torrent' : magnet ? 'magnet' : 'http');
  let name = task.bittorrent?.info?.name || '';
  if (!name && first?.path) name = path.basename(first.path);
  if (!name && files.length > 1) name = `${files.length} 个文件`;
  if (!name) name = `任务 ${task.gid.slice(0, 6)}`;
  const uris = [...new Set(
    files.flatMap((file) => (file.uris || []).map((entry) => entry.uri)).filter(Boolean),
  )].slice(0, 8);

  return {
    gid: task.gid,
    status: task.status,
    name,
    kind,
    uris,
    dir: task.dir || '',
    totalLength: Number(task.totalLength) || 0,
    completedLength: Number(task.completedLength) || 0,
    uploadLength: Number(task.uploadLength) || 0,
    downloadSpeed: Number(task.downloadSpeed) || 0,
    uploadSpeed: Number(task.uploadSpeed) || 0,
    connections: Number(task.connections) || 0,
    numSeeders: Number(task.numSeeders) || 0,
    seeder: task.seeder === 'true' || task.seeder === true,
    fileCount: files.length,
    errorCode: Number(task.errorCode) || 0,
    errorMessage: task.errorMessage || '',
    infoHash: task.infoHash || '',
    followedBy: Array.isArray(task.followedBy) ? task.followedBy : [],
    following: task.following || '',
    belongsTo: task.belongsTo || '',
    queuePosition: task.queuePosition !== undefined ? Number(task.queuePosition) : null,
    verifiedLength: Number(task.verifiedLength) || 0,
    verifyIntegrityPending: task.verifyIntegrityPending === 'true' || task.verifyIntegrityPending === true,
  };
}

async function getTaskDetail(gid) {
  const task = await rpc('aria2.tellStatus', [gid, DETAIL_KEYS]);
  return {
    ...simplifyTask(task),
    files: (task.files || []).map((file) => ({
      index: Number(file.index),
      path: file.path || '',
      length: Number(file.length) || 0,
      completedLength: Number(file.completedLength) || 0,
      selected: file.selected === 'true' || file.selected === true,
      uris: (file.uris || []).map((u) => ({ uri: u.uri, status: u.status || '' })),
    })),
    bittorrent: task.bittorrent || null,
    pieceLength: Number(task.pieceLength) || 0,
    numPieces: Number(task.numPieces) || 0,
  };
}

async function getDiskInfo(dir) {
  try {
    const stat = await fsp.statfs(dir);
    const total = Number(stat.blocks) * Number(stat.bsize);
    const free = Number(stat.bavail) * Number(stat.bsize);
    return { total, free, used: Math.max(0, total - free) };
  } catch {
    return null;
  }
}

function publicSettings() {
  return { ...settings };
}

function ipv4ToInt(address) {
  return address.split('.').reduce((value, part) => ((value << 8) + Number(part)) >>> 0, 0) >>> 0;
}

function isUsableIpv4(entry) {
  if (!entry.address || entry.address.startsWith('169.254.')) return false;
  if (!entry.netmask) return true;
  const ip = ipv4ToInt(entry.address);
  const mask = ipv4ToInt(entry.netmask);
  const hostMask = (~mask) >>> 0;
  // Tailscale and other point-to-point interfaces commonly use /32 or /31.
  if (hostMask <= 1) return true;
  if ((ip & hostMask) === 0) return false;
  if (((ip | hostMask) >>> 0) === 0xffffffff) return false;
  return true;
}

function urlRank(address) {
  const ip = ipv4ToInt(address);
  if (ip >= ipv4ToInt('100.64.0.0') && ip <= ipv4ToInt('100.127.255.255')) return 0;
  if (ip >= ipv4ToInt('192.168.0.0') && ip <= ipv4ToInt('192.168.255.255')) return 1;
  if (ip >= ipv4ToInt('10.0.0.0') && ip <= ipv4ToInt('10.255.255.255')) return 2;
  if (ip >= ipv4ToInt('172.16.0.0') && ip <= ipv4ToInt('172.31.255.255')) return 3;
  return 4;
}

function getLanUrls() {
  const urls = new Set([`http://127.0.0.1:${webPort}`, `http://localhost:${webPort}`]);
  const external = [];
  if (HOST === '0.0.0.0' || HOST === '::') {
    for (const entries of Object.values(os.networkInterfaces())) {
      for (const entry of entries || []) {
        if (entry.family === 'IPv4' && !entry.internal && isUsableIpv4(entry)) {
          external.push(entry.address);
        }
      }
    }
  } else if (HOST !== '127.0.0.1' && HOST !== 'localhost') {
    external.push(HOST);
  }
  external
    .sort((a, b) => urlRank(a) - urlRank(b))
    .forEach((address) => urls.add(`http://${address}:${webPort}`));
  return [...urls];
}

/* ------------------------------------------------------------------ */
/* HTTP helpers                                                        */
/* ------------------------------------------------------------------ */

function baseHeaders(extra = {}) {
  return {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    ...extra,
  };
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, baseHeaders({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  }));
  res.end(body);
}

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const fail = (error) => {
      if (done) return;
      done = true;
      reject(error);
    };
    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        fail(new HttpError(413, '请求内容过大', 'BODY_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', fail);
    req.on('aborted', () => fail(new HttpError(400, '请求已中断', 'REQUEST_ABORTED')));
  });
}

async function readJson(req) {
  const body = await readBody(req, MAX_BODY);
  if (!body.length) return {};
  try {
    const parsed = JSON.parse(body.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not an object');
    }
    return parsed;
  } catch {
    throw new HttpError(400, '请求 JSON 格式无效', 'INVALID_JSON');
  }
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    return parsed.host === req.headers.host;
  } catch {
    return false;
  }
}

function authOk(req) {
  if (!WEB_PASSWORD) return true;
  const header = req.headers.authorization || '';
  if (!header.startsWith('Basic ')) return false;
  let decoded = '';
  try {
    decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
  } catch {
    return false;
  }
  const colon = decoded.indexOf(':');
  if (colon === -1) return false;
  const supplied = crypto.createHash('sha256').update(decoded.slice(colon + 1)).digest();
  const expected = crypto.createHash('sha256').update(WEB_PASSWORD).digest();
  return crypto.timingSafeEqual(supplied, expected);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

async function serveStatic(req, res, pathname) {
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const file = path.resolve(PUBLIC_DIR, relative);
  if (file !== PUBLIC_DIR && !file.startsWith(`${PUBLIC_DIR}${path.sep}`)) {
    throw new HttpError(403, '禁止访问', 'FORBIDDEN');
  }
  let stat;
  try {
    stat = await fsp.stat(file);
  } catch {
    throw new HttpError(404, '页面不存在', 'NOT_FOUND');
  }
  if (!stat.isFile()) throw new HttpError(404, '页面不存在', 'NOT_FOUND');

  const ext = path.extname(file).toLowerCase();
  const headers = baseHeaders({
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': 'no-cache',
    'Content-Security-Policy': [
      "default-src 'self'",
      "img-src 'self' data:",
      "style-src 'self' 'unsafe-inline'",
      "script-src 'self'",
      "connect-src 'self'",
      "font-src 'self' data:",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join('; '),
  });
  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(file).pipe(res);
}

function requireReady() {
  if (!aria2Ready) {
    throw new HttpError(503, '下载引擎正在启动或暂时离线，请稍后重试', 'ARIA2_NOT_READY');
  }
}

/* ------------------------------------------------------------------ */
/* API                                                                 */
/* ------------------------------------------------------------------ */

async function handleApi(req, res, pathname) {
  const method = req.method || 'GET';

  if (pathname === '/api/health' && method === 'GET') {
    sendJson(res, aria2Ready ? 200 : 503, {
      ok: aria2Ready,
      aria2: aria2Ready,
      uptime: Math.round(process.uptime()),
    });
    return;
  }

  if (pathname === '/api/meta' && method === 'GET') {
    requireReady();
    const disk = await getDiskInfo(settings.dir);
    sendJson(res, 200, {
      app: { name: 'AriaDeck', version: '1.0.0' },
      aria2: {
        version: aria2Version?.version || '',
        enabledFeatures: aria2Version?.enabledFeatures || [],
      },
      settings: publicSettings(),
      disk,
      auth: Boolean(WEB_PASSWORD),
      hostname: os.hostname(),
      platform: `${os.type()} ${os.release()}`,
      urls: getLanUrls(),
      uptime: Math.round(process.uptime()),
    });
    return;
  }

  if (pathname === '/api/tasks' && method === 'GET') {
    requireReady();
    const [active, waiting, stopped, stats] = await Promise.all([
      rpc('aria2.tellActive', [LIST_KEYS]),
      rpc('aria2.tellWaiting', [0, 200, LIST_KEYS]),
      rpc('aria2.tellStopped', [0, 80, LIST_KEYS]),
      rpc('aria2.getGlobalStat'),
    ]);
    const seen = new Set();
    const map = (list) => list
      .filter((task) => {
        if (seen.has(task.gid)) return false;
        seen.add(task.gid);
        return true;
      })
      .map(simplifyTask);
    const waitingTasks = map(waiting || []);
    waitingTasks.forEach((task, index) => {
      if (task.queuePosition === null) task.queuePosition = index;
    });
    const tasks = {
      active: map(active || []),
      waiting: waitingTasks,
      stopped: map(stopped || []),
    };
    const disk = await getDiskInfo(settings.dir);
    sendJson(res, 200, {
      tasks,
      stats: {
        downloadSpeed: Number(stats.downloadSpeed) || 0,
        uploadSpeed: Number(stats.uploadSpeed) || 0,
        numActive: Number(stats.numActive) || 0,
        numWaiting: Number(stats.numWaiting) || 0,
        numStopped: Number(stats.numStopped) || 0,
        numStoppedTotal: Number(stats.numStoppedTotal) || 0,
      },
      disk,
      settings: publicSettings(),
      aria2Ready,
      serverTime: Date.now(),
    });
    return;
  }

  if (pathname === '/api/tasks' && method === 'POST') {
    requireReady();
    const body = await readJson(req);
    const urls = (Array.isArray(body.urls) ? body.urls : [body.urls])
      .flatMap((value) => String(value || '').split(/\r?\n/))
      .map((value) => value.trim())
      .filter(Boolean);
    if (!urls.length) throw new HttpError(400, '请至少提供一个下载链接', 'NO_URLS');
    if (urls.length > 50) throw new HttpError(400, '一次最多添加 50 个任务', 'TOO_MANY_URLS');
    const uniqueUrls = [...new Set(urls)].map(validateUri);

    let dir;
    if (body.dir !== undefined && String(body.dir).trim() !== '') {
      dir = await ensureDownloadDir(body.dir);
    } else {
      dir = settings.dir;
    }
    const options = buildTaskOptions({ ...body, dir });
    if (options.out && uniqueUrls.length > 1) {
      throw new HttpError(400, '多个链接不能共用一个自定义文件名', 'INVALID_FILENAME');
    }

    const added = [];
    const errors = [];
    for (const url of uniqueUrls) {
      try {
        const gid = await rpc('aria2.addUri', [[url], options]);
        taskKinds.set(gid, isMagnet(url) ? 'magnet' : 'http');
        added.push({ gid, url });
      } catch (error) {
        errors.push({ url, message: error.message });
      }
    }
    if (added.length) saveSessionSoon();
    if (!added.length) {
      throw new HttpError(400, errors[0]?.message || '添加任务失败', 'ADD_FAILED');
    }
    sendJson(res, 200, { added, errors });
    return;
  }

  if (pathname === '/api/torrents' && method === 'POST') {
    requireReady();
    const contentType = req.headers['content-type'] || '';
    if (!contentType.toLowerCase().includes('multipart/form-data')) {
      throw new HttpError(400, '请使用 multipart/form-data 上传种子文件', 'INVALID_FORM');
    }
    const buffer = await readBody(req, MAX_TORRENT + 512 * 1024);
    let form;
    try {
      const request = new Request('http://127.0.0.1/upload', {
        method: 'POST',
        headers: { 'content-type': contentType },
        body: buffer,
      });
      form = await request.formData();
    } catch (error) {
      throw new HttpError(400, `无法解析上传内容：${error.message}`, 'INVALID_FORM');
    }
    const file = form.get('file');
    if (!file || typeof file.arrayBuffer !== 'function') {
      throw new HttpError(400, '没有找到种子文件', 'NO_TORRENT');
    }
    const torrent = Buffer.from(await file.arrayBuffer());
    if (!torrent.length) throw new HttpError(400, '种子文件为空', 'EMPTY_TORRENT');
    if (torrent.length > MAX_TORRENT) throw new HttpError(413, '种子文件不能超过 20 MB', 'TORRENT_TOO_LARGE');

    const dirValue = form.get('dir');
    const dir = dirValue ? await ensureDownloadDir(String(dirValue)) : settings.dir;
    const options = { dir };
    if (String(form.get('paused')) === 'true') options.pause = 'true';
    const gid = await rpc('aria2.addTorrent', [torrent.toString('base64'), [], options]);
    taskKinds.set(gid, 'torrent');
    saveSessionSoon();
    sendJson(res, 200, {
      gid,
      name: file.name || '种子任务',
      size: torrent.length,
    });
    return;
  }

  if (pathname === '/api/settings' && method === 'POST') {
    requireReady();
    const body = await readJson(req);
    const input = body.settings && typeof body.settings === 'object' ? body.settings : body;
    const updated = {};
    if (input.dir !== undefined) updated.dir = await ensureDownloadDir(String(input.dir));
    if (input['max-concurrent-downloads'] !== undefined) {
      updated['max-concurrent-downloads'] = normalizeInteger(
        input['max-concurrent-downloads'], 1, 50, '并发任务数',
      );
    }
    if (input['max-overall-download-limit'] !== undefined) {
      updated['max-overall-download-limit'] = normalizeSpeed(
        input['max-overall-download-limit'], '全局下载限速',
      );
    }
    if (input['max-overall-upload-limit'] !== undefined) {
      updated['max-overall-upload-limit'] = normalizeSpeed(
        input['max-overall-upload-limit'], '全局上传限速',
      );
    }
    if (input.split !== undefined) {
      updated.split = normalizeInteger(input.split, 1, 16, '连接数');
    }
    if (input['max-connection-per-server'] !== undefined) {
      updated['max-connection-per-server'] = normalizeInteger(
        input['max-connection-per-server'], 1, 16, '单服务器连接数',
      );
    }
    if (input['seed-time'] !== undefined) {
      updated['seed-time'] = normalizeInteger(input['seed-time'], 0, 10080, '做种时间');
    }
    if (!Object.keys(updated).length) {
      throw new HttpError(400, '没有可更新的设置项', 'NO_SETTINGS');
    }
    await rpc('aria2.changeGlobalOption', [updated]);
    Object.assign(settings, updated);
    await persistSettings();
    sendJson(res, 200, { settings: publicSettings(), disk: await getDiskInfo(settings.dir) });
    return;
  }

  if (pathname === '/api/global/pause' && method === 'POST') {
    requireReady();
    await rpc('aria2.pauseAll');
    saveSessionSoon();
    sendJson(res, 200, { ok: true });
    return;
  }

  if (pathname === '/api/global/resume' && method === 'POST') {
    requireReady();
    await rpc('aria2.unpauseAll');
    saveSessionSoon();
    sendJson(res, 200, { ok: true });
    return;
  }

  if (pathname === '/api/global/purge' && method === 'POST') {
    requireReady();
    await rpc('aria2.purgeDownloadResult');
    saveSessionSoon();
    sendJson(res, 200, { ok: true });
    return;
  }

  const taskMatch = pathname.match(/^\/api\/tasks\/([0-9a-fA-F]{16})(?:\/([a-z-]+))?$/);
  if (taskMatch) {
    const gid = taskMatch[1].toLowerCase();
    const action = taskMatch[2];
    if (!action && method === 'GET') {
      requireReady();
      sendJson(res, 200, { task: await getTaskDetail(gid) });
      return;
    }
    if (!action && method === 'POST') {
      throw new HttpError(405, '请指定任务操作', 'METHOD_NOT_ALLOWED');
    }
    if (action && method === 'POST') {
      requireReady();
      if (action === 'pause') {
        await rpc('aria2.pause', [gid]);
        saveSessionSoon();
        sendJson(res, 200, { ok: true, gid });
        return;
      }
      if (action === 'resume') {
        await rpc('aria2.unpause', [gid]);
        saveSessionSoon();
        sendJson(res, 200, { ok: true, gid });
        return;
      }
      if (action === 'remove') {
        const status = await rpc('aria2.tellStatus', [gid, ['status']]);
        if (['active', 'waiting', 'paused'].includes(status.status)) {
          await rpc('aria2.remove', [gid]);
          await sleep(150);
        }
        await rpc('aria2.removeDownloadResult', [gid]).catch(() => {});
        taskKinds.delete(gid);
        saveSessionSoon();
        sendJson(res, 200, { ok: true, gid });
        return;
      }
      if (action === 'forget') {
        await rpc('aria2.removeDownloadResult', [gid]);
        taskKinds.delete(gid);
        saveSessionSoon();
        sendJson(res, 200, { ok: true, gid });
        return;
      }
      if (action === 'retry') {
        const task = await rpc('aria2.tellStatus', [gid, ['status', 'dir', 'files', 'bittorrent']]);
        if (!['error', 'removed'].includes(task.status)) {
          throw new HttpError(400, '只有失败或已移除的任务可以重试', 'NOT_RETRYABLE');
        }
        if (task.bittorrent) {
          throw new HttpError(400, '种子任务请重新添加种子文件', 'NOT_RETRYABLE');
        }
        const first = task.files?.[0];
        const uris = [...new Set((first?.uris || []).map((u) => u.uri).filter(Boolean))];
        if (!uris.length) {
          throw new HttpError(400, '找不到原始下载链接，无法重试', 'NO_SOURCE_URI');
        }
        const options = { dir: task.dir || settings.dir };
        if (first?.path) options.out = path.basename(first.path);
        const newGid = await rpc('aria2.addUri', [uris, options]);
        taskKinds.set(newGid, 'http');
        await rpc('aria2.removeDownloadResult', [gid]).catch(() => {});
        taskKinds.delete(gid);
        saveSessionSoon();
        sendJson(res, 200, { ok: true, gid: newGid, oldGid: gid });
        return;
      }
      throw new HttpError(404, '未知的任务操作', 'UNKNOWN_ACTION');
    }
    throw new HttpError(405, '不支持的请求方法', 'METHOD_NOT_ALLOWED');
  }

  throw new HttpError(404, '接口不存在', 'NOT_FOUND');
}

/* ------------------------------------------------------------------ */
/* request dispatcher                                                  */
/* ------------------------------------------------------------------ */

async function handleRequest(req, res) {
  const method = req.method || 'GET';
  let pathname;
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    pathname = decodeURIComponent(url.pathname);
  } catch {
    throw new HttpError(400, '无效的请求地址', 'INVALID_URL');
  }

  if (!authOk(req)) {
    res.writeHead(401, baseHeaders({
      'WWW-Authenticate': 'Basic realm="AriaDeck", charset="UTF-8"',
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
    }));
    res.end('需要登录 AriaDeck');
    return;
  }

  if (method !== 'GET' && method !== 'HEAD' && !sameOrigin(req)) {
    throw new HttpError(403, '跨站请求已被拒绝', 'BAD_ORIGIN');
  }

  if (pathname.startsWith('/api/')) {
    await handleApi(req, res, pathname);
    return;
  }

  if (method !== 'GET' && method !== 'HEAD') {
    throw new HttpError(405, '不支持的请求方法', 'METHOD_NOT_ALLOWED');
  }
  await serveStatic(req, res, pathname);
}

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((error) => {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    const status = error instanceof HttpError ? error.status : 500;
    if (status >= 500) {
      log('请求失败：', error.stack || error.message);
    }
    sendJson(res, status, {
      error: {
        message: error instanceof HttpError ? error.message : '服务器内部错误',
        code: error.code || 'INTERNAL_ERROR',
      },
    });
  });
});

server.keepAliveTimeout = 65000;
server.headersTimeout = 70000;

function listen(port) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, HOST);
  });
}

async function startWebServer() {
  let port = Number.isFinite(PREFERRED_PORT) && PREFERRED_PORT > 0 ? PREFERRED_PORT : 6800;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    try {
      await listen(port);
      webPort = port;
      return;
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
      log(`端口 ${port} 已被占用，尝试 ${port + 1}`);
      port += 1;
    }
  }
  throw new Error('找不到可用的 Web 端口');
}

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`收到 ${signal}，正在关闭…`);
  if (restartTimer) clearTimeout(restartTimer);
  if (saveTimer) clearTimeout(saveTimer);
  try {
    if (aria2Ready) {
      await rpc('aria2.saveSession', [], 3000);
      await rpc('aria2.shutdown', [], 3000);
    }
  } catch {
    // aria2 is probably already gone.
  }
  await sleep(400);
  if (aria2Proc && aria2Proc.exitCode === null) {
    try {
      aria2Proc.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
  server.closeAllConnections?.();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2500).unref();
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => shutdown(signal));
}

async function main() {
  process.title = 'AriaDeck';
  await loadSettings();
  await fsp.mkdir(DATA_DIR, { recursive: true });
  await fsp.writeFile(SESSION_FILE, '', { flag: 'a' });
  await launchAria2({ initial: true });
  await startWebServer();

  const urls = getLanUrls();
  log('');
  log('  AriaDeck · aria2 下载控制台');
  log(`  本地访问   http://127.0.0.1:${webPort}`);
  for (const url of urls.filter((entry) => !entry.includes('127.0.0.1') && !entry.includes('localhost'))) {
    log(`  局域网访问 ${url}`);
  }
  log(`  下载目录   ${settings.dir}`);
  log(`  登录保护   ${WEB_PASSWORD ? '已开启' : '未开启（仅建议在可信网络使用）'}`);
  log('');
}

main().catch((error) => {
  console.error('AriaDeck 启动失败：', error.message);
  if (restartTimer) clearTimeout(restartTimer);
  if (aria2Proc && aria2Proc.exitCode === null) {
    try {
      aria2Proc.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
  process.exit(1);
});
