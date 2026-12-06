import { CAPTION_FONTS, MAX_SEC, type CaptionStyle, type Project, type ProjectInfo, type Settings } from '../types';

declare const api: {
  call<T = Project>(name: string, ...args: unknown[]): Promise<T>;
  pathOf(f: File): string;
  onStatus(cb: (text: string, pct?: number) => void): void;
  onWarn(cb: (text: string) => void): void;
  onUpdate(cb: (version: string) => void): void;
};

const $ = <T extends HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector(sel) as T;
const main = $('#main');
const statusText = $('#statusText');
const statusBar = $<HTMLProgressElement>('#statusBar');
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const fileUrl = (p: string) => 'file://' + encodeURI(p.replace(/\\/g, '/')).replace(/#/g, '%23').replace(/^file:\/\/([A-Za-z]):/, 'file:///$1:');
const sec = (s: number) => s.toFixed(1) + ' s';

let p: Project;
let tab = 0;
let previewSeg = 0; // segment shown in the History preview
let busyLine = -1; // narration line whose take is being transcribed

function setStatus(s: string, error = false, pct?: number) {
  statusText.textContent = s;
  $('#status').classList.toggle('error', error);
  statusBar.hidden = pct === undefined;
  if (pct !== undefined) statusBar.value = pct;
}
api.onStatus((s, pct) => {
  setStatus(s, false, pct);
  const bar = document.getElementById('lineBar') as HTMLProgressElement | null;
  if (bar && pct !== undefined) bar.value = pct;
});
let warning = ''; // shown when the current call finishes, instead of clearing the footer
api.onWarn((w) => (warning = w));
api.onUpdate((v) => {
  const b = $<HTMLButtonElement>('#update');
  b.textContent = `Nova versão ${v} · Instalar agora`;
  b.hidden = false;
  b.onclick = () => {
    if (confirm(`Instalar a versão ${v}? O Shorts fecha e volta a abrir sozinho. Grava o que estiveres a fazer antes.`)) act('installUpdate');
  };
});

// Runs a main-process call with buttons locked and errors shown in the footer.
async function act(name: string, ...args: unknown[]) {
  document.querySelectorAll('button').forEach((b) => (b.disabled = true));
  try {
    const r = await api.call(name, ...args);
    if (r && typeof r === 'object' && 'videos' in r) p = r as Project;
    setStatus(warning, !!warning);
    warning = '';
    return r;
  } catch (e) {
    setStatus((e as Error).message, true);
  } finally {
    document.querySelectorAll('button').forEach((b) => (b.disabled = false));
    render();
  }
}

// ---------- Recorder: MediaRecorder (webm) → main converts to wav ----------
let rec: MediaRecorder | null = null;
async function toggleRecord(btn: HTMLButtonElement, done: (bytes: ArrayBuffer) => void) {
  if (rec) return rec.stop();
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: true } });
  const chunks: Blob[] = [];
  const stopMeter = meter(stream, btn);
  rec = new MediaRecorder(stream);
  rec.ondataavailable = (e) => chunks.push(e.data);
  rec.onstop = async () => {
    stopMeter();
    stream.getTracks().forEach((t) => t.stop());
    rec = null;
    done(await new Blob(chunks).arrayBuffer());
  };
  rec.start();
  btn.textContent = '■ Parar';
  btn.classList.add('rec');
}

// Animated spectrum next to the record button, so it is obvious the mic is live. Returns a stop function.
function meter(stream: MediaStream, btn: HTMLElement) {
  const ctx = new AudioContext();
  const an = ctx.createAnalyser();
  an.fftSize = 64;
  ctx.createMediaStreamSource(stream).connect(an);
  const bins = new Uint8Array(an.frequencyBinCount);
  const cv = document.createElement('canvas');
  cv.width = 160;
  cv.height = 32;
  cv.setAttribute('aria-label', 'Nível do microfone');
  btn.after(cv);
  const g = cv.getContext('2d')!;
  let raf = 0;
  const draw = () => {
    an.getByteFrequencyData(bins);
    g.clearRect(0, 0, cv.width, cv.height);
    g.fillStyle = '#e5484d';
    const w = cv.width / bins.length;
    bins.forEach((v, i) => {
      const h = Math.max(2, (v / 255) * cv.height);
      g.fillRect(i * w, (cv.height - h) / 2, w - 1, h);
    });
    raf = requestAnimationFrame(draw);
  };
  draw();
  return () => (cancelAnimationFrame(raf), cv.remove(), ctx.close());
}

// ---------- Video recording: camera, or screen + microphone ----------
type Kind = 'camera' | 'screen';
const WINDOWS = navigator.userAgent.includes('Windows');
// Screen recording options; computer sound exists only on Windows (see setDisplayMediaRequestHandler).
const recOpts = { mic: true, sys: WINDOWS };
const screenLabel = () => ['o ecrã', recOpts.sys && 'som do computador', recOpts.mic && 'microfone'].filter(Boolean).join(' + ');
let vrec: { rec: MediaRecorder; stream: MediaStream; kind: Kind; t0: number } | null = null;
let timer = 0;

