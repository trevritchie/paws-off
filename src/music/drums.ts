import type { DrumStyle } from '../types/settings';

export type DrumPiece =
  | 'kick'
  | 'snare'
  | 'snare-ghost'
  | 'rim'
  | 'hihat-closed'
  | 'hihat-closed-alt'
  | 'hihat-open'
  | 'hihat-pedal'
  | 'ride'
  | 'tom-high'
  | 'tom-low'
  | 'shaker';

export type ResolvedDrumStyle = Exclude<DrumStyle, 'auto'>;

export interface DrumHitEvent {
  barIndex: number;
  /** Beat position in [0, 4), including style swing and subtle micro-timing. */
  beat: number;
  piece: DrumPiece;
  /** Normalized [0.15, 1.0] dynamic velocity. */
  velocity: number;
}

export interface ScheduledDrumHit {
  piece: DrumPiece;
  offsetSec: number;
  velocity: number;
  pan: number;
}

export interface DrumGenerationOptions {
  style: DrumStyle;
  rng?: () => number;
}

export interface DrumStyleUiOption {
  id: DrumStyle;
  label: string;
  description: string;
}

export const DRUM_STYLE_OPTIONS: readonly DrumStyleUiOption[] = [
  {
    id: 'auto',
    label: 'Auto',
    description: 'Picks a tempo-fitting groove fresh for each question',
  },
  {
    id: 'pop-rock',
    label: 'Pop',
    description: 'Clean 8th-note pocket with grounded kick & backbeat snare',
  },
  {
    id: 'lofi-chill',
    label: 'Lo-Fi',
    description: 'Laid-back pocket with gentle swing & soft ghost notes',
  },
  {
    id: 'jazz-swing',
    label: 'Jazz',
    description: 'Swung ride pattern with 2 & 4 hi-hat chick and light comping',
  },
  {
    id: 'bossa-latin',
    label: 'Bossa',
    description: 'Gentle Latin kick pulse, 2-bar cross-stick clave & shaker',
  },
  {
    id: 'funk-pocket',
    label: 'Funk',
    description: 'Syncopated 16th-note groove with subtle snare ghosts',
  },
  {
    id: 'half-time',
    label: 'Half-Time',
    description: 'Spacious beat-3 backbeat ideal for slower feel or fast tempos',
  },
];

const SLOW_AUTO_STYLES: readonly ResolvedDrumStyle[] = [
  'lofi-chill',
  'pop-rock',
  'bossa-latin',
  'half-time',
];

const MID_AUTO_STYLES: readonly ResolvedDrumStyle[] = [
  'pop-rock',
  'lofi-chill',
  'jazz-swing',
  'bossa-latin',
  'funk-pocket',
  'half-time',
];

const FAST_AUTO_STYLES: readonly ResolvedDrumStyle[] = [
  'jazz-swing',
  'half-time',
  'pop-rock',
  'bossa-latin',
];

const DRUM_PAN_MAP: Record<DrumPiece, number> = {
  kick: 0,
  snare: 0,
  'snare-ghost': -0.04,
  rim: -0.08,
  'hihat-closed': -0.22,
  'hihat-closed-alt': -0.2,
  'hihat-open': -0.22,
  'hihat-pedal': -0.22,
  'tom-high': -0.14,
  'tom-low': 0.18,
  ride: 0.24,
  shaker: 0.24,
};

interface StepHit {
  step: number;
  piece: DrumPiece;
  velocity: number;
}

const CLOSING_HAT_PIECES = new Set<DrumPiece>([
  'hihat-closed',
  'hihat-closed-alt',
  'hihat-pedal',
]);

const MUTUALLY_EXCLUSIVE_HAT_RIDE = new Set<DrumPiece>([
  'hihat-closed',
  'hihat-closed-alt',
  'hihat-open',
]);

function pickOne<T>(items: readonly T[], rng: () => number): T {
  const idx = Math.floor(rng() * items.length) % items.length;
  return items[idx];
}

function sampleSubset<T>(
  items: readonly T[],
  count: number,
  rng: () => number,
): T[] {
  const pool = [...items];
  const out: T[] = [];
  const limit = Math.min(count, pool.length);
  for (let i = 0; i < limit; i++) {
    const idx = Math.floor(rng() * pool.length) % pool.length;
    out.push(pool.splice(idx, 1)[0]);
  }
  return out;
}

function clampBeat(beat: number): number {
  return Math.max(0, Math.min(3.98, beat));
}

function clampVelocity(velocity: number): number {
  return Math.max(0.15, Math.min(1.0, velocity));
}

