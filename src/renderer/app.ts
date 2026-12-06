import { MAX_SEC, type Project, type ProjectInfo, type Settings } from '../types';

declare const api: {
  call<T = Project>(name: string, ...args: unknown[]): Promise<T>;
  pathOf(f: File): string;
  onStatus(cb: (text: string, pct?: number) => void): void;
  onWarn(cb: (text: string) => void): void;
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

function setStatus(s: string, error = false, pct?: number) {
  statusText.textContent = s;
  $('#status').classList.toggle('error', error);
  statusBar.hidden = pct === undefined;
  if (pct !== undefined) statusBar.value = pct;
}
api.onStatus((s, pct) => setStatus(s, false, pct));
let warning = ''; // shown when the current call finishes, instead of clearing the footer
api.onWarn((w) => (warning = w));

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
  rec = new MediaRecorder(stream);
  rec.ondataavailable = (e) => chunks.push(e.data);
  rec.onstop = async () => {
    stream.getTracks().forEach((t) => t.stop());
    rec = null;
    done(await new Blob(chunks).arrayBuffer());
  };
  rec.start();
  btn.textContent = '■ Parar';
  btn.classList.add('rec');
}

// ---------- Video recording: camera, or screen + microphone ----------
type Kind = 'camera' | 'screen';
let vrec: { rec: MediaRecorder; stream: MediaStream; kind: Kind; t0: number } | null = null;
let timer = 0;

