const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { Recording, RATE, nextPart, pending, savePart, PART_BYTES } = require('../app/recordings.cjs');
const { preferences, recognize, renameSpeakers, groupTurns, formatTranscript } = require('../app/speakers.cjs');

async function sample(t, channels) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'sonat-speakers-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const recording = await Recording.create(folder, 'call', channels);
  return { folder, recording };
}

test('stereo call retains channels through repair, API retry, ordered export and name edits', async t => {
  const { folder, recording } = await sample(t, 2);
  const pcm = Buffer.alloc(RATE * 8);
  for (let i = 0; i < pcm.length; i += 4) {
    pcm.writeInt16LE(101, i);
    pcm.writeInt16LE(-203, i + 2);
  }
  await recording.append(pcm);
  await recording.file.close();
  const { id, dir } = recording;
  const { name } = await nextPart(folder, id);
  const wav = await fs.readFile(path.join(dir, name));
  assert.equal(wav.readUInt16LE(22), 2);
  assert.equal(wav.readUInt32LE(40), pcm.length);
  const analyze = async (parts, count) => {
    assert.equal(count, 2);
    assert.equal(parts[0].frames, 2 * RATE);
    return [{ start: 0, end: RATE, channel: 0, speaker: 0 },
      { start: RATE, end: RATE * 2, channel: 1, speaker: 1 }];
  };
  const requests = [];
  const request = async (_, options) => {
    const audio = Buffer.from(await options.body.get('file').arrayBuffer());
    assert.equal(audio.readUInt16LE(22), 1);
    requests.push(audio.readInt16LE(44));
    if (requests.length === 2) return new Response(null, { status: 429 });
    return Response.json({ text: requests.length === 1 ? 'Как дела?' : 'Отлично!' });
  };
  const run = () => recognize(folder, id, preferences({ people: 2, name: 'Я', format: 'md' }), 'test', () => {}, analyze, request);
  await assert.rejects(run(), /429/);
  assert.deepEqual(await pending(folder), [id]);
  const result = await run();
  assert.deepEqual(requests, [101, -203, -203]);
  assert.deepEqual(await pending(folder), []);
  assert.ok(result.file.endsWith('.md'));
  const original = await fs.readFile(path.join(folder, result.file), 'utf8');
  assert.match(original, /\[00:00:00\] Я\*\*\n\nКак дела\?/);
  assert.match(original, /\[00:00:01\] Собеседник 1/);
  const changed = await renameSpeakers(folder, id, ['Я', 'Ирина']);
  assert.notEqual(result.file, changed.file);
  assert.equal(await fs.readFile(path.join(folder, changed.file), 'utf8'), original.replace('Собеседник 1', 'Ирина'));
  assert.equal(await fs.readFile(path.join(folder, result.file), 'utf8'), original);
});

test('old mono WAVs can be processed across part boundaries without replacing an existing transcript', async t => {
  const { folder, recording } = await sample(t, 1);
  const { id } = recording;
  await recording.append(Buffer.alloc(PART_BYTES + RATE * 2));
  await recording.finish();
  await savePart(folder, id, 'part-000001.wav', 'Старый');
  const previous = await savePart(folder, id, 'part-000002.wav', 'текст');
  const result = await recognize(folder, id, preferences({ timestamps: false }), 'test', () => {},
    async parts => [{ start: parts[1].offset - RATE, end: parts[1].offset + RATE, channel: 0, speaker: 1 }],
    async (_, options) => {
      assert.equal(options.body.get('file').size, 44 + RATE * 4);
      return Response.json({ text: 'Новый текст' });
    });
  assert.equal(await fs.readFile(path.join(folder, previous.file), 'utf8'), 'Старый\n\nтекст\n');
  assert.equal(await fs.readFile(path.join(folder, result.file), 'utf8'), 'Собеседник 1\nНовый текст\n');
});

test('long speech stays within upload limits and clock spans hours', () => {
  const turns = groupTurns([{ speaker: 1, start: 0, end: 500 * RATE, channel: 0 }]);
  assert.equal(turns.length, 3);
  assert.equal(turns[2].start, 480 * RATE);
  assert.match(formatTranscript([{ start: 3661 * RATE, speaker: 0, text: 'Да' }], ['Я'], preferences()), /01:01:01/);
});

test('local two-person repair keeps every text and timestamp, preserves the original and needs no API', async t => {
  const { repairDialogue } = require('../app/speakers.cjs');
  const { folder, recording } = await sample(t, 1);
  const { id, dir } = recording;
  await recording.append(Buffer.alloc(2 * RATE * 90));
  await recording.finish();
  const turns = Array.from({ length: 80 }, (_, i) => ({ start: i * RATE, speaker: i + 1, text: 'Фраза ' + i }));
  const original = JSON.stringify({ turns, names: [], options: preferences(), file: id + '.txt' });
  await fs.writeFile(path.join(dir, 'speakers.json'), original);
  await fs.writeFile(path.join(folder, id + '.txt'), 'Первая версия');
  const repaired = await repairDialogue(folder, id, async (parts, count) => {
    assert.equal(count, 2);
    return turns.map(({ start }, i) => ({ start, end: start + RATE, speaker: 1 + Math.floor(i / 2) % 2 }));
  });
  assert.deepEqual(repaired.names, [null, 'Голос 1', 'Голос 2']);
  const saved = JSON.parse(await fs.readFile(path.join(dir, 'speakers.json'), 'utf8'));
  assert.deepEqual(saved.turns, turns.map((turn, i) => ({ ...turn, speaker: 1 + Math.floor(i / 2) % 2 })));
  assert.equal(await fs.readFile(path.join(dir, 'speakers-original.json'), 'utf8'), original);
  assert.equal(await fs.readFile(path.join(folder, id + '.txt'), 'utf8'), 'Первая версия');
  await assert.rejects(repairDialogue(folder, id, async () => []), /два голоса/);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, 'speakers.json'), 'utf8')), saved);
});

test('stereo repair always maps the microphone to its own label, with no model or API', async t => {
  const { repairDialogue } = require('../app/speakers.cjs');
  const { folder, recording } = await sample(t, 2);
  await recording.append(Buffer.alloc(4 * RATE * 3));
  await recording.finish();
  const turns = [9, 0, 17].map((speaker, i) => ({ speaker, start: i * RATE, text: 'Реплика ' + i }));
  await fs.writeFile(path.join(recording.dir, 'speakers.json'), JSON.stringify({ turns, names: ['Я'] }));
  const result = await repairDialogue(folder, recording.id, () => assert.fail('unnecessary model run'));
  assert.deepEqual(result.names, ['Я', 'Собеседник']);
  const text = await fs.readFile(path.join(folder, result.file), 'utf8');
  assert.equal(text.match(/Собеседник/g).length, 2);
});

test('excess labels stop before sending any audio', async t => {
  const { folder, recording } = await sample(t, 1);
  await recording.append(Buffer.alloc(6 * RATE)); await recording.finish();
  await assert.rejects(recognize(folder, recording.id, preferences({ people: 2 }), '', () => {},
    async () => [1, 2, 3].map((speaker, i) => ({ speaker, start: i * RATE, end: (i + 1) * RATE })),
    () => assert.fail('unexpected upload')), /Слишком много/);
});
