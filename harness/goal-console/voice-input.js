const TARGET_SAMPLE_RATE = 16000;
const MAX_RECORD_MS = 60_000;
const MIN_PEAK_AMPLITUDE = 0.008;

export function downsampleTo16k(samples, inputRate) {
  if (!samples?.length) return new Float32Array(0);
  if (!inputRate || inputRate === TARGET_SAMPLE_RATE) return Float32Array.from(samples);
  const ratio = inputRate / TARGET_SAMPLE_RATE;
  const outLen = Math.max(1, Math.round(samples.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const next = Math.min(idx + 1, samples.length - 1);
    const frac = pos - idx;
    out[i] = samples[idx] * (1 - frac) + samples[next] * frac;
  }
  return out;
}

export function hasSpeechEnergy(samples, minPeak = MIN_PEAK_AMPLITUDE) {
  if (!samples?.length) return false;
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = Math.abs(samples[i]);
    if (v > peak) peak = v;
    if (peak >= minPeak) return true;
  }
  return false;
}

export function encodeMonoWav(samples, sampleRate = TARGET_SAMPLE_RATE) {
  const dataLen = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataLen);
  const view = new DataView(buffer);
  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataLen, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataLen, true);
  let offset = 44;
  for (let i = 0; i < samples.length; i++, offset += 2) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
  }
  return new Uint8Array(buffer);
}

function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function mixToMono(audioBuffer) {
  const len = audioBuffer.length;
  const ch = audioBuffer.numberOfChannels;
  if (ch <= 1) return audioBuffer.getChannelData(0);
  const mono = new Float32Array(len);
  for (let c = 0; c < ch; c++) {
    const data = audioBuffer.getChannelData(c);
    for (let i = 0; i < len; i++) mono[i] += data[i] / ch;
  }
  return mono;
}

function formatSeconds(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(total / 60);
  const s = String(total % 60).padStart(2, '0');
  return `${m}:${s}`;
}

function pickRecorderMime() {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') return '';
  for (const type of ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus']) {
    if (MediaRecorder.isTypeSupported(type)) return type;
  }
  return '';
}

function friendlyMicError(error) {
  const name = error?.name || '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return '麦克风权限被拒绝，请在浏览器地址栏允许访问麦克风';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return '未检测到可用的麦克风设备';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return '麦克风正被其他应用占用，请稍后重试';
  }
  if (typeof location !== 'undefined' && location.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(location.hostname)) {
    return '语音输入需要在 HTTPS 环境下使用';
  }
  return error?.message || '无法启动语音输入';
}

