const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const renderer = fs.readFileSync(path.join(__dirname,'../app/renderer.js'),'utf8');

async function studio(mode, { systemAllowed = true, micError, missingLoopback = false, automatic = false, start = true, overrides = {}, timers = { setTimeout, clearTimeout } } = {}) {
  const elements = new Map();
  const calls = [];
  const streams = [];
  function element(id) {
    if (!elements.has(id)) elements.set(id, { value: '', dataset: {}, focus() {}, select() {}, getContext: () => ({clearRect(){},fillRect(){}}), showModal(){this.open=true;}, close(){this.open=false;this.onclose?.();}, classList: { toggle() {} }, children: [], replaceChildren() { this.children = []; }, append(...items) { this.children.push(...items); }, setAttribute(k,v) { this[k] = v; }, querySelectorAll: () => [] });
    return elements.get(id);
  }
  function source(kind) {
    const track = { kind, readyState:'live', stop() { this.readyState = 'ended'; }, addEventListener() {} };
    const tracks = [track];
    if (kind === 'desktop') tracks.push({ stop() { this.ended = true; } });
    const s = { getAudioTracks: () => [track], getVideoTracks: () => tracks.slice(1), getTracks: () => tracks };
    streams.push(s);
    return s;
  }
  const node = () => ({ connect(next) { return next; } });
  class Context {
    audioWorklet = { addModule: async file => assert.equal(file,'worklet.js') };
    currentTime = 1;
    destination = node();
    createGain() { return { ...node(), gain: {value:0} }; }
    createMediaStreamSource(s) { calls.push(s.tracks[0].kind); return node(); }
    createAnalyser() { return { getFloatTimeDomainData() {} }; }
    async resume() {}
    async close() {}
  }
  // The worklet itself and PCM persistence are exercised separately with real buffers.
  class Worklet {
    connect() {}
    port = { postMessage: msg => {
      assert.equal(msg, 'stop');
      this.port.onmessage({data:new Uint8Array([1,0,2,0]).buffer});
      this.port.onmessage({data:'stopped'});
    } };
  }
  const listeners = {};
  const api = {
    onAskCount: fn => { listeners.count = fn; },
    info: async () => ({ folder:'/test', pending:[], automatic, callDetection: true, callOffer: null, shortcut: 'Control+Alt+R', shortcutWanted: 'Control+Alt+R' }), onProgress() {}, onSettings() {}, onUpdate() {}, onShortcutError(){}, shortcutCapture: async () => {},
    nameRecording: async (id, title) => id + ' — ' + title,
    onCallEnded: fn => { listeners.ended = fn; },
    onCallOffer: fn => { listeners.offer = fn; }, onCallDetectionError: fn => { listeners.error = fn; },
    acceptCall: async id => { calls.push('accept-' + id); return true; },
    dismissCall: async id => { calls.push('dismiss-' + id); }, setCallDetection: async () => {},
    start: async value => { calls.push('start-' + value); return 'id'; },
    samples: async (_,bytes) => { assert.equal(bytes.byteLength,4); calls.push('write'); },
    stop: async () => calls.push('stop'), nextPart: async () => { calls.push('prepare'); return { name:'part-000001.wav', index:1, total:1 }; },
    transcribe: async () => { calls.push('transcribe'); return { file:'auto.txt' }; },
    savePart: async (_id, _name, value) => { assert.equal(value, 'Мой текст'); calls.push('save'); return { file:'file.txt' }; }
  };
  Object.assign(api, overrides);
  const devices = {
    async getDisplayMedia(options) {
      assert.equal(options.video, true);
      assert.equal(options.audio, true);
      assert.equal(options.systemAudio, 'include');
      calls.push('display');
      if (!systemAllowed) throw Object.assign(new Error(), {name:'NotAllowedError'});
      const stream = source('desktop');
      if (missingLoopback) stream.getAudioTracks = () => [];
      return stream;
    },
    async getUserMedia() { calls.push('input'); if (micError) throw micError; return source('microphone'); }
  };
  const callRadio = { set checked(value) { if (value) mode = 'call'; } };
  const document = { getElementById: element, querySelector: selector => selector.includes('value=call') ? callRadio : ({value:mode}), createElement: () => element(Symbol()) };
  vm.runInNewContext(renderer,{ document, window:{sonat:api}, navigator:{mediaDevices:devices}, AudioContext:Context,
    MediaStream:class { constructor(tracks) { this.tracks = tracks; } }, AudioWorkletNode:Worklet,
    ...timers, setInterval, clearInterval, Uint8Array });
  await new Promise(resolve => setImmediate(resolve));
  if (start) await element('record').onclick();
  async function stopAndKeepName() {
    const stopping = element('record').onclick();
    await new Promise(resolve => setImmediate(resolve));
    if (element('namePanel').open) await element('keepName').onclick();
    await stopping;
  }
  return { calls, streams, element, listeners, stopAndKeepName };
}

