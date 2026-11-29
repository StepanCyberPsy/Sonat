const { app, BrowserWindow, ipcMain, dialog, session, shell, safeStorage, clipboard, globalShortcut, Menu, Tray, nativeImage, protocol, net } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');
const { pathToFileURL } = require('node:url');
const { Recording, pending, nextPart, savePart, sessionDir, nameRecording, cleanTitle, saveJSON } = require('./recordings.cjs');

const { transcribe, checkConnection } = require('./transcription.cjs');

const { setupCallPrompts } = require('./call-prompts.cjs');
const { createUpdateMenu } = require('./update-menu.cjs');
const { Updater } = require('./updates.cjs');
const { RecordShortcut, createMacModifierRegistry, modifierMask } = require('./shortcuts.cjs');

app.setName('Sonat');
protocol.registerSchemesAsPrivileged([{ scheme: 'sonat', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }]);
const page = 'sonat://studio/index.html';
let win, settingsFile, active, operation = '', writeError;
let settings = {};
let callPrompts;
let quitting = false;
let tray;
function showMainWindow() {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}
let writeQueue = Promise.resolve();

function trusted(event) {
  return win && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame && event.senderFrame.url === page;
}
function handle(name, fn) {
  ipcMain.handle(name, (event, ...args) => {
    if (!trusted(event)) throw new Error('Неизвестное окно.');
    return fn(...args);
  });
}
function idle() {
  if (active || operation) throw new Error('Сначала завершите текущую операцию.');
}
async function exclusive(name, fn) {
  idle();
  operation = name;
  try { return await fn(); } finally { operation = ''; }
}
async function configure(values) {
  const next = { ...settings, ...values };
  await saveJSON(settingsFile, next);
  settings = next;
}
async function finish() {
  if (!active) return;
  const current = active;
  operation = 'finish';
  const suggestedTitle = callPrompts.end();
  try {
    await writeQueue;
    await current.finish();
    if (writeError) throw writeError;
    return { title: cleanTitle(suggestedTitle) };
  } finally {
    active = null;
    operation = '';
  }
}