// Native <dialog>: Escape cancels, focus stays inside. Resolves to the chosen source id, or '' if cancelled.
function pickSource(sources: { id: string; name: string; thumb: string }[]): Promise<string> {
  const d = document.createElement('dialog');
  d.className = 'picker';
  d.innerHTML = `<h3>O que queres gravar?</h3><div class="sources">${sources.map((s) => `
    <button class="btn ghost" data-src="${esc(s.id)}"><img src="${s.thumb}" alt=""><span>${esc(s.id.startsWith('screen:') ? 'Ecrã: ' + s.name : s.name)}</span></button>`).join('')}
    </div><p><button class="btn ghost" value="">Cancelar</button></p>`;
  document.body.append(d);
  return new Promise((done) => {
    d.onclick = (e) => {
      const b = (e.target as HTMLElement).closest('button');
      if (b) d.close(b.dataset.src ?? '');
    };
    d.onclose = () => (d.remove(), done(d.returnValue));
    d.showModal();
  });
}

async function startVideo(kind: Kind) {
  const owned: MediaStreamTrack[] = []; // source tracks behind the mix: stopping them turns off the mic/capture indicators
  let mix: AudioContext | undefined;
  try {
    let stream: MediaStream;
    if (kind === 'camera') {
      await api.call('askCamera');
      stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: true });
    } else {
      const sources = await api.call<{ id: string; name: string; thumb: string }[]>('screenSources');
      if (sources.length > 1) {
        const id = await pickSource(sources);
        if (!id) return;
        await api.call('setScreenSource', id);
      }
      const screen = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: recOpts.sys });
      const mic = recOpts.mic ? await navigator.mediaDevices.getUserMedia({ audio: true }) : new MediaStream();
      owned.push(...screen.getTracks(), ...mic.getTracks());
      let audio: MediaStreamTrack[] = [];
      const sounds = [screen, mic].filter((s) => s.getAudioTracks().length);
      if (sounds.length) {
        // MediaRecorder records only one audio track: mix computer sound + voice into one.
        mix = new AudioContext();
        const dst = mix.createMediaStreamDestination();
        for (const s of sounds) mix.createMediaStreamSource(s).connect(dst);
        audio = dst.stream.getAudioTracks();
      }
      stream = new MediaStream([...screen.getVideoTracks(), ...audio]);
      screen.getVideoTracks()[0].onended = () => vrec?.rec.state === 'recording' && vrec.rec.stop(); // OS "stop sharing"
    }
    const mimeType = ['video/webm;codecs=vp9,opus', 'video/webm'].find((m) => MediaRecorder.isTypeSupported(m));
    const chunks: Blob[] = [];
    const rec = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 8_000_000 });
    rec.ondataavailable = (e) => chunks.push(e.data);
    rec.onstop = async () => {
      [...stream.getTracks(), ...owned].forEach((t) => t.stop());
      mix?.close();
      clearInterval(timer);
      vrec = null;
      render();
      await act('saveVideo', await new Blob(chunks).arrayBuffer(), kind);
    };
    rec.start(1000); // 1 s chunks: a crash loses at most the last second
    vrec = { rec, stream, kind, t0: Date.now() };
    timer = window.setInterval(() => {
      const el = document.getElementById('recTime');
      if (!vrec) return;
      const ms = Date.now() - vrec.t0;
      if (el) el.textContent = new Date(ms).toISOString().slice(14, 19) + ' / 05:00';
      if (ms >= MAX_SEC * 1000 && vrec.rec.state === 'recording') vrec.rec.stop(); // same limit as imported videos
    }, 500);
    render();
  } catch (e) {
    setStatus('Não foi possível gravar: ' + (e as Error).message, true);
  }
}

