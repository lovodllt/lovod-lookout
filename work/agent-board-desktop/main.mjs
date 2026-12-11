import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, Notification, session, shell, Tray, utilityProcess } from 'electron';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDesktopBoard, requestDeadline } from './desktopBoard.mjs';
import { desktopDictation } from './dictation.mjs';
import { failureAcknowledgements } from './failureAcknowledgements.mjs';
import { sessionDrafts } from './sessionDrafts.mjs';
import { desktopNotices } from './desktopNotices.mjs';

const resources = fileURLToPath(new URL('.', import.meta.url));
const runtime = join(resources, 'work', 'agent-board-preview');
const frontend = join(resources, 'work', 'agent-board-web', 'dist');
const icon = join(resources, 'board-192.png');
const settingsPage = new URL('./sync.html', import.meta.url);
const existingHub = 'http://127.0.0.1:4781';
const services = new Set();
let mainWindow;
let settingsWindow;
let tray;
let quitting = false;
let stateDirectory;
let localOrigin;
let collectorOrigin;
let agent;
let remoteOrigin;
let pairedDevice;
let desktopBoard;
let dictation;
let notices;
const activeNotifications = new Set();
const unseenNotices = new Set();
const badgeImages = new Map();

function noticeInForeground() {
  return [mainWindow, settingsWindow].some(window => window && !window.isDestroyed() && window.isFocused());
}

function refreshNoticeIcon() {
  const tone = Number(unseenNotices.has('question')) + 2 * Number(unseenNotices.has('completed'));
  if (!badgeImages.has(tone)) {
    const size = 64;
    const source = nativeImage.createFromPath(icon).resize({ width: size, height: size });
    const canvas = Buffer.from(source.toBitmap());
    const tones = [[2, 64, 83, 239], [1, 74, 184, 245]].filter(([mask]) => tone & mask);
    for (const [index, [, blue, green, red]] of tones.entries()) {
      const radius = tones.length === 2 ? 8 : 10;
      const right = size - radius - 1 - index * (2 * radius + 2);
      const top = radius + 1;
      for (let dy = -radius; dy <= radius; dy++) for (let dx = -radius; dx <= radius; dx++) {
        const distance = dx * dx + dy * dy;
        if (distance > radius * radius) continue;
        const offset = ((top + dy) * size + right + dx) * 4;
        const inside = distance <= (radius - 2) ** 2;
        canvas.set(inside ? [blue, green, red, 255] : [28, 22, 19, 255], offset);
      }
    }
    badgeImages.set(tone, tone ? nativeImage.createFromBitmap(canvas, { width: size, height: size }) : source);
  }
  const image = badgeImages.get(tone);
  tray?.setImage(image.resize({ width: 22, height: 22 }));
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setIcon(image);
}

function clearNotices() {
  unseenNotices.clear();
  refreshNoticeIcon();
  for (const notification of activeNotifications) notification.close();
}

function configureWindowsNotices() {
  if (process.platform !== 'win32') return;
  const id = 'io.github.lovodllt.lookout';
  app.setAppUserModelId(id);
  const shortcut = join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'lovod-lookout.lnk');
  try { shell.writeShortcutLink(shortcut, 'update', { appUserModelId: id }); }
  catch { /* Portable builds may not have a Start menu shortcut. */ }
}

function showNotice(event) {
  if (noticeInForeground()) return;
  if (!unseenNotices.has(event.kind)) {
    unseenNotices.add(event.kind);
    refreshNoticeIcon();
  }
  if (!Notification.isSupported()) return;
  const notification = new Notification({
    title: event.kind === 'question' ? '会话等你回答' : '会话本轮已完成',
    body: String(event.title || 'lovod-lookout').replace(/[\r\n]+/g, ' ').slice(0, 140),
    icon,
  });
  activeNotifications.add(notification);
  const release = () => activeNotifications.delete(notification);
  notification.once('close', release);
  notification.once('failed', release);
  notification.once('click', () => {
    release();
    showMain();
    const contents = mainWindow?.webContents;
    const open = () => { if (contents && !contents.isDestroyed()) contents.send('lookout:notice-open', event.taskId); };
    if (contents?.isLoadingMainFrame()) contents.once('did-finish-load', open);
    else open();
  });
  notification.show();
}

function safeHttps(value) {
  if (typeof value !== 'string' || value.length > 512) return;
  try {
    const url = new URL(value.trim());
    if (url.protocol === 'https:' && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash) return url.origin;
  } catch {}
}

function writeLog(chunk) {
  void appendFile(join(stateDirectory, 'desktop.log'), chunk, { mode: 0o600 }).catch(() => {});
}

function launch(entry, options, args = []) {
  const child = utilityProcess.fork(join(runtime, entry + '.js'), args, {
    cwd: stateDirectory, env: { ...process.env, ...options }, stdio: 'pipe', serviceName: 'lovod-lookout ' + entry,
  });
  services.add(child);
  child.once('exit', () => services.delete(child));
  child.stdout?.on('data', writeLog);
  child.stderr?.on('data', writeLog);
  return child;
}

