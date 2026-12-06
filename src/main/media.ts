import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import type { Crop, Project, Settings, Status, Take, Video, Word } from '../types';
import { buildAss, wordsFromWhisper } from './text';

// Packaged apps keep the binary outside the asar archive.
const FFMPEG = (require('ffmpeg-static') as string).replace('app.asar', 'app.asar.unpacked');
const EXE = process.platform === 'win32' ? '.exe' : '';

function run(cmd: string, args: string[], cwd?: string, onStderr?: (chunk: string) => void): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd });
    let stdout = '', stderr = '';
    p.stdout.on('data', (d) => (stdout += d));
    p.stderr.on('data', (d) => ((stderr += d), onStderr?.(String(d))));
    p.on('error', reject);
    p.on('close', (code) => resolve({ stdout, stderr, code: code ?? -1 }));
  });
}

// onTime gets the seconds of output written so far, from FFmpeg's "time=" progress lines.
async function ffmpeg(args: string[], cwd?: string, onTime?: (sec: number) => void): Promise<string> {
  const r = await run(FFMPEG, ['-hide_banner', '-y', ...args], cwd, onTime && ((c) => {
    const m = [...c.matchAll(/time=(\d+):(\d+):([\d.]+)/g)].pop();
    if (m) onTime(Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]));
  }));
  if (r.code !== 0) throw new Error('FFmpeg falhou: ' + r.stderr.slice(-800));
  return r.stderr;
}

export async function probe(file: string): Promise<Omit<Video, 'words'>> {
  const { stderr } = await run(FFMPEG, ['-hide_banner', '-i', file]); // exits 1 without output: expected
  const d = stderr.match(/Duration: (\d+):(\d+):([\d.]+)/);
  const v = stderr.match(/Video: .*?, (\d{2,5})x(\d{2,5})/);
  if (!d || !v) throw new Error(`Não consegui ler o vídeo ${path.basename(file)}`);
  let [width, height] = [Number(v[1]), Number(v[2])];
  if (/rotation of -?90/.test(stderr)) [width, height] = [height, width]; // phone portrait videos
  return { file, duration: Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]), width, height, hasAudio: /Audio: /.test(stderr) };
}

// MediaRecorder webm has variable frame rate and no duration header: re-encode to a normal mp4.
export const toMp4 = (input: string, out: string, onTime?: (sec: number) => void) =>
  ffmpeg(['-i', input, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-r', '30', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k', out], undefined, onTime);

export const toWav = (input: string, out: string, onTime?: (sec: number) => void) =>
  ffmpeg(['-i', input, '-vn', '-ac', '1', '-ar', '16000', out], undefined, onTime);

// ---------- Whisper ----------
const MODELS = {
  speech: { file: 'ggml-small.bin', url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin' },
  // Voice activity detection: skips non-speech audio, where Whisper otherwise invents text.
  vad: { file: 'ggml-silero-v6.2.0.bin', url: 'https://huggingface.co/ggml-org/whisper-vad/resolve/main/ggml-silero-v6.2.0.bin' },
};

function whisperBin(): string {
  const candidates = [
    process.env.WHISPER_BIN,
    path.join(process.resourcesPath ?? '', 'bin', 'whisper-cli' + EXE),
    path.join(app.getAppPath(), 'bin', 'whisper-cli' + EXE),
  ];
  return candidates.find((c) => c && fs.existsSync(c)) ?? 'whisper-cli' + EXE; // else PATH (brew install whisper-cpp)
}

async function whisperModel(which: keyof typeof MODELS, status: Status): Promise<string> {
  const { file: name, url } = MODELS[which];
  const file = path.join(app.getPath('userData'), 'models', name);
  if (fs.existsSync(file)) return file;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  status('A descarregar o modelo de transcrição (só da primeira vez)', 0);
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`Download do modelo falhou (${res.status})`);
  const part = file + '.part';
  const out = fs.createWriteStream(part);
  const total = Number(res.headers.get('content-length')) || 0;
  let got = 0, lastPct = -1;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    got += chunk.length;
    if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
    const pct = total ? Math.floor((got / total) * 100) : 0;
    if (pct !== lastPct) status('A descarregar o modelo de transcrição (só da primeira vez)', (lastPct = pct));
  }
  await new Promise<void>((r, j) => out.end((e?: Error | null) => (e ? j(e) : r())));
  fs.renameSync(part, file); // only a complete download gets the real name
  return file;
}

