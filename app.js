'use strict';

// ---------- Состояние ----------
const LS_KEY = 'scene-prompter';
const state = Object.assign({
  script: '',
  idx: 0,
  facing: 'user',
  font: 28,
  micId: '',
  countdown: true,
  autoNext: true,
  band: true,
}, JSON.parse(localStorage.getItem(LS_KEY) || '{}'));

const save = () => localStorage.setItem(LS_KEY, JSON.stringify(state));
const $ = (s) => document.querySelector(s);

let scenes = [];
let takes = new Map();      // номер сцены -> {blob, type}
let stream = null;
let recorder = null;
let recStart = 0;
let recTimer = null;
let wakeLock = null;
let busy = false;           // идёт отсчёт или запись

// ---------- Хранилище дублей (IndexedDB) ----------
const db = new Promise((resolve, reject) => {
  const r = indexedDB.open('scene-prompter', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('takes');
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => reject(r.error);
});
async function idb(mode, fn) {
  const d = await db;
  return new Promise((resolve, reject) => {
    const tx = d.transaction('takes', mode);
    const req = fn(tx.objectStore('takes'));
    tx.oncomplete = () => resolve(req && req.result);
    tx.onerror = () => reject(tx.error);
  });
}
async function loadTakes() {
  const keys = await idb('readonly', (s) => s.getAllKeys());
  const vals = await idb('readonly', (s) => s.getAll());
  takes = new Map(keys.map((k, i) => [k, vals[i]]));
}
const putTake = (i, t) => idb('readwrite', (s) => s.put(t, i));
const clearTakes = () => idb('readwrite', (s) => s.clear());

// ---------- Текст и сцены ----------
function parseScenes(text) {
  return text.split('\n').map((s) => s.trim()).filter(Boolean);
}
function splitSentences(text) {
  return text
    .replace(/\s*\n\s*/g, '\n')
    .split(/\n|(?<=[.!?…])\s+(?=[^\s])/)
    .map((s) => s.trim())
    .filter(Boolean)
    .join('\n');
}
// Название ролика -> латиница для имён файлов: «Матчасть проём» -> matchast-proem
const TR = { а:'a',б:'b',в:'v',г:'g',д:'d',е:'e',ё:'e',ж:'zh',з:'z',и:'i',й:'y',к:'k',л:'l',м:'m',н:'n',о:'o',п:'p',
  р:'r',с:'s',т:'t',у:'u',ф:'f',х:'h',ц:'ts',ч:'ch',ш:'sh',щ:'sch',ъ:'',ы:'y',ь:'',э:'e',ю:'yu',я:'ya' };
function slugify(s) {
  return s.toLowerCase().split('').map((c) => (c in TR ? TR[c] : c)).join('')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
}
function fileSlug() {
  const fromTitle = slugify(state.title || '');
  if (fromTitle) return fromTitle;
  const first = (scenes[0] || parseScenes(state.script)[0] || '').split(/\s+/).slice(0, 3).join(' ');
  return slugify(first) || 'rolik';
}
function updateExample() {
  $('#file-example').textContent = `Файлы: ${fileSlug()}_scene-01.mp4, ${fileSlug()}_scene-02.mp4…`;
}
$('#title').value = state.title || '';
$('#title').addEventListener('input', () => { state.title = $('#title').value; save(); updateExample(); });

function updateCount() {
  updateExample();
  const n = parseScenes($('#script').value).length;
  $('#scene-count').textContent = n ? `Сцен: ${n}` : '';
}

// ---------- Экраны ----------
function show(id) {
  document.querySelectorAll('.screen').forEach((s) => s.classList.toggle('active', s.id === id));
}

$('#script').value = state.script;
updateCount();
$('#script').addEventListener('input', () => { state.script = $('#script').value; save(); updateCount(); });
$('#btn-split').onclick = () => {
  $('#script').value = splitSentences($('#script').value);
  state.script = $('#script').value; save(); updateCount();
};

$('#btn-start').onclick = async () => {
  const list = parseScenes($('#script').value);
  if (!list.length) return toast('Сначала вставь текст');
  await loadTakes();
  const prev = JSON.parse(localStorage.getItem(LS_KEY + '-scenes') || '[]');
  if (takes.size && JSON.stringify(prev) !== JSON.stringify(list)) {
    if (confirm('Текст изменился. Удалить снятые раньше дубли?')) { await clearTakes(); takes.clear(); }
  }
  localStorage.setItem(LS_KEY + '-scenes', JSON.stringify(list));
  scenes = list;
  state.idx = Math.min(state.idx, scenes.length - 1);
  save();
  show('shoot');
  applySettings();
  renderScene();
  await startCamera();
  keepAwake();
};

$('#btn-back').onclick = () => {
  if (busy) return;
  stopCamera();
  show('edit');
};

// ---------- Камера ----------
function pickMime() {
  const list = [
    'video/mp4;codecs=avc1.640028,mp4a.40.2',
    'video/mp4;codecs=avc1,mp4a',
    'video/mp4',
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
  ];
  return list.find((t) => window.MediaRecorder && MediaRecorder.isTypeSupported(t)) || '';
}

async function startCamera() {
  stopCamera();
  const audio = {
    echoCancellation: false,
    noiseSuppression: true,
    autoGainControl: false,
  };
  if (state.micId) audio.deviceId = { exact: state.micId };
  const video = {
    facingMode: state.facing,
    width: { ideal: 1920 },
    height: { ideal: 1080 },
    frameRate: { ideal: 30 },
  };
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video, audio });
  } catch (e) {
    if (state.micId) {                 // выбранный микрофон пропал — берём любой
      state.micId = ''; save();
      return startCamera();
    }
    toast('Нет доступа к камере: ' + e.message);
    return;
  }
  const v = $('#preview');
  v.srcObject = stream;
  v.classList.toggle('mirror', state.facing === 'user');
  const s = stream.getVideoTracks()[0].getSettings();
  const a = stream.getAudioTracks()[0];
  $('#cam-info').textContent =
    `Камера: ${s.width}×${s.height}, ${Math.round(s.frameRate || 0)} к/с · Микрофон: ${a ? a.label : 'нет'} · Формат: ${pickMime() || 'по умолчанию'}`;
  fillMics();
}

