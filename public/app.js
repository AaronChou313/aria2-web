/* AriaDeck front-end — no framework, no build step. */
'use strict';

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

const FILTERS = {
  all: '全部任务',
  downloading: '正在下载',
  waiting: '排队中',
  paused: '已暂停',
  complete: '已完成',
  error: '失败',
};

const STATUS = {
  active: { label: '下载中', cls: 'active' },
  waiting: { label: '排队中', cls: 'waiting' },
  paused: { label: '已暂停', cls: 'paused' },
  complete: { label: '已完成', cls: 'complete' },
  error: { label: '失败', cls: 'error' },
  removed: { label: '已移除', cls: 'error' },
};

const state = {
  meta: null,
  settings: null,
  tasks: { active: [], waiting: [], stopped: [] },
  stats: { downloadSpeed: 0, uploadSpeed: 0, numActive: 0, numWaiting: 0, numStopped: 0 },
  disk: null,
  filter: 'all',
  search: '',
  loading: true,
  refreshing: false,
  initialized: false,
  connected: null,
  aria2Ready: true,
  latency: null,
  lastStatuses: new Map(),
  taskNodes: new Map(),
  detailGid: null,
  detailMode: null,
  addTab: 'url',
  torrentFile: null,
  confirmResolver: null,
  notifications: false,
  theme: document.documentElement.dataset.theme === 'light' ? 'light' : 'dark',
  spark: Array(20).fill(0),
  pollTimer: null,
  lastFocused: null,
  pollStarted: false,
};

/* ------------------------------------------------------------------ */
/* utilities                                                           */
/* ------------------------------------------------------------------ */

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

function formatBytes(value, decimals = 1) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let exp = Math.min(Math.floor(Math.log(n) / Math.log(1024)), units.length - 1);
  let num = n / 1024 ** exp;
  if (exp < units.length - 1 && num >= 999.5) {
    exp += 1;
    num = n / 1024 ** exp;
  }
  const fixed = exp === 0 ? 0 : num >= 100 ? 0 : num >= 10 ? 1 : decimals;
  return `${num.toFixed(fixed)} ${units[exp]}`;
}

function formatSpeed(value) {
  return `${formatBytes(value)}/s`;
}

function formatDuration(value) {
  const n = Math.max(0, Math.floor(Number(value) || 0));
  if (n < 60) return `${n} 秒`;
  if (n < 3600) return `${Math.floor(n / 60)} 分 ${n % 60} 秒`;
  return `${Math.floor(n / 3600)} 时 ${Math.floor((n % 3600) / 60)} 分`;
}

function etaFor(task) {
  if (!task.totalLength || !task.downloadSpeed) return '';
  const remaining = Math.max(0, task.totalLength - task.completedLength);
  return formatDuration(remaining / task.downloadSpeed);
}

function percentFor(task) {
  if (task.status === 'complete') return 100;
  if (!task.totalLength) return 0;
  return Math.min(100, Math.max(0, (task.completedLength / task.totalLength) * 100));
}

function formatPercent(task) {
  if (!task.totalLength) return task.status === 'complete' ? '100%' : '—';
  const pct = percentFor(task);
  return `${pct < 10 && pct > 0 ? pct.toFixed(1) : Math.round(pct)}%`;
}

function compactPath(value) {
  const text = String(value || '');
  if (!text) return '';
  const parts = text.split('/').filter(Boolean);
  if (parts.length <= 3) return text;
  return `…/${parts.slice(-2).join('/')}`;
}

function allTasks() {
  const seen = new Set();
  const result = [];
  for (const task of [...state.tasks.active, ...state.tasks.waiting, ...state.tasks.stopped]) {
    if (seen.has(task.gid)) continue;
    seen.add(task.gid);
    result.push(task);
  }
  return result;
}

function tasksForFilter(filter) {
  const tasks = allTasks();
  if (filter === 'all') return tasks;
  if (filter === 'downloading') return tasks.filter((task) => task.status === 'active');
  if (filter === 'waiting') return tasks.filter((task) => task.status === 'waiting');
  if (filter === 'paused') return tasks.filter((task) => task.status === 'paused');
  if (filter === 'complete') return tasks.filter((task) => task.status === 'complete');
  if (filter === 'error') return tasks.filter((task) => task.status === 'error' || task.status === 'removed');
  return tasks;
}

function visibleTasks() {
  let tasks = tasksForFilter(state.filter);
  const query = state.search.trim().toLowerCase();
  if (query) {
    tasks = tasks.filter((task) => [
      task.name, task.gid, task.dir, task.infoHash, task.errorMessage,
      (task.uris || []).join(' '),
    ].some((value) => String(value || '').toLowerCase().includes(query)));
  }
  return tasks;
}

function statusOf(task) {
  if (task.status === 'active' && task.verifyIntegrityPending) {
    return { label: '校验中', cls: 'waiting' };
  }
  return STATUS[task.status] || { label: task.status || '未知', cls: 'waiting' };
}

function isEditableTarget(target) {
  if (!target) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

function iconForKind(kind) {
  if (kind === 'torrent') return '#i-torrent';
  if (kind === 'magnet') return '#i-magnet';
  return '#i-link';
}

/* ------------------------------------------------------------------ */
/* API                                                                 */
/* ------------------------------------------------------------------ */

async function api(path, { method = 'GET', body, headers = {} } = {}) {
  const init = {
    method,
    headers: { ...headers },
    credentials: 'same-origin',
    cache: 'no-store',
  };
  if (body instanceof FormData) {
    init.body = body;
  } else if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }

  let response;
  try {
    response = await fetch(path, init);
  } catch (error) {
    const wrapped = new Error('无法连接到 AriaDeck 服务');
    wrapped.cause = error;
    throw wrapped;
  }

  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  if (!response.ok) {
    const error = new Error(payload?.error?.message || `请求失败（HTTP ${response.status}）`);
    error.status = response.status;
    error.code = payload?.error?.code || 'HTTP_ERROR';
    throw error;
  }
  return payload;
}

/* ------------------------------------------------------------------ */
/* theming                                                             */
/* ------------------------------------------------------------------ */

function setTheme(theme, { persist = true } = {}) {
  state.theme = theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = state.theme;
  if (persist) {
    try {
      localStorage.setItem('ariadeck-theme', state.theme);
    } catch {
      // ignore
    }
  }
  const isDark = state.theme === 'dark';
  const themeIcon = $('#themeIcon use');
  if (themeIcon) themeIcon.setAttribute('href', isDark ? '#i-sun' : '#i-moon');
  const themeLabel = $('#themeLabel');
  if (themeLabel) themeLabel.textContent = isDark ? '浅色模式' : '深色模式';
  const setLight = $('#setLight');
  if (setLight) setLight.checked = !isDark;
  const metaTheme = $('meta[name="theme-color"]');
  if (metaTheme) metaTheme.setAttribute('content', isDark ? '#0b0d0c' : '#f3f4ed');
}

