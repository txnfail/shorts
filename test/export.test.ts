import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { Project } from '../src/types';

vi.mock('electron', () => ({ app: {} }));
const { exportShort, probe, measure, toMp4 } = await import('../src/main/media');
const FFMPEG = require('ffmpeg-static') as string;

it('exports a 1080x1920 short from mixed inputs with narration and captions', { timeout: 120_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shorts-'));
  const ff = (...a: string[]) => execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', ...a]);
  const land = path.join(dir, 'land.mp4'), port = path.join(dir, 'port.mp4'), narr = path.join(dir, 'n.wav');
  ff('-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=25:duration=6', '-f', 'lavfi', '-i', 'sine=f=440:duration=6', '-shortest', land);
  ff('-f', 'lavfi', '-i', 'testsrc=size=720x1280:rate=30:duration=4', port); // no audio track
  ff('-f', 'lavfi', '-i', 'sine=f=880:duration=2', '-ac', '1', '-ar', '16000', narr);

  const [a, b] = [await probe(land), await probe(port)];
  expect(a.hasAudio).toBe(true);
  expect(b.hasAudio).toBe(false);
  const p: Project = {
    dir,
    name: 'teste',
    videos: [{ ...a, words: [] }, { ...b, words: [] }],
    intent: { text: '', targetSec: 15, tone: '' },
    story: {
      title: 't',
      segments: [
        { video: 0, start: 1, end: 3.5, why: '', crop: 'left' },
        { video: 1, start: 0.5, end: 3, why: '', crop: 'center' },
      ],
      lines: [{ text: 'olá', segment: 1 }],
    },
    takes: [[{ file: narr, words: [{ t0: 0.1, t1: 0.8, text: 'olá' }], ...(await measure(narr)) }]],
    chosen: [{ take: -1, reason: '' }], // none picked: export must fall back to the latest take
  };

  const out = await exportShort(p, () => {});
  expect(fs.readFileSync(path.join(dir, 'captions.ass'), 'utf8')).toContain('olá'); // narration made it in
  const info = await probe(out);
  expect([info.width, info.height]).toEqual([1080, 1920]);
  expect(info.hasAudio).toBe(true);
  expect(info.duration).toBeCloseTo(5, 0);
  expect(fs.readFileSync(path.join(dir, 'captions.ass'), 'utf8')).toContain('Dialogue: 0,0:00:02.60');
});

it('puts the intro after the chosen segment and the outro at the end', { timeout: 120_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shorts-'));
  const ff = (...a: string[]) => execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', ...a]);
  const src = path.join(dir, 'src.mp4'), intro = path.join(dir, 'intro.mp4'), outro = path.join(dir, 'outro.mp4'), narr = path.join(dir, 'n.wav');
  ff('-f', 'lavfi', '-i', 'testsrc=size=720x1280:rate=30:duration=6', '-f', 'lavfi', '-i', 'sine=f=440:duration=6', '-shortest', src);
  ff('-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=25:duration=1.5', intro); // landscape, no audio
  ff('-f', 'lavfi', '-i', 'testsrc=size=1080x1920:rate=30:duration=1', '-f', 'lavfi', '-i', 'sine=f=660:duration=1', '-shortest', outro);
  ff('-f', 'lavfi', '-i', 'sine=f=880:duration=1', '-ac', '1', '-ar', '16000', narr);
  const p: Project = {
    dir,
    name: 'teste',
    videos: [{ ...(await probe(src)), words: [] }],
    intent: { text: '', targetSec: 15, tone: '' },
    story: {
      title: 't',
      segments: [{ video: 0, start: 1, end: 3, why: '', crop: 'center' }, { video: 0, start: 3, end: 5, why: '', crop: 'center' }],
      lines: [{ text: 'olá', segment: 1 }],
      introAt: 1,
    },
    takes: [[{ file: narr, words: [{ t0: 0.1, t1: 0.8, text: 'olá' }], ...(await measure(narr)) }]],
    chosen: [{ take: 0, reason: '' }],
  };
  const info = await probe(await exportShort(p, () => {}, { intro, outro }));
  expect([info.width, info.height]).toEqual([1080, 1920]);
  expect(info.hasAudio).toBe(true);
  expect(info.duration).toBeCloseTo(6.5, 0); // 2 + intro 1.5 + 2 + outro 1
  // narration of segment 1 starts after the intro: 2 + 1.52 (the 25 fps intro file is 1.52 s) + 0.1
  expect(fs.readFileSync(path.join(dir, 'captions.ass'), 'utf8')).toContain('Dialogue: 0,0:00:03.62');
});

it('converts a webm recording (as MediaRecorder makes) to mp4', { timeout: 60_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shorts-'));
  const webm = path.join(dir, 'rec.webm'), mp4 = path.join(dir, 'rec.mp4');
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=24:duration=2',
    '-f', 'lavfi', '-i', 'sine=duration=2', '-c:v', 'libvpx-vp9', '-c:a', 'libopus', '-shortest', webm]);
  await toMp4(webm, mp4);
  const info = await probe(mp4);
  expect([info.width, info.height, info.hasAudio]).toEqual([640, 360, true]);
  expect(info.duration).toBeCloseTo(2, 0);
});