export function resolveDrumStyleForTempo(
  style: DrumStyle,
  bpm: number,
  rng: () => number = Math.random,
): ResolvedDrumStyle {
  if (style !== 'auto') {
    return style;
  }
  const pool =
    bpm < 92
      ? SLOW_AUTO_STYLES
      : bpm <= 145
        ? MID_AUTO_STYLES
        : FAST_AUTO_STYLES;
  return pickOne(pool, rng);
}

function addClosedHatTimekeeper(
  hits: StepHit[],
  density: '8th' | '16th',
  baseDownVel: number,
  baseOffVel: number,
  openLiftStep: number | null,
): void {
  const inc = density === '16th' ? 1 : 2;
  for (let step = 0; step < 16; step += inc) {
    if (openLiftStep !== null && step === openLiftStep) {
      hits.push({ step, piece: 'hihat-open', velocity: baseDownVel + 0.04 });
      continue;
    }
    if (step % 4 === 0) {
      hits.push({ step, piece: 'hihat-closed', velocity: baseDownVel });
    } else if (step % 2 === 0) {
      hits.push({ step, piece: 'hihat-closed-alt', velocity: baseOffVel });
    } else {
      hits.push({
        step,
        piece: step % 4 === 1 ? 'hihat-closed-alt' : 'hihat-closed',
        velocity: Math.max(0.22, baseOffVel - 0.1),
      });
    }
  }
}

function buildPopRockMotif(
  bpm: number,
  rng: () => number,
): [StepHit[], StepHit[]] {
  const kickCandidates =
    bpm > 150 ? [6, 8, 10] : [6, 8, 10, 14];
  const barAKicks = sampleSubset(kickCandidates, rng() < 0.55 ? 2 : 1, rng);
  const barBKicks = sampleSubset(kickCandidates, rng() < 0.65 ? 2 : 1, rng);

  const openLift = bpm <= 155 && rng() < 0.45 ? 14 : null;

  const buildBar = (extraKicks: number[], isBarB: boolean): StepHit[] => {
    const hits: StepHit[] = [
      { step: 0, piece: 'kick', velocity: 0.9 },
      { step: 4, piece: 'snare', velocity: 0.86 },
      { step: 12, piece: 'snare', velocity: 0.85 },
    ];
    for (const s of extraKicks) {
      hits.push({ step: s, piece: 'kick', velocity: s === 8 ? 0.78 : 0.72 });
    }
    if (bpm <= 145 && rng() < 0.5) {
      const ghostCandidates = [7, 9, 15].filter((s) => !extraKicks.includes(s));
      if (ghostCandidates.length > 0) {
        hits.push({
          step: pickOne(ghostCandidates, rng),
          piece: 'snare-ghost',
          velocity: 0.24,
        });
      }
    }
    addClosedHatTimekeeper(hits, '8th', 0.56, 0.36, isBarB ? openLift : null);
    return hits;
  };

  return [buildBar(barAKicks, false), buildBar(barBKicks, true)];
}

function buildLofiChillMotif(
  bpm: number,
  rng: () => number,
): [StepHit[], StepHit[]] {
  const useRim = rng() < 0.45;
  const backbeatPiece: DrumPiece = useRim ? 'rim' : 'snare';
  const useShaker = rng() < 0.35;
  const kickCandidates = bpm > 135 ? [6, 10, 14] : [6, 10, 11, 14];
  const barAKicks = sampleSubset(kickCandidates, rng() < 0.6 ? 2 : 1, rng);
  const barBKicks = sampleSubset(kickCandidates, rng() < 0.6 ? 2 : 1, rng);

  const buildBar = (extraKicks: number[]): StepHit[] => {
    const hits: StepHit[] = [
      { step: 0, piece: 'kick', velocity: 0.86 },
      { step: 4, piece: backbeatPiece, velocity: useRim ? 0.72 : 0.78 },
      { step: 12, piece: backbeatPiece, velocity: useRim ? 0.7 : 0.76 },
    ];
    for (const s of extraKicks) {
      hits.push({ step: s, piece: 'kick', velocity: 0.7 });
    }
    if (bpm <= 135) {
      const ghostPool = [7, 9, 15].filter((s) => !extraKicks.includes(s));
      const ghostCount = rng() < 0.65 ? 1 : rng() < 0.4 ? 2 : 0;
      for (const s of sampleSubset(ghostPool, ghostCount, rng)) {
        hits.push({ step: s, piece: 'snare-ghost', velocity: 0.22 });
      }
    }
    if (useShaker) {
      for (let step = 0; step < 16; step += 2) {
        hits.push({
          step,
          piece: 'shaker',
          velocity: step % 4 === 0 ? 0.42 : 0.26,
        });
      }
    } else {
      addClosedHatTimekeeper(hits, '8th', 0.44, 0.28, null);
    }
    return hits;
  };

  return [buildBar(barAKicks), buildBar(barBKicks)];
}

