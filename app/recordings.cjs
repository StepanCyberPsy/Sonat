const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const RATE = 16000;
const PART_BYTES = RATE * 2 * 60 * 4;
const archive = 'Аудио Sonat';
const partPattern = /^part-\d{6}\.wav$/;
const basePattern = /^Sonat \d{4}-\d\d-\d\d \d\d-\d\d-\d\d (Звонок|Диктофон) [a-f0-9]{8}$/;

function cleanTitle(value) {
  if (typeof value !== 'string') return '';
  const cleaned = value.normalize('NFC').replace(/[\\/:\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().replace(/^[. ]+|[. ]+$/g, '');
  let result = '';
  for (const ch of cleaned) {
    if (Buffer.byteLength(result + ch) > 144) break;
    result += ch;
  }
  return result.trimEnd().replace(/[. ]+$/, '');
}
function validSession(id) {
  if (typeof id !== 'string') return false;
  const split = id.indexOf(' — ');
  if (split < 0) return basePattern.test(id);
  const title = id.slice(split + 3);
  return basePattern.test(id.slice(0, split)) && !!title && cleanTitle(title) === title.normalize('NFC');
}
async function nameRecording(folder, id, value, targetFolder = folder, remember = async () => {}) {
  const dir = sessionDir(folder, id);
  const title = cleanTitle(value);
  if (value?.trim() && !title) throw Error('Введите название с буквами или цифрами либо оставьте дату.');
  const next = title ? id.split(' — ')[0] + ' — ' + title : id;
  if (targetFolder === folder && next === id) return id;
  if (await exists(path.join(dir, 'finished.json'))) throw Error('Текст этой записи уже сохранён.');
  if (!(await fs.lstat(dir)).isDirectory()) throw Error('Папка записи недоступна.');
  const source = await fs.realpath(dir);
  const targetRoot = await fs.realpath(targetFolder);
  const insideSource = candidate => candidate === source || candidate.startsWith(source + path.sep);
  if (insideSource(targetRoot)) throw Error('Выберите папку за пределами самой записи.');
  const targetArchive = path.join(targetRoot, archive);
  await fs.mkdir(targetArchive, { recursive: true, mode: 0o700 });
  const parent = await fs.realpath(targetArchive);
  if (insideSource(parent)) throw Error('Выберите папку за пределами самой записи.');
  const destination = path.join(parent, next);
  if (source === destination) { await remember(next); return next; }
  // Reserve the name exclusively, including on a case-insensitive Mac volume.
  try { await fs.mkdir(destination, { mode: 0o700 }); }
  catch (e) { if (e.code === 'EEXIST') throw Error('Папка с таким названием уже существует.'); throw e; }
  try {
    await remember(next);
    try { await fs.rename(dir, destination); }
    catch (e) {
      if (e.code !== 'EXDEV') throw e;
      const stage = await fs.mkdtemp(path.join(parent, '.sonat-copy-'));
      const copy = path.join(stage, 'recording');
      try {
        await fs.cp(dir, copy, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true });
        await fs.rename(copy, destination);
      } finally { await fs.rm(stage, { recursive: true, force: true }); }
      // Publish the complete copy before retiring the original.
      const retired = path.join(path.dirname(dir), '.sonat-moved-' + randomUUID());
      try { await fs.rename(dir, retired); }
      catch {
        // The source is still intact (for example a read-only volume).
        // Undo the just-published copy so the user can retry from the original.
        await fs.rm(destination, { recursive: true });
        throw Error('Не удалось перенести исходную запись. Проверьте доступ к её папке.');
      }
      await fs.rm(retired, { recursive: true, force: true }).catch(() => {});
    }
  } catch (e) {
    await fs.rmdir(destination).catch(() => {}); // Only an empty reservation.
    throw e;
  }
  return next;
}

function header(bytes, channels = 1) {
  const h = Buffer.alloc(44);
  h.write('RIFF'); h.writeUInt32LE(bytes + 36, 4); h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(RATE, 24); h.writeUInt32LE(RATE * 2 * channels, 28);
  h.writeUInt16LE(2 * channels, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(bytes, 40);
  return h;
}

async function writeAll(file, buffer, at) {
  let n = 0;
  while (n < buffer.length) {
    const result = await file.write(buffer, n, buffer.length - n, at + n);
    if (!result.bytesWritten) throw new Error('Диск перестал принимать данные.');
    n += result.bytesWritten;
  }
}

function sessionDir(folder, id) {
  if (!validSession(id)) throw new Error('Неизвестная запись.');
  return path.join(folder, archive, id);
}

class Recording {
  static async create(folder, mode, channels = 1) {
    const now = new Date();
    const digits = n => String(n).padStart(2, '0');
    const date = [now.getFullYear(), digits(now.getMonth()+1), digits(now.getDate())].join('-');
    const time = [now.getHours(), now.getMinutes(), now.getSeconds()].map(digits).join('-');
    const id = ['Sonat', date, time, mode === 'call' ? 'Звонок' : 'Диктофон', randomUUID().slice(0,8)].join(' ');
    await fs.mkdir(path.join(folder, archive), { recursive: true, mode: 0o700 });
    const dir = sessionDir(folder, id);
    await fs.mkdir(dir, { mode: 0o700 });
    return Object.assign(new Recording(), { id, dir, channels, index: 0, file: null, size: 0 });
  }

  // The caller serializes writes and finish in capture order.
  async append(buffer) {
    if (buffer.length % (2 * this.channels)) throw new Error('Неполный отсчёт звука.');
    while (buffer.length) {
      if (!this.file) {
        const name = 'part-' + String(++this.index).padStart(6, '0') + '.wav';
        this.file = await fs.open(path.join(this.dir, name), 'wx', 0o600);
        this.size = 0;
        await writeAll(this.file, header(0, this.channels), 0);
      }
      const take = Math.min(PART_BYTES * this.channels - this.size, buffer.length);
      await writeAll(this.file, buffer.subarray(0, take), 44 + this.size);
      this.size += take;
      buffer = buffer.subarray(take);
      if (this.size === PART_BYTES * this.channels) await this.finish();
    }
  }

  async finish() {
    const file = this.file;
    this.file = null;
    if (!file) return;
    try {
      await writeAll(file, header(this.size, this.channels), 0);
      await file.sync();
    } finally {
      await file.close();
    }
  }
}

async function exists(file) {
  try { await fs.access(file); return true; }
  catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}

function isPending(names) {
  return !names.includes('finished.json') && !names.includes('dismissed.json') && names.some(name => partPattern.test(name));
}

async function removePending(folder, id, confirm, trash) {
  const dir = sessionDir(folder, id);
  async function inspect() {
    const stat = await fs.lstat(dir);
    if (!stat.isDirectory() || !(await fs.lstat(path.dirname(dir))).isDirectory())
      throw Error('Выберите папку записи без символических ссылок.');
    const entries = await fs.readdir(dir, { withFileTypes: true });
    if (!isPending(entries.map(entry => entry.name)) ||
        !entries.some(entry => entry.isFile() && partPattern.test(entry.name)))
      throw Error('Запись уже не ожидает расшифровки.');
    return { stat, entries };
  }
  const before = await inspect();
  const action = await confirm(dir);
  if (action !== 'dismiss' && action !== 'trash') return null;
  const { stat, entries } = await inspect();
  if (stat.ino !== before.stat.ino || stat.dev !== before.stat.dev)
    throw Error('Папка записи изменилась. Повторите выбор.');
  if (action === 'dismiss') {
    await saveJSON(path.join(dir, 'dismissed.json'), { dismissed: true });
  } else {
    const known = /^(?:part-\d{6}\.wav(?:\.json)?|participants\.json|speech-[a-f0-9]{64}\.json|\.DS_Store)$/;
    if (entries.some(entry => !entry.isFile() || !known.test(entry.name)))
      throw Error('В папке есть дополнительные файлы. Проверьте их в Finder или уберите запись только из очереди.');
    await trash(dir);
  }
  return action;
}

async function pending(folder) {
  const root = path.join(folder, archive);
  if (!await exists(root)) return [];
  const entries = await fs.readdir(root, { withFileTypes: true });
  const result = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !validSession(entry.name)) continue;
    const dir = sessionDir(folder, entry.name);
    if (isPending(await fs.readdir(dir))) result.push(entry.name);
  }
  return result.sort().reverse();
}