function waitForOutput(child, expression, timeout) {
  return new Promise((resolve, reject) => {
    let output = '';
    const done = (error, result) => {
      clearTimeout(timer);
      child.stdout?.off('data', read);
      child.off('exit', exited);
      if (error) reject(error); else resolve(result);
    };
    const read = chunk => {
      output = (output + chunk.toString()).slice(-4096);
      const match = output.match(expression);
      if (match) done(undefined, match[1] ?? match[0]);
    };
    const exited = () => done(new Error('后台进程已退出。'));
    const timer = setTimeout(() => done(new Error('后台进程响应超时。')), timeout);
    child.stdout?.on('data', read);
    child.once('exit', exited);
  });
}

async function probe(origin, path) {
  const deadline = requestDeadline(1800);
  try {
    const response = await fetch(origin + path, { redirect: 'error', signal: deadline.signal });
    if (!response.ok) throw new Error('看板暂时不可用。');
    return await response.json();
  } finally {
    deadline.clear();
  }
}

function windowOptions(extra = {}) {
  return { show: false, icon, backgroundColor: '#12151b', ...extra, webPreferences: {
    sandbox: true, contextIsolation: true, nodeIntegration: false, ...extra.webPreferences,
  } };
}

function boardWindow(origin) {
  const window = new BrowserWindow(windowOptions({
    width: 1180, height: 820, minWidth: 355, minHeight: 520, title: 'lovod-lookout',
    webPreferences: { preload: join(resources, 'dictation-preload.cjs') },
  }));
  window.setMenuBarVisibility(false);
  window.webContents.on('will-navigate', (event, target) => {
    if (new URL(target).origin !== origin) event.preventDefault();
  });
  window.webContents.on('will-redirect', (event, target) => {
    if (new URL(target).origin !== origin) event.preventDefault();
  });
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });
  window.once('ready-to-show', () => window.show());
  void window.loadURL(origin).catch(() => {
    if (!window.isDestroyed()) { window.close(); dialog.showErrorBox('lovod-lookout', '看板暂时不可用。请检查同步主机和 Tailscale。'); }
  });
  return window;
}

function showMain() {
  if (!localOrigin) return;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.show();
    mainWindow.focus();
    return;
  }
  mainWindow = boardWindow(localOrigin);
  mainWindow.on('focus', clearNotices);
  mainWindow.on('close', event => {
    dictation?.cancel();
    if (!quitting && tray) { event.preventDefault(); mainWindow.hide(); }
  });
}

function showSyncSetup() {
  if (!collectorOrigin) return;
  if (settingsWindow && !settingsWindow.isDestroyed()) { settingsWindow.focus(); return; }
  settingsWindow = new BrowserWindow(windowOptions({
    width: 495, height: 372, resizable: false, title: '设备同步', parent: mainWindow,
    webPreferences: { preload: join(resources, 'sync-preload.cjs') },
  }));
  settingsWindow.setMenu(null);
  settingsWindow.on('focus', clearNotices);
  settingsWindow.webContents.on('will-navigate', event => event.preventDefault());
  settingsWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  settingsWindow.once('ready-to-show', () => settingsWindow.show());
  const url = new URL(settingsPage);
  if (remoteOrigin) url.searchParams.set('origin', remoteOrigin);
  void settingsWindow.loadURL(url.href);
}

function installMenu() {
  const actions = [
    { label: '打开看板', click: showMain },
    { label: '设备同步…', click: showSyncSetup },
    { type: 'separator' },
    { label: '退出 lovod-lookout', click: () => app.quit() },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'lovod-lookout', submenu: actions },
    { label: '编辑', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' },
      { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
    { label: '查看', submenu: [{ role: 'reload' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }] },
  ]));
  try {
    tray = new Tray(nativeImage.createFromPath(icon).resize({ width: 22, height: 22 }));
    tray.setToolTip('lovod-lookout');
    tray.setContextMenu(Menu.buildFromTemplate(actions));
    tray.on('click', showMain);
  } catch {}
}

function connector(args) {
  return launch('syncAgent', {
    BOARD_SYNC_BOARD: collectorOrigin,
    BOARD_SYNC_AGENT_STATE: join(stateDirectory, 'sync-agent.json'),
  }, args);
}

async function readPairing() {
  const saved = JSON.parse(await readFile(join(stateDirectory, 'sync-agent.json'), 'utf8'));
  const origin = safeHttps(saved.url);
  if (!origin || typeof saved.id !== 'string' || !/^[\da-f-]{36}$/.test(saved.id)) {
    throw new Error('本机配对记录无效。');
  }
  remoteOrigin = origin;
  pairedDevice = { origin, id: saved.id };
}

