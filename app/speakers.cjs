const fs = require('node:fs/promises');
const path = require('node:path');
const { fork } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { header, wavInfo, RATE, sessionDir, saveJSON, cleanTitle } = require('./recordings.cjs');
const { requestTranscript } = require('./transcription.cjs');

function preferences(options = {}) {
  return {
    enabled: options.enabled !== false,
    name: cleanTitle(options.name) || 'Я',
    people: Number.isInteger(options.people) && options.people >= 2 && options.people <= 12 ? options.people : 0,
    timestamps: options.timestamps !== false,
    format: options.format === 'md' ? 'md' : 'txt'
  };
}

function detect(parts, people) {
  return new Promise((resolve, reject) => {
    const child = fork(path.join(__dirname, 'voice-worker.cjs'), [], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc']
    });
    child.once('error', reject);
    child.once('message', resolve);
    child.once('exit', () => reject(Error('Не удалось разделить голоса. Аудио сохранено. Можно отключить разделение в настройках и повторить.')));
    child.send({ parts, people });
  });
}

async function audioParts(dir) {
  const files = (await fs.readdir(dir, { withFileTypes: true }))
    .filter(entry => entry.isFile() && /^part-\d{6}\.wav$/.test(entry.name))
    .map(entry => entry.name).sort();
  const parts = [];
  let offset = 0;
  for (const name of files) {
    const file = path.join(dir, name);
    const { channels, bytes } = await wavInfo(file);
    if (!bytes) continue;
    if (parts.length && channels !== parts[0].channels) throw Error('В папке смешаны разные форматы записей.');
    const frames = bytes / (2 * channels);
    parts.push({ file, channels, frames, offset });
    offset += frames;
  }
  if (!parts.length) throw Error('В папке нет звука. Выберите папку одной записи Sonat с файлами part-000001.wav.');
  return parts;
}

async function clip(parts, turn) {
  const length = turn.end - turn.start;
  // Keep very short acknowledgments long enough for the transcription endpoint.
  const wav = Buffer.alloc(44 + Math.max(length, RATE) * 2);
  header(wav.length - 44).copy(wav);
  for (const { file, channels, frames, offset } of parts) {
    const start = Math.max(offset, turn.start);
    const end = Math.min(offset + frames, turn.end);
    if (start >= end) continue;
    const stride = 2 * channels;
    const data = Buffer.alloc((end - start) * stride);
    const input = await fs.open(file, 'r');
    try {
      const { bytesRead } = await input.read(data, 0, data.length, 44 + (start - offset) * stride);
      if (bytesRead !== data.length) throw Error('Аудиофайл изменился во время обработки.');
    } finally { await input.close(); }
    for (let i = start; i < end; i++)
      wav.writeInt16LE(data.readInt16LE((i - start) * stride + 2 * turn.channel), 44 + (i - turn.start) * 2);
  }
  return wav;
}

function groupTurns(segments) {
  const turns = [];
  for (const segment of segments) {
    const last = turns.at(-1);
    if (last && last.speaker === segment.speaker && segment.start - last.end < RATE * 0.85 &&
        segment.end - last.start <= RATE * 240) {
      last.end = Math.max(last.end, segment.end);
      continue;
    }
    for (let start = segment.start; start < segment.end; start += RATE * 240)
      turns.push({ ...segment, start, end: Math.min(segment.end, start + RATE * 240) });
  }
  return turns;
}

function formatTranscript(turns, names, options) {
  return turns.map(({ start, speaker, text }) => {
    const seconds = Math.floor(start / RATE);
    const clock = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
      .map(n => String(n).padStart(2, '0')).join(':');
    const label = (options.timestamps ? '[' + clock + '] ' : '') + names[speaker];
    return options.format === 'md' ? '**' + label + '**\n\n' + text : label + '\n' + text;
  }).join('\n\n') + '\n';
}

function example(turns, speaker) {
  const candidates = turns.filter(turn => turn.speaker === speaker);
  return (candidates.find(turn => turn.text.length >= 45) || candidates[0])?.text.slice(0, 140);
}

async function publish(folder, id, data, names, options) {
  const dir = sessionDir(folder, id);
  const transcript = formatTranscript(data.turns, names, options);
  const split = id.indexOf(' — ');
  const base = split < 0 ? id : id.slice(split + 3) + ' — ' + id.slice(0, split);
  for (let i = 0; ; i++) {
    const file = base + (i ? ' (' + i + ')' : '') + '.' + options.format;
    const target = path.join(folder, file);
    const temp = path.join(dir, randomUUID() + '.tmp');
    await fs.writeFile(temp, transcript, { mode: 0o600, flag: 'wx' });
    try {
      await fs.copyFile(temp, target, fs.constants.COPYFILE_EXCL);
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (await fs.readFile(target, 'utf8') !== transcript) continue;
    } finally { await fs.unlink(temp); }
    await saveJSON(path.join(dir, 'speakers.json'), { ...data, names, options, file });
    await saveJSON(path.join(dir, 'finished.json'), { file });
    return { file, names, examples: names.map((_, i) => example(data.turns, i)) };
  }
}