// onPct gets Whisper's own progress (0–100), printed by -pp.
export async function transcribe(wav: string, status: Status, onPct?: (pct: number) => void): Promise<Word[]> {
  const model = await whisperModel('speech', status);
  const vad = await whisperModel('vad', status);
  onPct?.(0);
  const base = wav.replace(/\.wav$/, '');
  // Metal on Intel Macs is ~8x slower than the CPU path; Apple Silicon keeps the GPU.
  // shortcut: language fixed to Portuguese ('-l auto' misreads short Portuguese clips as Spanish); make it a setting if users speak other languages.
  const gpu = process.platform === 'darwin' && process.arch === 'x64' ? ['-ng'] : [];
  const r = await run(whisperBin(), ['-m', model, '-f', wav, '-l', 'pt', '-ml', '1', '-sow', '-oj', '-of', base, '-np', '-pp', '-sns', '--vad', '-vm', vad, ...gpu], undefined, (c) => {
    const m = [...c.matchAll(/progress =\s*(\d+)%/g)].pop();
    if (m) onPct?.(Number(m[1]));
  }).catch((e) => {
    throw new Error(`whisper-cli não encontrado. Instala com "brew install whisper-cpp" (Mac) ou põe o binário em bin/. (${e.message})`);
  });
  if (r.code !== 0) throw new Error('Whisper falhou: ' + r.stderr.slice(-500));
  return wordsFromWhisper(JSON.parse(fs.readFileSync(base + '.json', 'utf8')));
}

// ---------- Measurements ----------
export async function measure(wav: string): Promise<Pick<Take, 'duration' | 'lufs' | 'silence'>> {
  const log = await ffmpeg(['-i', wav, '-af', 'ebur128,silencedetect=n=-35dB:d=0.4', '-f', 'null', '-']);
  const lufs = [...log.matchAll(/I:\s+(-?[\d.]+) LUFS/g)].pop();
  const silence = [...log.matchAll(/silence_duration: ([\d.]+)/g)].reduce((s, m) => s + Number(m[1]), 0);
  const d = log.match(/Duration: (\d+):(\d+):([\d.]+)/);
  const duration = d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : 0;
  return { duration, lufs: lufs ? Number(lufs[1]) : -70, silence: Math.round(silence * 10) / 10 };
}

// Small frames so Claude can "see" footage without speech (e.g. cooking shots).
export async function frames(video: Video, dir: string, maxFrames: number): Promise<{ t: number; jpg: Buffer }[]> {
  const step = Math.max(2, video.duration / maxFrames);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  await ffmpeg(['-i', video.file, '-vf', `fps=1/${step},scale=384:-2`, '-q:v', '6', path.join(dir, 'f_%04d.jpg')]);
  return fs.readdirSync(dir).sort().map((f, i) => ({ t: Math.round(i * step * 10) / 10, jpg: fs.readFileSync(path.join(dir, f)) }));
}

// ---------- Export ----------
const CROP_X = { left: 0, center: 0.5, right: 1 } as const;

