// Gemini Live 前端实时双向语音引擎（16kHz PCM 麦克风推流 + 24kHz PCM 无缝播放 + 随时打断）
export function createLiveController({ onStateChange, onTranscript, onLevel, onError }) {
  let ws = null;
  let audioCtx = null;
  let micStream = null;
  let micNode = null;
  let active = false;
  let muted = false;
  let nextPlayTime = 0;
  let playingSources = [];
  let startTs = 0;
  let timerId = null;

  function setState(st, detail = '') {
    onStateChange?.(st, detail, startTs ? Math.floor((Date.now() - startTs) / 1000) : 0);
  }

  function clearPlayback() {
    for (const s of playingSources) {
      try { s.stop(); } catch {}
    }
    playingSources = [];
    if (audioCtx) nextPlayTime = audioCtx.currentTime;
  }

  function playPcm24k(b64) {
    if (!audioCtx) return;
    const bin = atob(b64);
    const len = bin.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
    const samples = len >> 1;
    if (!samples) return;
    const buf = audioCtx.createBuffer(1, samples, 24000);
    const ch = buf.getChannelData(0);
    const view = new DataView(bytes.buffer);
    let peak = 0;
    for (let i = 0; i < samples; i++) {
      const v = view.getInt16(i * 2, true) / 32768;
      ch[i] = v;
      const a = Math.abs(v);
      if (a > peak) peak = a;
    }
    onLevel?.(Math.min(1, peak * 1.8), 'ai');
    const src = audioCtx.createBufferSource();
    src.buffer = buf;
    src.connect(audioCtx.destination);
    const now = audioCtx.currentTime;
    const at = Math.max(now + 0.02, nextPlayTime);
    src.start(at);
    nextPlayTime = at + buf.duration;
    playingSources.push(src);
    src.onended = () => {
      playingSources = playingSources.filter((x) => x !== src);
      if (!playingSources.length) onLevel?.(0, 'idle');
    };
  }

  function downsampleTo16kBase64(float32, inRate) {
    const ratio = inRate / 16000;
    const outLen = Math.max(1, Math.floor(float32.length / ratio));
    const buf = new ArrayBuffer(outLen * 2);
    const view = new DataView(buf);
    let sumSq = 0;
    for (let i = 0; i < outLen; i++) {
      const idx = Math.min(float32.length - 1, Math.floor(i * ratio));
      const s = Math.max(-1, Math.min(1, float32[idx]));
      sumSq += s * s;
      view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    const rms = Math.sqrt(sumSq / outLen);
    const u8 = new Uint8Array(buf);
    let bin = '';
    for (let i = 0; i < u8.length; i += 0x8000) {
      bin += String.fromCharCode(...u8.subarray(i, i + 0x8000));
    }
    return { b64: btoa(bin), rms };
  }

  async function start({ model, location, voice, systemInstruction, token }) {
    if (active) stop();
    active = true;
    muted = false;
    startTs = Date.now();
    setState('connecting', '正在建立实时语音通道…');

    try {
      audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      if (audioCtx.state === 'suspended') await audioCtx.resume();
      nextPlayTime = audioCtx.currentTime;
    } catch (e) {
      onError?.('浏览器音频初始化失败：' + e.message);
      stop();
      return;
    }

    // 尝试开启麦克风（即使没有麦克风设备也允许以文字+实时语音播报模式通话）
    try {
      if (navigator.mediaDevices?.getUserMedia) {
        micStream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
        });
      }
    } catch {
      onError?.('未检测到麦克风或未授权，已切换为「文字输入 + 实时语音回复」模式');
    }

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${window.location.host}/ws/live${token ? '?token=' + encodeURIComponent(token) : ''}`;
    ws = new WebSocket(wsUrl);

    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'start', model, location, voice, systemInstruction }));
    };

    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === 'ready') {
        startTs = Date.now();
        clearInterval(timerId);
        timerId = setInterval(() => setState('live', muted ? '已静音（可直接打字）' : '实时通话中 · 随时说话可打断'), 1000);
        setState('live', micStream ? '实时通话中 · 直接开口说话' : '已连接 · 暂无麦克风，可在下方打字对话');
        if (micStream && audioCtx) {
          const source = audioCtx.createMediaStreamSource(micStream);
          micNode = audioCtx.createScriptProcessor(4096, 1, 1);
          micNode.onaudioprocess = (e) => {
            if (!active || muted || !ws || ws.readyState !== 1) return;
            const { b64, rms } = downsampleTo16kBase64(e.inputBuffer.getChannelData(0), audioCtx.sampleRate);
            if (!playingSources.length) onLevel?.(Math.min(1, rms * 5), 'user');
            ws.send(JSON.stringify({ type: 'audio', data: b64 }));
          };
          source.connect(micNode);
          micNode.connect(audioCtx.destination);
        }
      } else if (msg.type === 'audio' && msg.data) {
        playPcm24k(msg.data);
      } else if (msg.type === 'inText' && msg.text) {
        onTranscript?.('user', msg.text);
      } else if (msg.type === 'outText' && msg.text) {
        onTranscript?.('model', msg.text);
      } else if (msg.type === 'interrupted') {
        clearPlayback();
      } else if (msg.type === 'turnComplete') {
        onTranscript?.('turnComplete', '');
      } else if (msg.type === 'error') {
        onError?.(msg.message || '实时通道异常');
      } else if (msg.type === 'closed') {
        if (active) stop(msg.reason || '通话已结束');
      }
    };

    ws.onerror = () => {
      onError?.('WebSocket 连接失败（注：实时语音需在本地服务或支持 WebSocket 的常驻服务器运行，Vercel 无服务器函数暂不支持长连接）');
      stop();
    };
    ws.onclose = () => {
      if (active) stop('通话已断开');
    };
  }

  function sendText(text) {
    if (!active || !ws || ws.readyState !== 1 || !text?.trim()) return false;
    ws.send(JSON.stringify({ type: 'text', text: text.trim() }));
    onTranscript?.('user', text.trim(), true);
    return true;
  }

  function toggleMute() {
    muted = !muted;
    if (active) setState('live', muted ? '已静音（可直接打字）' : '实时通话中 · 直接开口说话');
    return muted;
  }

  function stop(reason = '') {
    active = false;
    clearInterval(timerId);
    timerId = null;
    clearPlayback();
    if (micNode) { try { micNode.disconnect(); } catch {} micNode = null; }
    if (micStream) { micStream.getTracks().forEach((t) => t.stop()); micStream = null; }
    if (audioCtx) { try { audioCtx.close(); } catch {} audioCtx = null; }
    if (ws) {
      try { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'stop' })); ws.close(); } catch {}
      ws = null;
    }
    startTs = 0;
    onLevel?.(0, 'idle');
    setState('idle', reason);
  }

  return {
    start, stop, sendText, toggleMute,
    isActive: () => active,
    isMuted: () => muted,
  };
}