async function setup() {
  const userData = app.getPath('userData');
  await fs.mkdir(userData, { recursive: true, mode: 0o700 });
  settingsFile = path.join(userData, 'settings.json');
  try { settings = JSON.parse(await fs.readFile(settingsFile, 'utf8')); }
  catch (e) { if (e.code !== 'ENOENT') throw e; }

  let capturingShortcut = false;
  function setCapture(active) {
    capturingShortcut = active;
    win.webContents.setIgnoreMenuShortcuts(active);
  }
  handle('shortcut-capture', active => setCapture(active === true && win.isFocused()));
  let lastShortcutAt = 0;
  function toggleFromKeyboard() {
    const now = Date.now();
    const previous = lastShortcutAt;
    lastShortcutAt = now;
    if (capturingShortcut || now - previous < 800 || operation || !win || win.isDestroyed()) return;
    const contents = win.webContents;
    if (contents.getURL() !== page || contents.isLoadingMainFrame()) return;
    // Display capture needs a focused document and a real initiating user action.
    // An OS-registered keypress is the gesture for this fixed local button.
    function press() {
      if (win.isDestroyed() || contents.getURL() !== page) return;
      contents.executeJavaScript("if (!document.querySelector('dialog[open]')) document.getElementById('record').click()", true)
        .catch(() => {});
    }
    if (active || win.isFocused()) { press(); return; }
    const onFocus = () => {
      clearTimeout(expiry);
      contents.focus();
      press();
    };
    const expiry = setTimeout(() => win.removeListener('focus', onFocus), 750);
    win.once('focus', onFocus);
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
  const modifierRegistry = createMacModifierRegistry({
    onError(error) {
      if (win && !win.isDestroyed()) win.webContents.send('shortcut-error', error.message);
    }
  });
  const shortcut = new RecordShortcut(globalShortcut, toggleFromKeyboard, { modifierRegistry });
  const updater = new Updater({ app });
  const updates = createUpdateMenu({
    updater, redraw: renderMenus,
    install: async version => {
      win.webContents.send('update-progress', 'Загружаем Sonat ' + version + '. Приложение перезапустится после проверки.');
      await updater.install();
    },
    report: message => { if (!quitting) dialog.showMessageBox({ type: 'info', title: 'Sonat', message }); }
  });
  const startUpdate = () => exclusive('update', updates.update);
  handle('update-app', startUpdate);
  handle('set-shortcut', value => exclusive('shortcut', () => shortcut.change(value,
    key => configure({ shortcut: key }))));
  handle('info', async () => ({
    ...callPrompts.info(), version: app.getVersion(),
    shortcut: modifierMask(shortcut.active) && !modifierRegistry.isRegistered(shortcut.active) ? '' : shortcut.active,
    shortcutWanted: shortcut.requested,
    folder: settings.folder || '', automatic: Boolean(settings.apiKey), apiCheck: settings.apiCheck || null,
    pending: settings.folder ? await pending(settings.folder) : []
  }));
  handle('folder', () => exclusive('folder', async () => {
    const result = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], title: 'Папка для расшифровок' });
    if (!result.canceled) await configure({ folder: result.filePaths[0] });
  }));
  handle('show-folder', async () => {
    if (settings.folder) {
      const error = await shell.openPath(settings.folder);
      if (error) throw new Error(error);
    }
  });
  handle('start', (mode, offerId) => exclusive('start', async () => {
    if (!settings.folder) throw new Error('Выберите папку для расшифровок.');
    if (!['call', 'mic'].includes(mode)) throw new Error('Выберите режим записи.');
    active = await Recording.create(settings.folder, mode);
    callPrompts.begin(active.id, mode, offerId);
    writeError = null;
    writeQueue = Promise.resolve();
    return active.id;
  }));
  handle('name-recording', (id, title) => exclusive('name', () => nameRecording(settings.folder, id, title)));
  handle('samples', (id, samples) => {
    if (active?.id !== id || operation || !(samples instanceof Uint8Array) || samples.length > 65536)
      throw new Error('Некорректный блок записи.');
    const recording = active;
    const next = writeQueue.then(() => {
      if (writeError) throw writeError;
      return recording.append(Buffer.from(samples));
    });
    writeQueue = next.catch(e => { writeError = e; });
    return next;
  });
  handle('stop', id => {
    if (active?.id !== id || operation) throw new Error('Запись уже остановлена.');
    return finish();
  });
  async function savedKey() {
    if (!settings.apiKey) throw new Error('Добавьте ключ API.');
    const { result } = await safeStorage.decryptStringAsync(Buffer.from(settings.apiKey, 'base64'));
    return result;
  }
  handle('api-key', value => exclusive('settings', async () => {
    if (value === null) return configure({ apiKey: null, apiCheck: null });
    if (typeof value !== 'string') throw new Error('Введите ключ проекта OpenAI.');
    const candidate = value.trim();
    if (!candidate && !settings.apiKey) throw new Error('Введите ключ проекта OpenAI.');
    if (!candidate) {
      try { await checkConnection(await savedKey()); }
      catch (e) {
        await configure({ apiCheck: { ok: false, message: e.message, time: Date.now() } });
        throw e;
      }
      return configure({ apiCheck: { ok: true, time: Date.now() } });
    }
    if (!await safeStorage.isAsyncEncryptionAvailable()) throw new Error('Системное шифрование ключа недоступно.');
    await checkConnection(candidate);
    const encrypted = await safeStorage.encryptStringAsync(candidate);
    await configure({ apiKey: encrypted.toString('base64'), apiCheck: { ok: true, time: Date.now() } });
  }));
  handle('transcribe', id => exclusive('transcribe', async () => {
    const key = await savedKey();
    return transcribe(settings.folder, id, key, (i, n) => {
      if (!win.isDestroyed()) win.webContents.send('progress', i, n);
    });
  }));
  handle('next-part', id => exclusive('prepare', () => nextPart(settings.folder, id)));
  handle('save-part', (id, name, text) => exclusive('save', () => savePart(settings.folder, id, name, text)));
  handle('reveal-part', id => exclusive('reveal', async () => {
    const part = await nextPart(settings.folder, id);
    if (part.name) shell.showItemInFolder(path.join(sessionDir(settings.folder, id), part.name));
  }));
  handle('open-chat', () => shell.openExternal('https://chatgpt.com/'));
  handle('copy-prompt', () => clipboard.writeText('Расшифруй прикреплённую аудиозапись дословно на языке разговора. Разделяй реплики абзацами. Неразборчивые места отмечай [неразборчиво]. Верни только расшифровку.'));

  const assets = new Set(['/index.html', '/style.css', '/renderer.js', '/worklet.js', '/sonat.png', '/call-popup.html', '/call-popup.js', '/call-popup.css']);
  protocol.handle('sonat', request => {
    const url = new URL(request.url);
    if (url.hostname !== 'studio' || !assets.has(url.pathname)) return new Response(null, { status: 404 });
    return net.fetch(pathToFileURL(path.join(__dirname, url.pathname.slice(1))).href);
  });
  win = new BrowserWindow({
    width: 720, height: 800, minWidth: 500, minHeight: 560, title: 'Sonat',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false }
  });
  callPrompts = setupCallPrompts({ win, page, handle, isBusy: () => Boolean(active || operation),
    isRecording: () => Boolean(active), enabled: () => settings.callDetection !== false,
    saveEnabled: value => exclusive('settings', () => configure({ callDetection: value }))
  });
  await shortcut.restore(settings.shortcut);
  function renderMenus() {
    if (!tray || tray.isDestroyed() || quitting) return;
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Открыть Sonat', click: showMainWindow },
      updates.item(startUpdate),
      { type: 'separator' },
      { label: 'Завершить Sonat', click: () => app.quit() }
    ]));
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { label: 'Sonat', submenu: [{ role: 'about', label: 'О Sonat' }, { type: 'separator' }, { label: 'Настройки…', accelerator: 'Command+,', click: () => { showMainWindow(); win.webContents.send('settings'); } }, updates.item(startUpdate), { type: 'separator' }, { role: 'hide', label: 'Скрыть Sonat' }, { role: 'quit', label: 'Завершить Sonat' }] },
      { label: 'Правка', submenu: [{ role: 'cut', label: 'Вырезать' }, { role: 'copy', label: 'Скопировать' }, { role: 'paste', label: 'Вставить' }, { role: 'selectAll', label: 'Выделить всё' }] },
      { label: 'Окно', submenu: [{ role: 'minimize', label: 'Свернуть' }, { role: 'zoom', label: 'Увеличить' }] }
    ]));
  }
  const icon = nativeImage.createFromPath(path.join(__dirname, 'SonatTemplate.png'));
  if (icon.isEmpty()) throw new Error('Не удалось загрузить значок строки меню.');
  icon.setTemplateImage(true);
  tray = new Tray(icon);
  tray.setToolTip('Sonat');
  renderMenus();
  const refreshTimer = setInterval(updates.refresh, 4 * 60 * 60 * 1000);
  app.on('will-quit', () => {
    clearInterval(refreshTimer);
    tray.destroy();
    callPrompts.destroy();
    shortcut.destroy();
    globalShortcut.unregisterAll();
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', e => e.preventDefault());
  session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
    const frame = request.frame;
    if (!frame || win.isDestroyed() || frame !== win.webContents.mainFrame || frame.url !== page) {
      callback({});
      return;
    }
    // Chromium requires a video source for getDisplayMedia. Use Sonat's own
    // frame so system audio does not depend on enumerating the user's displays.
    const streams = { video: frame };
    if (request.audioRequested) streams.audio = 'loopback';
    callback(streams);
  });
  win.on('blur', () => setCapture(false));
  win.on('close', event => {
    if (active || (operation && updater.status().state !== 'restarting')) {
      event.preventDefault();
      quitting = false;
      dialog.showMessageBoxSync(win, { message: active ? 'Сначала остановите запись.' : 'Дождитесь завершения операции.' });
    } else if (!quitting) {
      event.preventDefault();
      win.hide();
    }
  });
  win.webContents.on('render-process-gone', async () => {
    setCapture(false);
    if (active && operation !== 'finish') await finish().catch(() => {});
    if (!win.isDestroyed()) win.reload();
  });
  await win.loadURL(page);
  updates.refresh();
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', showMainWindow);
  app.on('before-quit', () => { quitting = true; });
  app.on('activate', showMainWindow);
  app.on('window-all-closed', () => app.quit());
  app.whenReady().then(setup).catch(e => { dialog.showErrorBox('Sonat', e.message); app.quit(); });
}
