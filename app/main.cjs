const { app, BrowserWindow, ipcMain, dialog, session, shell, safeStorage, clipboard, globalShortcut, Menu, Tray, nativeImage, protocol, net } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');
const { pathToFileURL } = require('node:url');
const { removePending, recordingPeople, Recording, pendingRecordings, nextPart, savePart, sessionDir, nameRecording, cleanTitle, saveJSON } = require('./recordings.cjs');

const speakers = require('./speakers.cjs');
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
  handle('open-releases', () => shell.openExternal('https://github.com/StepanCyberPsy/Sonat/releases/latest'));
  handle('set-shortcut', value => exclusive('shortcut', () => shortcut.change(value,
    key => configure({ shortcut: key }))));
  handle('info', async () => ({
    ...callPrompts.info(), version: app.getVersion(),
    shortcut: modifierMask(shortcut.active) && !modifierRegistry.isRegistered(shortcut.active) ? '' : shortcut.active,
    shortcutWanted: shortcut.requested,
    folder: settings.folder || '', automatic: Boolean(settings.apiKey), apiCheck: settings.apiCheck || null,
    speakers: speakers.preferences(settings.speakers),
    pending: await pendingRecordings(settings.folder, settings.pendingLocations)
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
    active = await Recording.create(settings.folder, mode, mode === 'call' ? 2 : 1);
    callPrompts.begin(active.id, mode, offerId);
    writeError = null;
    writeQueue = Promise.resolve();
    return active.id;
  }));
  const locations = () => settings.pendingLocations || [];
  const matches = (item, id, folder) => item.id === id && item.folder === folder;
  function checkLocation(id, folder) {
    if (!folder || (folder !== settings.folder && !locations().some(item => matches(item, id, folder))))
      throw Error('Папка этой записи недоступна.');
    sessionDir(folder, id);
  }
  async function forgetLocation(id, folder) {
    const remaining = locations().filter(item => !matches(item, id, folder));
    if (remaining.length !== locations().length) await configure({ pendingLocations: remaining });
  }
  handle('remove-pending', (id, folder) => exclusive('remove-pending', async () => {
    checkLocation(id, folder);
    const action = await removePending(folder, id, async dir => {
      const { response } = await dialog.showMessageBox(win, {
        message: 'Убрать запись из очереди?',
        detail: dir + '\n\nМожно оставить аудио и сохранённые части расшифровки на Mac или переместить всю папку этой записи в Корзину.',
        buttons: ['Убрать из очереди', 'Переместить в Корзину', 'Отмена'],
        defaultId: 2, cancelId: 2
      });
      return ['dismiss', 'trash'][response];
    }, dir => shell.trashItem(dir).catch(() => {
      throw Error('Не удалось переместить папку в Корзину. Проверьте доступ к папке в Finder.');
    }));
    if (action) {
      if (selection?.id === id && selection.folder === folder) selection = null;
      await forgetLocation(id, folder).catch(() => {});
    }
    return action;
  }));
  let selection;
  handle('recording-folder', (id, folder) => exclusive('choose-destination', async () => {
    checkLocation(id, folder);
    const previous = selection?.id === id && selection.folder === folder ? selection.target : folder;
    const result = await dialog.showOpenDialog(win, { title: 'Куда сохранить запись?', defaultPath: previous,
      properties: ['openDirectory', 'createDirectory'], buttonLabel: 'Выбрать папку' });
    if (result.canceled || !result.filePaths.length) return null;
    const picked = result.filePaths[0];
    const target = await fs.realpath(picked) === await fs.realpath(folder) ? folder : picked;
    selection = { id, folder, target };
    return selection.target;
  }));
  handle('name-recording', (id, title, folder, target, people) => exclusive('name', async () => {
    checkLocation(id, folder);
    if (target !== folder && !(selection?.id === id && selection.folder === folder && selection.target === target))
      throw Error('Выберите папку в Finder.');
    let added;
    let named;
    try {
      if (people !== undefined) await recordingPeople(folder, id, people);
      named = await nameRecording(folder, id, title, target, async next => {
        if (target === settings.folder || locations().some(item => matches(item, next, target))) return;
        await configure({ pendingLocations: [...locations(), { id: next, folder: target }] });
        added = next;
      });
    } catch (error) {
      if (added) await forgetLocation(added, target).catch(() => {});
      throw error;
    }
    selection = null;
    if (id !== named || folder !== target) await forgetLocation(id, folder).catch(() => {});
    return named;
  }));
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
  async function withRecording(id, folder, action) {
    checkLocation(id, folder);
    const result = await action();
    if (result.file) await forgetLocation(id, folder).catch(() => {});
    return result;
  }
  handle('speaker-options', options => exclusive('settings', () =>
    configure({ speakers: speakers.preferences(options) })));
  let lastTranscript;
  let answerCount;
  handle('answer-count', value => answerCount?.(value));
  function askCount(found) {
    showMainWindow();
    return new Promise(resolve => {
      const contents = win.webContents;
      const cancel = () => answerCount?.(null);
      answerCount = value => {
        contents.removeListener('did-start-loading', cancel);
        contents.removeListener('render-process-gone', cancel);
        answerCount = undefined;
        resolve(value);
      };
      contents.once('did-start-loading', cancel);
      contents.once('render-process-gone', cancel);
      contents.send('ask-count', found);
    });
  }
  async function automatic(id, folder, separate, people) {
    if (separate) people ??= (await recordingPeople(folder, id)) ?? settings.speakers?.people;
    const key = await savedKey();
    const options = speakers.preferences({ ...settings.speakers, people });
    function progress(i, n) {
      if (!win.isDestroyed()) win.webContents.send('progress', i, n);
    }
    if (!separate) return transcribe(folder, id, key, progress);
    progress(0, 0);
    async function analyze(parts, count) {
      const segments = await speakers.detect(parts, count);
      const found = speakers.participantCount(segments);
      if (count || found <= 4) return segments;
      const choice = await askCount(found);
      if (choice === null) throw Error('Расшифровка отложена. Аудио сохранено.');
      if (!Number.isInteger(choice) || choice < 2 || choice > 12) throw Error('Выберите от 2 до 12 участников.');
      options.people = await recordingPeople(folder, id, choice);
      if (choice === found) return segments;
      progress(0, 0);
      return speakers.detect(parts, choice);
    }
    const result = await speakers.recognize(folder, id, options, key, progress, analyze);
    lastTranscript = { id, folder };
    return result;
  }
  handle('transcribe', (id, folder, people) => exclusive('transcribe', () =>
    withRecording(id, folder, () => automatic(id, folder, speakers.preferences(settings.speakers).enabled, people))));
  handle('speaker-archive', edit => exclusive('archive', async () => {
    const chosen = await dialog.showOpenDialog(win, {
      title: 'Выберите папку одной записи внутри «Аудио Sonat»',
      defaultPath: settings.folder && path.join(settings.folder, 'Аудио Sonat'),
      properties: ['openDirectory']
    });
    if (chosen.canceled) return null;
    const dir = chosen.filePaths[0], folder = path.dirname(path.dirname(dir)), id = path.basename(dir);
    if (sessionDir(folder, id) !== dir) throw Error('Выберите папку одной записи внутри «Аудио Sonat».');
    if (edit === 'pair') {
      win.webContents.send('progress', 0, 0);
      const result = await speakers.repairDialogue(folder, id);
      lastTranscript = { id, folder };
      return { ...result, folder };
    }
    if (edit) {
      const { names, turns, file } = JSON.parse(await fs.readFile(path.join(dir, 'speakers.json'), 'utf8')
        .catch(() => { throw Error('Сначала расшифруйте эту запись по говорящим.'); }));
      lastTranscript = { id, folder };
      return { names, file, folder, examples: names.map((_, i) => speakers.example(turns, i)) };
    }
    const answer = await dialog.showMessageBox(win, {
      message: 'Расшифровать запись по говорящим?', detail: id + '\nSonat отправит реплики из всей записи в OpenAI. Расходуются кредиты API.',
      buttons: ['Указать число участников', 'По настройкам', 'Отмена'], cancelId: 2, defaultId: 2
    });
    if (answer.response === 2) return null;
    const count = answer.response === 0 ? await askCount(0) : settings.speakers?.people ?? 0;
    if (count === null) return null;
    if (answer.response === 0) await recordingPeople(folder, id, count);
    const result = await automatic(id, folder, true, count);
    await forgetLocation(id, folder).catch(() => {});
    return { ...result, folder };
  }));
  handle('rename-speakers', names => exclusive('rename-speakers', async () => {
    if (!lastTranscript || !Array.isArray(names)) throw Error('Выберите запись.');
    const { folder, id } = lastTranscript;
    return { ...await speakers.renameSpeakers(folder, id, names), folder };
  }));
  handle('next-part', (id, folder) => exclusive('prepare', () => withRecording(id, folder, () => nextPart(folder, id))));
  handle('save-part', (id, name, text, folder) => exclusive('save', () => withRecording(id, folder, () => savePart(folder, id, name, text))));
  handle('reveal-part', (id, folder) => exclusive('reveal', async () => {
    const part = await withRecording(id, folder, () => nextPart(folder, id));
    if (part.name) shell.showItemInFolder(path.join(sessionDir(folder, id), part.name));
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