function toggleTheme() {
  setTheme(state.theme === 'dark' ? 'light' : 'dark');
}

/* ------------------------------------------------------------------ */
/* notifications                                                       */
/* ------------------------------------------------------------------ */

function loadNotificationPreference() {
  let enabled = false;
  try {
    enabled = localStorage.getItem('ariadeck-notify') === '1';
  } catch {
    enabled = false;
  }
  if (enabled && (!('Notification' in window) || Notification.permission !== 'granted')) {
    enabled = false;
  }
  state.notifications = enabled;
}

async function setNotifications(enabled) {
  if (!enabled) {
    state.notifications = false;
    try { localStorage.setItem('ariadeck-notify', '0'); } catch { /* ignore */ }
    return true;
  }
  if (!('Notification' in window)) {
    toast('浏览器不支持通知', '当前浏览器无法发送系统通知。', 'error');
    return false;
  }
  let permission = Notification.permission;
  if (permission === 'default') {
    permission = await Notification.requestPermission();
  }
  if (permission !== 'granted') {
    toast('通知未开启', '请在浏览器设置中允许此站点发送通知。', 'error');
    return false;
  }
  state.notifications = true;
  try { localStorage.setItem('ariadeck-notify', '1'); } catch { /* ignore */ }
  return true;
}

function notifyBrowser(title, body, tag) {
  if (!state.notifications || !('Notification' in window) || Notification.permission !== 'granted') return;
  try {
    const notification = new Notification(title, {
      body,
      icon: '/favicon.svg',
      tag,
      silent: false,
    });
    notification.onclick = () => {
      window.focus();
      notification.close();
    };
  } catch {
    // Notifications can fail in some embedded contexts.
  }
}

/* ------------------------------------------------------------------ */
/* connection + data                                                   */
/* ------------------------------------------------------------------ */

function setConnection(ok, latency = null, message = '') {
  state.connected = ok;
  state.latency = latency;
  const box = $('#connection');
  box.classList.toggle('is-live', ok);
  box.classList.toggle('is-offline', !ok);
  $('#connectionText').textContent = ok ? '已连接' : (message ? '连接中断' : '正在连接');
  $('#connectionMeta').textContent = ok && latency ? `${latency} ms` : '';

  const banner = $('#engineBanner');
  const offline = !ok || !state.aria2Ready;
  banner.hidden = !offline;
  if (offline) {
    $('#engineBannerText').textContent = message
      || (!state.aria2Ready ? '下载引擎正在启动或暂时离线，AriaDeck 会自动重试。' : 'AriaDeck 正在尝试重新连接服务…');
  }
}

function setEngineReady(ready, message = '') {
  state.aria2Ready = Boolean(ready);
  const offline = state.connected === false || !state.aria2Ready;
  const banner = $('#engineBanner');
  banner.hidden = !offline;
  if (offline) {
    $('#engineBannerText').textContent = message
      || (!state.aria2Ready ? '下载引擎正在启动或暂时离线，AriaDeck 会自动重试。' : 'AriaDeck 正在尝试重新连接服务…');
  }
}

async function loadMeta() {
  const meta = await api('/api/meta');
  state.meta = meta;
  state.settings = meta.settings;
  state.disk = meta.disk || state.disk;
  updateMetaUI();
}

function updateMetaUI() {
  const meta = state.meta;
  if (!meta) return;
  $('#aria2Version').textContent = `aria2 ${meta.aria2.version}`;
  $('#engineVersion').textContent = `aria2 ${meta.aria2.version}`;
  const external = meta.urls.filter((url) => !url.includes('127.0.0.1') && !url.includes('localhost'));
  $('#localizeAddress').textContent = external.length ? 'LAN / Tailnet' : '仅本机';
  const list = $('#urlList');
  if (list) {
    const urls = external.length ? external : meta.urls;
    list.innerHTML = urls.map((url) => `
      <div class="url-row">
        <svg><use href="#i-globe"></use></svg>
        <code>${esc(url)}</code>
        <button type="button" class="mini-btn" data-copy="${esc(url)}" title="复制地址" aria-label="复制地址"><svg><use href="#i-copy"></use></svg></button>
      </div>
    `).join('');
  }
  const note = $('#authNote');
  if (note) {
    note.textContent = meta.auth
      ? '已开启 HTTP Basic 认证。浏览器会记住本次登录凭据。'
      : '当前未设置访问密码。建议只在可信局域网或 Tailscale 等组网内使用；如需密码，请以 WEB_PASSWORD 环境变量启动服务。';
  }
}

function applyTaskData(data) {
  const previous = state.lastStatuses;
  const next = new Map();
  const incoming = [...(data.tasks.active || []), ...(data.tasks.waiting || []), ...(data.tasks.stopped || [])];
  for (const task of incoming) next.set(task.gid, task.status);

  if (state.initialized) {
    for (const task of incoming) {
      const oldStatus = previous.get(task.gid);
      if (!oldStatus) continue;
      if (task.status === 'complete' && ['active', 'waiting', 'paused'].includes(oldStatus)) {
        toast('下载完成', task.name, 'success');
        notifyBrowser('下载完成', task.name, `ariadeck-done-${task.gid}`);
      }
      if (task.status === 'error' && oldStatus !== 'error' && oldStatus !== 'removed') {
        toast('任务失败', task.errorMessage || task.name, 'error');
      }
    }
  }

  state.tasks = data.tasks;
  state.stats = data.stats;
  if (data.disk) state.disk = data.disk;
  if (data.settings) {
    state.settings = data.settings;
    if (state.meta) state.meta.settings = data.settings;
  }
  state.lastStatuses = next;
  state.initialized = true;
  updateSpark(data.stats.downloadSpeed);
}

function updateSpark(speed) {
  state.spark.push(Number(speed) || 0);
  if (state.spark.length > 20) state.spark.shift();
  const max = Math.max(...state.spark, 1);
  const bars = $$('#sparkline i');
  bars.forEach((bar, index) => {
    const value = state.spark[index] ?? 0;
    bar.style.height = `${Math.max(6, (value / max) * 100)}%`;
    bar.style.opacity = value > 0 ? '.55' : '.18';
  });
}