test('call button requests two inputs and saves tail before preparing a private ChatGPT handoff', async () => {
  const s = await studio('call');
  assert.equal(s.element('record').textContent,'Остановить запись');
  assert.equal(s.streams[0].getVideoTracks()[0].ended,true);
  await s.stopAndKeepName();
  assert.deepEqual(s.calls,['display','input','desktop','microphone','start-call','write','stop','prepare']);
  assert.ok(s.streams.every(stream => stream.getAudioTracks()[0].readyState === 'ended'));
  s.element('answer').value = 'Мой текст';
  await s.element('accept').onclick();
  assert.deepEqual(s.calls.slice(-1),['save']);
  assert.match(s.element('status').textContent,/file.txt/);
});

test('dictaphone works without API credits or desktop permission', async () => {
  const s = await studio('mic',{systemAllowed:false});
  await s.stopAndKeepName();
  assert.deepEqual(s.calls,['input','microphone','start-mic','write','stop','prepare']);
  assert.match(s.element('status').textContent,/Аудио сохранено/);
});

test('denied system capture leaves the call stopped and explains permission', async () => {
  const s = await studio('call',{systemAllowed:false});
  assert.deepEqual(s.calls,['display']);
  assert.equal(s.element('record').textContent,'Начать запись');
  assert.match(s.element('status').textContent,/Доступ отклонён/);
});

test('opted-in dictaphone submits only after stop and shows finished TXT', async () => {
  const s = await studio('mic', {automatic:true});
  await s.stopAndKeepName();
  assert.deepEqual(s.calls, ['input','microphone','start-mic','write','stop','transcribe']);
  assert.match(s.element('status').textContent, /auto.txt/);
});

test('saved legacy key, live progress, success and failed replacement are distinguishable', async () => {
  let apiCheck = null, finish;
  const s = await studio('mic', { start: false, overrides: {
    info: async () => ({ automatic: true, pending: [], apiCheck }),
    apiKey: async value => {
      if (value) throw new Error('Проверьте ключ API.');
      await new Promise(resolve => { finish = () => { apiCheck = {ok:true, time:Date.now()}; resolve(); }; });
    }
  }});
  const el = s.element;
  assert.match(el('apiState').textContent, /ещё не проверено/);
  const pending = el('enableApi').onclick();
  assert.match(el('apiState').textContent, /Проверяем/);
  assert.ok(el('enableApi').disabled);
  finish();
  await pending;
  assert.match(el('apiState').textContent, /✓ API подключён/);
  el('apiKey').value = 'invalid';
  await el('enableApi').onclick();
  assert.match(el('apiState').textContent, /Новый ключ не сохранён.*Проверьте ключ/);
});