// ---------- Screens ----------
const screens: (() => string)[] = [
  () => `
    <h2>1. Importar vídeos</h2>
    <p class="help">Arrasta para aqui os vídeos originais (até 5 min cada). A fala de cada um é transcrita no teu computador.</p>
    ${vrec ? `
      <div class="card">
        <div class="row"><span class="dot"></span><strong>A gravar ${vrec.kind === 'camera' ? 'com a câmara' : screenLabel()}</strong>
          <span id="recTime">00:00 / 05:00</span><span style="flex:1"></span><button class="btn rec" id="stopVideo">■ Parar e guardar</button></div>
        <p><video id="live" class="live" muted autoplay playsinline></video></p>
      </div>` : `
      <div class="drop" id="drop" tabindex="0">Larga os vídeos aqui<br><span class="muted">ou</span> <button class="btn ghost" id="pick">Escolher ficheiros</button></div>
      <div class="row" style="margin-top:12px">
        <button class="btn ghost" id="recCamera"><span class="recdot" aria-hidden="true"></span>Gravar com a câmara</button>
        <button class="btn ghost" id="recScreen"><span class="recdot" aria-hidden="true"></span>Gravar o ecrã</button>
        <label><input type="checkbox" id="optMic" ${recOpts.mic ? 'checked' : ''}> Microfone</label>
        ${WINDOWS ? `<label><input type="checkbox" id="optSys" ${recOpts.sys ? 'checked' : ''}> Som do computador</label>` : ''}
      </div>`}
    <input type="file" id="file" accept="video/*" multiple hidden>
    ${p.videos.map((v, i) => `
      <div class="card row">
        <strong>Vídeo ${i}</strong> ${esc(v.file.split(/[\\/]/).pop()!)}
        <span class="muted">${sec(v.duration)} · ${v.width}×${v.height} · ${v.words.length ? v.words.length + ' palavras' : 'sem fala'}</span>
        <span style="flex:1"></span><button class="btn ghost" data-see-video="${i}">▶ Ver</button><button class="btn ghost" data-remove="${i}">Remover</button>
      </div>
      <div data-video-slot="${i}"></div>`).join('')}`,

  () => `
    <h2>2. Intenção</h2>
    <p class="help">Diz por palavras o que queres que o vídeo seja. Ex.: "Sou eu a explicar a receita de arroz doce da minha avó, quero que dê vontade de fazer."</p>
    <div class="row"><button class="btn ghost" id="recIntent"><span class="recdot" aria-hidden="true"></span>Gravar intenção</button><span class="muted">ou escreve:</span></div>
    <p><textarea id="intent" aria-label="Intenção">${esc(p.intent.text)}</textarea></p>
    <div class="row">
      <label>Duração <select id="target">${[15, 30, 45, 60, 90, 120, 180, 240, MAX_SEC].map((s) => `<option value="${s}" ${s === p.intent.targetSec ? 'selected' : ''}>${s < 60 ? s + ' s' : s / 60 + ' min'}</option>`).join('')}</select></label>
      <label>Tom <input id="tone" value="${esc(p.intent.tone)}"></label>
    </div>`,

  () => {
    const st = p.story;
    return `
    <h2>3. História</h2>
    <p class="help">O Shorts vê as transcrições e imagens de amostra dos vídeos e escolhe os momentos.</p>
    <div class="row"><button class="btn" id="makeStory">${st ? 'Refazer história' : 'Criar história'}</button>${st ? `<strong>${esc(st.title)}</strong> <span class="muted">${sec(st.segments.reduce((s, g) => s + g.end - g.start, 0))}</span>` : ''}</div>
    ${st ? `<div class="split"><div>
      ${st.segments.map((g, i) => `
        ${st.introAt === i ? '<div class="card muted">▶ Intro</div>' : ''}
        <div class="card ${i === previewSeg ? 'chosen' : ''}" data-seg="${i}">
          <div class="row"><strong>#${i}</strong> Vídeo ${g.video} · ${sec(g.start)} → ${sec(g.end)}
            <span style="flex:1"></span>
            ${p.videos[g.video].width / p.videos[g.video].height > 9 / 16 + 0.01
              ? `<select data-crop="${i}" aria-label="Enquadramento" title="Que parte da imagem horizontal fica no vídeo vertical">${(['left', 'center', 'right'] as const).map((c) => `<option value="${c}" ${c === g.crop ? 'selected' : ''}>${{ left: 'Esquerda', center: 'Centro', right: 'Direita' }[c]}</option>`).join('')}</select>`
              : '<span class="muted" title="O vídeo já é vertical: entra inteiro">Vertical</span>'}
            <button class="btn ghost" data-play="${i}" aria-label="Ver o segmento ${i}">▶</button>
            <button class="btn ghost" data-up="${i}" aria-label="Subir">↑</button>
            <button class="btn ghost" data-del="${i}" aria-label="Apagar">✕</button></div>
          <div class="muted">${esc(g.why)}</div>
          ${st.lines.map((l, li) => (l.segment === i ? `<input style="width:100%;margin-top:6px" data-line="${li}" value="${esc(l.text)}" aria-label="Narração ${li}">` : '')).join('')}
        </div>`).join('')}
      ${st.introAt === st.segments.length ? '<div class="card muted">▶ Intro</div>' : ''}
      </div><div class="stage sticky"><video id="preview" class="vertical" controls></video><p class="muted" id="previewInfo"></p></div></div>` : ''}`;
  },

  () => {
    const lines = p.story?.lines ?? [];
    if (!lines.length) return `<h2>4. Narração</h2><p class="help">Cria primeiro a história (fase 3).</p>`;
    const picked = lines.filter((_, li) => p.chosen[li]?.take >= 0).length;
    const unrecorded = lines.filter((_, li) => !p.takes[li]?.length).length;
    return `
    <h2>4. Narração</h2>
    <p class="help">Grava cada frase as vezes que quiseres. O take marcado é o que entra no vídeo.</p>
    <div class="card toolbar row">
      <span><strong>${picked}/${lines.length}</strong> frases com take escolhido${unrecorded ? ` · <span class="warn">${unrecorded} por gravar</span>` : ''}</span>
      <span style="flex:1"></span>
      <span class="muted">Com vários takes numa frase, o Shorts ouve-os e escolhe o melhor.</span>
      <button class="btn" id="pickTakes" ${p.takes.some((t, li) => t.length > 1 || (t.length && !(p.chosen[li]?.take >= 0))) ? '' : 'disabled'}>Escolher os melhores takes</button>
    </div>
    ${lines.map((l, li) => `
      <div class="card">
        <div class="row"><strong>${li}.</strong> ${esc(l.text)}
          ${p.chosen[li]?.take >= 0 ? `<span class="tag ok">✓ Take ${p.chosen[li].take}</span>` : p.takes[li]?.length ? '<span class="tag warn">Sem take escolhido</span>' : '<span class="tag warn">Por gravar</span>'}
          <span style="flex:1"></span>
          <button class="btn ghost" data-remove-line="${li}">Remover frase</button>
          <button class="btn ghost" data-rec="${li}"><span class="recdot" aria-hidden="true"></span>Gravar take</button></div>
        ${busyLine === li ? '<div class="row"><progress id="lineBar" max="100" aria-label="A transcrever o take"></progress><span class="muted">A transcrever o take…</span></div>' : ''}
        ${(p.takes[li] ?? []).map((t, ti) => `
          <div class="row card ${p.chosen[li]?.take === ti ? 'chosen' : ''}">
            <label><input type="radio" name="c${li}" data-choose="${li}:${ti}" ${p.chosen[li]?.take === ti ? 'checked' : ''}> Take ${ti}</label>
            <audio controls src="${fileUrl(t.file)}"></audio>
            <span class="muted" style="flex:1">${sec(t.duration)} · ${t.lufs} LUFS · "${esc(t.words.map((w) => w.text).join(' '))}"</span>
            <button class="btn ghost" data-del-take="${li}:${ti}" aria-label="Apagar o take ${ti} da frase ${li}">✕</button>
          </div>`).join('')}
        ${p.chosen[li]?.reason ? `<div class="muted">Shorts: ${esc(p.chosen[li].reason)}</div>` : ''}
      </div>`).join('')}`;
  },

  () => {
    const st = p.story;
    const missing = st ? st.lines.filter((_, li) => !p.takes[li]?.length).length : 0;
    const unpicked = st ? st.lines.filter((_, li) => p.takes[li]?.length && !(p.chosen[li]?.take >= 0)).length : 0;
    return `
    <h2>5. Exportar</h2>
    <p class="help">Vídeo vertical 1080×1920 com a narração por cima, o som original a baixar quando falas, e legendas.</p>
    <div class="studio">
      <section aria-label="Legendas"><div class="card" id="captions">A carregar…</div></section>
      <section class="stage" id="stage" aria-label="Pré-visualização"><div id="capMock" class="vertical mock"></div></section>
      <section aria-label="Exportar e publicar">
        <div class="card">
          ${st ? `
          <p style="margin-top:0"><strong>${esc(st.title)}</strong><br>
            <span class="muted">${sec(st.segments.reduce((t, g) => t + g.end - g.start, 0))} · ${st.segments.length} segmentos · ${st.lines.length - missing}/${st.lines.length} frases gravadas</span></p>
          ${missing ? `<p class="warn">${missing === 1 ? '1 frase não tem' : `${missing} frases não têm`} take: fica${missing === 1 ? '' : 'm'} sem narração nem legenda. <button class="btn ghost" id="goNarr">Ir para a Narração</button></p>` : ''}
          ${unpicked ? `<p class="muted">${unpicked} frase${unpicked === 1 ? '' : 's'} sem take escolhido: usa-se o último gravado.</p>` : ''}` : '<p class="warn" style="margin-top:0">Cria primeiro a história (fase 3).</p>'}
          <button class="btn big" id="export">Exportar MP4</button>
          <div id="saveSlot"></div>
        </div>
        ${st ? `
        <div class="card">
          <h3 style="margin-top:0">Para publicar</h3>
          ${([['title', 'Título', st.title], ['description', 'Descrição', st.description ?? ''], ['hashtags', 'Hashtags', (st.hashtags ?? []).join(' ')]] as const).map(([k, label, v]) => `
            <div class="field"><div class="row"><label for="meta-${k}">${label}</label><span style="flex:1"></span><button class="btn ghost small" data-copy="${k}">Copiar</button></div>
            ${k === 'description'
              ? `<textarea id="meta-${k}" data-meta="${k}" style="min-height:90px">${esc(v)}</textarea>`
              : `<input id="meta-${k}" data-meta="${k}" style="width:100%" value="${esc(v)}">`}</div>`).join('')}
        </div>` : ''}
      </section>
    </div>`;
  },

  () => `
    <h2>Definições</h2>
    <p class="help">A chave da API fica cifrada neste computador. Sem chave, usa-se ANTHROPIC_API_KEY ou o login do comando "ant".</p>
    <div class="card" id="settings">A carregar…</div>`,

  () => `
    <h2>Projetos</h2>
    <p class="help">Cada projeto guarda os seus vídeos, a história, as gravações e o vídeo exportado.</p>
    <div class="row">
      <label>Nome do projeto aberto <input id="projName" size="40" value="${esc(p.name)}"></label>
      <span style="flex:1"></span><button class="btn" id="newProj">+ Novo projeto</button>
    </div>
    <div id="projList" style="margin-top:12px">A carregar…</div>`,
];