async function refresh() {
  if (state.refreshing) return;
  state.refreshing = true;
  const started = performance.now();
  try {
    if (!state.meta) {
      await loadMeta().catch(() => {});
    }
    const data = await api('/api/tasks');
    const latency = Math.round(performance.now() - started);
    applyTaskData(data);
    setConnection(true, latency);
    setEngineReady(data.aria2Ready, '');
    state.loading = false;
  } catch (error) {
    const message = error.status === 401
      ? '登录凭据已失效，请刷新页面重新认证。'
      : error.message;
    setConnection(false, null, message);
    setEngineReady(false, message);
    state.loading = false;
    if (error.status !== 401 && state.initialized === false && !state.meta) {
      // Keep the previous screen; the banner explains the state.
    }
  } finally {
    state.refreshing = false;
    render();
  }
}

function schedulePoll(delay) {
  clearTimeout(state.pollTimer);
  const nextDelay = delay ?? (document.hidden ? 4000 : state.connected === false ? 2500 : 1200);
  state.pollTimer = setTimeout(async () => {
    await refresh();
    schedulePoll();
  }, nextDelay);
}

/* ------------------------------------------------------------------ */
/* rendering                                                           */
/* ------------------------------------------------------------------ */

function render() {
  renderStats();
  renderNav();
  renderTasks();
  renderEmpty();
  renderChrome();
}

function renderChrome() {
  const active = state.tasks.active.length;
  document.title = `${active ? `(${active}) ` : ''}AriaDeck · aria2 下载控制台`;
  const title = FILTERS[state.filter] || '全部任务';
  $('#pageTitle').textContent = title;
  const queue = allTasks().filter((task) => task.status === 'active' || task.status === 'waiting').length;
  const paused = allTasks().filter((task) => task.status === 'paused').length;
  const pauseBtn = $('#pauseAllBtn');
  const use = pauseBtn.querySelector('use');
  if (queue > 0) {
    use.setAttribute('href', '#i-pause');
    pauseBtn.title = '全部暂停';
    pauseBtn.setAttribute('aria-label', '全部暂停');
    pauseBtn.classList.remove('is-active');
  } else if (paused > 0) {
    use.setAttribute('href', '#i-play');
    pauseBtn.title = '全部继续';
    pauseBtn.setAttribute('aria-label', '全部继续');
    pauseBtn.classList.add('is-active');
  } else {
    use.setAttribute('href', '#i-pause');
    pauseBtn.title = '全部暂停';
    pauseBtn.setAttribute('aria-label', '全部暂停');
    pauseBtn.classList.remove('is-active');
  }
  $('#clearDoneBtn').disabled = state.tasks.stopped.length === 0;
  $('#pauseAllBtn').disabled = queue === 0 && paused === 0;
}

function renderStats() {
  const all = allTasks();
  const active = all.filter((task) => task.status === 'active');
  const waiting = all.filter((task) => task.status === 'waiting');
  const completed = all.filter((task) => task.status === 'complete');
  const paused = all.filter((task) => task.status === 'paused');

  $('#statActive').textContent = String(active.length);
  $('#statWaiting').textContent = String(waiting.length);
  $('#statComplete').textContent = String(completed.length);
  $('#statActiveSub').textContent = active.length
    ? `${active.filter((task) => task.downloadSpeed > 0).length} 个传输中${paused.length ? ` · ${paused.length} 个暂停` : ''}`
    : '等待添加任务';
  $('#statWaitingSub').textContent = waiting.length
    ? `并发上限 ${state.settings?.['max-concurrent-downloads'] || '—'}`
    : '队列空闲';
  $('#statCompleteSub').textContent = state.stats?.numStopped
    ? `共 ${state.stats.numStopped} 条历史记录`
    : '本次会话';

  const down = Number(state.stats?.downloadSpeed) || 0;
  const up = Number(state.stats?.uploadSpeed) || 0;
  $('#globalDown').textContent = formatSpeed(down);
  $('#globalUp').textContent = formatSpeed(up);
  $('#statThroughput').textContent = formatSpeed(down);
  $('#statThroughputSub').textContent = `↑ ${formatSpeed(up)} 上传`;

  updateDisk();
}

function updateDisk() {
  const disk = state.disk;
  if (!disk?.total) {
    $('#diskFree').textContent = '—';
    $('#diskPct').textContent = '—';
    $('#diskTotal').textContent = '—';
    $('#diskBar').style.width = '0%';
    return;
  }
  const usedPercent = Math.min(100, Math.max(0, (disk.used / disk.total) * 100));
  $('#diskFree').textContent = `${formatBytes(disk.free)} 可用`;
  $('#diskPct').textContent = `${usedPercent.toFixed(0)}% 已用`;
  $('#diskTotal').textContent = `共 ${formatBytes(disk.total)}`;
  $('#diskBar').style.width = `${usedPercent}%`;
}

function renderNav() {
  const all = allTasks();
  const counts = {
    all: all.length,
    downloading: all.filter((task) => task.status === 'active').length,
    waiting: all.filter((task) => task.status === 'waiting').length,
    paused: all.filter((task) => task.status === 'paused').length,
    complete: all.filter((task) => task.status === 'complete').length,
    error: all.filter((task) => task.status === 'error' || task.status === 'removed').length,
  };
  for (const [key, value] of Object.entries(counts)) {
    const node = $(`[data-count="${key}"]`);
    if (node) node.textContent = String(value);
  }
  $$('.nav-item').forEach((item) => {
    item.classList.toggle('is-active', item.dataset.filter === state.filter);
  });
}

function ensureTaskNode(task) {
  let node = state.taskNodes.get(task.gid);
  if (node) return node;
  const template = $('#taskTemplate');
  const element = template.content.firstElementChild.cloneNode(true);
  element.dataset.gid = task.gid;
  const refs = {
    el: element,
    icon: $('.task-icon use', element),
    name: $('.task-name', element),
    badge: $('.task-badge', element),
    fill: $('.progress-fill', element),
    pct: $('.progress-pct', element),
    size: $('.meta-size', element),
    dir: $('.meta-dir', element),
    extra: $('.meta-extra', element),
    speed: $('.task-speed strong', element),
    speedSub: $('.task-speed span', element),
    actions: $('.task-actions', element),
    actionStatus: null,
  };
  element.addEventListener('click', (event) => {
    if (event.target.closest('.task-action')) return;
    openDetail(task.gid);
  });
  element.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      openDetail(task.gid);
    }
  });
  node = { el: element, refs };
  state.taskNodes.set(task.gid, node);
  return node;
}