test('direct capture commits right Option + right Shift once, after release, in either order', async () => {
  const values = [];
  const s = await studio('mic', { start: false, overrides: {
    info: async () => ({ pending: [], shortcut: values.at(-1), shortcutWanted: values.at(-1) }),
    setShortcut: async value => values.push(value)
  }});
  const el = s.element;
  const panel = el('settingsPanel');
  const event = code => ({code, preventDefault(){}});
  for (const pair of [['ShiftRight','AltRight'], ['AltRight','ShiftRight']]) {
    const count = values.length;
    await el('editShortcut').onclick();
    pair.forEach(k => panel.onkeydown(event(k)));
    panel.onkeydown({...event(pair[1]), repeat:true});
    panel.onkeyup(event(pair[0]));
    assert.equal(values.length, count);
    await panel.onkeyup(event(pair[1]));
    assert.equal(values.length, count + 1);
    assert.equal(values.at(-1), 'AltRight+ShiftRight');
  }
  await el('editShortcut').onclick();
  panel.onkeydown(event('ShiftLeft'));
  panel.onkeydown({...event('Escape'),key:'Escape'});
  await panel.onkeyup(event('ShiftLeft'));
  assert.equal(values.length, 2);
  await el('editShortcut').onclick();
  panel.onkeydown(event('AltLeft'));
  panel.onkeydown({...event('KeyK'), key:'л', altKey:true});
  panel.onkeyup(event('KeyK'));
  await panel.onkeyup(event('AltLeft'));
  assert.equal(values.at(-1), 'Alt+K');
});


test('call offers stay manual, skip once, then start call even when dictaphone was selected', async () => {
  const s = await studio('mic', { start:false });
  s.listeners.offer({id:'first', label:'Google Meet'});
  assert.equal(s.element('callOffer').hidden, false);
  assert.equal(s.element('callOfferLabel').textContent, 'Google Meet');
  assert.equal(s.element('callRecord').dataset.offerId, 'first');
  assert.deepEqual(s.calls, []);
  await s.element('callSkip').onclick();
  assert.equal(s.element('callOffer').hidden, true);
  await s.element('callSkip').onclick();
  assert.deepEqual(s.calls, ['dismiss-first']);
  s.listeners.offer({id:'second', label:'Zoom'});
  const pending = s.element('callRecord').onclick();
  // No IPC await may separate the real click from getDisplayMedia.
  assert.deepEqual(s.calls, ['dismiss-first', 'accept-second', 'display']);
  await pending;
  assert.ok(s.calls.includes('start-call'));
  assert.equal(s.calls.includes('start-mic'), false);
  assert.equal(s.element('sourceHint').textContent, 'Микрофон + компьютер');
  await s.stopAndKeepName();
});

test('stale acknowledgement releases capture without starting or stopping any recording', async () => {
  const s = await studio('mic', { start:false, overrides: { acceptCall: async () => false } });
  s.listeners.offer({id:'old', label:'Zoom'});
  await s.element('callRecord').onclick();
  assert.deepEqual(s.calls, ['display']);
  assert.ok(s.streams.every(stream => stream.getAudioTracks()[0].readyState === 'ended'));
  assert.match(s.element('status').textContent, /неактуально/);
});

test('offer clicks while starting or recording never toggle recording off', async () => {
  let accept;
  const s = await studio('mic', { start:false, overrides: { acceptCall: () => new Promise(resolve => { accept = resolve; }) } });
  s.listeners.offer({id:'one', label:'Zoom'});
  const pending = s.element('callRecord').onclick();
  await s.element('callRecord').onclick();
  await s.element('record').onclick();
  assert.deepEqual(s.calls, ['display']);
  accept(true);
  await pending;
  s.listeners.offer({id:'two', label:'Meet'});
  await s.element('callRecord').onclick();
  assert.equal(s.calls.includes('stop'), false);
  assert.equal(s.calls.filter(c => c === 'start-call').length, 1);
  await s.stopAndKeepName();
});