function buildJazzSwingMotif(
  bpm: number,
  rng: () => number,
): [StepHit[], StepHit[]] {
  const skipBeat3Skip = rng() < 0.3;
  const buildBar = (isBarB: boolean): StepHit[] => {
    const hits: StepHit[] = [
      { step: 0, piece: 'kick', velocity: 0.45 },
      { step: 4, piece: 'hihat-pedal', velocity: 0.56 },
      { step: 12, piece: 'hihat-pedal', velocity: 0.56 },
      { step: 0, piece: 'ride', velocity: 0.6 },
      { step: 4, piece: 'ride', velocity: 0.64 },
      { step: 6, piece: 'ride', velocity: 0.42 },
      { step: 8, piece: 'ride', velocity: 0.58 },
      { step: 12, piece: 'ride', velocity: 0.62 },
    ];
    if (!isBarB || !skipBeat3Skip) {
      hits.push({ step: 14, piece: 'ride', velocity: 0.42 });
    }
    if (isBarB && rng() < 0.35) {
      hits.push({ step: 8, piece: 'kick', velocity: 0.38 });
    }
    if (bpm <= 190) {
      const compPool = [6, 10, 14];
      const compCount = rng() < 0.7 ? 1 : 2;
      for (const s of sampleSubset(compPool, compCount, rng)) {
        const compPiece: DrumPiece =
          s === 10 && rng() < 0.4 ? 'rim' : 'snare-ghost';
        hits.push({
          step: s,
          piece: compPiece,
          velocity: compPiece === 'rim' ? 0.34 : 0.26,
        });
      }
    }
    return hits;
  };

  return [buildBar(false), buildBar(true)];
}

function buildBossaLatinMotif(rng: () => number): [StepHit[], StepHit[]] {
  const useThreeTwoClave = rng() < 0.6;
  const kickBarA = [0, 6, 8, 14];
  const kickBarB = rng() < 0.4 ? [0, 3, 8, 14] : [0, 6, 8, 14];

  const claveA = useThreeTwoClave ? [0, 3, 6, 10, 12] : [2, 6, 10, 12];
  const claveB = useThreeTwoClave ? [2, 6, 10, 14] : [0, 3, 6, 10, 14];

  const buildBar = (kicks: number[], claves: number[]): StepHit[] => {
    const hits: StepHit[] = [];
    for (const s of kicks) {
      hits.push({
        step: s,
        piece: 'kick',
        velocity: s === 0 || s === 8 ? 0.76 : 0.56,
      });
    }
    for (const s of claves) {
      hits.push({
        step: s,
        piece: 'rim',
        velocity: s % 4 === 0 ? 0.68 : 0.6,
      });
    }
    for (let step = 0; step < 16; step += 2) {
      hits.push({
        step,
        piece: 'shaker',
        velocity: step % 4 === 0 ? 0.48 : 0.3,
      });
    }
    return hits;
  };

  return [buildBar(kickBarA, claveA), buildBar(kickBarB, claveB)];
}

function buildFunkPocketMotif(
  bpm: number,
  rng: () => number,
): [StepHit[], StepHit[]] {
  const kickPool = bpm > 140 ? [6, 10, 14] : [3, 6, 10, 11];
  const barAKicks = sampleSubset(kickPool, rng() < 0.7 ? 2 : 1, rng);
  const barBKicks = sampleSubset(kickPool, rng() < 0.7 ? 2 : 1, rng);
  const hatDensity: '8th' | '16th' = bpm <= 125 ? '16th' : '8th';
  const openStep = bpm <= 145 && rng() < 0.55 ? 14 : null;

  const buildBar = (extraKicks: number[], isBarB: boolean): StepHit[] => {
    const hits: StepHit[] = [
      { step: 0, piece: 'kick', velocity: 0.92 },
      { step: 4, piece: 'snare', velocity: 0.88 },
      { step: 12, piece: 'snare', velocity: 0.87 },
    ];
    for (const s of extraKicks) {
      hits.push({ step: s, piece: 'kick', velocity: s % 2 === 0 ? 0.8 : 0.72 });
    }
    const ghostPool = [7, 9, 15].filter((s) => !extraKicks.includes(s));
    const ghostCap = bpm > 140 ? 1 : 2;
    const ghostCount = Math.min(ghostCap, rng() < 0.65 ? 2 : 1);
    for (const s of sampleSubset(ghostPool, ghostCount, rng)) {
      hits.push({ step: s, piece: 'snare-ghost', velocity: 0.25 });
    }
    addClosedHatTimekeeper(
      hits,
      hatDensity,
      0.56,
      0.38,
      isBarB ? openStep : null,
    );
    return hits;
  };

  return [buildBar(barAKicks, false), buildBar(barBKicks, true)];
}