function actionMarkup(task) {
  const actions = [];
  if (task.status === 'active' || task.status === 'waiting') {
    actions.push({ action: 'pause', icon: 'i-pause', title: '暂停任务', cls: 'is-accent' });
    actions.push({ action: 'remove', icon: 'i-trash', title: '移除任务（保留文件）', cls: 'is-danger' });
  } else if (task.status === 'paused') {
    actions.push({ action: 'resume', icon: 'i-play', title: '继续下载', cls: 'is-accent' });
    actions.push({ action: 'remove', icon: 'i-trash', title: '移除任务（保留文件）', cls: 'is-danger' });
  } else if (task.status === 'error') {
    if (task.kind === 'http') {
      actions.push({ action: 'retry', icon: 'i-refresh', title: '重试下载', cls: 'is-accent' });
    }
    actions.push({ action: 'forget', icon: 'i-trash', title: '清除记录', cls: 'is-danger' });
  } else {
    actions.push({ action: 'forget', icon: 'i-trash', title: '清除记录', cls: 'is-danger' });
  }
  return actions.map((item) => `
    <button type="button" class="task-action ${item.cls}" data-action="${item.action}" data-gid="${task.gid}" title="${item.title}" aria-label="${item.title}">
      <svg><use href="#${item.icon}"></use></svg>
    </button>
  `).join('');
}

function updateTaskNode(task, index) {
  const node = ensureTaskNode(task);
  const { el, refs } = node;
  const status = statusOf(task);
  const pct = percentFor(task);

  el.className = `task kind-${task.kind} is-${status.cls}`;
  if (task.status === 'complete') el.classList.add('is-complete');
  if (task.status === 'error' || task.status === 'removed') el.classList.add('is-error');
  if (task.status === 'active' && !task.totalLength) el.classList.add('is-indeterminate');
  if (el.style.animationDelay === '') el.style.animationDelay = `${Math.min(index * 18, 140)}ms`;

  refs.icon.setAttribute('href', iconForKind(task.kind));
  refs.name.textContent = task.name;
  refs.name.title = task.name;
  refs.badge.className = `task-badge badge-${status.cls}`;
  refs.badge.textContent = status.label;
  refs.fill.style.width = `${task.status === 'complete' ? 100 : pct}%`;
  refs.pct.textContent = formatPercent(task);

  refs.size.textContent = task.totalLength ? formatBytes(task.totalLength) : '大小未知';
  refs.dir.textContent = compactPath(task.dir);
  refs.dir.title = task.dir || '';
  if (task.fileCount > 1) {
    refs.extra.textContent = `${task.fileCount} 个文件`;
  } else if (task.status === 'active' && task.connections > 0) {
    refs.extra.textContent = `${task.connections} 连接`;
  } else {
    refs.extra.textContent = `GID ${task.gid.slice(0, 8)}`;
  }

  if (task.status === 'active') {
    refs.speed.textContent = task.verifyIntegrityPending ? '校验文件…' : formatSpeed(task.downloadSpeed);
    refs.speedSub.textContent = task.verifyIntegrityPending
      ? '完整性校验'
      : etaFor(task) ? `剩余 ${etaFor(task)}` : `${task.connections || 0} 个连接`;
  } else if (task.status === 'waiting') {
    refs.speed.textContent = task.queuePosition !== null ? `队列 #${task.queuePosition + 1}` : '等待中';
    refs.speedSub.textContent = '等待可用槽位';
  } else if (task.status === 'paused') {
    refs.speed.textContent = '已暂停';
    refs.speedSub.textContent = `${formatPercent(task)} 已完成`;
  } else if (task.status === 'complete') {
    refs.speed.textContent = '已完成';
    refs.speedSub.textContent = formatBytes(task.totalLength);
  } else if (task.status === 'error') {
    refs.speed.textContent = '下载失败';
    refs.speedSub.textContent = task.errorCode ? `错误码 ${task.errorCode}` : '可尝试重试';
  } else {
    refs.speed.textContent = '已移除';
    refs.speedSub.textContent = '可清除记录';
  }

  if (refs.actionStatus !== task.status) {
    refs.actions.innerHTML = actionMarkup(task);
    refs.actionStatus = task.status;
  }
  return el;
}

function renderTasks() {
  const visible = visibleTasks();
  const visibleIds = new Set(visible.map((task) => task.gid));
  for (const [gid, node] of state.taskNodes) {
    if (!visibleIds.has(gid)) {
      node.el.remove();
      state.taskNodes.delete(gid);
    }
  }

  let cursor = $('#taskList').firstElementChild;
  visible.forEach((task, index) => {
    const element = updateTaskNode(task, index);
    if (element === cursor) {
      cursor = cursor.nextElementSibling;
    } else {
      $('#taskList').insertBefore(element, cursor);
    }
  });

  $('#listHead').hidden = visible.length === 0;
  $('#loadingState').hidden = !state.loading;
}

function renderEmpty() {
  const visible = visibleTasks();
  const empty = $('#emptyState');
  const show = !state.loading && visible.length === 0;
  empty.hidden = !show;
  if (!show) return;

  const button = $('#emptyAddBtn');
  button.disabled = false;
  button.innerHTML = '<svg><use href="#i-plus"></use></svg><span>添加第一个任务</span>';
  state.detailMode = null;

  if (state.search.trim()) {
    $('#emptyTitle').textContent = '没有匹配的任务';
    $('#emptyText').textContent = `没有找到包含「${state.search.trim()}」的任务，换个关键词试试。`;
    button.innerHTML = '<svg><use href="#i-x"></use></svg><span>清除搜索</span>';
    state.detailMode = 'search';
    return;
  }

  if (state.connected === false && !state.initialized) {
    $('#emptyTitle').textContent = '暂时无法连接下载引擎';
    $('#emptyText').textContent = 'AriaDeck 会自动重试。请检查 aria2 是否正在运行，或查看服务端日志。';
    button.innerHTML = '<svg><use href="#i-refresh"></use></svg><span>立即重试</span>';
    state.detailMode = 'offline';
    return;
  }

  const copy = {
    all: ['下载队列空空如也', '粘贴一个链接、磁力链接，或拖入种子文件开始下载。'],
    downloading: ['没有正在下载的任务', '新任务会自动出现在这里，去添加一个吧。'],
    waiting: ['没有排队中的任务', '并发槽位空闲，下载会立即开始。'],
    paused: ['没有暂停的任务', '暂停的任务会保留在这里，随时可以继续。'],
    complete: ['还没有已完成的任务', '下载完成后，记录会出现在这个列表里。'],
    error: ['没有失败的任务', '一切顺利。失败的任务会在这里等待重试。'],
  }[state.filter] || ['这里还没有任务', '换一个筛选条件，或者添加新的下载。'];
  $('#emptyTitle').textContent = copy[0];
  $('#emptyText').textContent = copy[1];
  if (state.filter !== 'all') {
    button.innerHTML = '<svg><use href="#i-plus"></use></svg><span>新建下载</span>';
  }
}

