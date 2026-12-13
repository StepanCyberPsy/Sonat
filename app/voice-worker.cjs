// A separate process keeps native inference and its memory off the UI thread.
const fs = require('node:fs');
const path = require('node:path');
const { RATE } = require('./recordings.cjs');
const runtime = path.join(__dirname, '..', 'voices');
const addon = require(path.join(runtime, 'sherpa-onnx.node'));

function detect(samples, count) {
  const model = addon.createOfflineSpeakerDiarization({
    segmentation: { pyannote: { model: path.join(runtime, 'model.onnx') }, numThreads: 2 },
    embedding: { model: path.join(runtime, 'voice.onnx'), numThreads: 2 },
    clustering: { numClusters: count || -1, threshold: 0.5 },
    minDurationOn: 0.12, minDurationOff: 0.28
  });
  if (!model) throw Error('Не удалось загрузить модель голосов.');
  return addon.offlineSpeakerDiarizationProcess(model, samples);
}

function analyze(parts, people) {
  const channels = parts[0].channels;
  const frames = parts.reduce((sum, part) => sum + part.frames, 0);
  const samples = new Float32Array(frames);
  const turns = [];
  const labels = new Map();
  for (let channel = 0; channel < channels; channel++) {
    let index = 0;
    for (const part of parts) {
      const data = fs.readFileSync(part.file);
      for (let i = 0; i < part.frames; i++)
        samples[index++] = data.readInt16LE(44 + (i * channels + channel) * 2) / 32768;
    }
    const mine = channels === 2 && channel === 0;
    const count = mine ? 1 : Math.max(0, people - (channels - 1));
    for (const segment of detect(samples, count)) {
      const key = count === 1 ? 0 : segment.speaker;
      if (!mine && !labels.has(key)) labels.set(key, labels.size + 1);
      const speaker = mine ? 0 : labels.get(key);
      const start = Math.max(0, Math.floor(segment.start * RATE));
      const end = Math.min(frames, Math.ceil(segment.end * RATE));
      if (end > start) turns.push({ speaker, channel, start, end });
    }
  }
  return turns.sort((a, b) => a.start - b.start);
}

process.once('message', ({ parts, people }) => {
  process.send(analyze(parts, people), () => process.disconnect());
});