async function start() {
  stateDirectory = app.getPath('userData');
  await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
  configureWindowsNotices();
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  let localHub;
  try {
    if (!process.argv.includes('--local-only')) {
      const meta = await probe(existingHub, '/api/sync/devices');
      if (Array.isArray(meta.devices) && meta.devices.some(device => device.local)) {
        localHub = existingHub;
        remoteOrigin = safeHttps(meta.url);
        const local = 'http://127.0.0.1:4780';
        const snapshot = await probe(local, '/api/v2/snapshot').catch(() => undefined);
        if (Array.isArray(snapshot?.tasks)) collectorOrigin = local;
      }
    }
  } catch {}
  if (!collectorOrigin) {
    const collector = launch('server', {
      BOARD_PORT: '0',
      BOARD_CONFIG_PATH: join(stateDirectory, 'summarizer.json'),
      BOARD_INTERVENTION_DB: join(stateDirectory, 'session-messages.sqlite'),
    });
    collectorOrigin = await waitForOutput(collector, /(http:\/\/127\.0\.0\.1:\d+)/, 10_000);
  }
  try {
    await readPairing();
    agent = connector([]);
  } catch {}
  desktopBoard = await openDesktopBoard(collectorOrigin, () => pairedDevice, fetch, { hub: localHub, frontend, stateDirectory });
  localOrigin = desktopBoard.origin;
  writeLog('桌面看板 ' + localOrigin + '\n');

  dictation = desktopDictation(stateDirectory);
  const failures = failureAcknowledgements(stateDirectory);
  const drafts = sessionDrafts(stateDirectory);
  function validateBoardWindow(event) {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents
      || event.senderFrame !== event.sender.mainFrame || new URL(event.senderFrame.url).origin !== localOrigin) {
      throw new Error('请在本机桌面看板内操作。');
    }
  }
  notices = await desktopNotices(stateDirectory, async () => {
    const snapshot = await probe(localOrigin, '/api/v2/snapshot');
    return snapshot.tasks;
  }, showNotice, noticeInForeground);
  ipcMain.handle('lookout:notices-read', event => {
    validateBoardWindow(event);
    return { available: true, preferences: notices.read() };
  });
  ipcMain.handle('lookout:notices-save', async (event, value) => {
    validateBoardWindow(event);
    if (!value || ['enabled', 'question', 'completed'].some(key => typeof value[key] !== 'boolean')) {
      throw new Error('无效的提醒设置。');
    }
    const preferences = await notices.save(value);
    if (!preferences.enabled) clearNotices();
    return { available: true, preferences };
  });
  ipcMain.handle('lookout:failures-read', event => {
    validateBoardWindow(event);
    return failures.read();
  });
  ipcMain.handle('lookout:failures-mark', (event, id, at) => {
    validateBoardWindow(event);
    return failures.mark(id, at);
  });
  ipcMain.handle('lookout:draft-read', (event, id) => {
    validateBoardWindow(event);
    return drafts.read(id);
  });
  ipcMain.handle('lookout:draft-save', (event, id, value) => {
    validateBoardWindow(event);
    return drafts.save(id, value);
  });
  ipcMain.handle('lookout:dictation-status', event => {
    validateBoardWindow(event);
    return dictation.status();
  });
  ipcMain.handle('lookout:dictation-enabled', (event, enabled) => {
    validateBoardWindow(event);
    if (typeof enabled !== 'boolean') throw new Error('无效的听写设置。');
    return dictation.setEnabled(enabled);
  });
  ipcMain.handle('lookout:dictation-start', (event, provider) => {
    validateBoardWindow(event);
    if (!mainWindow.isFocused()) throw new Error('请先聚焦会话输入框。');
    return dictation.start(mainWindow.getNativeWindowHandle(), provider);
  });
  ipcMain.handle('lookout:dictation-cancel', event => {
    validateBoardWindow(event);
    dictation.cancel();
  });

  ipcMain.handle('lookout:pair', async (event, address, secret) => {
    if (!settingsWindow || event.sender !== settingsWindow.webContents || event.senderFrame !== event.sender.mainFrame
      || event.senderFrame.url.split('?')[0] !== settingsPage.href) {
      throw new Error('无效的配对窗口。');
    }
    const origin = safeHttps(address);
    if (!origin || typeof secret !== 'string' || !/^[\da-f]{12}$/i.test(secret.trim())) {
      throw new Error('请填写 HTTPS 同步地址和 12 位配对码。');
    }
    const next = connector([origin, secret.trim().toUpperCase()]);
    try {
      await waitForOutput(next, /已连接 lovod-lookout 同步看板/, 14_000);
      await readPairing();
    }
    catch {
      next.kill();
      throw new Error('配对未完成。请检查地址、Tailscale 连接和配对码的有效期。');
    }
    agent?.kill();
    agent = next;
    return true;
  });
  installMenu();
  showMain();
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', showMain);
  app.on('window-all-closed', () => { if (!tray) app.quit(); });
  app.on('before-quit', () => {
    quitting = true;
    dictation?.cancel();
    notices?.close();
    for (const notification of activeNotifications) notification.close();
    tray?.destroy();
    desktopBoard?.close();
    for (const child of services) child.kill();
  });
  app.whenReady().then(start).catch(error => {
    dialog.showErrorBox('lovod-lookout', '启动失败。\n' + error.message);
    app.exit(1);
  });
}