/* ------------------------------------------------------------------ */
/* task actions                                                        */
/* ------------------------------------------------------------------ */

async function doTaskAction(gid, action, button = null) {
  if (action === 'remove') {
    const ok = await askConfirm({
      title: '移除这个任务？',
      text: '任务会从 aria2 队列中移除，已经下载的文件和 .aria2 控制文件会保留在磁盘上。',
      okLabel: '移除任务',
    });
    if (!ok) return false;
  }
  if (action === 'forget') {
    const ok = await askConfirm({
      title: '清除下载记录？',
      text: '只会移除 aria2 中的历史记录，不会删除磁盘上已经下载的文件。',
      okLabel: '清除记录',
    });
    if (!ok) return false;
  }

  if (button) button.disabled = true;
  try {
    const result = await api(`/api/tasks/${gid}/${action}`, { method: 'POST' });
    const messages = {
      pause: ['已暂停', '任务已暂停，可随时继续。'],
      resume: ['已继续', '任务已重新加入下载队列。'],
      remove: ['任务已移除', '已下载的文件保留在磁盘上。'],
      forget: ['记录已清除', '下载记录已从列表移除。'],
      retry: ['已重新加入队列', '任务正在使用原始链接重试。'],
    };
    const message = messages[action] || ['操作完成', ''];
    toast(message[0], message[1], 'success');
    if (action === 'retry' && result?.gid) {
      state.filter = 'all';
    }
    await refresh();
    return true;
  } catch (error) {
    toast('操作失败', error.message, 'error');
    return false;
  } finally {
    if (button) button.disabled = false;
  }
}

async function pauseAll() {
  const tasks = allTasks();
  const queue = tasks.filter((task) => task.status === 'active' || task.status === 'waiting');
  const paused = tasks.filter((task) => task.status === 'paused');
  try {
    if (queue.length) {
      await api('/api/global/pause', { method: 'POST' });
      toast('已全部暂停', `${queue.length} 个任务已暂停。`, 'info');
    } else if (paused.length) {
      await api('/api/global/resume', { method: 'POST' });
      toast('已全部继续', `${paused.length} 个任务已恢复。`, 'info');
    } else {
      toast('没有可操作的任务', '下载队列当前为空。', 'info');
      return;
    }
    await refresh();
  } catch (error) {
    toast('操作失败', error.message, 'error');
  }
}

async function clearRecords() {
  const count = state.tasks.stopped.length;
  if (!count) {
    toast('没有可清除的记录', '已完成或失败的任务会出现在这里。', 'info');
    return;
  }
  const ok = await askConfirm({
    title: '清除全部下载记录？',
    text: `将从列表移除 ${count} 条已完成 / 失败 / 已移除的记录，不会删除磁盘上的文件。`,
    okLabel: '全部清除',
  });
  if (!ok) return;
  try {
    await api('/api/global/purge', { method: 'POST' });
    toast('记录已清除', `已移除 ${count} 条历史记录。`, 'success');
    await refresh();
  } catch (error) {
    toast('清除失败', error.message, 'error');
  }
}

/* ------------------------------------------------------------------ */
/* add modal                                                           */
/* ------------------------------------------------------------------ */

function populateAddForm() {
  const settings = state.settings || state.meta?.settings || {};
  $('#dirInput').value = settings.dir || '';
  $('#splitInput').value = settings.split || '8';
  $('#maxConnInput').value = settings['max-connection-per-server'] || '8';
  $('#limitInput').value = '';
  $('#headerInput').value = '';
  $('#urlInput').value = '';
  $('#magnetInput').value = '';
  $('#filenameInput').value = '';
  setTorrentFile(null);
  $('#torrentInput').value = '';
  setAddTab('url', { focus: false });
  updateSubmitHint();
}

function setAddTab(tab, { focus = true } = {}) {
  state.addTab = tab;
  $$('[data-add-tab]').forEach((button) => {
    const active = button.dataset.addTab === tab;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-selected', String(active));
  });
  $$('[data-pane]').forEach((pane) => {
    pane.hidden = pane.dataset.pane !== tab;
  });
  $('#filenameField').hidden = !(tab === 'url' && parseInputUrls().length === 1);
  const advanced = $('.advanced', $('#addForm'));
  if (advanced) advanced.hidden = tab === 'torrent';
  updateSubmitHint();
  if (focus) {
    const input = tab === 'magnet' ? $('#magnetInput') : tab === 'url' ? $('#urlInput') : null;
    setTimeout(() => input?.focus(), 60);
  }
}

function openAdd(tab = 'url') {
  populateAddForm();
  if (tab !== 'url') setAddTab(tab, { focus: false });
  openLayer('addModal');
  setTimeout(() => {
    if (tab === 'torrent') return;
    $(tab === 'magnet' ? '#magnetInput' : '#urlInput')?.focus();
  }, 90);
}

