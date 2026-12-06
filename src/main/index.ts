import fs from 'node:fs';
import path from 'node:path';
import { autoUpdater } from 'electron-updater';
import { app, BrowserWindow, desktopCapturer, dialog, ipcMain, Menu, session, shell, systemPreferences } from 'electron';
import { MAX_SEC, type Project, type ProjectInfo, type Status, type Video } from '../types';
import { getSettings, makeStory, pickTakes, setCaptions, setClip, setSettings } from './ai';
import { exportShort, measure, probe, toMp4, toWav, transcribe } from './media';
import { afterTakeDeleted } from './text';

let win: BrowserWindow;
const status: Status = (text, pct) => win.webContents.send('status', text, pct);
const projectsDir = () => path.join(app.getPath('userData'), 'projects');
const saveProject = (p: Project) => fs.writeFileSync(path.join(p.dir, 'project.json'), JSON.stringify(p, null, 2));

const DEFAULT_NAME = 'Projeto sem nome';

function newProject(): Project {
  const dir = path.join(projectsDir(), new Date().toISOString().replace(/[:.]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  const p: Project = { dir, name: DEFAULT_NAME, videos: [], intent: { text: '', targetSec: 30, tone: 'enérgico e próximo' }, takes: [], chosen: [] };
  saveProject(p);
  return p;
}

function readProject(dir: string): Project {
  const p = JSON.parse(fs.readFileSync(path.join(dir, 'project.json'), 'utf8')) as Project;
  return { ...p, dir, name: p.name ?? p.story?.title ?? DEFAULT_NAME }; // projects from before names existed
}

function listProjects(): ProjectInfo[] {
  if (!fs.existsSync(projectsDir())) return [];
  return fs.readdirSync(projectsDir())
    .map((d) => path.join(projectsDir(), d))
    .flatMap((dir) => {
      try {
        const p = readProject(dir);
        const updated = fs.statSync(path.join(dir, 'project.json')).mtimeMs;
        return [{ dir, name: p.name, updated, videos: p.videos.length, exported: fs.existsSync(path.join(dir, 'short.mp4')) }];
      } catch {
        return []; // folder without a readable project.json
      }
    })
    .sort((a, b) => b.updated - a.updated);
}

// Paths come from the renderer: only folders directly inside our projects folder are accepted.
function ownProject(dir: string): string {
  const resolved = path.resolve(dir);
  if (path.dirname(resolved) !== path.resolve(projectsDir()) || !fs.existsSync(path.join(resolved, 'project.json')))
    throw new Error('Projeto inválido');
  return resolved;
}

const lastProject = (): Project => {
  const last = listProjects()[0];
  return last ? readProject(last.dir) : newProject();
};

// The renderer sends the whole project back; only fields it may edit are taken, dir stays ours.
function merge(cur: Project, next: Project): Project {
  return { ...cur, name: next.name.trim() || cur.name,
    intent: { ...next.intent, targetSec: Math.min(MAX_SEC, Math.max(5, Number(next.intent.targetSec) || 30)) },
    story: next.story, chosen: next.chosen };
}

let project: Project;

async function recordingToTake(bytes: ArrayBuffer, name: string) {
  const webm = path.join(project.dir, name + '.webm');
  const wav = path.join(project.dir, name + '.wav');
  fs.writeFileSync(webm, Buffer.from(bytes));
  status('A preparar a gravação', 0);
  await toWav(webm, wav);
  const words = await transcribe(wav, status, (pct) => status('A transcrever a gravação', pct));
  return { file: wav, words, ...(await measure(wav)) };
}

// Recordings go to the Trash (recoverable); the webm next to the wav goes with it.
async function trashTake(wav: string) {
  for (const f of [wav, wav.replace(/\.wav$/, '.webm')]) if (fs.existsSync(f)) await shell.trashItem(f);
}

const mmss = (s: number) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;

async function addVideos(files: string[]) {
  const fresh = files.filter((f) => !project.videos.some((v) => v.file === f));
  const infos = new Map<string, Awaited<ReturnType<typeof probe>>>();
  for (const f of fresh) infos.set(f, await probe(f));
  const tooLong = fresh.filter((f) => infos.get(f)!.duration > MAX_SEC + 0.5);
  const todo = fresh.filter((f) => !tooLong.includes(f));
  if (tooLong.length) {
    const list = tooLong.map((f) => `${path.basename(f)} (${mmss(infos.get(f)!.duration)})`).join(', ');
    const msg = `Vídeos com mais de 5 min não são importados: ${list}. Corta-os antes de os importar.`;
    if (!todo.length) throw new Error(msg);
    win.webContents.send('warn', msg); // the others still get imported
  }
  for (const [i, file] of todo.entries()) {
    // Overall bar across all files: audio extraction is ~20% of a file's time, transcription ~80%.
    const label = `Vídeo ${i + 1} de ${todo.length} (${path.basename(file)})`;
    const overall = (frac: number) => ((i + frac) / todo.length) * 100;
    status(`${label}: a ler`, overall(0));
    const info = infos.get(file)!;
    let words: Video['words'] = [];
    if (info.hasAudio) {
      const wav = path.join(project.dir, `video${project.videos.length}.wav`);
      await toWav(file, wav, (sec) => status(`${label}: a extrair o áudio`, overall(0.2 * Math.min(1, sec / info.duration))));
      words = await transcribe(wav, status, (pct) => status(`${label}: a transcrever ${pct}%`, overall(0.2 + 0.8 * (pct / 100))));
    }
    project.videos.push({ ...info, words });
    saveProject(project);
  }
  return project;
}

let screenSource = ''; // desktopCapturer id picked in the renderer (Windows/Linux)
const handlers: Record<string, (...a: any[]) => unknown> = {
  load: () => project,
  newProject: () => (project = newProject()),
  update: (p: Project) => (saveProject((project = merge(project, p))), project),

  listProjects,
  openProject: (dir: string) => (project = readProject(ownProject(dir))),
  deleteProject: async (dir: string) => {
    const target = ownProject(dir);
    await shell.trashItem(target); // to the Trash, so it can be recovered
    if (path.resolve(project.dir) === target) project = lastProject();
    return project;
  },

  addVideos,
  // Camera or screen recording (webm from MediaRecorder) → mp4 in the project → imported like a dropped file.
  saveVideo: async (bytes: ArrayBuffer, kind: 'camera' | 'screen') => {
    const base = path.join(project.dir, `${kind === 'camera' ? 'camara' : 'ecra'}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
    fs.writeFileSync(base + '.webm', Buffer.from(bytes));
    await toMp4(base + '.webm', base + '.mp4', (sec) => status(`A guardar a gravação (${Math.round(sec)} s convertidos)`));
    fs.rmSync(base + '.webm');
    return addVideos([base + '.mp4']);
  },
  // Windows/Linux have no OS picker: the renderer shows these and sends back the chosen id. macOS uses its own picker.
  screenSources: async () =>
    process.platform === 'darwin' ? [] :
      (await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 320, height: 180 } }))
        .map((s) => ({ id: s.id, name: s.name, thumb: s.thumbnail.toDataURL() })),
  setScreenSource: (id: string) => void (screenSource = String(id)),
  askCamera: () => process.platform !== 'darwin' || systemPreferences.askForMediaAccess('camera'),
  removeVideo: (i: number) => {
    project.videos.splice(i, 1);
    project.story = undefined; // segment indexes would point at the wrong video
    saveProject(project);
    return project;
  },

  recordIntent: async (bytes: ArrayBuffer) => {
    const take = await recordingToTake(bytes, 'intent');
    project.intent.text = take.words.map((w) => w.text).join(' ');
    saveProject(project);
    return project;
  },

  makeStory: async () => {
    if (!project.videos.length) throw new Error('Importa primeiro os vídeos.');
    status('O Shorts está a ver os vídeos e a criar a história...');
    project.story = await makeStory(project);
    if (project.name === DEFAULT_NAME) project.name = project.story.title;
    project.takes = project.story.lines.map(() => []);
    project.chosen = project.story.lines.map(() => ({ take: -1, reason: '' }));
    saveProject(project);
    return project;
  },

  recordTake: async (line: number, bytes: ArrayBuffer) => {
    if (!project.story?.lines[line]) throw new Error('Linha inexistente');
    project.takes[line] ??= [];
    // timestamped name: indexes shift when takes or lines are deleted, and a reused name would overwrite a kept take
    project.takes[line].push(await recordingToTake(bytes, `line${line}_${Date.now()}`));
    if (!(project.chosen[line]?.take >= 0)) project.chosen[line] = { take: project.takes[line].length - 1, reason: '' }; // first take counts until another is picked
    saveProject(project);
    return project;
  },

  deleteTake: async (line: number, take: number) => {
    const t = project.takes[line]?.[take];
    if (!t) throw new Error('Take inexistente');
    await trashTake(t.file);
    project.takes[line].splice(take, 1);
    if (project.chosen[line]) project.chosen[line] = afterTakeDeleted(project.chosen[line], take);
    saveProject(project);
    return project;
  },

  // Drops a narration line from the short, with its recordings.
  removeLine: async (line: number) => {
    if (!project.story?.lines[line]) throw new Error('Linha inexistente');
    for (const t of project.takes[line] ?? []) await trashTake(t.file);
    project.story.lines.splice(line, 1);
    project.takes.splice(line, 1);
    project.chosen.splice(line, 1);
    saveProject(project);
    return project;
  },

  pickTakes: async () => {
    status('O Shorts está a ouvir os takes...');
    project.chosen = await pickTakes(project);
    saveProject(project);
    return project;
  },

  export: async () => {
    return exportShort(project, status, getSettings()); // the Export screen shows it, no need to open the folder
  },

  // Copies a project's exported short to where the user picks (default: Downloads).
  saveShort: async (dir: string) => {
    const src = path.join(ownProject(dir), 'short.mp4');
    if (!fs.existsSync(src)) throw new Error('Este projeto ainda não tem vídeo exportado.');
    const name = readProject(dir).name.replace(/[\\/:*?"<>|]/g, '').trim() || 'short';
    const r = await dialog.showSaveDialog(win, {
      defaultPath: path.join(app.getPath('downloads'), name + '.mp4'),
      filters: [{ name: 'Vídeo MP4', extensions: ['mp4'] }],
    });
    if (r.canceled || !r.filePath) return '';
    fs.copyFileSync(src, r.filePath);
    return r.filePath;
  },

  getSettings,
  // The user chose to update: download, then the installer replaces the app and reopens it.
  installUpdate: async () => {
    await autoUpdater.downloadUpdate();
    autoUpdater.quitAndInstall(true, true);
  },
  setSettings: (cap: number, key?: string) => (setSettings(cap, key), getSettings()),
  setCaptions: (c: unknown) => (setCaptions(c && typeof c === 'object' ? c : {}), getSettings()),
  setClip: async (kind: 'intro' | 'outro', file?: string) => {
    if (kind !== 'intro' && kind !== 'outro') throw new Error('Tipo de vídeo inválido');
    if (file) await probe(file); // throws a clear message if it is not a video
    setClip(kind, file);
    return getSettings();
  },
};

app.whenReady().then(async () => {
  if (process.platform === 'darwin') await systemPreferences.askForMediaAccess('microphone');
  project = lastProject();
  // No default Electron menu. macOS keeps only the app and Edit menus: without Edit, Cmd+C/V/Z stop working in text fields.
  Menu.setApplicationMenu(process.platform === 'darwin' ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }]) : null);
  // Screen recording: the OS picker (macOS 15+) lets the user choose a screen or window; elsewhere the source the
  // renderer picked (screenSources), falling back to the first screen if that window has since closed.
  session.defaultSession.setDisplayMediaRequestHandler(
    (req, cb) => desktopCapturer.getSources({ types: ['screen', 'window'] }).then((s) => cb({
      video: s.find((x) => x.id === screenSource) ?? s.find((x) => x.id.startsWith('screen:')) ?? s[0],
      // Windows can capture everything the computer plays (game, music...); not supported on macOS here.
      ...(req.audioRequested && process.platform === 'win32' ? { audio: 'loopback' as const } : {}),
    })),
    { useSystemPicker: true },
  );
  for (const [name, fn] of Object.entries(handlers)) {
    ipcMain.handle(name, async (_e, ...args) => {
      try {
        return { ok: await fn(...args) };
      } catch (e) {
        status('');
        return { error: e instanceof Error ? e.message : String(e) };
      }
    });
  }
  win = new BrowserWindow({
    width: 1200,
    height: 820,
    webPreferences: { preload: path.join(__dirname, '..', 'preload.js') },
  });
  win.loadFile(path.join(__dirname, '..', 'index.html'));
  // Updates from the GitHub Releases (Windows installer only): the app only says a new version exists;
  // nothing is downloaded or installed until the user clicks.
  if (app.isPackaged && process.platform === 'win32') {
    autoUpdater.autoDownload = false;
    autoUpdater.on('update-available', (u) => win.webContents.send('update', u.version));
    autoUpdater.on('download-progress', (d) => status('A descarregar a nova versão', d.percent));
    win.webContents.once('did-finish-load', () => autoUpdater.checkForUpdates().catch(() => {})); // offline: just no notice
  }
});

app.on('window-all-closed', () => app.quit());