export async function exportShort(p: Project, status: Status, clips: Partial<Pick<Settings, 'intro' | 'outro' | 'captions'>> = {}): Promise<string> {
  const story = p.story;
  if (!story?.segments.length) throw new Error('Ainda não há história para exportar.');
  const inputs: string[] = [];
  const filters: string[] = [];
  const videoIn = p.videos.map((v) => (inputs.push('-i', v.file), inputs.length / 2 - 1));

  // Intro and outro are whole videos, cut into the sequence like segments.
  type Piece = { hasAudio: boolean; k: number; start: number; end: number; crop: Crop };
  const clip = async (file?: string): Promise<Piece | undefined> => {
    if (!file) return undefined;
    if (!fs.existsSync(file)) throw new Error(`O vídeo ${path.basename(file)} já não existe. Escolhe outro nas Definições.`);
    const v = await probe(file);
    inputs.push('-i', file);
    return { hasAudio: v.hasAudio, k: inputs.length / 2 - 1, start: 0, end: v.duration, crop: 'center' };
  };
  const [intro, outro] = [await clip(clips.intro), await clip(clips.outro)];
  const pieces: Piece[] = story.segments.map((s) => ({ hasAudio: p.videos[s.video].hasAudio, k: videoIn[s.video], start: s.start, end: s.end, crop: s.crop }));
  if (intro) pieces.splice(Math.min(Math.max(0, story.introAt ?? 0), pieces.length), 0, intro);
  if (outro) pieces.push(outro);

  // 1) cut, crop to 9:16 and concat; starts[] holds where each story segment begins in the output
  const starts: number[] = [];
  let t = 0;
  pieces.forEach((s, i) => {
    const len = s.end - s.start;
    if (s !== intro && s !== outro) starts.push(t);
    t += len;
    filters.push(
      `[${s.k}:v]trim=${s.start}:${s.end},setpts=PTS-STARTPTS,crop=w='min(iw,ih*9/16)':h='min(ih,iw*16/9)':x='(iw-ow)*${CROP_X[s.crop]}':y='(ih-oh)/2',scale=1080:1920,fps=30,setsar=1[v${i}]`,
      s.hasAudio
        ? `[${s.k}:a]atrim=${s.start}:${s.end},asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo,apad,atrim=0:${len}[a${i}]`
        : `anullsrc=r=48000:cl=stereo,atrim=0:${len}[a${i}]`,
    );
  });
  filters.push(`${pieces.map((_, i) => `[v${i}][a${i}]`).join('')}concat=n=${pieces.length}:v=1:a=1[vcat][orig]`);

  // 2) narration: each chosen take starts with its segment; original audio ducks under it
  const captionWords: Word[] = [];
  const narr: string[] = [];
  story.lines.forEach((line, li) => {
    // No take picked yet (the user skipped "Escolher os melhores takes"): the latest recording is the best guess.
    const take = p.takes[li]?.[p.chosen[li]?.take ?? -1] ?? p.takes[li]?.at(-1);
    if (!take || starts[line.segment] === undefined) return;
    const at = starts[line.segment];
    inputs.push('-i', take.file);
    const k = inputs.length / 2 - 1;
    filters.push(`[${k}:a]aresample=48000,aformat=channel_layouts=stereo,adelay=${Math.round(at * 1000)}:all=1[n${li}]`);
    narr.push(`[n${li}]`);
    captionWords.push(...take.words.map((w) => ({ ...w, t0: w.t0 + at, t1: w.t1 + at })));
  });
  let audio = '[orig]';
  if (narr.length) {
    // apad: a sidechain that ends before the main audio stalls sidechaincompress, and the whole export with it
    filters.push(`${narr.join('')}amix=inputs=${narr.length}:normalize=0,apad,asplit[nm][sc]`);
    filters.push(`[orig][sc]sidechaincompress=threshold=0.03:ratio=8:attack=20:release=400[duck]`);
    filters.push(`[duck][nm]amix=inputs=2:normalize=0:duration=first,alimiter=limit=0.95[aout]`);
    audio = '[aout]';
  } else {
    // shortcut: without narration the captions come from the original speech; mixing both would stack two caption lines.
    story.segments.forEach((s, i) => {
      for (const w of p.videos[s.video].words)
        if (w.t0 >= s.start && w.t1 <= s.end) captionWords.push({ ...w, t0: w.t0 - s.start + starts[i], t1: w.t1 - s.start + starts[i] });
    });
  }

  // 3) burn captions (relative path avoids Windows drive-letter escaping in the filter)
  fs.writeFileSync(path.join(p.dir, 'captions.ass'), buildAss(captionWords, clips.captions));
  filters.push(`[vcat]ass=captions.ass[vout]`);

  const out = path.join(p.dir, 'short.mp4');
  status('A exportar o vídeo', 0);
  await ffmpeg(
    [...inputs, '-filter_complex', filters.join(';'), '-map', '[vout]', '-map', audio, '-t', String(t),
      '-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', out],
    p.dir,
    (sec) => status('A exportar o vídeo', Math.min(99, (sec / t) * 100)),
  );
  return out;
}
