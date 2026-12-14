const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Recording, nameRecording, nextPart, pending, pendingRecordings, savePart, sessionDir, PART_BYTES, RATE } = require('../app/recordings.cjs');

async function session(t, mode = 'mic') {
  const folder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sonat-test-')));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  return { folder, r: await Recording.create(folder, mode) };
}

test('long call, ordered PCM, bounded WAV parts, resume and UTF-8 publication', async t => {
  const { folder, r } = await session(t, 'call');
  const pcm = Buffer.alloc(PART_BYTES + 3210);
  for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(Math.round(15000*Math.sin(i/24)), i);
  for (let i = 0; i < pcm.length; i += 8192) await r.append(pcm.subarray(i,i+8192));
  await r.finish();
  assert.deepEqual(await pending(folder), [r.id]);
  const verify = (data, offset) => {
    assert.equal(data.toString('ascii',0,4), 'RIFF');
    assert.equal(data.readUInt32LE(24), RATE);
    assert.equal(data.readUInt32LE(40), data.length-44);
    assert.deepEqual(data.subarray(44), pcm.subarray(offset, offset + data.length-44));
  };
  const first = await nextPart(folder, r.id);
  assert.deepEqual(first, { name:'part-000001.wav', index:1, total:2 });
  verify(await fs.readFile(path.join(r.dir, first.name)), 0);
  const second = await savePart(folder, r.id, first.name, 'Слышно меня?');
  assert.deepEqual(await nextPart(folder, r.id), second);
  await assert.rejects(savePart(folder, r.id, first.name, 'Повтор'), /текущую/);
  verify(await fs.readFile(path.join(r.dir, second.name)), PART_BYTES);
  assert.equal((await fs.readdir(folder)).filter(x => x.endsWith('.txt')).length, 0);
  const { file } = await savePart(folder, r.id, second.name, 'Да, слышно.');
  assert.equal(await fs.readFile(path.join(folder,file),'utf8'), 'Слышно меня?\n\nДа, слышно.\n');
  assert.deepEqual(await pending(folder), []);
  assert.deepEqual(await nextPart(folder, r.id), { file });
});

test('interrupted WAV header repaired, previous TXT preserved', async t => {
  const { folder, r } = await session(t);
  await r.append(Buffer.alloc(4800)); await r.file.close(); // simulate abrupt exit
  const collision = path.join(folder,r.id + '.txt');
  await fs.writeFile(collision,'Мои заметки');
  const part = await nextPart(folder, r.id);
  const { file } = await savePart(folder, r.id, part.name, 'Проверка');
  assert.notEqual(file,r.id + '.txt');
  assert.equal(await fs.readFile(collision,'utf8'),'Мои заметки');
  const wav = await fs.readFile(path.join(r.dir,'part-000001.wav'));
  assert.equal(wav.readUInt32LE(40),4800);
});

test('empty, unsafe and malformed sessions', async t => {
  const { folder, r } = await session(t);
  await assert.rejects(r.append(Buffer.alloc(3)),/отсчёт/);
  await r.finish();
  await assert.rejects(nextPart(folder,r.id),/пустая/);
  await assert.rejects(nextPart(folder,'../../'),/Неизвестная/);
  assert.deepEqual(await pending(folder),[]);
});

test('empty pasted text does not complete the part', async t => {
  const { folder, r } = await session(t);
  await r.append(Buffer.alloc(800)); await r.finish();
  const part = await nextPart(folder, r.id);
  await assert.rejects(savePart(folder, r.id, part.name, '   '), /Вставьте/);
  assert.deepEqual(await nextPart(folder, r.id), part);
});