function participantCount(segments) {
  return new Set(segments.map(segment => segment.speaker)).size;
}

function validateCount(segments, people) {
  if (participantCount(segments) > (people || 12))
    throw Error('Слишком много голосов. Укажите число участников в настройках и повторите расшифровку.');
}

// Old mono recordings have no source channel. Match existing utterances to the
// new voice intervals using sample positions, even across WAV boundaries.
function matchDialogue(turns, segments, channels) {
  if (participantCount(segments) !== 2)
    throw Error('Не удалось уверенно разделить два голоса. Исходная расшифровка сохранена.');
  const corrected = turns.map((turn, index) => {
    if (channels === 2) return { ...turn, speaker: turn.speaker === 0 ? 0 : 1 };
    const next = turns[index + 1]?.start;
    const end = next > turn.start ? Math.min(next, turn.start + RATE) : turn.start + 1;
    let score = -Infinity, speaker;
    for (const segment of segments) {
      const overlap = Math.min(end, segment.end) - Math.max(turn.start, segment.start);
      const distance = Math.abs(segment.start - turn.start);
      const weight = overlap - Math.min(distance, RATE) * 0.1;
      if (weight > score) { score = weight; speaker = segment.speaker; }
    }
    if (score < -RATE * 2) throw Error('Метки времени не совпадают со звуком. Проверьте папку встречи.');
    return { ...turn, speaker };
  });
  if (participantCount(corrected) !== 2) throw Error('В готовых репликах не удалось найти оба голоса.');
  return corrected;
}

async function repairDialogue(folder, id, analyze = detect) {
  const dir = sessionDir(folder, id);
  const meta = path.join(dir, 'speakers.json');
  const data = JSON.parse(await fs.readFile(meta, 'utf8').catch(() => {
    throw Error('Нужна папка с исходными WAV и speakers.json от расшифровки по говорящим.');
  }));
  const parts = await audioParts(dir);
  const channels = parts[0].channels;
  const segments = channels === 2 ? [{ speaker: 0 }, { speaker: 1 }] : await analyze(parts, 2);
  const turns = matchDialogue(data.turns, segments, channels);
  const options = preferences({ ...data.options, people: 2 });
  const names = channels === 2 ? [data.names[0] || options.name, 'Собеседник'] : [null, 'Голос 1', 'Голос 2'];
  await fs.copyFile(meta, path.join(dir, 'speakers-original.json'), fs.constants.COPYFILE_EXCL)
    .catch(error => { if (error.code !== 'EEXIST') throw error; });
  return publish(folder, id, { turns }, names, options);
}

async function recognize(folder, id, options, key, progress, analyze = detect, request = fetch) {
  const dir = sessionDir(folder, id);
  const parts = await audioParts(dir);
  const segments = await analyze(parts, options.people);
  validateCount(segments, options.people);
  const turns = groupTurns(segments);
  if (!turns.length) throw Error('Модель не нашла речь. Проверьте WAV или отключите разделение по говорящим.');
  const names = [];
  const result = [];
  for (const [index, turn] of turns.entries()) {
    progress(index + 1, turns.length);
    const wav = await clip(parts, turn);
    const digest = createHash('sha256').update(wav).digest('hex');
    const cache = path.join(dir, 'speech-' + digest + '.json');
    let text;
    try { ({ text } = JSON.parse(await fs.readFile(cache, 'utf8'))); }
    catch (e) {
      if (e.code !== 'ENOENT') throw e;
      text = await requestTranscript(wav, 'speech.wav', key, request, 180000);
      await saveJSON(cache, { text });
    }
    if (!text.trim()) continue;
    names[turn.speaker] = turn.speaker === 0 ? options.name : 'Собеседник ' + turn.speaker;
    result.push({ start: turn.start, end: turn.end, speaker: turn.speaker, text: text.trim() });
  }
  if (!result.length) throw Error('Речь не распознана. Проверьте звук записи.');
  return publish(folder, id, { turns: result }, names, options);
}

async function renameSpeakers(folder, id, values) {
  const dir = sessionDir(folder, id);
  const data = JSON.parse(await fs.readFile(path.join(dir, 'speakers.json'), 'utf8'));
  const names = data.names.map((name, i) => name && (cleanTitle(values[i]) || name));
  return publish(folder, id, data, names, preferences(data.options));
}

module.exports = { example, repairDialogue, participantCount, preferences, detect, recognize, renameSpeakers, audioParts, clip, groupTurns, formatTranscript };
