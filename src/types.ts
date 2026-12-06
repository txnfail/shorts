// Shared between main and renderer. All times are in seconds.
export type Word = { t0: number; t1: number; text: string };

export type Video = {
  file: string;
  duration: number;
  width: number;
  height: number;
  hasAudio: boolean;
  words: Word[];
};

export type Crop = 'left' | 'center' | 'right';
export type Segment = { video: number; start: number; end: number; why: string; crop: Crop };
export type Line = { text: string; segment: number };
// introAt: how many segments play before the intro video (0 = at the start); chosen by Claude when an intro is set.
export type Story = { title: string; segments: Segment[]; lines: Line[]; introAt?: number };

export type Take = {
  file: string; // wav 16 kHz mono
  words: Word[];
  duration: number;
  lufs: number; // integrated loudness
  silence: number; // seconds of silence inside the take
};

export type Intent = { text: string; targetSec: number; tone: string };

export type Project = {
  dir: string;
  name: string;
  videos: Video[];
  intent: Intent;
  story?: Story;
  takes: Take[][]; // takes[lineIndex]
  chosen: { take: number; reason: string }[]; // chosen[lineIndex]
};

// Longest source video (import and recording) and longest short.
export const MAX_SEC = 300;

// pct 0–100; without pct the app shows only the text.
export type Status = (text: string, pct?: number) => void;

export type ProjectInfo = { dir: string; name: string; updated: number; videos: number; exported: boolean };

export type Settings = { capUsd: number; spent: { month: string; usd: number }; hasKey: boolean; intro?: string; outro?: string };