test('named folders survive restart, resume and publish a recognizable transcript', async t => {
  const { nameRecording, cleanTitle } = require('../app/recordings.cjs');
  const { folder, r } = await session(t);
  await r.append(Buffer.alloc(3200)); await r.finish();
  const named = await nameRecording(folder, r.id, 'Обзор / квартала');
  assert.deepEqual(await pending(folder), [named]);
  const changed = await nameRecording(folder, named, 'План команды');
  assert.equal(await cleanTitle('  / :  '), '');
  assert.ok(Buffer.byteLength(cleanTitle('😀'.repeat(200))) <= 144);
  const {name} = await nextPart(folder, changed);
  const {file} = await savePart(folder, changed, name, 'Обсуждение');
  assert.ok(file.startsWith('План команды — '));
  assert.equal(await fs.readFile(path.join(folder,file),'utf8'), 'Обсуждение\n');
});

test('a per-recording folder keeps WAVs, part progress and the final text together after restart', async t => {
  const { folder, r } = await session(t, 'call');
  const target = path.join(folder, 'Проект А');
  await fs.mkdir(target);
  await r.append(Buffer.alloc(PART_BYTES + 32)); await r.finish();
  await savePart(folder, r.id, 'part-000001.wav', 'Начало');
  const savedLocations = [];
  const named = await nameRecording(folder, r.id, 'План встречи', target, async id => {
    savedLocations.push({ id, folder: target });
  });
  const locations = JSON.parse(JSON.stringify(savedLocations));
  assert.deepEqual(await pendingRecordings(folder, locations), [{ id: named, folder: target }]);
  assert.deepEqual(await pending(folder), []);
  assert.equal((await fs.stat(path.join(sessionDir(target, named), 'part-000002.wav'))).size, 76);
  const part = await nextPart(target, named);
  assert.equal(part.index, 2);
  const { file } = await savePart(target, named, part.name, 'Конец');
  assert.equal(await fs.readFile(path.join(target, file), 'utf8'), 'Начало\n\nКонец\n');
  assert.deepEqual(await pendingRecordings(folder, locations), []);
  assert.ok(!(await fs.readdir(folder)).includes(file));
});

test('failed destination, nested folder and collision preserve both the source and existing target', async t => {
  const { folder, r } = await session(t);
  await r.append(Buffer.alloc(32)); await r.finish();
  const target = path.join(folder, 'Встречи');
  await fs.mkdir(target);
  const named = r.id + ' — Совещание';
  const dest = sessionDir(target, named);
  await assert.rejects(nameRecording(folder, r.id, '', r.dir), /за пределами/);
  await assert.rejects(nameRecording(folder, r.id, 'Совещание', target, async () => { throw Error('Диск заполнен'); }), /заполнен/);
  await assert.rejects(fs.stat(dest), { code: 'ENOENT' });
  await fs.mkdir(dest); await fs.writeFile(path.join(dest, 'мои заметки'), 'важно');
  await assert.rejects(nameRecording(folder, r.id, 'Совещание', target), /существует/);
  assert.equal(await fs.readFile(path.join(dest, 'мои заметки'), 'utf8'), 'важно');
  assert.deepEqual(await pending(folder), [r.id]);
});

test('cross-volume move with an empty title stages audio before retiring the source', async t => {
  const { folder, r } = await session(t);
  const target = path.join(folder, 'Другая папка');
  await fs.mkdir(target);
  await r.append(Buffer.alloc(128, 3)); await r.finish();
  const wav = 'part-000001.wav';
  const original = await fs.readFile(path.join(r.dir, wav));
  const dest = sessionDir(target, r.id);
  const rename = fs.rename.bind(fs);
  t.mock.method(fs, 'rename', async (from, to) => {
    if (from === r.dir && to === dest) throw Object.assign(Error('different volumes'), { code: 'EXDEV' });
    return rename(from, to);
  });
  const failure = t.mock.method(fs, 'cp', async () => { throw Object.assign(Error('full'), { code: 'ENOSPC' }); });
  await assert.rejects(nameRecording(folder, r.id, '', target), { code: 'ENOSPC' });
  assert.deepEqual(await fs.readFile(path.join(r.dir, wav)), original);
  assert.deepEqual(await fs.readdir(path.dirname(dest)), []);
  failure.mock.restore();
  assert.equal(await nameRecording(folder, r.id, '', target), r.id);
  assert.deepEqual(await fs.readFile(path.join(dest, wav)), original);
  assert.deepEqual(await fs.readdir(path.dirname(r.dir)), []);
});

