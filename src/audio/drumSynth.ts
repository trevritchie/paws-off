import type { DrumPiece, ScheduledDrumHit } from '../music/drums';
import type { DrumKitId } from '../types/settings';
import { type DrumSampleBank, isSampledDrumKit } from './drumSampleBank';

export interface DrumKitPresetMeta {
  id: DrumKitId;
  label: string;
  subtitle: string;
  sampled: boolean;
}

export const DRUM_KIT_PRESETS: readonly DrumKitPresetMeta[] = [
  {
    id: 'drum-machine-crisp',
    label: 'Electro 909',
    subtitle: 'Punchy crisp studio machine',
    sampled: false,
  },
  {
    id: 'lofi-kit',
    label: 'Lo-Fi Kit',
    subtitle: 'Dusty chill-hop study drums',
    sampled: true,
  },
  {
    id: 'acoustic-kit',
    label: 'Acoustic Kit',
    subtitle: 'Studio close & room mics',
    sampled: true,
  },
  {
    id: 'drum-machine-808',
    label: 'Classic 808',
    subtitle: 'Warm analog drum machine',
    sampled: false,
  },
];

export function getDrumKitPreset(id: DrumKitId): DrumKitPresetMeta {
  return DRUM_KIT_PRESETS.find((p) => p.id === id) ?? DRUM_KIT_PRESETS[0];
}

// Authentic TR-808 6-oscillator inharmonic square-wave bank frequencies (Hz).
const METALLIC_BANK_HZ = [205.3, 304.4, 369.6, 522.7, 540.0, 800.0] as const;

const SAMPLED_PIECE_MIX_GAIN: Record<DrumPiece, number> = {
  kick: 0.95,
  snare: 0.9,
  'snare-ghost': 0.72,
  rim: 0.85,
  'hihat-closed': 0.7,
  'hihat-closed-alt': 0.7,
  'hihat-open': 0.72,
  'hihat-pedal': 0.72,
  ride: 0.74,
  'tom-high': 0.88,
  'tom-low': 0.88,
  shaker: 0.64,
};

export interface DrumHitBuildParams {
  ctx: AudioContext;
  destination: AudioNode;
  kit: DrumKitId;
  hit: ScheduledDrumHit;
  chordStart: number;
  noiseBuffer: AudioBuffer;
  drumBank?: DrumSampleBank;
}

export interface DrumVoiceHandle {
  startTime: number;
  stopTime: number;
  choke: (atTime: number) => void;
  cancelOrFade: (reqTime: number, fadeSec: number) => void;
}