async function recordingPeople(folder, id, value) {
  const file = path.join(sessionDir(folder, id), 'participants.json');
  const valid = n => n === 0 || (Number.isInteger(n) && n >= 2 && n <= 12);
  if (value !== undefined) {
    if (!valid(value)) throw Error('Выберите от 2 до 12 участников.');
    await saveJSON(file, { people: value });
    return value;
  }
  try {
    const { people } = JSON.parse(await fs.readFile(file, 'utf8'));
    if (valid(people)) return people;
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
}

// Additional locations contain only sessions explicitly moved in the save dialog.
async function pendingRecordings(folder, locations = []) {
  const records = folder ? (await pending(folder)).map(id => ({ id, folder })) : [];
  for (const item of locations) {
    if (item.folder === folder) continue;
    const dir = sessionDir(item.folder, item.id);
    try {
      const names = await fs.readdir(dir);
      if (isPending(names)) records.push({ id: item.id, folder: item.folder });
    } catch (e) {
      // A disconnected or unavailable volume must not block other recordings.
      if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EIO', 'ESTALE', 'ENOTCONN'].includes(e.code)) throw e;
    }
  }
  for (const item of records) {
    const people = await recordingPeople(item.folder, item.id).catch(() => undefined);
    if (people !== undefined) item.people = people;
  }
  return records.sort((a, b) => b.id.localeCompare(a.id));
}

async function saveJSON(file, data) {
  const temp = file + '.' + randomUUID() + '.tmp';
  await fs.writeFile(temp, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
  await fs.rename(temp, file);
}

async function wavInfo(file) {
  const input = await fs.open(file, 'r');
  try {
    const h = Buffer.alloc(44);
    await input.read(h, 0, 44, 0);
    const channels = h.readUInt16LE(22);
    const stride = channels * 2;
    const bytes = Math.floor(((await input.stat()).size - 44) / stride) * stride;
    if (![1, 2].includes(channels) || bytes < 0 || bytes > PART_BYTES * channels ||
        !h.subarray(8, 40).equals(header(0, channels).subarray(8, 40)))
      throw Error('Нужен исходный WAV Sonat с частотой 16 кГц.');
    return { bytes, channels };
  } finally { await input.close(); }
}

// Return the next WAV for the user, or publish the TXT once every part is saved.
async function nextPart(folder, id) {
  const dir = sessionDir(folder, id);
  const marker = path.join(dir, 'finished.json');
  if (await exists(marker)) return JSON.parse(await fs.readFile(marker, 'utf8'));
  const files = (await fs.readdir(dir, { withFileTypes: true }))
    .filter(entry => entry.isFile() && partPattern.test(entry.name))
    .map(entry => entry.name).sort();
  const paragraphs = [];
  let hasAudio = false;
  for (const [index, name] of files.entries()) {
    const wav = path.join(dir, name);
    const { bytes, channels } = await wavInfo(wav);
    if (bytes <= 0) continue;

    hasAudio = true;
    const cache = wav + '.json';
    if (await exists(cache)) {
      const { text } = JSON.parse(await fs.readFile(cache, 'utf8'));
      if (text.trim()) paragraphs.push(text.trim());
      continue;
    }
    // Repair the last header if recording was interrupted before finish().
    const f = await fs.open(wav, 'r+');
    try {
      const actual = Buffer.alloc(44);
      await f.read(actual, 0, 44, 0);
      const expected = header(bytes, channels);
      if (!actual.equals(expected)) await writeAll(f, expected, 0);
    } finally { await f.close(); }
    return { name, index: index + 1, total: files.length };
  }
  if (!hasAudio) throw new Error('Запись пустая. Проверьте микрофон и разрешения.');
  const transcript = (paragraphs.join('\n\n') || '[Речь не распознана]') + '\n';
  // A prior run may have published the TXT just before it was interrupted.
  const staged = path.join(dir, 'transcript.tmp');
  await fs.writeFile(staged, transcript, { mode: 0o600 });
  const split = id.indexOf(' — ');
  const filename = split < 0 ? id : id.slice(split + 3) + ' — ' + id.slice(0, split);
  for (let copy = 0; ; copy++) {
    const file = filename + (copy ? ' (' + copy + ')' : '') + '.txt';
    const target = path.join(folder, file);
    try {
      await fs.copyFile(staged, target, fs.constants.COPYFILE_EXCL);
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (await fs.readFile(target, 'utf8') !== transcript) continue;
    }
    await saveJSON(marker, { file });
    await fs.unlink(staged);
    return { file };
  }
}

async function savePart(folder, id, name, text) {
  if (!partPattern.test(name) || typeof text !== 'string' || !text.trim())
    throw new Error('Вставьте текст для выбранной части.');
  const current = await nextPart(folder, id);
  if (current.file) return current;
  if (name !== current.name) throw new Error('Откройте текущую часть записи.');
  const cache = path.join(sessionDir(folder, id), name + '.json');
  await saveJSON(cache, { text: text.trim() });
  return nextPart(folder, id);
}
module.exports = { removePending, recordingPeople, header, wavInfo, Recording, nameRecording, cleanTitle, pending, pendingRecordings, nextPart, savePart, sessionDir, saveJSON, PART_BYTES, RATE };