function buildHalfTimeMotif(
  bpm: number,
  rng: () => number,
): [StepHit[], StepHit[]] {
  const kickPool = bpm > 155 ? [6, 10] : [3, 6, 10, 14];
  const barAKicks = sampleSubset(kickPool, rng() < 0.6 ? 2 : 1, rng);
  const barBKicks = sampleSubset(kickPool, rng() < 0.6 ? 2 : 1, rng);
  const openLift = bpm <= 160 && rng() < 0.45 ? 14 : null;

  const buildBar = (extraKicks: number[], isBarB: boolean): StepHit[] => {
    const hits: StepHit[] = [
      { step: 0, piece: 'kick', velocity: 0.92 },
      { step: 8, piece: 'snare', velocity: 0.88 },
    ];
    for (const s of extraKicks) {
      hits.push({ step: s, piece: 'kick', velocity: 0.74 });
    }
    if (bpm <= 155 && rng() < 0.55) {
      const ghostPool = [7, 11, 15].filter((s) => !extraKicks.includes(s));
      if (ghostPool.length > 0) {
        hits.push({
          step: pickOne(ghostPool, rng),
          piece: 'snare-ghost',
          velocity: 0.24,
        });
      }
    }
    addClosedHatTimekeeper(hits, '8th', 0.52, 0.34, isBarB ? openLift : null);
    return hits;
  };

  return [buildBar(barAKicks, false), buildBar(barBKicks, true)];
}

function stepToStyledBeat(
  step: number,
  piece: DrumPiece,
  style: ResolvedDrumStyle,
  rng: () => number,
): number {
  let beat = step * 0.25;

  if (style === 'jazz-swing') {
    if (step % 4 === 2) {
      beat += 0.16;
    } else if (step % 2 === 1) {
      beat += 0.08;
    }
  } else if (style === 'lofi-chill') {
    if (step % 4 === 2) {
      beat += 0.035;
    } else if (step % 2 === 1) {
      beat += 0.055;
    }
    if (piece === 'snare' || piece === 'rim') {
      beat += 0.025;
    }
  } else if (style === 'funk-pocket') {
    if (step % 2 === 1) {
      beat += 0.025;
    }
  }

  // Tiny micro-humanization excluding beat-0 anchor so downbeats stay locked.
  if (step > 0) {
    beat += (rng() - 0.5) * 0.012;
  }
  return clampBeat(beat);
}