async function startVideo(kind: Kind) {
  try {
    let stream: MediaStream;
    if (kind === 'camera') {
      await api.call('askCamera');
      stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: true });
    } else {
      const screen = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: false });
      const mic = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream = new MediaStream([...screen.getVideoTracks(), ...mic.getAudioTracks()]);
      screen.getVideoTracks()[0].onended = () => vrec?.rec.state === 'recording' && vrec.rec.stop(); // OS "stop sharing"
    }
    const mimeType = ['video/webm;codecs=vp9,opus', 'video/webm'].find((m) => MediaRecorder.isTypeSupported(m));
    const chunks: Blob[] = [];
    const rec = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 8_000_000 });
    rec.ondataavailable = (e) => chunks.push(e.data);
    rec.onstop = async () => {
      stream.getTracks().forEach((t) => t.stop());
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
        <div class="row"><span class="dot"></span><strong>A gravar ${vrec.kind === 'camera' ? 'com a câmara' : 'o ecrã + microfone'}</strong>
          <span id="recTime">00:00 / 05:00</span><span style="flex:1"></span><button class="btn rec" id="stopVideo">■ Parar e guardar</button></div>
        <p><video id="live" class="live" muted autoplay playsinline></video></p>
      </div>` : `
      <div class="drop" id="drop" tabindex="0">Larga os vídeos aqui<br><span class="muted">ou</span> <button class="btn ghost" id="pick">Escolher ficheiros</button></div>
      <div class="row" style="margin-top:12px">
        <button class="btn ghost" id="recCamera">● Gravar com a câmara</button>
        <button class="btn ghost" id="recScreen">● Gravar o ecrã + microfone</button>
      </div>`}
    <input type="file" id="file" accept="video/*" multiple hidden>
    ${p.videos.map((v, i) => `
      <div class="card row">
        <strong>Vídeo ${i}</strong> ${esc(v.file.split(/[\\/]/).pop()!)}
        <span class="muted">${sec(v.duration)} · ${v.width}×${v.height} · ${v.words.length ? v.words.length + ' palavras' : 'sem fala'}</span>
        <span style="flex:1"></span><button class="btn ghost" data-remove="${i}">Remover</button>
      </div>`).join('')}`,

  () => `
    <h2>2. Intenção</h2>
    <p class="help">Diz por palavras o que queres que o vídeo seja. Ex.: "Sou eu a explicar a receita de arroz doce da minha avó, quero que dê vontade de fazer."</p>
    <div class="row"><button class="btn" id="recIntent">● Gravar intenção</button><span class="muted">ou escreve:</span></div>
    <p><textarea id="intent" aria-label="Intenção">${esc(p.intent.text)}</textarea></p>
    <div class="row">
      <label>Duração <select id="target">${[15, 30, 45, 60, 90, 120, 180, 240, MAX_SEC].map((s) => `<option value="${s}" ${s === p.intent.targetSec ? 'selected' : ''}>${s < 60 ? s + ' s' : s / 60 + ' min'}</option>`).join('')}</select></label>
      <label>Tom <input id="tone" value="${esc(p.intent.tone)}"></label>
    </div>`,

  () => {
    const st = p.story;
    return `
    <h2>3. História</h2>
    <p class="help">O Claude vê as transcrições e imagens de amostra dos vídeos e escolhe os momentos.</p>
    <div class="row"><button class="btn" id="makeStory">${st ? 'Refazer história' : 'Criar história'}</button>${st ? `<strong>${esc(st.title)}</strong> <span class="muted">${sec(st.segments.reduce((s, g) => s + g.end - g.start, 0))}</span>` : ''}</div>
    ${st ? `<div class="grid"><div>
      ${st.segments.map((g, i) => `
        ${st.introAt === i ? '<div class="card muted">▶ Intro</div>' : ''}
        <div class="card">
          <div class="row"><strong>#${i}</strong> Vídeo ${g.video} · ${sec(g.start)} → ${sec(g.end)}
            <span style="flex:1"></span>
            <select data-crop="${i}" aria-label="Enquadramento">${(['left', 'center', 'right'] as const).map((c) => `<option value="${c}" ${c === g.crop ? 'selected' : ''}>${{ left: 'Esquerda', center: 'Centro', right: 'Direita' }[c]}</option>`).join('')}</select>
            <button class="btn ghost" data-play="${i}">▶</button>
            <button class="btn ghost" data-up="${i}" aria-label="Subir">↑</button>
            <button class="btn ghost" data-del="${i}" aria-label="Apagar">✕</button></div>
          <div class="muted">${esc(g.why)}</div>
          ${st.lines.map((l, li) => (l.segment === i ? `<input style="width:100%;margin-top:6px" data-line="${li}" value="${esc(l.text)}" aria-label="Narração ${li}">` : '')).join('')}
        </div>`).join('')}
      ${st.introAt === st.segments.length ? '<div class="card muted">▶ Intro</div>' : ''}
      </div><video id="preview" controls></video></div>` : ''}`;
  },

  () => {
    const lines = p.story?.lines ?? [];
    if (!lines.length) return `<h2>4. Narração</h2><p class="help">Cria primeiro a história (fase 3).</p>`;
    return `
    <h2>4. Narração</h2>
    <p class="help">Grava cada linha as vezes que quiseres. No fim o Claude escolhe o melhor take de cada uma.</p>
    ${lines.map((l, li) => `
      <div class="card">
        <div class="row"><strong>${li}.</strong> ${esc(l.text)}<span style="flex:1"></span><button class="btn" data-rec="${li}">● Gravar take</button></div>
        ${(p.takes[li] ?? []).map((t, ti) => `
          <div class="row card ${p.chosen[li]?.take === ti ? 'chosen' : ''}">
            <label><input type="radio" name="c${li}" data-choose="${li}:${ti}" ${p.chosen[li]?.take === ti ? 'checked' : ''}> Take ${ti}</label>
            <audio controls src="${fileUrl(t.file)}"></audio>
            <span class="muted">${sec(t.duration)} · ${t.lufs} LUFS · "${esc(t.words.map((w) => w.text).join(' '))}"</span>
          </div>`).join('')}
        ${p.chosen[li]?.reason ? `<div class="muted">Claude: ${esc(p.chosen[li].reason)}</div>` : ''}
      </div>`).join('')}
    <button class="btn" id="pickTakes">Escolher os melhores takes</button>`;
  },

  () => `
    <h2>5. Exportar</h2>
    <p class="help">Vídeo vertical 1080×1920 com a narração por cima, o som original a baixar quando falas, e legendas.</p>
    <button class="btn" id="export">Exportar MP4</button>
    <p class="muted">${p.story ? `${p.story.segments.length} segmentos · ${p.chosen.filter((c) => c.take >= 0).length}/${p.story.lines.length} linhas com take escolhido` : 'Sem história ainda.'}</p>`,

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
  }

  // Phase 4
  main.querySelectorAll<HTMLButtonElement>('[data-rec]').forEach((b) => (b.onclick = () => toggleRecord(b, (bytes) => act('recordTake', Number(b.dataset.rec), bytes))));
  main.querySelectorAll<HTMLInputElement>('[data-choose]').forEach((r) => (r.onchange = () => {
    const [li, ti] = r.dataset.choose!.split(':').map(Number);
    p.chosen[li] = { take: ti, reason: '' };
    save().then(render);
  }));
  if ($('#pickTakes')) $('#pickTakes').onclick = () => act('pickTakes');

  // Phase 5
  if ($('#export')) $('#export').onclick = async () => {
    const out = await act('export');
    if (out) setStatus('Exportado: ' + out);
  };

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
      ${open ? '' : `<button class="btn" data-open="${i}">Abrir</button>`}
      <button class="btn ghost" data-trash="${i}">Apagar</button>
    </div>`;
  }).join('') || '<p class="muted">Ainda não há projetos.</p>';
  box.querySelectorAll<HTMLButtonElement>('[data-open]').forEach((b) => (b.onclick = async () => {
    if (await act('openProject', list[Number(b.dataset.open)].dir)) ((tab = 0), render());
  }));
  box.querySelectorAll<HTMLButtonElement>('[data-trash]').forEach((b) => (b.onclick = () => {
    const x = list[Number(b.dataset.trash)];
    if (confirm(`Mover "${x.name}" para o Lixo? Podes recuperá-lo de lá.`)) act('deleteProject', x.dir);
  }));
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

function play(i: number) {
  const g = p.story!.segments[i];
  const v = $<HTMLVideoElement>('#preview');
  v.src = fileUrl(p.videos[g.video].file);
  v.currentTime = g.start;
  v.ontimeupdate = () => v.currentTime >= g.end && v.pause();
  v.play();
}

function showSettings(s: Settings) {
  const box = $('#settings');
  box.innerHTML = `
    <p>Gasto este mês: <strong>${s.spent.usd.toFixed(3)} $</strong> de <strong>${s.capUsd} $</strong></p>
    <p class="row"><label>Limite mensal ($) <input id="cap" type="number" min="0" step="1" value="${s.capUsd}"></label></p>
    <p class="row"><label>Chave da API ${s.hasKey ? '(já configurada)' : ''} <input id="key" type="password" placeholder="sk-ant-..." size="40" autocomplete="off"></label></p>
    <button class="btn" id="saveSettings">Guardar</button>
    ${(['intro', 'outro'] as const).map((k) => `
    <p class="row">${k === 'intro' ? 'Intro (o Claude escolhe onde entra, em regra depois do gancho)' : 'Vídeo final (fecha cada short)'}: <strong>${s[k] ? esc(s[k].split(/[\\/]/).pop()!) : 'nenhum'}</strong>
      <button class="btn" data-pick="${k}">Escolher vídeo</button>
      ${s[k] ? `<button class="btn" data-clear="${k}">Remover</button>` : ''}
      <input type="file" id="file-${k}" accept="video/*" hidden></p>`).join('')}
    <p class="muted">Define também um limite de gastos no workspace da chave na Claude Console: é esse que a Anthropic impõe.</p>`;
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