function stopCamera() {
  if (stream) stream.getTracks().forEach((t) => t.stop());
  stream = null;
}

async function fillMics() {
  const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
  const sel = $('#set-mic');
  sel.innerHTML = '<option value="">Стандартный</option>' +
    devs.map((d) => `<option value="${d.deviceId}">${d.label || 'Микрофон'}</option>`).join('');
  sel.value = state.micId;
}

$('#btn-flip').onclick = () => {
  if (busy) return;
  state.facing = state.facing === 'user' ? 'environment' : 'user';
  save(); startCamera();
};

async function keepAwake() {
  try { if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen'); } catch (e) {}
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && $('#shoot').classList.contains('active')) {
    keepAwake();
    if (!stream || stream.getVideoTracks()[0].readyState === 'ended') startCamera();
  }
});

// ---------- Сцены на экране ----------
function renderScene() {
  const i = state.idx;
  $('#scene-label').textContent = `Сцена ${i + 1} / ${scenes.length}` + (takes.has(i) ? ' ✓' : '');
  $('#scene-text').textContent = scenes[i] || '';
  $('#scene-next').textContent = scenes[i + 1] || '';
  $('#dots').innerHTML = scenes.map((_, k) =>
    `<i class="${takes.has(k) ? 'done' : ''} ${k === i ? 'cur' : ''}"></i>`).join('');
}
function go(delta) {
  if (busy) return;
  const n = state.idx + delta;
  if (n < 0 || n >= scenes.length) return;
  state.idx = n; save(); renderScene();
}
$('#btn-prev').onclick = () => go(-1);
$('#btn-next').onclick = () => go(1);

// Свайп по тексту влево/вправо
let touchX = null;
$('#prompter').addEventListener('touchstart', (e) => { touchX = e.touches[0].clientX; }, { passive: true });
$('#prompter').addEventListener('touchend', (e) => {
  if (touchX === null) return;
  const dx = e.changedTouches[0].clientX - touchX;
  touchX = null;
  if (Math.abs(dx) > 60) go(dx < 0 ? 1 : -1);
});

// ---------- Запись ----------
$('#btn-rec').onclick = async () => {
  if (recorder && recorder.state === 'recording') return stopRec();
  if (busy || !stream) return;
  busy = true;
  if (state.countdown) {
    const c = $('#countdown');
    c.hidden = false;
    for (const n of [3, 2, 1]) { c.textContent = n; await sleep(700); }
    c.hidden = true;
  }
  startRec();
};

