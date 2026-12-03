// Gemini Live API 双向实时语音 WebSocket 代理（对接 Vertex AI Live API）
import { WebSocketServer } from 'ws';

export function attachLiveProxy(httpServer, { client, resolveLocation, isLocalDirectRequest, parseUserToken, recordUsageEvent, recordUserActivity }) {
  const wss = new WebSocketServer({ server: httpServer, path: '/ws/live' });

  wss.on('connection', (ws, req) => {
    const url = new URL(req.url || '/ws/live', 'http://localhost');
    const token = url.searchParams.get('token') || '';
    const isLocal = isLocalDirectRequest({
      get: (k) => req.headers[k.toLowerCase()] || '',
    });
    let userNickname = 'default';
    if (!isLocal) {
      const parsed = parseUserToken(token);
      if (!parsed.ok) {
        ws.send(JSON.stringify({ type: 'error', message: '未登录或访问凭证无效' }));
        ws.close(1008, 'Unauthorized');
        return;
      }
      userNickname = parsed.nickname || 'default';
    }

    let session = null;
    let startedAt = 0;
    let activeModel = '';
    const send = (obj) => {
      if (ws.readyState === 1) ws.send(JSON.stringify(obj));
    };
    const closeUpstream = () => {
      if (session) {
        try { session.close(); } catch {}
        session = null;
        if (startedAt && activeModel) {
          recordUsageEvent({ user: userNickname, model: activeModel, kind: 'live', ok: true, ms: Date.now() - startedAt });
          startedAt = 0;
        }
      }
    };

    ws.on('message', async (raw) => {
      let msg;
      try { msg = JSON.parse(String(raw)); } catch { return; }

      if (msg.type === 'start') {
        closeUpstream();
        const model = msg.model || 'gemini-3.8-live';
        const location = resolveLocation(model, msg.location || 'us-central1');
        const voice = msg.voice || 'Kore';
        const sys = String(msg.systemInstruction || '').trim();
        activeModel = model;
        startedAt = Date.now();
        recordUserActivity(userNickname, { type: 'live', model, preview: '实时语音通话' });

        try {
          const config = {
            responseModalities: ['AUDIO'],
            inputAudioTranscription: {},
            outputAudioTranscription: {},
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
          };
          if (sys) config.systemInstruction = { parts: [{ text: sys }] };

          session = await client(location).live.connect({
            model,
            config,
            callbacks: {
              onopen: () => send({ type: 'ready', model, location, voice }),
              onmessage: (res) => {
                const sc = res?.serverContent;
                if (!sc) return;
                if (sc.interrupted) send({ type: 'interrupted' });
                if (sc.inputTranscription?.text) send({ type: 'inText', text: sc.inputTranscription.text });
                if (sc.outputTranscription?.text) send({ type: 'outText', text: sc.outputTranscription.text });
                for (const p of sc.modelTurn?.parts || []) {
                  if (p.inlineData?.data) send({ type: 'audio', data: p.inlineData.data, mimeType: p.inlineData.mimeType || 'audio/pcm;rate=24000' });
                  else if (p.text && !p.thought) send({ type: 'outText', text: p.text });
                }
                if (sc.turnComplete) send({ type: 'turnComplete' });
              },
              onerror: (e) => send({ type: 'error', message: String(e?.message || e || 'Live 连接异常') }),
              onclose: (e) => {
                const reason = e?.reason || '';
                send({ type: 'closed', reason });
                session = null;
              },
            },
          });
        } catch (e) {
          send({ type: 'error', message: String(e?.message || e) });
          closeUpstream();
        }
        return;
      }

      if (msg.type === 'audio' && session && msg.data) {
        try {
          session.sendRealtimeInput({ audio: { data: msg.data, mimeType: 'audio/pcm;rate=16000' } });
        } catch (e) { send({ type: 'error', message: String(e?.message || e) }); }
        return;
      }

      if (msg.type === 'text' && session && msg.text) {
        try {
          session.sendRealtimeInput({ text: String(msg.text) });
        } catch (e) { send({ type: 'error', message: String(e?.message || e) }); }
        return;
      }

      if (msg.type === 'stop') {
        closeUpstream();
        send({ type: 'closed', reason: '已挂断' });
      }
    });

    ws.on('close', closeUpstream);
    ws.on('error', closeUpstream);
  });
}
