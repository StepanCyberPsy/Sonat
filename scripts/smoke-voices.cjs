// Exercise the installed Electron runtime, native libraries and packaged models.
const path = require('node:path');
const fs = require('node:fs');
const app = process.argv[2];
const { detect } = require(path.join(app, 'speakers.cjs'));
const file = path.join(app, 'connection-test.wav');
const frames = (fs.statSync(file).size - 44) / 2;
detect([{ file, frames, channels: 1 }], 0).then(turns => {
  if (!turns.some(turn => turn.speaker === 1 && turn.end > turn.start))
    throw Error('Модель не обнаружила тестовую фразу.');
  console.log('Sonat speaker model and child process OK');
}).catch(error => { console.error(error); process.exitCode = 1; });