function render() {
  document.querySelectorAll<HTMLButtonElement>('nav [data-tab]').forEach((b) =>
    Number(b.dataset.tab) === tab ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current'));
  main.innerHTML = screens[tab]();
  $('#current').textContent = p.name;
  wire();
}

const save = () => api.call('update', p).then((r) => (p = r));

function wire() {
  // Phase 1
  const drop = $('#drop');
  if (drop) {
    const add = (files: FileList) => act('addVideos', [...files].map((f) => api.pathOf(f)));
    drop.ondragover = (e) => (e.preventDefault(), drop.classList.add('over'));
    drop.ondragleave = () => drop.classList.remove('over');
    drop.ondrop = (e) => (e.preventDefault(), add(e.dataTransfer!.files));
    $('#pick').onclick = () => $('#file').click();
    $<HTMLInputElement>('#file').onchange = (e) => add((e.target as HTMLInputElement).files!);
  }
  if (vrec) {
    $<HTMLVideoElement>('#live').srcObject = vrec.stream;
    $('#stopVideo').onclick = () => vrec?.rec.stop();
  }
  if ($('#recCamera')) $('#recCamera').onclick = () => startVideo('camera');
  if ($('#recScreen')) $('#recScreen').onclick = () => startVideo('screen');
  if ($('#optMic')) $<HTMLInputElement>('#optMic').onchange = (e) => (recOpts.mic = (e.target as HTMLInputElement).checked);
  if ($('#optSys')) $<HTMLInputElement>('#optSys').onchange = (e) => (recOpts.sys = (e.target as HTMLInputElement).checked);
  main.querySelectorAll<HTMLButtonElement>('[data-see-video]').forEach((b) => (b.onclick = () => {
    const i = Number(b.dataset.seeVideo);
    const slot = $(`[data-video-slot="${i}"]`);
    slot.innerHTML = slot.innerHTML ? '' : `<video controls autoplay src="${fileUrl(p.videos[i].file)}" style="max-height:480px;max-width:100%;background:#000"></video>`;
  }));
  main.querySelectorAll<HTMLButtonElement>('[data-remove]').forEach((b) => (b.onclick = () => act('removeVideo', Number(b.dataset.remove))));

  // Phase 2
  const intent = $<HTMLTextAreaElement>('#intent');
  if (intent) {
    const sync = () => ((p.intent = { text: intent.value, targetSec: Number($<HTMLSelectElement>('#target').value), tone: $<HTMLInputElement>('#tone').value }), save());
    intent.onchange = $('#target').onchange = $('#tone').onchange = sync;
    const btn = $<HTMLButtonElement>('#recIntent');
    btn.onclick = () => toggleRecord(btn, (bytes) => act('recordIntent', bytes));
  }

  // Phase 3
  const st = p.story;
  if ($('#makeStory')) $('#makeStory').onclick = () => act('makeStory');
  if (st) {
    const edit = (fn: () => void) => (fn(), save().then(render));
    main.querySelectorAll<HTMLSelectElement>('[data-crop]').forEach((s) => (s.onchange = () => edit(() => (st.segments[Number(s.dataset.crop)].crop = s.value as never))));
    main.querySelectorAll<HTMLInputElement>('[data-line]').forEach((i) => (i.onchange = () => edit(() => (st.lines[Number(i.dataset.line)].text = i.value))));
    main.querySelectorAll<HTMLButtonElement>('[data-up]').forEach((b) => (b.onclick = () => edit(() => moveSegment(Number(b.dataset.up), -1))));
    main.querySelectorAll<HTMLButtonElement>('[data-del]').forEach((b) => (b.onclick = () => edit(() => moveSegment(Number(b.dataset.del), 0))));
    main.querySelectorAll<HTMLButtonElement>('[data-play]').forEach((b) => (b.onclick = () => play(Number(b.dataset.play))));
    if ($('#preview') && st.segments.length) cue(Math.min(previewSeg, st.segments.length - 1));
  }

  // Phase 4
  main.querySelectorAll<HTMLButtonElement>('[data-rec]').forEach((b) => (b.onclick = () => toggleRecord(b, async (bytes) => {
    busyLine = Number(b.dataset.rec);
    render();
    try { await act('recordTake', busyLine, bytes); } finally { busyLine = -1; render(); }
  })));
  main.querySelectorAll<HTMLInputElement>('[data-choose]').forEach((r) => (r.onchange = () => {
    const [li, ti] = r.dataset.choose!.split(':').map(Number);
    p.chosen[li] = { take: ti, reason: '' };
    save().then(render);
  }));
  if ($('#pickTakes')) $('#pickTakes').onclick = () => act('pickTakes');
  main.querySelectorAll<HTMLButtonElement>('[data-del-take]').forEach((b) => (b.onclick = async () => {
    const [li, ti] = b.dataset.delTake!.split(':').map(Number);
    if (await act('deleteTake', li, ti)) setStatus('Take apagado (está no Lixo, se precisares de o recuperar).');
  }));
  main.querySelectorAll<HTMLButtonElement>('[data-remove-line]').forEach((b) => (b.onclick = () => {
    const li = Number(b.dataset.removeLine);
    const n = p.takes[li]?.length ?? 0;
    if (confirm(`Remover a frase "${p.story!.lines[li].text}" do vídeo?${n ? ` Os ${n} take(s) gravados vão para o Lixo.` : ''}`)) act('removeLine', li);
  }));

  // Phase 5
  if ($('#export')) $('#export').onclick = async () => {
    const out = await act('export');
    if (out) setStatus('Exportado: ' + out);
  };
  main.querySelectorAll<HTMLInputElement>('[data-meta]').forEach((i) => (i.onchange = () => {
    const st = p.story!;
    if (i.dataset.meta === 'hashtags') st.hashtags = i.value.split(/\s+/).filter(Boolean).map((h) => '#' + h.replace(/^#+/, ''));
    else st[i.dataset.meta as 'title' | 'description'] = i.value;
    save();
  }));
  main.querySelectorAll<HTMLButtonElement>('[data-copy]').forEach((b) => (b.onclick = async () => {
    await navigator.clipboard.writeText($<HTMLInputElement>(`[data-meta="${b.dataset.copy}"]`).value);
    setStatus('Copiado.');
  }));

  if ($('#goNarr')) $('#goNarr').onclick = () => ((tab = 3), render());
  if ($('#stage')) Promise.all([api.call<Settings>('getSettings'), api.call<ProjectInfo[]>('listProjects')]).then(([s, list]) => {
    if (!$('#stage')) return; // user left the screen meanwhile
    if (list.find((x) => x.dir === p.dir)?.exported) {
      // exported: the real short takes the stage, the caption mock shrinks into the options card
      $('#stage').innerHTML = `<video class="vertical" controls src="${shortUrl(p.dir)}"></video>`;
      $('#export').textContent = 'Exportar de novo';
      $('#saveSlot').innerHTML = '<button class="btn ghost big" data-save>Guardar vídeo…</button>';
      wireSave($('[data-save]', $('#saveSlot')), p.dir);
    }
    showCaptions(s.captions, !!list.find((x) => x.dir === p.dir)?.exported);
  });

  // Settings
  if ($('#settings')) api.call<Settings>('getSettings').then(showSettings);

  // Projects
  if ($('#projList')) {
    const name = $<HTMLInputElement>('#projName');
    name.onchange = () => ((p.name = name.value), save().then(render));
    $('#newProj').onclick = async () => ((await act('newProject')) && ((tab = 0), render()));
    api.call<ProjectInfo[]>('listProjects').then(showProjects);
  }
}

function showProjects(list: ProjectInfo[]) {
  const box = $('#projList');
  if (!box) return;
  box.innerHTML = list.map((x, i) => {
    const open = x.dir === p.dir;
    return `
    <div class="card row ${open ? 'chosen' : ''}">
      <div><strong>${esc(x.name)}</strong>${open ? ' <span class="muted">(aberto)</span>' : ''}<br>
        <span class="muted">${new Date(x.updated).toLocaleString('pt-PT')} · ${x.videos} vídeo${x.videos === 1 ? '' : 's'}${x.exported ? ' · ✓ exportado' : ''}</span></div>
      <span style="flex:1"></span>
      ${x.exported ? `<button class="btn ghost" data-see="${i}">▶ Ver vídeo</button>` : ''}
      ${open ? '' : `<button class="btn" data-open="${i}">Abrir</button>`}
      <button class="btn ghost" data-trash="${i}">Apagar</button>
    </div>
    <div data-short="${i}"></div>`;
  }).join('') || '<p class="muted">Ainda não há projetos.</p>';
  box.querySelectorAll<HTMLButtonElement>('[data-open]').forEach((b) => (b.onclick = async () => {
    if (await act('openProject', list[Number(b.dataset.open)].dir)) ((tab = 0), render());
  }));
  box.querySelectorAll<HTMLButtonElement>('[data-see]').forEach((b) => (b.onclick = () => {
    const slot = $(`[data-short="${b.dataset.see}"]`, box);
    if (slot.innerHTML) slot.innerHTML = '';
    else showShort(slot, list[Number(b.dataset.see)].dir);
  }));
  box.querySelectorAll<HTMLButtonElement>('[data-trash]').forEach((b) => (b.onclick = () => {
    const x = list[Number(b.dataset.trash)];
    if (confirm(`Mover "${x.name}" para o Lixo? Podes recuperá-lo de lá.`)) act('deleteProject', x.dir);
  }));
}

// Caption look: form + a small live mock of the 1080x1920 frame (CSS approximation of the ASS style).
function showCaptions(c: CaptionStyle, exported = false) {
  const box = $('#captions');
  if (!box) return;
  const opt = (v: string, label: string, cur: unknown) => `<option value="${v}" ${String(cur) === v ? 'selected' : ''}>${label}</option>`;
  box.innerHTML = `
    <h3 style="margin-top:0">Legendas</h3>
    <div class="row" style="align-items:flex-start;gap:24px">
      <div class="form-grid">
        <label for="cFont">Letra</label><select id="cFont">${CAPTION_FONTS.map((f) => opt(f, f, c.font)).join('')}</select>
        <label for="cSize">Tamanho</label><select id="cSize">${[[56, 'Pequeno'], [76, 'Médio'], [96, 'Grande'], [120, 'Enorme']].map(([v, l]) => opt(String(v), String(l), c.size)).join('')}</select>
        <label for="cColor">Cor do texto</label><input type="color" id="cColor" value="${c.color}">
        <label for="cHi">Cor da palavra dita</label><input type="color" id="cHi" value="${c.highlight}">
        <label for="cPos">Posição</label><select id="cPos">${opt('top', 'Em cima', c.position)}${opt('middle', 'Ao meio', c.position)}${opt('bottom', 'Em baixo', c.position)}</select>
        <label for="cWords">Palavras de cada vez</label><select id="cWords">${[1, 2, 3, 4].map((n) => opt(String(n), String(n), c.words)).join('')}</select>
        <label for="cBox">Fundo escuro</label><input type="checkbox" id="cBox" ${c.box ? 'checked' : ''}>
        <label for="cUpper">Maiúsculas</label><input type="checkbox" id="cUpper" ${c.upper ? 'checked' : ''}>
      </div>
    </div>
    ${exported ? '<p class="muted" style="margin:14px 0 6px">Como ficam (exporta de novo para aplicar):</p><div id="capMock" class="mock" style="width:150px"></div>' : ''}`;
  if (exported) $('#stage #capMock')?.remove();
  // a real frame of the first segment behind the mock, so colours are judged against the footage
  const g = p.story?.segments[0];
  const frame = g && `${p.dir.replace(/[\\/]$/, '')}/frames/${g.video}/f_0001.jpg`;
  if (frame) $('#capMock').style.backgroundImage = `url("${fileUrl(frame)}"), linear-gradient(#5b7d6b, #2f4a3c)`;
  if (g) $('#capMock').style.backgroundPosition = `${{ left: 0, center: 50, right: 100 }[g.crop]}% 50%`;
  const read = (): CaptionStyle => ({
    font: $<HTMLSelectElement>('#cFont').value as CaptionStyle['font'],
    size: Number($<HTMLSelectElement>('#cSize').value),
    color: $<HTMLInputElement>('#cColor').value,
    highlight: $<HTMLInputElement>('#cHi').value,
    position: $<HTMLSelectElement>('#cPos').value as CaptionStyle['position'],
    words: Number($<HTMLSelectElement>('#cWords').value),
    box: $<HTMLInputElement>('#cBox').checked,
    upper: $<HTMLInputElement>('#cUpper').checked,
  });
  const mock = () => {
    const s = read();
    const m = $('#capMock');
    const k = m.clientWidth / 1080;
    m.style.justifyContent = { top: 'flex-start', middle: 'center', bottom: 'flex-end' }[s.position];
    const pad = { top: 320, middle: 0, bottom: 560 }[s.position] * k;
    const sample = ['Hoje', 'vamos', 'fazer', 'arroz'].slice(0, s.words);
    const hi = Math.min(1, sample.length - 1);
    const look = s.box
      ? `background:#181818;padding:${2 * k * 7}px ${3 * k * 7}px`
      : `text-shadow:${[[-1, -1], [1, -1], [-1, 1], [1, 1]].map(([x, y]) => `${x * Math.max(1, 7 * k)}px ${y * Math.max(1, 7 * k)}px 0 #000`).join(',')}`;
    m.innerHTML = `<div style="margin:${pad}px 0;text-align:center;font-family:'${s.font}';font-weight:${s.font === 'Arial Black' || s.font === 'Impact' ? 400 : 700};font-size:${s.size * k}px;line-height:1.15;color:${s.color};${look}">${sample
      .map((w, i) => (i === hi ? `<span style="color:${s.highlight};font-size:${s.box ? 100 : 112}%">${s.upper ? w.toUpperCase() : w}</span>` : s.upper ? w.toUpperCase() : w))
      .join(' ')}</div>`;
  };
  mock();
  window.onresize = () => $('#capMock') && mock(); // the stage mock scales with the window
  box.querySelectorAll<HTMLInputElement>('select, input').forEach((el) => {
    el.oninput = mock; // live while dragging a colour
    el.onchange = () => (mock(), api.call('setCaptions', read()).catch((e: Error) => setStatus(e.message, true)));
  });
}

// Exported short: player + save button, so nobody has to dig through the projects folder.
const shortUrl = (dir: string) => fileUrl(dir.replace(/[\\/]$/, '') + '/short.mp4') + '?' + Date.now(); // query defeats the cache after a re-export

function wireSave(btn: HTMLElement, dir: string) {
  btn.onclick = async () => {
    const out = await api.call<string>('saveShort', dir).catch((e: Error) => (setStatus(e.message, true), ''));
    if (out) setStatus('Guardado em ' + out);
  };
}

function showShort(slot: HTMLElement, dir: string) {
  slot.innerHTML = `
    <div class="card row" style="align-items:flex-end">
      <video class="vertical" controls src="${shortUrl(dir)}" style="height:480px"></video>
      <button class="btn" data-save>Guardar vídeo…</button>
    </div>`;
  wireSave($('[data-save]', slot), dir);
}

// Reorders (dir -1) or deletes (dir 0) a segment and keeps line → segment links pointing at the same segment.
function moveSegment(i: number, dir: -1 | 0) {
  const st = p.story!;
  const order = st.segments.map((_, k) => k);
  if (dir === 0) order.splice(i, 1);
  if (dir === 0 && st.introAt !== undefined && i < st.introAt) st.introAt--; // the intro stays after the same footage
  else if (i > 0) [order[i - 1], order[i]] = [order[i], order[i - 1]];
  st.segments = order.map((k) => st.segments[k]);
  const keep = st.lines.map((l) => order.indexOf(l.segment));
  p.takes = p.takes.filter((_, li) => keep[li] >= 0);
  p.chosen = p.chosen.filter((_, li) => keep[li] >= 0);
  st.lines = st.lines.map((l, li) => ({ ...l, segment: keep[li] })).filter((l) => l.segment >= 0);
}

// Loads segment i into the 9:16 preview, cropped like the export (object-position = the crop's x).
function cue(i: number) {
  previewSeg = i;
  const g = p.story!.segments[i];
  const v = $<HTMLVideoElement>('#preview');
  const src = fileUrl(p.videos[g.video].file);
  if (v.getAttribute('src') !== src) v.src = src;
  v.currentTime = g.start;
  v.style.objectPosition = `${{ left: 0, center: 50, right: 100 }[g.crop]}% 50%`;
  v.ontimeupdate = () => v.currentTime >= g.end && v.pause();
  $('#previewInfo').textContent = `#${i} · Vídeo ${g.video} · ${sec(g.start)} → ${sec(g.end)}`;
  main.querySelectorAll('[data-seg]').forEach((c) => c.classList.toggle('chosen', Number((c as HTMLElement).dataset.seg) === i));
  return v;
}
const play = (i: number) => cue(i).play();

function showSettings(s: Settings) {
  const box = $('#settings');
  box.innerHTML = `
    <p>Gasto este mês: <strong>${s.spent.usd.toFixed(3)} $</strong> de <strong>${s.capUsd} $</strong></p>
    <p class="row"><label>Limite mensal ($) <input id="cap" type="number" min="0" step="1" value="${s.capUsd}"></label></p>
    <p class="row"><label>Chave da API ${s.hasKey ? '(já configurada)' : ''} <input id="key" type="password" placeholder="sk-ant-..." size="40" autocomplete="off"></label></p>
    <button class="btn" id="saveSettings">Guardar</button>
    ${(['intro', 'outro'] as const).map((k) => `
    <p class="row">${k === 'intro' ? 'Intro (o Shorts escolhe onde entra, em regra depois do gancho)' : 'Vídeo final (fecha cada short)'}: <strong>${s[k] ? esc(s[k].split(/[\\/]/).pop()!) : 'nenhum'}</strong>
      <button class="btn" data-pick="${k}">Escolher vídeo</button>
      ${s[k] ? `<button class="btn" data-clear="${k}">Remover</button>` : ''}
      <input type="file" id="file-${k}" accept="video/*" hidden></p>`).join('')}
    <p class="muted">Define também um limite de gastos na consola onde criaste a chave da API: é esse o limite que conta de facto.</p>`;
  $('#saveSettings').onclick = async () => {
    const r = await act('setSettings', Number($<HTMLInputElement>('#cap').value), $<HTMLInputElement>('#key').value || undefined);
    if (r) setStatus('Definições guardadas.');
  };
  // act re-renders, which reloads the settings
  box.querySelectorAll<HTMLButtonElement>('[data-pick]').forEach((b) => {
    const input = $<HTMLInputElement>(`#file-${b.dataset.pick}`);
    b.onclick = () => input.click();
    input.onchange = () => input.files?.[0] && act('setClip', b.dataset.pick, api.pathOf(input.files[0]));
  });
  box.querySelectorAll<HTMLButtonElement>('[data-clear]').forEach((b) => (b.onclick = () => act('setClip', b.dataset.clear)));
}

document.querySelectorAll<HTMLButtonElement>('nav [data-tab]').forEach((b) => (b.onclick = () => ((tab = Number(b.dataset.tab)), render())));
api.call('load').then((r) => ((p = r), render()));