export function mountVoiceInput({button, textarea, transcribeUrl, headers, onStatus, onTextInserted}) {
  if (!button || !textarea) return {stop: () => {}, isActive: () => false};

  const SpeechRecognitionCtor = typeof window !== 'undefined'
    ? (window.SpeechRecognition || window.webkitSpeechRecognition || null)
    : null;
  const hasMediaMic = Boolean(typeof navigator !== 'undefined' && navigator.mediaDevices?.getUserMedia);

  if (!hasMediaMic && !SpeechRecognitionCtor) {
    button.hidden = true;
    return {stop: () => {}, isActive: () => false};
  }

  let state = 'idle'; // idle | recording | transcribing | speech
  let stream = null;
  let audioCtx = null;
  let recorder = null;
  let processor = null;
  let pcmChunks = [];
  let pcmSampleRate = 48000;
  let mediaChunks = [];
  let analyser = null;
  let levelRaf = 0;
  let timerId = 0;
  let startedAt = 0;
  let cancelled = false;
  let speechRec = null;
  let speechBaseText = '';

  const setStatus = (msg, isError = false) => onStatus?.(msg, isError);

  function setVisualState(next) {
    state = next;
    button.dataset.voiceState = next;
    button.setAttribute('aria-pressed', String(next === 'recording' || next === 'speech'));
    if (next === 'recording' || next === 'speech') {
      button.title = '点击停止录音并转写（Esc 取消）';
      button.setAttribute('aria-label', '停止录音');
    } else if (next === 'transcribing') {
      button.title = '正在转写语音…';
      button.setAttribute('aria-label', '正在转写语音');
    } else {
      button.style.removeProperty('--voice-level');
      button.title = '语音输入（点击开始说话）';
      button.setAttribute('aria-label', '语音输入');
    }
  }

  function insertText(text) {
    const clean = String(text || '').trim();
    if (!clean) return;
    const prev = textarea.value;
    const sep = prev && !/[\s\n]$/.test(prev) ? ' ' : '';
    textarea.value = prev + sep + clean;
    textarea.focus();
    textarea.selectionStart = textarea.selectionEnd = textarea.value.length;
    textarea.dispatchEvent(new Event('input', {bubbles: true}));
    onTextInserted?.(clean);
  }

  function cleanupAudio() {
    clearInterval(timerId);
    timerId = 0;
    cancelAnimationFrame(levelRaf);
    levelRaf = 0;
    try { processor?.disconnect(); } catch {}
    processor = null;
    analyser = null;
    if (stream) {
      for (const track of stream.getTracks()) {
        try { track.stop(); } catch {}
      }
      stream = null;
    }
    if (audioCtx) {
      try { audioCtx.close(); } catch {}
      audioCtx = null;
    }
    recorder = null;
  }

  function startLevelMeter() {
    if (!analyser) return;
    const data = new Uint8Array(analyser.fftSize);
    const tick = () => {
      if (state !== 'recording') return;
      analyser.getByteTimeDomainData(data);
      let maxDev = 0;
      for (let i = 0; i < data.length; i++) {
        const dev = Math.abs(data[i] - 128) / 128;
        if (dev > maxDev) maxDev = dev;
      }
      button.style.setProperty('--voice-level', String(Math.min(1, maxDev * 2.8).toFixed(2)));
      levelRaf = requestAnimationFrame(tick);
    };
    levelRaf = requestAnimationFrame(tick);
  }

  async function finalizeSamples(rawSamples, sampleRate) {
    const samples16k = downsampleTo16k(rawSamples, sampleRate);
    if (samples16k.length < TARGET_SAMPLE_RATE * 0.2 || !hasSpeechEnergy(samples16k)) {
      setVisualState('idle');
      setStatus('未检测到说话声音，请靠近麦克风重试', true);
      return;
    }
    setVisualState('transcribing');
    setStatus('正在识别语音…');
    try {
      const wavBytes = encodeMonoWav(samples16k, TARGET_SAMPLE_RATE);
      const audioB64 = bytesToBase64(wavBytes);
      const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(30000) : undefined;
      const res = await fetch(transcribeUrl(), {
        method: 'POST',
        credentials: 'same-origin',
        headers: {'Content-Type': 'application/json', ...(headers?.() || {})},
        body: JSON.stringify({audio: audioB64, format: 'wav'}),
        ...(signal ? {signal} : {}),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw Object.assign(Error(body?.error || `语音识别失败（HTTP ${res.status}）`), {status: res.status});
      const text = String(body?.text || '').trim();
      setVisualState('idle');
      if (!text) {
        setStatus('未识别出有效文字，请重试', true);
        return;
      }
      insertText(text);
      setStatus('已转写，请核对后发送');
    } catch (error) {
      setVisualState('idle');
      const isAbort = error?.name === 'AbortError' || error?.name === 'TimeoutError' || /abort/i.test(String(error?.message ?? ''));
      setStatus(isAbort ? '语音识别超时，请重试' : (error?.message || '语音识别失败，请重试'), true);
    }
  }

  async function stopRecording(cancel = false) {
    if (state === 'speech') {
      cancelled = cancel;
      try { speechRec?.stop(); } catch {}
      setVisualState('idle');
      if (cancel) {
        textarea.value = speechBaseText;
        textarea.dispatchEvent(new Event('input', {bubbles: true}));
        setStatus('已取消语音输入');
      }
      return;
    }
    if (state !== 'recording') return;
    cancelled = cancel;

    if (recorder && recorder.state !== 'inactive') {
      const activeRecorder = recorder;
      const mime = activeRecorder.mimeType || 'audio/webm';
      const chunks = mediaChunks;
      const done = new Promise(resolve => { activeRecorder.onstop = resolve; });
      try { activeRecorder.stop(); } catch {}
      await done;
      cleanupAudio();
      if (cancelled) {
        setVisualState('idle');
        setStatus('已取消录音');
        return;
      }
      try {
        const blob = new Blob(chunks, {type: mime});
        const arr = await blob.arrayBuffer();
        const Ctx = window.AudioContext || window.webkitAudioContext;
        const decodeCtx = new Ctx();
        try {
          const decoded = await decodeCtx.decodeAudioData(arr.slice(0));
          await finalizeSamples(mixToMono(decoded), decoded.sampleRate);
        } finally {
          try { await decodeCtx.close(); } catch {}
        }
      } catch (error) {
        setVisualState('idle');
        setStatus('音频解析失败，请重试', true);
      }
      return;
    }

    // Fallback ScriptProcessor PCM path
    const captured = pcmChunks;
    const rate = pcmSampleRate;
    pcmChunks = [];
    cleanupAudio();
    if (cancelled) {
      setVisualState('idle');
      setStatus('已取消录音');
      return;
    }
    const total = captured.reduce((n, c) => n + c.length, 0);
    const merged = new Float32Array(total);
    let offset = 0;
    for (const c of captured) { merged.set(c, offset); offset += c.length; }
    await finalizeSamples(merged, rate);
  }

  function startWebSpeechFallback() {
    if (!SpeechRecognitionCtor) return false;
    try {
      const rec = new SpeechRecognitionCtor();
      rec.lang = 'zh-CN';
      rec.interimResults = true;
      rec.continuous = true;
      speechRec = rec;
      speechBaseText = textarea.value;
      const sep = speechBaseText && !/[\s\n]$/.test(speechBaseText) ? ' ' : '';
      let finalText = '';
      cancelled = false;
      setVisualState('speech');
      setStatus('正在聆听（浏览器识别）… 点击停止');
      rec.onresult = event => {
        if (cancelled) return;
        let interim = '';
        for (let i = event.resultIndex; i < event.results.length; i++) {
          const t = event.results[i][0]?.transcript || '';
          if (event.results[i].isFinal) finalText += t;
          else interim += t;
        }
        textarea.value = speechBaseText + (finalText || interim ? sep : '') + finalText + interim;
        textarea.dispatchEvent(new Event('input', {bubbles: true}));
      };
      rec.onerror = event => {
        setVisualState('idle');
        setStatus(event.error === 'not-allowed' ? '麦克风权限被拒绝' : `语音识别异常（${event.error}）`, true);
      };
      rec.onend = () => {
        if (state === 'speech') {
          setVisualState('idle');
          setStatus(finalText ? '已转写，请核对后发送' : '');
        }
      };
      rec.start();
      return true;
    } catch {
      return false;
    }
  }

  async function startRecording() {
    if (textarea.disabled || state === 'transcribing') return;
    if (!hasMediaMic) {
      if (!startWebSpeechFallback()) setStatus('当前浏览器不支持语音输入', true);
      return;
    }
    cancelled = false;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {echoCancellation: true, noiseSuppression: true, autoGainControl: true},
      });
      const Ctx = window.AudioContext || window.webkitAudioContext;
      audioCtx = new Ctx();
      const source = audioCtx.createMediaStreamSource(stream);
      analyser = audioCtx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);

      const mime = pickRecorderMime();
      if (typeof MediaRecorder !== 'undefined') {
        mediaChunks = [];
        recorder = mime ? new MediaRecorder(stream, {mimeType: mime}) : new MediaRecorder(stream);
        recorder.ondataavailable = e => { if (e.data && e.data.size > 0) mediaChunks.push(e.data); };
        recorder.start(250);
      } else {
        pcmChunks = [];
        pcmSampleRate = audioCtx.sampleRate || 48000;
        processor = audioCtx.createScriptProcessor(4096, 1, 1);
        processor.onaudioprocess = e => {
          if (state === 'recording') pcmChunks.push(new Float32Array(e.inputBuffer.getChannelData(0)));
        };
        source.connect(processor);
        processor.connect(audioCtx.destination);
      }

      startedAt = Date.now();
      setVisualState('recording');
      setStatus('🎤 录音中 0:00 · 点击麦克风停止（Esc 取消）');
      startLevelMeter();
      timerId = setInterval(() => {
        const elapsed = Date.now() - startedAt;
        if (elapsed >= MAX_RECORD_MS) {
          stopRecording(false);
          return;
        }
        setStatus(`🎤 录音中 ${formatSeconds(elapsed)} · 点击麦克风停止（Esc 取消）`);
      }, 250);
    } catch (error) {
      cleanupAudio();
      setVisualState('idle');
      setStatus(friendlyMicError(error), true);
    }
  }

  button.addEventListener('click', () => {
    if (state === 'recording' || state === 'speech') stopRecording(false);
    else if (state === 'idle') startRecording();
  });

  window.addEventListener('keydown', event => {
    if (event.key === 'Escape' && (state === 'recording' || state === 'speech')) {
      event.preventDefault();
      stopRecording(true);
    }
  });

  setVisualState('idle');
  return {
    stop: (cancel = false) => stopRecording(cancel),
    isActive: () => state !== 'idle',
  };
}