function sanitizeBarHits(
  rawHits: DrumHitEvent[],
  barIndex: number,
  hasNextBarClosedBeatZero: boolean,
): DrumHitEvent[] {
  // Sort chronologically and dedupe identical piece+grid slots
  const seen = new Set<string>();
  const deduped: DrumHitEvent[] = [];

  for (const h of rawHits) {
    const quantizedSlot = Math.round(h.beat * 16);
    const key = `${h.piece}@${quantizedSlot}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push({
      barIndex,
      beat: clampBeat(h.beat),
      piece: h.piece,
      velocity: clampVelocity(h.velocity),
    });
  }

  // Strip snare-ghost colliding with primary snare
  const snareBeats = deduped
    .filter((h) => h.piece === 'snare')
    .map((h) => h.beat);
  let cleaned = deduped.filter((h) => {
    if (h.piece !== 'snare-ghost') return true;
    return snareBeats.every((sb) => Math.abs(h.beat - sb) >= 0.15);
  });

  // Never emit ride and non-pedal hi-hat simultaneously in the same bar
  const hasRide = cleaned.some((h) => h.piece === 'ride');
  if (hasRide) {
    cleaned = cleaned.filter((h) => !MUTUALLY_EXCLUSIVE_HAT_RIDE.has(h.piece));
  }

  cleaned.sort((a, b) => a.beat - b.beat);

  // Ensure every hihat-open is choked either later in this bar or on next bar beat 0
  let needsTailChoke = false;
  for (let i = 0; i < cleaned.length; i++) {
    if (cleaned[i].piece !== 'hihat-open') continue;
    const openBeat = cleaned[i].beat;
    const closedLaterInBar = cleaned.some(
      (other) =>
        other.beat > openBeat + 0.05 && CLOSING_HAT_PIECES.has(other.piece),
    );
    if (!closedLaterInBar && !hasNextBarClosedBeatZero) {
      if (openBeat >= 3.75) {
        cleaned[i] = { ...cleaned[i], piece: 'hihat-closed' };
      } else {
        needsTailChoke = true;
      }
    }
  }
  if (needsTailChoke) {
    cleaned.push({
      barIndex,
      beat: 3.92,
      piece: 'hihat-pedal',
      velocity: 0.34,
    });
    cleaned.sort((a, b) => a.beat - b.beat);
  }

  return cleaned;
}

/**
 * Generates a cohesive multi-bar drum groove anchored to 4/4 metric hierarchy
 * with style-authentic swing, controlled syncopation, and zero limb conflicts.
 */
export function generateProgressionDrums(
  barCount: number,
  bpm: number,
  options: DrumGenerationOptions,
): DrumHitEvent[][] {
  if (barCount <= 0) return [];

  const rng = options.rng ?? Math.random;
  const resolvedStyle = resolveDrumStyleForTempo(options.style, bpm, rng);

  let motif: [StepHit[], StepHit[]];
  switch (resolvedStyle) {
    case 'pop-rock':
      motif = buildPopRockMotif(bpm, rng);
      break;
    case 'lofi-chill':
      motif = buildLofiChillMotif(bpm, rng);
      break;
    case 'jazz-swing':
      motif = buildJazzSwingMotif(bpm, rng);
      break;
    case 'bossa-latin':
      motif = buildBossaLatinMotif(rng);
      break;
    case 'funk-pocket':
      motif = buildFunkPocketMotif(bpm, rng);
      break;
    case 'half-time':
      motif = buildHalfTimeMotif(bpm, rng);
      break;
  }

  const bars: DrumHitEvent[][] = [];
  const addTurnaround =
    barCount >= 2 &&
    bpm <= 160 &&
    resolvedStyle !== 'jazz-swing' &&
    resolvedStyle !== 'bossa-latin' &&
    rng() < 0.55;

  for (let b = 0; b < barCount; b++) {
    const baseHits = motif[b % 2].map((h) => ({ ...h }));

    // Restrained final-bar turnaround pickup at beat 4
    if (b === barCount - 1 && addTurnaround) {
      const filtered = baseHits.filter((h) => h.step < 14 || h.piece === 'kick');
      filtered.push(
        { step: 14, piece: 'tom-high', velocity: 0.64 },
        { step: 15, piece: 'tom-low', velocity: 0.66 },
      );
      baseHits.length = 0;
      baseHits.push(...filtered);
    }

    const barEvents: DrumHitEvent[] = baseHits.map((h) => {
      const velJitter = h.step === 0 ? 0 : (rng() - 0.5) * 0.05;
      return {
        barIndex: b,
        beat: stepToStyledBeat(h.step, h.piece, resolvedStyle, rng),
        piece: h.piece,
        velocity: clampVelocity(h.velocity + velJitter),
      };
    });

    bars.push(barEvents);
  }

  // Post-pass sanitize across bars with lookahead for beat-0 hi-hat choke
  const result = bars.map((barEvents, idx) => {
    const nextBar = idx + 1 < bars.length ? bars[idx + 1] : null;
    const hasNextBeatZeroClose =
      nextBar !== null &&
      nextBar.some(
        (h) => h.beat < 0.05 && CLOSING_HAT_PIECES.has(h.piece),
      );
    return sanitizeBarHits(barEvents, idx, hasNextBeatZeroClose);
  });

  // Guarantee bar 0 always carries a clean beat-0 anchor hit
  if (!result[0].some((h) => h.beat < 0.05)) {
    result[0].unshift({
      barIndex: 0,
      beat: 0,
      piece: 'kick',
      velocity: 0.85,
    });
  }

  return result;
}

export function drumBarToScheduledHits(
  events: readonly DrumHitEvent[],
  slotDurationSec: number,
  stereoEnabled = true,
): ScheduledDrumHit[] {
  const beatSec = slotDurationSec / 4;
  return events.map((ev) => ({
    piece: ev.piece,
    offsetSec: ev.beat * beatSec,
    velocity: ev.velocity,
    pan: stereoEnabled ? (DRUM_PAN_MAP[ev.piece] ?? 0) : 0,
  }));
}