test('participant count follows just one recording across rename, move and retry', async t => {
  const { recordingPeople } = require('../app/recordings.cjs');
  const { folder, r } = await session(t);
  await r.append(Buffer.alloc(100));
  await r.finish();
  await recordingPeople(folder, r.id, 3);
  const target = path.join(folder, 'other');
  await fs.mkdir(target);
  const id = await nameRecording(folder, r.id, 'Test', target);
  assert.equal(await recordingPeople(target, id), 3);
  assert.deepEqual(await pendingRecordings(folder, [{folder:target, id}]), [{folder:target,id,people:3}]);
  for (const n of [1, 13, 3.5, '3']) await assert.rejects(recordingPeople(target,id,n));
  await recordingPeople(target, id, 0);
  assert.equal(await recordingPeople(target, id), 0);
});

test('dismissal survives rescanning and switching folders without touching audio or partial text', async t => {
  const { removePending } = require('../app/recordings.cjs');
  const { folder, r } = await session(t);
  await r.append(Buffer.alloc(100));
  await r.finish();
  const other = await Recording.create(folder, 'mic');
  await other.append(Buffer.alloc(20));
  await other.finish();
  const wav = path.join(r.dir, 'part-000001.wav');
  const bytes = await fs.readFile(wav);
  await fs.writeFile(wav + '.json', 'partial');
  const trash = () => assert.fail('unexpected trash');
  assert.equal(await removePending(folder, r.id, () => null, trash), null);
  assert.equal((await pending(folder)).length, 2);
  assert.equal(await removePending(folder, r.id, () => 'dismiss', trash), 'dismiss');
  assert.deepEqual(await pending(folder), [other.id]);
  assert.deepEqual(await pendingRecordings('', [{folder, id:r.id}]), []);
  assert.deepEqual(await fs.readFile(wav), bytes);
  assert.equal(await fs.readFile(wav + '.json','utf8'), 'partial');
  await assert.rejects(removePending(folder, r.id, () => 'trash', trash), /не ожидает/);
});

test('trash targets only the chosen pending folder and never falls back to permanent deletion', async t => {
  const { removePending } = require('../app/recordings.cjs');
  const { folder, r } = await session(t);
  await r.append(Buffer.alloc(100));
  await r.finish();
  const choose = () => 'trash';
  await assert.rejects(removePending(folder, r.id, choose, async () => { throw Error('offline'); }), /offline/);
  assert.deepEqual(await pending(folder), [r.id]);
  const moved = path.join(folder, 'mock-trash');
  const result = await removePending(folder, r.id, choose, async dir => {
    assert.equal(dir, r.dir);
    await fs.rename(dir, moved);
  });
  assert.equal(result, 'trash');
  assert.deepEqual(await pending(folder), []);
  assert.equal((await fs.stat(path.join(moved,'part-000001.wav'))).size, 144);
});

test('rejects extra files, stale confirmation and session links', async t => {
  const { removePending } = require('../app/recordings.cjs');
  const { folder, r } = await session(t);
  await r.append(Buffer.alloc(100));
  await r.finish();
  const trash = () => assert.fail('unexpected trash');
  await fs.writeFile(path.join(r.dir, 'notes.txt'), 'keep');
  await assert.rejects(removePending(folder, r.id, () => 'trash', trash), /дополнительные/);
  await assert.rejects(removePending(folder, r.id, async () => {
    await fs.writeFile(path.join(r.dir,'finished.json'), '{}');
    return 'dismiss';
  }, trash), /не ожидает/);
  const link = r.id + ' — Link';
  await fs.symlink(r.dir, sessionDir(folder,link));
  await assert.rejects(removePending(folder, link, () => 'trash', trash), /ссылок/);
});