export function createDrumNoiseBuffer(ctx: AudioContext): AudioBuffer {
  const len = Math.max(1, Math.floor(ctx.sampleRate * 0.5));
  const buffer = ctx.createBuffer(1, len, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  // Deterministic PRNG keeps unit tests and renders repeatable with smooth noise.
  let seed = 0x517cc1b7;
  for (let i = 0; i < len; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    data[i] = (seed / 2147483648) - 1;
  }
  return buffer;
}

export function scheduleDrumHit({
  ctx,
  destination,
  kit,
  hit,
  chordStart,
  noiseBuffer,
  drumBank,
}: DrumHitBuildParams): DrumVoiceHandle {
  const now = ctx.currentTime;
  const t0 = Math.max(now + 0.004, chordStart + hit.offsetSec);
  const oscs: OscillatorNode[] = [];
  const bufferSources: AudioBufferSourceNode[] = [];
  const auxNodes: AudioNode[] = [];

  const envGain = ctx.createGain();
  envGain.gain.setValueAtTime(0, now);

  const gateGain = ctx.createGain();
  gateGain.gain.setValueAtTime(1.0, now);

  envGain.connect(gateGain);
  auxNodes.push(envGain, gateGain);

  if (typeof ctx.createStereoPanner === 'function') {
    const panner = ctx.createStereoPanner();
    panner.pan.setValueAtTime(hit.pan, now);
    gateGain.connect(panner);
    panner.connect(destination);
    auxNodes.push(panner);
  } else {
    gateGain.connect(destination);
  }

  let decaySec = 0.25;
  const sampledBuffer =
    isSampledDrumKit(kit) && drumBank
      ? drumBank.getSample(kit, hit.piece)
      : null;

  if (sampledBuffer) {
    const src = ctx.createBufferSource();
    src.buffer = sampledBuffer;
    if (
      hit.piece === 'hihat-closed' ||
      hit.piece === 'hihat-closed-alt' ||
      hit.piece === 'shaker'
    ) {
      const microRate =
        1 + Math.sin(t0 * 19.3 + hit.offsetSec * 37) * 0.015;
      src.playbackRate.setValueAtTime(microRate, now);
    }
    const level = hit.velocity * (SAMPLED_PIECE_MIX_GAIN[hit.piece] ?? 0.85);
    envGain.gain.setValueAtTime(level, t0);
    src.connect(envGain);
    bufferSources.push(src);
    decaySec = Math.min(sampledBuffer.duration, 1.2);
  } else {
    const crisp = kit === 'drum-machine-crisp';
    decaySec = buildSynthDrumPiece(
      ctx,
      hit.piece,
      hit.velocity,
      crisp,
      now,
      t0,
      noiseBuffer,
      envGain,
      oscs,
      bufferSources,
      auxNodes,
    );
  }

  const stopTime = t0 + decaySec + 0.04;

  const cleanup = () => {
    for (const osc of oscs) {
      try {
        osc.disconnect();
      } catch {
        // Ignore already-disconnected nodes.
      }
    }
    for (const src of bufferSources) {
      try {
        src.disconnect();
      } catch {
        // Ignore
      }
    }
    for (const node of auxNodes) {
      try {
        node.disconnect();
      } catch {
        // Ignore
      }
    }
  };

  const cleanupDriver = oscs[0] ?? bufferSources[0];
  if (cleanupDriver) {
    cleanupDriver.onended = cleanup;
  }

  for (const osc of oscs) {
    osc.start(t0);
    osc.stop(stopTime);
  }
  for (const src of bufferSources) {
    src.start(t0);
    src.stop(stopTime);
  }

  const stopSourcesAt = (when: number) => {
    for (const osc of oscs) {
      try {
        osc.stop(when);
      } catch {
        // Ignore
      }
    }
    for (const src of bufferSources) {
      try {
        src.stop(when);
      } catch {
        // Ignore
      }
    }
  };

  let choked = false;
  let cancelled = false;

  return {
    startTime: t0,
    stopTime,
    choke: (atTime: number) => {
      if (choked || cancelled) return;
      const nowNow = ctx.currentTime;
      const chokeStart = Math.max(nowNow, atTime, t0 + 0.005);
      if (chokeStart >= stopTime) return;
      choked = true;
      gateGain.gain.cancelScheduledValues?.(chokeStart);
      gateGain.gain.setValueAtTime(1.0, chokeStart);
      gateGain.gain.linearRampToValueAtTime(0, chokeStart + 0.015);
      stopSourcesAt(chokeStart + 0.02);
    },
    cancelOrFade: (reqTime: number, fadeSec: number) => {
      if (cancelled) return;
      cancelled = true;
      const nowNow = ctx.currentTime;
      const when = Math.max(nowNow, reqTime);
      if (when < t0) {
        gateGain.gain.cancelScheduledValues?.(nowNow);
        envGain.gain.cancelScheduledValues?.(nowNow);
        gateGain.gain.setValueAtTime(0, nowNow);
        stopSourcesAt(t0 + 0.003);
        return;
      }
      if (when >= stopTime) return;
      gateGain.gain.cancelScheduledValues?.(when);
      gateGain.gain.setValueAtTime(choked ? 0 : 1.0, when);
      gateGain.gain.linearRampToValueAtTime(0, when + fadeSec);
      stopSourcesAt(when + fadeSec + 0.02);
    },
  };
}

function buildSynthDrumPiece(
  ctx: AudioContext,
  piece: DrumPiece,
  velocity: number,
  crisp: boolean,
  now: number,
  t0: number,
  noiseBuffer: AudioBuffer,
  envGain: GainNode,
  oscs: OscillatorNode[],
  bufferSources: AudioBufferSourceNode[],
  auxNodes: AudioNode[],
): number {
  switch (piece) {
    case 'kick': {
      const decay = crisp ? 0.19 : 0.24;
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(crisp ? 240 : 145, t0);
      osc.frequency.exponentialRampToValueAtTime(crisp ? 56 : 52, t0 + (crisp ? 0.022 : 0.038));

      const bodyGain = ctx.createGain();
      bodyGain.gain.setValueAtTime(velocity * 0.92, t0);
      bodyGain.gain.exponentialRampToValueAtTime(0.0008, t0 + decay);
      bodyGain.gain.linearRampToValueAtTime(0, t0 + decay + 0.02);

      osc.connect(bodyGain);
      bodyGain.connect(envGain);
      envGain.gain.setValueAtTime(1.0, t0);

      // Subtle beater click
      const click = ctx.createBufferSource();
      click.buffer = noiseBuffer;
      const clickFilter = ctx.createBiquadFilter();
      clickFilter.type = 'bandpass';
      clickFilter.frequency.setValueAtTime(crisp ? 2800 : 1200, now);
      clickFilter.Q.value = 1.4;
      const clickGain = ctx.createGain();
      clickGain.gain.setValueAtTime(velocity * (crisp ? 0.3 : 0.16), t0);
      clickGain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.012);
      click.connect(clickFilter);
      clickFilter.connect(clickGain);
      clickGain.connect(envGain);

      oscs.push(osc);
      bufferSources.push(click);
      auxNodes.push(bodyGain, clickFilter, clickGain);
      return decay;
    }

    case 'snare':
    case 'snare-ghost': {
      const isGhost = piece === 'snare-ghost';
      const bodyDecay = isGhost ? 0.075 : crisp ? 0.1 : 0.13;
      const noiseDecay = isGhost ? 0.085 : crisp ? 0.16 : 0.18;
      const baseFreq = crisp ? 210 : 185;

      const oscLow = ctx.createOscillator();
      oscLow.type = 'triangle';
      oscLow.frequency.setValueAtTime(baseFreq * 1.15, t0);
      oscLow.frequency.exponentialRampToValueAtTime(baseFreq, t0 + 0.025);

      const oscHigh = ctx.createOscillator();
      oscHigh.type = 'sine';
      oscHigh.frequency.setValueAtTime(baseFreq * 2, t0);

      const shellGain = ctx.createGain();
      shellGain.gain.setValueAtTime(velocity * (isGhost ? 0.25 : 0.42), t0);
      shellGain.gain.exponentialRampToValueAtTime(0.001, t0 + bodyDecay);

      oscLow.connect(shellGain);
      oscHigh.connect(shellGain);
      shellGain.connect(envGain);

      const noiseSrc = ctx.createBufferSource();
      noiseSrc.buffer = noiseBuffer;
      const wireFilter = ctx.createBiquadFilter();
      wireFilter.type = 'highpass';
      wireFilter.frequency.setValueAtTime(crisp ? 2100 : 1400, now);
      wireFilter.Q.value = 0.7;

      const wireGain = ctx.createGain();
      wireGain.gain.setValueAtTime(velocity * (isGhost ? 0.28 : 0.65), t0);
      wireGain.gain.exponentialRampToValueAtTime(0.001, t0 + noiseDecay);
      wireGain.gain.linearRampToValueAtTime(0, t0 + noiseDecay + 0.015);

      noiseSrc.connect(wireFilter);
      wireFilter.connect(wireGain);
      wireGain.connect(envGain);

      oscs.push(oscLow, oscHigh);
      bufferSources.push(noiseSrc);
      auxNodes.push(shellGain, wireFilter, wireGain);

      if (crisp && !isGhost && velocity >= 0.75) {
        const clapFilter = ctx.createBiquadFilter();
        clapFilter.type = 'bandpass';
        clapFilter.frequency.setValueAtTime(1600, now);
        clapFilter.Q.value = 1.2;
        const clapGain = ctx.createGain();
        clapGain.gain.setValueAtTime(velocity * 0.24, t0);
        clapGain.gain.exponentialRampToValueAtTime(0.02, t0 + 0.011);
        clapGain.gain.setValueAtTime(velocity * 0.2, t0 + 0.012);
        clapGain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.07);
        noiseSrc.connect(clapFilter);
        clapFilter.connect(clapGain);
        clapGain.connect(envGain);
        auxNodes.push(clapFilter, clapGain);
      }

      envGain.gain.setValueAtTime(1.0, t0);
      return noiseDecay + 0.02;
    }

    case 'rim': {
      const decay = crisp ? 0.038 : 0.045;
      const oscA = ctx.createOscillator();
      oscA.type = 'sine';
      oscA.frequency.setValueAtTime(crisp ? 560 : 480, t0);

      const oscB = ctx.createOscillator();
      oscB.type = 'sine';
      oscB.frequency.setValueAtTime(crisp ? 1950 : 1650, t0);

      oscA.connect(envGain);
      oscB.connect(envGain);
      envGain.gain.setValueAtTime(velocity * 0.55, t0);
      envGain.gain.exponentialRampToValueAtTime(0.001, t0 + decay);

      oscs.push(oscA, oscB);
      return decay;
    }

    case 'hihat-closed':
    case 'hihat-closed-alt':
    case 'hihat-open':
    case 'hihat-pedal':
    case 'ride': {
      const isAlt = piece === 'hihat-closed-alt';
      const isOpen = piece === 'hihat-open';
      const isRide = piece === 'ride';
      const isPedal = piece === 'hihat-pedal';
      const decay = isRide ? 0.42 : isOpen ? 0.28 : isPedal ? 0.042 : 0.048;

      const freqScale = (crisp ? 1.12 : 1.0) * (isAlt ? 1.015 : 1.0);
      const hpf = ctx.createBiquadFilter();
      hpf.type = 'highpass';
      hpf.frequency.setValueAtTime(crisp ? 4800 : 3400, now);
      hpf.Q.value = 0.7;

      const bpf = ctx.createBiquadFilter();
      bpf.type = 'bandpass';
      bpf.frequency.setValueAtTime(
        isRide ? (crisp ? 6400 : 5800) : crisp ? 8600 : 7200,
        now,
      );
      bpf.Q.value = isRide ? 1.2 : 0.85;

      const mixGain = ctx.createGain();
      mixGain.gain.setValueAtTime(0.18, now);

      for (const baseHz of METALLIC_BANK_HZ) {
        const osc = ctx.createOscillator();
        osc.type = 'square';
        osc.frequency.setValueAtTime(baseHz * freqScale, now);
        osc.connect(mixGain);
        oscs.push(osc);
      }

      mixGain.connect(hpf);
      hpf.connect(bpf);
      bpf.connect(envGain);
      auxNodes.push(mixGain, hpf, bpf);

      if (crisp) {
        const airSrc = ctx.createBufferSource();
        airSrc.buffer = noiseBuffer;
        const airHpf = ctx.createBiquadFilter();
        airHpf.type = 'highpass';
        airHpf.frequency.setValueAtTime(8500, now);
        const airGain = ctx.createGain();
        airGain.gain.setValueAtTime(0.22, now);
        airSrc.connect(airHpf);
        airHpf.connect(airGain);
        airGain.connect(envGain);
        bufferSources.push(airSrc);
        auxNodes.push(airHpf, airGain);
      }

      const level = velocity * (isRide ? 0.46 : isOpen ? 0.5 : 0.44);
      envGain.gain.setValueAtTime(level, t0);
      envGain.gain.exponentialRampToValueAtTime(0.0008, t0 + decay);
      envGain.gain.linearRampToValueAtTime(0, t0 + decay + 0.015);
      return decay + 0.02;
    }

    case 'tom-high':
    case 'tom-low': {
      const isHigh = piece === 'tom-high';
      const decay = isHigh ? (crisp ? 0.18 : 0.22) : crisp ? 0.23 : 0.28;
      const startHz = isHigh ? (crisp ? 240 : 215) : crisp ? 165 : 148;
      const endHz = isHigh ? (crisp ? 135 : 128) : crisp ? 92 : 84;

      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(startHz, t0);
      osc.frequency.exponentialRampToValueAtTime(endHz, t0 + 0.06);

      osc.connect(envGain);
      envGain.gain.setValueAtTime(velocity * 0.72, t0);
      envGain.gain.exponentialRampToValueAtTime(0.001, t0 + decay);
      oscs.push(osc);
      return decay;
    }

    case 'shaker': {
      const decay = 0.065;
      const noiseSrc = ctx.createBufferSource();
      noiseSrc.buffer = noiseBuffer;
      const bpf = ctx.createBiquadFilter();
      bpf.type = 'bandpass';
      bpf.frequency.setValueAtTime(crisp ? 6800 : 5600, now);
      bpf.Q.value = 1.6;

      noiseSrc.connect(bpf);
      bpf.connect(envGain);
      envGain.gain.linearRampToValueAtTime(velocity * 0.34, t0 + 0.012);
      envGain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.012 + decay);

      bufferSources.push(noiseSrc);
      auxNodes.push(bpf);
      return 0.012 + decay;
    }
  }
}