test('settings and unfinished review preserve work when an offer is clicked', async () => {
  const s = await studio('mic', {start:false});
  s.listeners.offer({id:'one', label:'Zoom'});
  s.element('settingsButton').onclick();
  await s.element('callRecord').onclick();
  assert.deepEqual(s.calls, []);
  s.element('closeSettings').onclick();
  await s.element('record').onclick();
  await s.stopAndKeepName();
  s.element('answer').value = 'Черновик';
  await s.element('callRecord').onclick();
  assert.equal(s.element('answer').value, 'Черновик');
  assert.equal(s.element('review').hidden, false);
  assert.equal(s.calls.includes('start-call'), false);
  assert.match(s.element('callOfferHint').textContent, /Сначала сохраните/);
});

test('call offer preference is on by default, saved explicitly, and reports detection errors', async () => {
  let enabled = true;
  const s = await studio('mic', {start:false, overrides: {
    info: async () => ({ folder:'/test', pending:[], callDetection:enabled, callOffer:{id:'one',label:'Zoom'} }),
    setCallDetection: async value => { enabled = value; }
  }});
  assert.equal(s.element('callDetection').checked, true);
  s.listeners.error('Не удалось проверить звонок.');
  assert.equal(s.element('callDetectionStatus').textContent, 'Не удалось проверить звонок.');
  s.element('callDetection').checked = false;
  await s.element('callDetection').onchange();
  assert.equal(enabled, false);
  assert.equal(s.element('callOffer').hidden, true);
  await s.element('callRecord').onclick();
  assert.deepEqual(s.calls, []);
});


test('choosing the first folder keeps the offer and requires a second real click for capture', async () => {
  let folder = '';
  const s = await studio('mic', {start:false, overrides: {
    info: async () => ({ folder, pending:[], callDetection:true, callOffer:{id:'one',label:'Zoom'} }),
    folder: async () => { folder = '/test'; }
  }});
  await s.element('callRecord').onclick();
  assert.deepEqual(s.calls, []);
  assert.equal(s.element('callOffer').hidden, false);
  await s.element('callRecord').onclick();
  assert.ok(s.calls.includes('start-call'));
  await s.stopAndKeepName();
});

test('failed offer acknowledgement cleans up capture; failed preference restores the checkbox', async () => {
  const s = await studio('mic', {start:false, overrides: {
    acceptCall: async () => { throw new Error('Предложение недоступно.'); },
    setCallDetection: async () => { throw new Error('Не удалось сохранить настройку.'); }
  }});
  s.listeners.offer({id:'one',label:'Zoom'});
  await s.element('callRecord').onclick();
  assert.deepEqual(s.calls, ['display']);
  assert.ok(s.streams.every(stream => stream.getAudioTracks()[0].readyState === 'ended'));
  assert.match(s.element('status').textContent, /Предложение недоступно/);
  s.element('callDetection').checked = false;
  await s.element('callDetection').onchange();
  assert.equal(s.element('callDetection').checked, true);
  assert.equal(s.element('callDetection').disabled, false);
  assert.match(s.element('callDetectionStatus').textContent, /Не удалось сохранить/);
});

test('a call-end event flushes once, then allows editing the suggested name before transcription', async () => {
  const s = await studio('call', {automatic:true, overrides:{
    stop:async()=>({title:'Совещание Zoom'}),
    nameRecording:async(id,title)=>{assert.equal(title,'Продуктовый обзор'); return 'named';},
    transcribe:async id=>{assert.equal(id,'named'); return {file:'Результат.txt'};}
  }});
  s.listeners.ended('other');
  assert.equal(s.element('stage').textContent,'Идёт запись');
  s.listeners.ended('id'); s.listeners.ended('id');
  await new Promise(resolve=>setImmediate(resolve));
  assert.ok(s.element('namePanel').open);
  assert.equal(s.element('recordingName').value,'Совещание Zoom');
  assert.equal(s.calls.filter(value=>value==='write').length,1);
  s.element('recordingName').value='Продуктовый обзор';
  s.element('recordingName').oninput();
  s.element('nameForm').onsubmit({preventDefault(){}});
  await new Promise(resolve=>setImmediate(resolve));
  assert.match(s.element('status').textContent,/Результат.txt/);
});