function parseInputUrls() {
  const input = state.addTab === 'magnet' ? $('#magnetInput') : $('#urlInput');
  return String(input?.value || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function updateSubmitHint() {
  const hint = $('#submitHint');
  if (!hint) return;
  if (state.addTab === 'torrent') {
    hint.textContent = state.torrentFile
      ? `将上传 ${state.torrentFile.name} · ${formatBytes(state.torrentFile.size)}`
      : '选择 .torrent 文件后开始下载';
    return;
  }
  const count = parseInputUrls().length;
  hint.textContent = count
    ? `将添加 ${count} 个任务 · 保存到 ${compactPath($('#dirInput').value) || '默认目录'}`
    : '每行一个链接，支持批量添加';
}

function setTorrentFile(file) {
  state.torrentFile = file || null;
  const label = $('#torrentFileName');
  if (label) {
    label.textContent = file ? `${file.name} · ${formatBytes(file.size)}` : '';
  }
  updateSubmitHint();
}

function setSubmitting(active) {
  const button = $('#submitAdd');
  button.disabled = active;
  button.textContent = active ? '正在添加…' : '开始下载';
}

async function submitAdd(event) {
  event.preventDefault();
  const dir = $('#dirInput').value.trim();
  const tab = state.addTab;
  setSubmitting(true);
  try {
    if (tab === 'torrent') {
      if (!state.torrentFile) throw new Error('请选择或拖入一个 .torrent 文件');
      const form = new FormData();
      form.append('file', state.torrentFile);
      if (dir) form.append('dir', dir);
      const result = await api('/api/torrents', { method: 'POST', body: form });
      toast('种子任务已添加', result.name || '正在获取种子元数据…', 'success');
    } else {
      const urls = parseInputUrls();
      if (!urls.length) {
        throw new Error(tab === 'magnet' ? '请粘贴磁力链接' : '请粘贴下载链接');
      }
      if (tab === 'magnet' && !urls.every((url) => /^magnet:/i.test(url))) {
        throw new Error('磁力链接需要以 magnet: 开头');
      }
      const body = { urls, dir };
      if (tab === 'url' && urls.length === 1) {
        const out = $('#filenameInput').value.trim();
        if (out) body.out = out;
      }
      const options = {};
      if ($('#splitInput').value) options.split = Number($('#splitInput').value);
      if ($('#maxConnInput').value) options.maxConnectionPerServer = Number($('#maxConnInput').value);
      if ($('#limitInput').value.trim()) options.maxDownloadLimit = $('#limitInput').value.trim();
      if ($('#headerInput').value.trim()) options.header = $('#headerInput').value;
      if (Object.keys(options).length) body.options = options;

      const result = await api('/api/tasks', { method: 'POST', body });
      const count = result.added?.length || 0;
      if (result.errors?.length) {
        toast('部分任务未添加', `${count} 个成功，${result.errors.length} 个失败：${result.errors[0].message}`, 'info');
      } else {
        toast('已加入下载队列', `成功添加 ${count} 个任务。`, 'success');
      }
      if (!count) throw new Error(result.errors?.[0]?.message || '添加任务失败');
    }

    closeLayer('addModal');
    state.filter = 'all';
    state.search = '';
    $('#searchInput').value = '';
    await refresh();
  } catch (error) {
    toast('添加失败', error.message, 'error');
  } finally {
    setSubmitting(false);
  }
}

/* ------------------------------------------------------------------ */
/* detail drawer                                                       */
/* ------------------------------------------------------------------ */

function detailCell(label, value, title = '') {
  return `<div class="detail-cell"><span>${esc(label)}</span><strong title="${esc(title || value)}">${esc(value)}</strong></div>`;
}

function renderDetail(task) {
  const status = statusOf(task);
  const pct = percentFor(task);
  const kindLabel = task.kind === 'torrent' ? 'BitTorrent' : task.kind === 'magnet' ? 'Magnet' : 'HTTP / FTP / SFTP';
  $('#detailKind').innerHTML = `<svg><use href="${iconForKind(task.kind)}"></use></svg>`;
  $('#detailEyebrow').textContent = `TASK DETAIL · ${task.kind.toUpperCase()}`;

  const files = Array.isArray(task.files) ? task.files : [];
  const uniqueUris = [];
  const seen = new Set();
  for (const file of files) {
    for (const entry of file.uris || []) {
      if (entry.uri && !seen.has(entry.uri)) {
        seen.add(entry.uri);
        uniqueUris.push(entry);
      }
    }
  }

  const eta = task.status === 'active' ? etaFor(task) : '';
  const actions = [];
  if (task.status === 'active' || task.status === 'waiting') {
    actions.push(`<button type="button" class="ghost-btn" data-detail-action="pause" data-gid="${task.gid}">暂停任务</button>`);
    actions.push(`<button type="button" class="danger-btn" data-detail-action="remove" data-gid="${task.gid}">移除任务</button>`);
  } else if (task.status === 'paused') {
    actions.push(`<button type="button" class="ghost-btn" data-detail-action="resume" data-gid="${task.gid}">继续下载</button>`);
    actions.push(`<button type="button" class="danger-btn" data-detail-action="remove" data-gid="${task.gid}">移除任务</button>`);
  } else if (task.status === 'error') {
    if (task.kind === 'http') {
      actions.push(`<button type="button" class="ghost-btn" data-detail-action="retry" data-gid="${task.gid}">重试下载</button>`);
    }
    actions.push(`<button type="button" class="danger-btn" data-detail-action="forget" data-gid="${task.gid}">清除记录</button>`);
  } else {
    actions.push(`<button type="button" class="danger-btn" data-detail-action="forget" data-gid="${task.gid}">清除记录</button>`);
  }

  const filesHtml = files.length
    ? files.slice(0, 30).map((file) => {
      const filePct = file.length ? Math.min(100, (file.completedLength / file.length) * 100) : 0;
      const name = file.path.split('/').pop() || file.path;
      return `
        <div class="file-item">
          <div class="file-info"><strong title="${esc(file.path)}">${esc(name)}</strong><small>${formatBytes(file.completedLength)} / ${formatBytes(file.length)}</small></div>
          <div class="file-bar"><span style="width:${filePct}%"></span></div>
        </div>
      `;
    }).join('') + (files.length > 30 ? `<p class="settings-note">还有 ${files.length - 30} 个文件未显示。</p>` : '')
    : `<p class="settings-note">${task.kind === 'magnet' ? '正在获取种子元数据，文件列表稍后出现。' : '暂无文件信息。'}</p>`;

  const urisHtml = uniqueUris.length
    ? uniqueUris.slice(0, 8).map((entry) => `
        <div class="uri-item">
          <code title="${esc(entry.uri)}">${esc(entry.uri)}</code>
          <button type="button" class="mini-btn" data-copy="${esc(entry.uri)}" title="复制链接" aria-label="复制链接"><svg><use href="#i-copy"></use></svg></button>
        </div>
      `).join('') + (uniqueUris.length > 8 ? `<p class="settings-note">还有 ${uniqueUris.length - 8} 个来源链接。</p>` : '')
    : `<p class="settings-note">${task.infoHash ? `InfoHash: ${esc(task.infoHash)}` : '暂无来源链接。'}</p>`;

  $('#detailContent').innerHTML = `
    <h2 class="detail-title" id="detailTitle">${esc(task.name)}</h2>
    <div class="detail-status-row">
      <span class="task-badge badge-${status.cls}">${esc(status.label)}</span>
      <span class="detail-gid">${esc(task.gid)}</span>
    </div>

    <div class="detail-progress-card is-${status.cls}">
      <div class="detail-progress-head">
        <strong>${task.totalLength ? `${pct < 10 && pct > 0 ? pct.toFixed(1) : Math.round(pct)}%` : (task.status === 'complete' ? '100%' : '—')}</strong>
        <span>${formatBytes(task.completedLength)} / ${task.totalLength ? formatBytes(task.totalLength) : '未知大小'}</span>
      </div>
      <div class="progress-track"><span class="progress-fill" style="width:${task.status === 'complete' ? 100 : pct}%"></span></div>
    </div>

    <div class="detail-grid">
      ${detailCell('类型', kindLabel)}
      ${detailCell('连接数', task.connections || 0)}
      ${detailCell('下载速度', formatSpeed(task.downloadSpeed))}
      ${detailCell('上传速度', formatSpeed(task.uploadSpeed))}
      ${detailCell('剩余时间', eta || '—')}
      ${detailCell('文件数量', task.fileCount || 0)}
      ${detailCell('分片大小', task.pieceLength ? formatBytes(task.pieceLength) : '—')}
      ${detailCell('分片数量', task.numPieces || '—')}
    </div>

    ${task.errorMessage ? `<div class="detail-error">${esc(task.errorMessage)}</div>` : ''}

    <section class="detail-section">
      <h4>保存位置</h4>
      <div class="detail-path">
        <code title="${esc(task.dir)}">${esc(task.dir || '—')}</code>
        <button type="button" class="mini-btn" data-copy="${esc(task.dir)}" title="复制路径" aria-label="复制路径"><svg><use href="#i-copy"></use></svg></button>
      </div>
    </section>

    <section class="detail-section">
      <h4>文件 <span>${task.fileCount || 0}</span></h4>
      ${filesHtml}
    </section>

    <section class="detail-section">
      <h4>来源 <span>${uniqueUris.length}</span></h4>
      ${urisHtml}
    </section>

    <div class="detail-actions">${actions.join('')}</div>
  `;
}

async function openDetail(gid, { silent = false } = {}) {
  state.detailGid = gid;
  if (!silent) {
    document.body.classList.add('drawer-open');
    openLayer('detailDrawer');
  }
  if (!silent) {
    $('#detailContent').innerHTML = '<div class="loading-state" style="min-height:240px"><span class="loader-ring"></span><p>正在读取任务详情…</p></div>';
    $('#detailEyebrow').textContent = 'TASK DETAIL';
  }
  try {
    const result = await api(`/api/tasks/${gid}`);
    if (state.detailGid !== gid) return;
    renderDetail(result.task);
  } catch (error) {
    if (state.detailGid !== gid) return;
    if (error.status === 404) {
      closeLayer('detailDrawer');
      toast('任务不存在', '它可能已经被移除。', 'error');
      await refresh();
      return;
    }
    $('#detailContent').innerHTML = `<div class="detail-error">${esc(error.message)}</div>`;
  }
}

/* ------------------------------------------------------------------ */
/* settings                                                            */
/* ------------------------------------------------------------------ */

function openSettings() {
  if (!state.meta) {
    toast('设置暂不可用', '正在等待下载引擎连接。', 'error');
    return;
  }
  const settings = state.settings || state.meta.settings;
  $('#setDir').value = settings.dir || '';
  $('#setConcurrent').value = settings['max-concurrent-downloads'] || '5';
  $('#setSeedTime').value = settings['seed-time'] || '0';
  $('#setDownloadLimit').value = settings['max-overall-download-limit'] || '0';
  $('#setUploadLimit').value = settings['max-overall-upload-limit'] || '0';
  $('#setSplit').value = settings.split || '8';
  $('#setMaxConn').value = settings['max-connection-per-server'] || '8';
  $('#setNotifications').checked = state.notifications;
  $('#setLight').checked = state.theme === 'light';
  $('#engineVersion').textContent = `aria2 ${state.meta.aria2.version}`;
  updateMetaUI();
  openLayer('settingsModal');
  setTimeout(() => $('#setDir')?.focus(), 90);
}

async function submitSettings(event) {
  event.preventDefault();
  const button = $('#saveSettings');
  button.disabled = true;
  try {
    const payload = {
      dir: $('#setDir').value.trim(),
      'max-concurrent-downloads': $('#setConcurrent').value,
      'seed-time': $('#setSeedTime').value,
      'max-overall-download-limit': $('#setDownloadLimit').value.trim() || '0',
      'max-overall-upload-limit': $('#setUploadLimit').value.trim() || '0',
      split: $('#setSplit').value,
      'max-connection-per-server': $('#setMaxConn').value,
    };
    const result = await api('/api/settings', { method: 'POST', body: payload });
    state.settings = result.settings;
    if (state.meta) state.meta.settings = result.settings;
    if (result.disk) state.disk = result.disk;
    closeLayer('settingsModal');
    toast('设置已保存', '新的设置已应用到 aria2。', 'success');
    await refresh();
  } catch (error) {
    toast('保存失败', error.message, 'error');
  } finally {
    button.disabled = false;
  }
}

/* ------------------------------------------------------------------ */
/* layers, confirm, toasts                                             */
/* ------------------------------------------------------------------ */

function openLayer(id) {
  const layer = document.getElementById(id);
  if (!layer) return;
  state.lastFocused = document.activeElement;
  layer.hidden = false;
  document.body.classList.add('modal-open');
}

function closeLayer(id) {
  const layer = document.getElementById(id);
  if (!layer || layer.hidden) return;
  layer.hidden = true;
  if (id === 'confirmModal' && state.confirmResolver) {
    const resolve = state.confirmResolver;
    state.confirmResolver = null;
    resolve(false);
  }
  if (id === 'detailDrawer') {
    state.detailGid = null;
    document.body.classList.remove('drawer-open');
  }
  const openLayers = document.querySelectorAll('.modal-layer:not([hidden]), .drawer-layer:not([hidden])');
  if (!openLayers.length) {
    document.body.classList.remove('modal-open');
  }
  if (state.lastFocused && typeof state.lastFocused.focus === 'function') {
    setTimeout(() => state.lastFocused?.focus?.(), 0);
  }
}

function askConfirm({ title, text, okLabel = '确认' }) {
  return new Promise((resolve) => {
    state.confirmResolver = resolve;
    $('#confirmTitle').textContent = title;
    $('#confirmText').textContent = text;
    $('#confirmOk').textContent = okLabel;
    openLayer('confirmModal');
    setTimeout(() => $('#confirmCancel')?.focus(), 60);
  });
}

function toast(title, message = '', type = 'success') {
  const stack = $('#toastStack');
  const icons = { success: '#i-check', error: '#i-alert', info: '#i-link' };
  const element = document.createElement('div');
  element.className = `toast is-${type}`;
  element.innerHTML = `
    <span class="toast-icon"><svg><use href="${icons[type] || icons.info}"></use></svg></span>
    <div class="toast-copy"><strong>${esc(title)}</strong>${message ? `<span>${esc(message)}</span>` : ''}</div>
  `;
  stack.append(element);
  while (stack.children.length > 4) stack.firstElementChild.remove();
  const remove = () => {
    if (!element.isConnected) return;
    element.classList.add('is-leaving');
    setTimeout(() => element.remove(), 230);
  };
  const timer = setTimeout(remove, type === 'error' ? 6500 : 4200);
  element.addEventListener('click', () => {
    clearTimeout(timer);
    remove();
  });
}

async function copyText(value) {
  const text = String(value || '');
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制', '内容已写入剪贴板。', 'info');
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    try {
      document.execCommand('copy');
      toast('已复制', '内容已写入剪贴板。', 'info');
    } catch {
      toast('复制失败', '请手动选择文本复制。', 'error');
    } finally {
      area.remove();
    }
  }
}

/* ------------------------------------------------------------------ */
/* event wiring                                                        */
/* ------------------------------------------------------------------ */

function setupEvents() {
  $$('[data-filter]').forEach((button) => {
    button.addEventListener('click', () => {
      state.filter = button.dataset.filter;
      render();
      closeSidebar();
      $('.content')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  });

  $('#addBtn').addEventListener('click', () => openAdd('url'));
  $('#emptyAddBtn').addEventListener('click', () => {
    if (state.detailMode === 'search') {
      state.search = '';
      $('#searchInput').value = '';
      render();
      return;
    }
    if (state.detailMode === 'offline') {
      refresh();
      return;
    }
    openAdd('url');
  });

  $('#searchInput').addEventListener('input', (event) => {
    state.search = event.target.value;
    render();
  });

  $('#pauseAllBtn').addEventListener('click', pauseAll);
  $('#clearDoneBtn').addEventListener('click', clearRecords);
  $('#refreshBtn').addEventListener('click', async () => {
    const button = $('#refreshBtn');
    button.classList.add('is-spinning');
    await refresh();
    setTimeout(() => button.classList.remove('is-spinning'), 500);
  });

  $('#settingsBtn').addEventListener('click', openSettings);
  $('#themeBtn').addEventListener('click', toggleTheme);

  $('#taskList').addEventListener('click', (event) => {
    const button = event.target.closest('.task-action');
    if (!button) return;
    event.stopPropagation();
    doTaskAction(button.dataset.gid, button.dataset.action, button);
  });

  $$('[data-close]').forEach((node) => {
    node.addEventListener('click', () => closeLayer(node.dataset.close));
  });

  $('#confirmCancel').addEventListener('click', () => closeLayer('confirmModal'));
  $('#confirmOk').addEventListener('click', () => {
    const resolve = state.confirmResolver;
    state.confirmResolver = null;
    closeLayer('confirmModal');
    resolve?.(true);
  });

  $$('[data-add-tab]').forEach((button) => {
    button.addEventListener('click', () => setAddTab(button.dataset.addTab));
  });

  $('#addForm').addEventListener('submit', submitAdd);
  for (const id of ['#urlInput', '#magnetInput']) {
    $(id).addEventListener('input', () => {
      if (state.addTab !== 'torrent') {
        $('#filenameField').hidden = !(state.addTab === 'url' && parseInputUrls().length === 1);
        updateSubmitHint();
      }
    });
  }
  $('#dirInput').addEventListener('input', updateSubmitHint);

  const dropZone = $('#dropZone');
  const fileInput = $('#torrentInput');
  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    if (file) setTorrentFile(file);
  });
  ['dragenter', 'dragover'].forEach((name) => {
    dropZone.addEventListener(name, (event) => {
      event.preventDefault();
      dropZone.classList.add('is-dragging');
    });
  });
  ['dragleave', 'drop'].forEach((name) => {
    dropZone.addEventListener(name, (event) => {
      event.preventDefault();
      dropZone.classList.remove('is-dragging');
    });
  });
  dropZone.addEventListener('drop', (event) => {
    const file = event.dataTransfer?.files?.[0];
    if (!file) return;
    setTorrentFile(file);
    try {
      const transfer = new DataTransfer();
      transfer.items.add(file);
      fileInput.files = transfer.files;
    } catch {
      // The file is stored in state; the input mirror is only cosmetic.
    }
    if (state.addTab !== 'torrent') setAddTab('torrent', { focus: false });
  });

  $('#settingsForm').addEventListener('submit', submitSettings);
  $('#setLight').addEventListener('change', (event) => {
    setTheme(event.target.checked ? 'light' : 'dark');
  });
  $('#setNotifications').addEventListener('change', async (event) => {
    const enabled = await setNotifications(event.target.checked);
    event.target.checked = enabled && event.target.checked;
  });

  $('#detailContent').addEventListener('click', async (event) => {
    const copy = event.target.closest('[data-copy]');
    if (copy) {
      event.stopPropagation();
      copyText(copy.dataset.copy);
      return;
    }
    const button = event.target.closest('[data-detail-action]');
    if (!button) return;
    const gid = button.dataset.gid;
    const action = button.dataset.detailAction;
    const ok = await doTaskAction(gid, action, button);
    if (!ok) return;
    if (action === 'remove' || action === 'forget') {
      closeLayer('detailDrawer');
    } else if (state.detailGid === gid) {
      setTimeout(() => openDetail(gid, { silent: true }), 250);
    }
  });

  $('#urlList').addEventListener('click', (event) => {
    const button = event.target.closest('[data-copy]');
    if (button) copyText(button.dataset.copy);
  });

  $('#menuBtn').addEventListener('click', () => document.body.classList.toggle('nav-open'));
  $('#sidebarScrim').addEventListener('click', closeSidebar);

  document.addEventListener('click', (event) => {
    const node = event.target.closest('[data-copy]');
    if (!node) return;
    if (node.closest('#detailContent') || node.closest('#urlList')) return;
    copyText(node.dataset.copy);
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      for (const id of ['confirmModal', 'addModal', 'settingsModal', 'detailDrawer']) {
        const layer = document.getElementById(id);
        if (layer && !layer.hidden) {
          closeLayer(id);
          return;
        }
      }
      if (document.body.classList.contains('nav-open')) closeSidebar();
      return;
    }
    if (isEditableTarget(event.target) || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key.toLowerCase() === 'n') {
      if (!document.querySelector('.modal-layer:not([hidden]), .drawer-layer:not([hidden])')) {
        event.preventDefault();
        openAdd('url');
      }
    }
    if (event.key === '/') {
      event.preventDefault();
      $('#searchInput').focus();
      $('#searchInput').select();
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      refresh();
    } else {
      clearTimeout(state.pollTimer);
    }
    schedulePoll();
  });

  window.addEventListener('online', () => refresh());
  window.addEventListener('resize', () => {
    if (window.innerWidth > 960) closeSidebar();
  });
}

function closeSidebar() {
  document.body.classList.remove('nav-open');
}

/* ------------------------------------------------------------------ */
/* boot                                                                */
/* ------------------------------------------------------------------ */

async function boot() {
  loadNotificationPreference();
  setTheme(state.theme, { persist: false });
  setupEvents();
  await refresh();
  schedulePoll(1200);
}

boot();
