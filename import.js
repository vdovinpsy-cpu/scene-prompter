'use strict';
// Загрузка текста в суфлёр: файлы (txt, md, docx, pdf), фото (распознавание текста),
// аудио и видео (распознавание речи Whisper прямо на телефоне), диктовка голосом.
// Тяжёлые библиотеки грузятся только при первом использовании.

(() => {
  const $ = (s) => document.querySelector(s);
  const CDN = {
    pdf: 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.min.mjs',
    pdfWorker: 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.worker.min.mjs',
    tesseract: 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js',
    transformers: 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.7.5/dist/transformers.min.js',
  };
  const WHISPER = { base: 'onnx-community/whisper-base', small: 'onnx-community/whisper-small' };

  let busy = false;
  function status(msg) {
    const el = $('#import-status');
    if (msg == null) { el.hidden = true; return; }
    el.hidden = false; el.textContent = msg;
  }

  // ---------- Вставка результата ----------
  function insertText(text, { split = false } = {}) {
    text = (text || '').replace(/\r/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    if (!text) { status('Текст не найден.'); return; }
    if (split) {
      text = window.splitSentences(text).split('\n')
        .map((s) => s.charAt(0).toUpperCase() + s.slice(1)).join('\n');
    }
    const ta = $('#script');
    if (ta.value.trim()) {
      ta.value = confirm('В поле уже есть текст. Заменить его?\n\nОК — заменить, Отмена — добавить в конец.')
        ? text : ta.value.trimEnd() + '\n' + text;
    } else ta.value = text;
    ta.dispatchEvent(new Event('input'));
    const n = ta.value.split('\n').filter((s) => s.trim()).length;
    status(`Готово. Строк-сцен: ${n}. Проверь текст и при нужде нажми «Разбить по предложениям».`);
  }

  // ---------- Определение типа ----------
  function kind(file) {
    const n = file.name.toLowerCase();
    const t = file.type;
    if (n.endsWith('.docx')) return 'docx';
    if (n.endsWith('.pdf') || t === 'application/pdf') return 'pdf';
    if (n.endsWith('.txt') || n.endsWith('.md') || t.startsWith('text/')) return 'text';
    if (t.startsWith('image/') || /\.(jpe?g|png|webp|heic|bmp|gif)$/.test(n)) return 'image';
    if (t.startsWith('audio/') || t.startsWith('video/') || /\.(mp3|m4a|ogg|opus|wav|aac|mp4|mov|webm|mkv|3gp)$/.test(n)) return 'media';
    if (n.endsWith('.doc')) return 'doc';
    return 'unknown';
  }

  $('#btn-file').onclick = () => { if (!busy) $('#file-input').click(); };
  $('#file-input').onchange = async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    busy = true;
    try {
      const k = kind(file);
      if (k === 'text') { status('Читаю файл…'); insertText(await readText(file)); }
      else if (k === 'docx') { status('Читаю Word…'); insertText(await readDocx(file)); }
      else if (k === 'pdf') { status('Читаю PDF…'); insertText(await readPdf(file)); }
      else if (k === 'image') insertText(await ocr(file), { split: true });
      else if (k === 'media') insertText(await transcribe(file), { split: true });
      else if (k === 'doc') status('Старый формат .doc не читается. Пересохрани в .docx или PDF.');
      else status('Не знаю такой формат: ' + file.name);
    } catch (err) {
      console.error(err);
      status('Не получилось: ' + (err.message || err));
    } finally {
      busy = false;
    }
  };

  // ---------- Текст ----------
  async function readText(file) {
    const buf = await file.arrayBuffer();
    let s = new TextDecoder('utf-8').decode(buf);
    if (s.includes('\uFFFD')) s = new TextDecoder('windows-1251').decode(buf);   // старые файлы из Блокнота
    return s.replace(/^\uFEFF/, '')
      .replace(/^#{1,6}[ \t]+/gm, '')            // заголовки Markdown
      .replace(/\*\*|__|`/g, '')
      .replace(/^[ \t]*[-*+][ \t]+/gm, '');
  }

  // ---------- Word (.docx) ----------
  // docx — это zip; достаём word/document.xml без сторонних библиотек.
  async function unzipFile(buf, wanted) {
    const v = new DataView(buf);
    let eocd = -1;
    for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 66000); i--) {
      if (v.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('файл повреждён или это не .docx');
    const count = v.getUint16(eocd + 10, true);
    let p = v.getUint32(eocd + 16, true);
    const dec = new TextDecoder();
    for (let k = 0; k < count; k++) {
      const method = v.getUint16(p + 10, true);
      const size = v.getUint32(p + 20, true);
      const nLen = v.getUint16(p + 28, true), xLen = v.getUint16(p + 30, true), cLen = v.getUint16(p + 32, true);
      const local = v.getUint32(p + 42, true);
      const name = dec.decode(new Uint8Array(buf, p + 46, nLen));
      if (name === wanted) {
        const start = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
        const data = new Uint8Array(buf, start, size);
        if (method === 0) return dec.decode(data);
        const ds = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
        return await new Response(ds).text();
      }
      p += 46 + nLen + xLen + cLen;
    }
    throw new Error('в файле нет текста Word');
  }
  async function readDocx(file) {
    const xml = await unzipFile(await file.arrayBuffer(), 'word/document.xml');
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
    const out = [];
    for (const para of doc.getElementsByTagNameNS(W, 'p')) {
      let s = '';
      for (const node of para.getElementsByTagNameNS(W, '*')) {
        if (node.localName === 't') s += node.textContent;
        else if (node.localName === 'tab') s += ' ';
        else if (node.localName === 'br') s += '\n';
      }
      out.push(s.trim());
    }
    return out.join('\n');
  }

  // ---------- PDF ----------
  async function readPdf(file) {
    const pdfjs = await import(CDN.pdf);
    pdfjs.GlobalWorkerOptions.workerSrc = CDN.pdfWorker;
    const pdf = await pdfjs.getDocument({ data: await file.arrayBuffer() }).promise;
    const pages = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      status(`Читаю PDF: страница ${i} из ${pdf.numPages}…`);
      const tc = await (await pdf.getPage(i)).getTextContent();
      pages.push(tc.items.map((it) => it.str + (it.hasEOL ? '\n' : '')).join(''));
    }
    const text = pages.join('\n\n');
    if (!text.trim()) throw new Error('в PDF нет текстового слоя (это скан) — сделай скрин страницы и загрузи как фото');
    // строки PDF рвутся посреди предложения: склеиваем, абзацы оставляем
    return text.replace(/-\n(?=[а-яёa-z])/g, '').replace(/([^\n.!?…:])\n(?=[^\n])/g, '$1 ');
  }

  // ---------- Фото: распознавание текста ----------
  function loadScript(src) {
    return new Promise((resolve, reject) => {
      if ([...document.scripts].some((s) => s.src === src)) return resolve();
      const s = document.createElement('script');
      s.src = src; s.onload = resolve; s.onerror = () => reject(new Error('нет интернета или CDN недоступен'));
      document.head.appendChild(s);
    });
  }
  async function ocr(file) {
    status('Загружаю распознавание текста (один раз, ~15 МБ)…');
    await loadScript(CDN.tesseract);
    const worker = await Tesseract.createWorker('rus+eng', 1, {
      logger: (m) => {
        if (m.status === 'recognizing text') status(`Распознаю текст на фото: ${Math.round(m.progress * 100)}%`);
        else if (m.status && m.status.includes('loading')) status('Загружаю словари русского и английского…');
      },
    });
    try {
      const { data } = await worker.recognize(file);
      // склеиваем строки внутри абзацев
      return data.text.replace(/-\n(?=[а-яёa-z])/g, '').replace(/([^\n])\n(?=[^\n])/g, '$1 ');
    } finally {
      await worker.terminate();
    }
  }

  // ---------- Аудио и видео: распознавание речи ----------
  let asr = null, asrModel = null;
  async function decodeAudio(file) {
    status('Достаю звук из файла…');
    const ctx = new AudioContext({ sampleRate: 16000 });
    try {
      const ab = await ctx.decodeAudioData(await file.arrayBuffer());
      if (ab.numberOfChannels === 1) return ab.getChannelData(0);
      const a = ab.getChannelData(0), b = ab.getChannelData(1), m = new Float32Array(a.length);
      for (let i = 0; i < a.length; i++) m[i] = (a[i] + b[i]) / 2;
      return m;
    } catch (e) {
      throw new Error('не удалось прочитать звук из файла (' + (e.message || 'формат') + ')');
    } finally {
      ctx.close();
    }
  }
  async function transcribe(file) {
    const audio = await decodeAudio(file);
    const minutes = audio.length / 16000 / 60;
    const model = window.appState.whisper || 'base';
    if (!asr || asrModel !== model) {
      status(`Загружаю распознавание речи (один раз, ${model === 'small' ? '~250' : '~80'} МБ)…`);
      const { pipeline, env } = await import(CDN.transformers);
      env.allowLocalModels = false;
      const files = {};
      asr = await pipeline('automatic-speech-recognition', WHISPER[model], {
        dtype: { encoder_model: 'q8', decoder_model_merged: 'q8' },
        device: 'wasm',
        progress_callback: (p) => {
          if (p.status === 'progress' && p.total) {
            files[p.file] = [p.loaded, p.total];
            const [l, t] = Object.values(files).reduce((s, [a, b]) => [s[0] + a, s[1] + b], [0, 0]);
            status(`Загружаю модель речи: ${Math.round(l / 1e6)} из ${Math.round(t / 1e6)} МБ`);
          }
        },
      });
      asrModel = model;
    }
    status(`Распознаю речь (${minutes.toFixed(1)} мин записи). На телефоне это примерно столько же по времени, не закрывай страницу…`);
    const t0 = Date.now();
    const timer = setInterval(() => {
      status(`Распознаю речь (${minutes.toFixed(1)} мин записи)… прошло ${Math.round((Date.now() - t0) / 1000)} с`);
    }, 1000);
    try {
      const out = await asr(audio, { language: 'russian', task: 'transcribe', chunk_length_s: 30, stride_length_s: 5 });
      return out.text;
    } finally {
      clearInterval(timer);
    }
  }

  // ---------- Диктовка (распознавание Google в Chrome) ----------
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  let rec = null, dictating = false;
  $('#btn-dictate').onclick = () => {
    if (!SR) return status('Этот браузер не умеет диктовку. В Chrome на Android работает.');
    if (dictating) { dictating = false; rec && rec.stop(); return; }
    dictating = true;
    $('#btn-dictate').classList.add('on');
    $('#btn-dictate').textContent = '■ Остановить диктовку';
    status('Говори. Каждая пауза — новая строка-сцена.');
    const ta = $('#script');
    const startRec = () => {
      rec = new SR();
      rec.lang = 'ru-RU'; rec.continuous = true; rec.interimResults = true;
      rec.onresult = (e) => {
        let interim = '';
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const r = e.results[i];
          if (r.isFinal) {
            let s = r[0].transcript.trim();
            if (!s) continue;
            s = s[0].toUpperCase() + s.slice(1);
            if (!/[.!?…]$/.test(s)) s += '.';
            ta.value = (ta.value.trimEnd() ? ta.value.trimEnd() + '\n' : '') + s;
            ta.dispatchEvent(new Event('input'));
            ta.scrollTop = ta.scrollHeight;
          } else interim += r[0].transcript;
        }
        status(interim ? '… ' + interim : 'Говори. Каждая пауза — новая строка-сцена.');
      };
      rec.onerror = (e) => {
        if (e.error === 'not-allowed') { dictating = false; status('Нет доступа к микрофону.'); }
        else if (e.error === 'network') { dictating = false; status('Диктовке нужен интернет.'); }
      };
      rec.onend = () => {
        if (dictating) startRec();          // Chrome сам останавливает после тишины — продолжаем
        else {
          $('#btn-dictate').classList.remove('on');
          $('#btn-dictate').textContent = '🎤 Надиктовать';
          status('Диктовка остановлена.');
        }
      };
      rec.start();
    };
    startRec();
  };
})();