test('a call without system audio stops capture before creating a recording', async () => {
  const s = await studio('call', {missingLoopback:true});
  assert.deepEqual(s.calls,['display']);
  assert.equal(s.streams[0].getVideoTracks()[0].ended,true);
  assert.match(s.element('status').textContent,/системного звука/);
});

test('a microphone constraints failure identifies the input and releases the system stream', async () => {
  const s = await studio('call', {micError:new Error('Invalid capture constraints')});
  assert.deepEqual(s.calls,['display','input']);
  assert.equal(s.streams[0].getAudioTracks()[0].readyState,'ended');
  assert.match(s.element('status').textContent,/подключить микрофон/);
});

test('the post-call picker pauses automatic saving, preserves edits on cancel and uses the selected folder', async () => {
  let autoSave, pick;
  const saved = [];
  const s = await studio('call', { automatic: true, timers: {
    setTimeout(fn, delay) { if (delay === 20000) { autoSave = fn; return fn; } return setTimeout(fn, delay); },
    clearTimeout(timer) { if (timer === autoSave) autoSave = null; else clearTimeout(timer); }
  }, overrides: {
    stop: async () => ({ title: 'Встреча' }),
    recordingFolder: () => new Promise(resolve => { pick = resolve; }),
    nameRecording: async (id, title, folder, target) => { saved.push([id, title, folder, target]); return 'named'; },
    transcribe: async (id, folder) => { saved.push([id, folder]); return { file: 'Встреча.txt' }; }
  }});
  const el = s.element;
  const stopping = el('record').onclick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(typeof autoSave, 'function');
  assert.equal(el('recordingFolder').textContent, '/test');
  const first = el('chooseRecordingFolder').onclick();
  assert.equal(autoSave, null);
  await el('nameForm').onsubmit({ preventDefault() {} });
  assert.equal(saved.length, 0);
  pick('/Клиенты/Проект'); await first;
  el('recordingName').value = 'План'; el('recordingName').oninput();
  const second = el('chooseRecordingFolder').onclick();
  pick(null); await second;
  assert.equal(el('recordingFolder').textContent, '/Клиенты/Проект');
  assert.equal(el('recordingName').value, 'План');
  assert.ok(el('namePanel').open);
  await el('nameForm').onsubmit({ preventDefault() {} });
  await stopping;
  assert.deepEqual(saved, [['id', 'План', '/test', '/Клиенты/Проект'], ['named', '/Клиенты/Проект']]);
  assert.equal(el('path').textContent, '/test');
});

test('a failed move leaves the dialog open and lets manual transcription continue at the original path', async () => {
  const s = await studio('mic', { overrides: {
    recordingFolder: async () => '/other',
    nameRecording: async () => { throw Error('Диск заполнен.'); },
    nextPart: async (id, folder) => { assert.equal(id, 'id'); assert.equal(folder, '/test'); return { name: 'part-000001.wav', index: 1, total: 1 }; }
  }});
  const el = s.element;
  const stopping = el('record').onclick();
  await new Promise(resolve => setImmediate(resolve));
  await el('chooseRecordingFolder').onclick();
  await el('nameForm').onsubmit({ preventDefault() {} });
  assert.ok(el('namePanel').open);
  assert.match(el('nameHint').textContent, /Диск заполнен/);
  await el('keepName').onclick();
  await stopping;
  assert.equal(el('review').hidden, false);
});