function startRec() {
  const mime = pickMime();
  const chunks = [];
  try {
    recorder = new MediaRecorder(stream, mime ? { mimeType: mime, videoBitsPerSecond: 8_000_000 } : undefined);
  } catch (e) {
    busy = false;
    return toast('Запись не поддерживается: ' + e.message);
  }
  const idx = state.idx;
  recorder.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
  recorder.onstop = async () => {
    clearInterval(recTimer);
    $('#rec-timer').hidden = true;
    $('#btn-rec').classList.remove('recording');
    const type = recorder.mimeType || mime || 'video/webm';
    const blob = new Blob(chunks, { type });
    const take = { blob, type, ts: Date.now() };
    takes.set(idx, take);
    try { await putTake(idx, take); } catch (e) { toast('Не удалось сохранить дубль: ' + e.message); }
    busy = false;
    if (state.autoNext && idx === state.idx && idx < scenes.length - 1) go(1);
    else renderScene();
    if (takes.size === scenes.length && [...Array(scenes.length).keys()].every((k) => takes.has(k))) {
      toast('Все сцены сняты. Открой «Клипы», чтобы сохранить.');
    }
  };
  recorder.start(1000);
  recStart = Date.now();
  $('#btn-rec').classList.add('recording');
  $('#rec-timer').hidden = false;
  tickTimer();
  recTimer = setInterval(tickTimer, 250);
}
function tickTimer() {
  const s = Math.floor((Date.now() - recStart) / 1000);
  $('#rec-timer').textContent = `● ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
function stopRec() {
  if (recorder && recorder.state === 'recording') recorder.stop();
}

// ---------- Bluetooth-пульт ----------
// Пульт для камеры — это Bluetooth-клавиатура: обычно шлёт «громкость +» (iOS-кнопка)
// или Enter (Android-кнопка). Свою кнопку можно запомнить в настройках.
const DEFAULT_KEYS = ['AudioVolumeUp', 'AudioVolumeDown', 'VolumeUp', 'VolumeDown', 'Enter', 'NumpadEnter',
  'MediaPlayPause', 'MediaPlay', 'MediaPause', 'Camera', 'k:24', 'k:25', 'k:66', 'k:174', 'k:175', 'k:179'];
const keyId = (e) => (e.key && e.key !== 'Unidentified' ? e.key : 'k:' + e.keyCode);
const keyMatches = (e) => {
  const ids = [e.key, e.code, 'k:' + e.keyCode];
  const learned = state.shutterKey ? [state.shutterKey] : [];
  return [...learned, ...DEFAULT_KEYS].some((k) => ids.includes(k));
};
let learning = false;
let lastShutter = 0;

function shutter() {
  const now = Date.now();
  if (now - lastShutter < 700) return;     // пульты часто шлют сигнал дважды
  lastShutter = now;
  $('#btn-rec').click();
}

document.addEventListener('keydown', (e) => {
  if (!$('#shoot').classList.contains('active')) return;
  const label = `${e.key || '?'} · ${e.code || '—'} · ${e.keyCode}`;
  if (learning) {
    e.preventDefault();
    state.shutterKey = keyId(e); save();
    learning = false;
    $('#btn-learn').textContent = 'Запомнить кнопку пульта';
    $('#remote-last').textContent = `запомнена: ${label}`;
    $('#remote-last').classList.add('ok');
    return;
  }
  if (!$('#settings').hidden) {             // в настройках только показываем, что пришло
    $('#remote-last').textContent = label + (keyMatches(e) ? ' — подходит' : ' — не знаю такую, нажми «Запомнить»');
    $('#remote-last').classList.toggle('ok', keyMatches(e));
    e.preventDefault();
    return;
  }
  if (keyMatches(e)) {
    e.preventDefault();
    if (!e.repeat) shutter();
  } else if (e.key === 'ArrowRight' || e.key === 'PageDown') go(1);
  else if (e.key === 'ArrowLeft' || e.key === 'PageUp') go(-1);
}, true);

$('#btn-learn').onclick = (e) => {
  e.currentTarget.blur();
  learning = true;
  e.currentTarget.textContent = 'Жду нажатия на пульте…';
};

// Пульты в режиме «медиакнопок» (play/pause) приходят через Media Session.
if ('mediaSession' in navigator) {
  for (const a of ['play', 'pause', 'nexttrack', 'previoustrack']) {
    try {
      navigator.mediaSession.setActionHandler(a, () => {
        if (!$('#shoot').classList.contains('active')) return;
        if (a === 'nexttrack' && !busy) go(1);
        else if (a === 'previoustrack' && !busy) go(-1);
        else shutter();
      });
    } catch (err) {}
  }
}

// Кнопки на экране не должны держать фокус, иначе Enter с пульта «нажмёт» их второй раз.
document.querySelectorAll('#controls button').forEach((b) => b.addEventListener('click', () => b.blur()));

// ---------- Настройки ----------
function applySettings() {
  $('#scene-text').style.fontSize = state.font + 'px';
  $('#face-band').hidden = !state.band;
  $('#set-font').value = state.font;
  $('#set-countdown').checked = state.countdown;
  $('#set-autonext').checked = state.autoNext;
  $('#set-band').checked = state.band;
}
$('#btn-settings').onclick = () => { if (!busy) $('#settings').hidden = false; };
$('#set-font').oninput = (e) => { state.font = +e.target.value; save(); applySettings(); };
$('#set-countdown').onchange = (e) => { state.countdown = e.target.checked; save(); };
$('#set-autonext').onchange = (e) => { state.autoNext = e.target.checked; save(); };
$('#set-band').onchange = (e) => { state.band = e.target.checked; save(); applySettings(); };
$('#set-mic').onchange = (e) => { state.micId = e.target.value; save(); startCamera(); };

document.querySelectorAll('[data-close]').forEach((b) => {
  b.onclick = () => {
    const sheet = b.closest('.sheet');
    sheet.hidden = true;
    if (sheet.id === 'player') { const v = $('#player-video'); v.pause(); URL.revokeObjectURL(v.src); v.removeAttribute('src'); }
  };
});

// ---------- Клипы ----------
const ext = (type) => (type.includes('mp4') ? 'mp4' : 'webm');
const fileName = (i, t) => `${fileSlug()}_scene-${String(i + 1).padStart(2, '0')}.${ext(t.type)}`;
const toFile = (i) => { const t = takes.get(i); return new File([t.blob], fileName(i, t), { type: t.type.split(';')[0] }); };

function renderClips() {
  $('#clip-list').innerHTML = scenes.map((text, i) => {
    const t = takes.get(i);
    const short = text.length > 70 ? text.slice(0, 70) + '…' : text;
    return `<li><div>${escapeHtml(short)}</div>` + (t
      ? `<div class="clip-row"><span class="muted">${(t.blob.size / 1e6).toFixed(1)} МБ</span>
         <button data-play="${i}">▶ Смотреть</button><button data-dl="${i}">⬇ Скачать</button>
         <button data-go="${i}">Переснять</button></div>`
      : `<div class="clip-row"><span class="none">не снято</span><button data-go="${i}">Снять</button></div>`) + '</li>';
  }).join('');
}
$('#btn-clips').onclick = () => { if (busy) return; renderClips(); $('#clips').hidden = false; };

$('#clip-list').onclick = (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.play) {
    const v = $('#player-video');
    v.src = URL.createObjectURL(takes.get(+b.dataset.play).blob);
    $('#player').hidden = false;
    v.play();
  } else if (b.dataset.dl) {
    download(+b.dataset.dl);
  } else if (b.dataset.go) {
    state.idx = +b.dataset.go; save(); renderScene();
    $('#clips').hidden = true;
  }
};

function download(i) {
  const t = takes.get(i);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(t.blob);
  a.download = fileName(i, t);
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

const recordedIdx = () => scenes.map((_, i) => i).filter((i) => takes.has(i));

$('#btn-dl-all').onclick = async () => {
  const list = recordedIdx();
  if (!list.length) return toast('Нет снятых сцен');
  for (const i of list) { download(i); await sleep(600); }
};

$('#btn-share-all').onclick = async () => {
  const list = recordedIdx();
  if (!list.length) return toast('Нет снятых сцен');
  const files = list.map(toFile);
  if (!navigator.canShare || !navigator.canShare({ files })) {
    return toast('Этот браузер не умеет делиться файлами — используй «Скачать все»');
  }
  try { await navigator.share({ files, title: state.title || 'Сцены ролика' }); }
  catch (e) { if (e.name !== 'AbortError') toast('Не получилось: ' + e.message); }
};

$('#btn-clear').onclick = async () => {
  if (!confirm('Удалить все снятые дубли?')) return;
  await clearTakes(); takes.clear(); renderClips(); renderScene();
};

// ---------- Мелочи ----------
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function escapeHtml(s) { return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
let toastT;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastT); toastT = setTimeout(() => { t.hidden = true; }, 3500);
}

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');

// Доступ для import.js
window.appState = state;
$('#set-whisper').value = state.whisper || 'base';
$('#set-whisper').onchange = (e) => { state.whisper = e.target.value; save(); };