test('speaker preferences and editing names use the completed dialog without another upload', async () => {
  let options, edited;
  const s = await studio('call', { automatic: true, overrides: {
    speakerOptions: async value => { options = value; },
    transcribe: async () => ({ file: 'Диалог.md', names: ['Я', 'Собеседник 1'], examples: ['Вопрос', 'Ответ'] }),
    renameSpeakers: async names => {
      edited = names;
      return { file: 'Копия.md', folder: '/test', names, examples: ['Вопрос', 'Ответ'] };
    }
  } });
  const el = s.element;
  await s.stopAndKeepName();
  assert.equal(el('editNames').hidden, false);
  el('editNames').onclick();
  el('speaker-1').value = 'Анна';
  await el('namesForm').onsubmit({ preventDefault() {} });
  assert.equal(edited[1], 'Анна');
  assert.match(el('status').textContent, /Копия.md/);
  el('settingsButton').onclick();
  el('ownName').value = 'Моё имя';
  el('people').value = '3';
  el('format').value = 'md';
  await el('saveSpeakers').onclick();
  assert.equal(options.name, 'Моё имя');
  assert.equal(options.people, 3);
  assert.equal(options.format, 'md');
  assert.equal(options.enabled, true);
});

test('the two-person option in the name dialog applies to the current call', async () => {
  let count;
  const s = await studio('call', { automatic: true, overrides: {
    transcribe: async (id, folder, people) => { count = people; return { file: 'Диалог.txt' }; }
  } });
  const stopping = s.element('record').onclick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(s.element('recordingCount').hidden, false);
  s.element('recordingChoices').children[1].onclick();
  await s.element('nameForm').onsubmit({ preventDefault() {} });
  await stopping;
  assert.equal(count, 2);
});

test('21 detected voices can be corrected to three, another number or cancelled without changing defaults', async () => {
  const answers = [];
  const { listeners, element: el } = await studio('call', { start: false, overrides: {
    answerCount: async value => answers.push(value),
    speakerOptions: () => assert.fail('global preferences must stay untouched')
  } });
  listeners.count(21);
  assert.match(el('countDetail').textContent, /21/);
  assert.equal(el('continueCount').disabled, true);
  el('countChoices').children[1].onclick();
  await el('continueCount').onclick();
  assert.equal(el('countPanel').open, false);
  listeners.count(12);
  assert.equal(el('continueCount').disabled, true);
  const more = el('countChoices').children.at(-1);
  more.value = '12';
  more.onchange();
  await el('continueCount').onclick();
  listeners.count(5);
  await el('cancelCount').onclick();
  assert.deepEqual(answers, [3, 12, null]);
});

test('a queued recording can override the global count and cancel subsequent edits', async () => {
  const saved = [];
  const { element: el } = await studio('call', { start: false, overrides: {
    info: async () => ({ automatic:true, speakers:{ people:2 }, pending:[{id:'id',folder:'/test',people:4}] }),
    nameRecording: async (...args) => { saved.push(args); return 'id'; }
  } });
  const edit = () => el('list').children[0].children[1].onclick();
  const task = edit();
  assert.equal(el('recordingChoices').children[3]['aria-pressed'], 'true');
  el('recordingChoices').children[2].onclick();
  await el('nameForm').onsubmit({preventDefault(){}});
  await task;
  const again = edit();
  el('recordingChoices').children[0].onclick();
  el('keepName').onclick();
  await again;
  assert.deepEqual(saved, [['id','','/test','/test',3]]);
});

test('removal uses only the selected pending item, refreshes the queue and restores controls', async () => {
  let pending = [{ id:'one',folder:'/test' }, { id:'two',folder:'/other' }];
  const {element:el} = await studio('call', { start:false, overrides:{
    info:async () => ({ folder:'/test',pending }),
    removePending:async (id,folder) => {
      assert.equal(id,'two');
      assert.equal(folder,'/other');
      assert.ok(el('record').disabled);
      pending = pending.slice(0,1);
      return 'dismiss';
    }
  }});
  const remove = el('list').children[1].children[3];
  assert.equal(remove.textContent,'Удалить…');
  await remove.onclick();
  assert.equal(el('list').children.length,1);
  assert.match(el('status').textContent,/Аудио осталось/);
  assert.equal(el('record').disabled,false);
});
