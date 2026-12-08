import type { ScheduledNote } from '../music/arrangement';
import type { ScheduledDrumHit } from '../music/drums';
import { midiToFreq } from '../music/voicing';
import type {
  AmbienceMode,
  AudioOutputProfile,
  DrumKitId,
  ResolvedOutputProfile,
  TimbreId,
} from '../types/settings';
import { ChoirSampleBank } from './choirSamples';
import { DrumSampleBank, isSampledDrumKit } from './drumSampleBank';
import {
  createDrumNoiseBuffer,
  type DrumVoiceHandle,
  scheduleDrumHit,
} from './drumSynth';
import { buildInstrumentVoice } from './instruments';
import {
  computeVoicePan,
  createVoiceSharedResources,
  type VoiceSharedResources,
} from './instruments/types';
import {
  detectOutputProfileInfo,
  MasterOutputChain,
  resolveAutoOutputInfo,
  type ResolvedOutputInfo,
} from './mastering';
import { AMBIENCE_CONFIGS, createAmbienceImpulseResponse } from './reverb';
import { AcousticSampleBank, isAcousticSampleTimbre } from './sampleBank';
import {
  chordSliderToGain,
  drumSliderToGain,
  melodySliderToGain,
  voiceSliderToGain,
} from './volume';

export interface ChordVoiceHandle {
  release(atTime: number, customFadeSec?: number): void;
}

export interface SynthEngine {
  ensureContext(): Promise<void>;
  getCurrentTime(): number;
  getContextState(): string;
  playChord(
    notes: readonly ScheduledNote[],
    startTime: number,
    timbre: TimbreId,
  ): ChordVoiceHandle;
  releaseAll(fadeSec?: number): void;
  setDucked(ducked: boolean, atTime?: number, timeConstantSec?: number): void;
  setChordVolume(volume: number): void;
  setMelodyVolume(volume: number): void;
  setVoiceVolume(volume: number): void;
  setDrumVolume?(volume: number): void;
  setAmbience(mode: AmbienceMode): void;
  setOutputProfile?(profile: AudioOutputProfile): void;
  getResolvedOutputInfo?(): ResolvedOutputInfo;
  onOutputProfileChange?(cb: (info: ResolvedOutputInfo) => void): () => void;
  refreshOutputProfile?(): void;
  preloadTimbre?(timbre: TimbreId): Promise<void>;
  preloadDrumKit?(kit: DrumKitId): Promise<void>;
  playDrumBar?(
    hits: readonly ScheduledDrumHit[],
    startTime: number,
    kit: DrumKitId,
  ): ChordVoiceHandle;
  onStateChange(cb: (state: string) => void): () => void;
  dispose(): void;
}

interface InternalVoiceEntry {
  release: (atTime: number, customFadeSec?: number) => void;
}

export const VOICE_POCKET_FREQ_HZ = 1600;
export const VOICE_POCKET_Q = 0.85;
export const VOICE_POCKET_CUT_DB = -7.5;
export const DUCKED_CHORD_BUS_GAIN = 0.78;
export const MELODY_COUNT_SCALE = 0.58;
const DRUM_REVERB_SEND_BY_AMBIENCE: Record<AmbienceMode, number> = {
  dry: 0,
  'warm-room': 0.22,
  'lush-hall': 0.15,
};

export class PolySynth implements SynthEngine {
  private ctx: AudioContext | null = null;
  private chordBus: GainNode | null = null;
  private chordLevelGain: GainNode | null = null;
  private melodyBus: GainNode | null = null;
  private melodyLevelGain: GainNode | null = null;
  private drumBus: GainNode | null = null;
  private drumLevelGain: GainNode | null = null;
  private drumReverbSend: GainNode | null = null;
  private voicePocketEq: BiquadFilterNode | null = null;
  private dryGain: GainNode | null = null;
  private wetGain: GainNode | null = null;
  private convolver: ConvolverNode | null = null;
  private voiceBus: GainNode | null = null;
  private masterChain: MasterOutputChain | null = null;
  private sharedResources: VoiceSharedResources | null = null;
  private drumNoiseBuffer: AudioBuffer | null = null;
  private choirBank = new ChoirSampleBank();
  private sampleBank = new AcousticSampleBank();
  private drumBank = new DrumSampleBank();
  private irCache = new Map<'warm-room' | 'lush-hall', AudioBuffer>();
  private graphNodes: AudioNode[] = [];

  private activeVoices = new Set<InternalVoiceEntry>();
  private activeOpenHat: { startTime: number; choke: (atTime: number) => void } | null = null;
  private stateListeners = new Set<(state: string) => void>();
  private outputProfileListeners = new Set<(info: ResolvedOutputInfo) => void>();
  private isDucked = false;
  private chordVolume = 0.75;
  private melodyVolume = 0.5;
  private drumVolume = 0.75;
  private voiceVolume = 0.65;
  private ambience: AmbienceMode = 'warm-room';
  private outputProfile: AudioOutputProfile = 'auto';
  private resolvedOutputInfo: ResolvedOutputInfo = resolveAutoOutputInfo();
  private resolvedOutputProfile: ResolvedOutputProfile =
    this.resolvedOutputInfo.profile;
  private outputDetectSeq = 0;
  private outputSettleTimers: number[] = [];
  private outputPollTimer: number | null = null;
  private stateChangeBound: (() => void) | null = null;
  private deviceChangeBound: (() => void) | null = null;
  private sinkChangeBound: (() => void) | null = null;
  private visibilityChangeBound: (() => void) | null = null;
  private audioSessionChangeBound: (() => void) | null = null;

  private readMeasuredLatencyMs(ctx: AudioContext | null): number | null {
    const latency = (ctx as (AudioContext & { outputLatency?: number }) | null)
      ?.outputLatency;
    return typeof latency === 'number' &&
      Number.isFinite(latency) &&
      latency > 0
      ? Math.round(latency * 1000)
      : null;
  }

  private resolveSyncInfo(ctx: AudioContext | null): ResolvedOutputInfo {
    if (this.outputProfile !== 'auto') {
      return {
        profile: this.outputProfile,
        reason: 'manual',
        outputLatencyMs: this.readMeasuredLatencyMs(ctx),
        deviceLabel: null,
      };
    }
    const latency = (ctx as (AudioContext & { outputLatency?: number }) | null)
      ?.outputLatency;
    return resolveAutoOutputInfo({ outputLatency: latency });
  }

  private applyResolvedOutputInfo(
    next: ResolvedOutputInfo,
    ctx: AudioContext | null,
    forceApplyChain = false,
  ): void {
    if (forceApplyChain || next.profile !== this.resolvedOutputProfile) {
      this.resolvedOutputProfile = next.profile;
      this.masterChain?.setProfile(next.profile, ctx?.currentTime);
    }

    const prev = this.resolvedOutputInfo;
    const msChanged =
      (prev.outputLatencyMs === null) !== (next.outputLatencyMs === null) ||
      (prev.outputLatencyMs !== null &&
        next.outputLatencyMs !== null &&
        Math.abs(prev.outputLatencyMs - next.outputLatencyMs) >= 5);
    const infoChanged =
      prev.profile !== next.profile ||
      prev.reason !== next.reason ||
      prev.deviceLabel !== next.deviceLabel ||
      msChanged;

    if (infoChanged) {
      this.resolvedOutputInfo = next;
      const snapshot = { ...next };
      for (const listener of this.outputProfileListeners) {
        listener(snapshot);
      }
    }
  }

  private clearOutputSettleTimers(): void {
    if (typeof window === 'undefined') return;
    for (const id of this.outputSettleTimers) {
      window.clearTimeout(id);
    }
    this.outputSettleTimers = [];
  }

  private stopOutputPolling(): void {
    if (this.outputPollTimer !== null && typeof window !== 'undefined') {
      window.clearInterval(this.outputPollTimer);
    }
    this.outputPollTimer = null;
  }

  private checkLatencyOnly(ctx: AudioContext): void {
    if (this.ctx !== ctx || this.outputProfile !== 'auto') return;
    if (this.resolvedOutputInfo.reason === 'device-label') return;
    const next = this.resolveSyncInfo(ctx);
    this.applyResolvedOutputInfo(next, ctx);
  }

  private scheduleOutputSettleChecks(ctx: AudioContext): void {
    if (typeof window === 'undefined') return;
    this.clearOutputSettleTimers();
    const fastId = window.setTimeout(() => {
      if (this.ctx === ctx && this.outputProfile === 'auto') {
        this.checkLatencyOnly(ctx);
      }
    }, 250);
    const fullId = window.setTimeout(() => {
      if (this.ctx === ctx && this.outputProfile === 'auto') {
        this.resolveAndApplyOutputProfile(ctx, false);
      }
    }, 1000);
    this.outputSettleTimers.push(fastId, fullId);
  }

  private syncOutputPolling(ctx: AudioContext | null): void {
    const shouldPoll =
      ctx !== null && ctx.state === 'running' && this.outputProfile === 'auto';
    if (!shouldPoll) {
      this.stopOutputPolling();
      return;
    }
    if (this.outputPollTimer !== null || typeof window === 'undefined') {
      return;
    }
    this.outputPollTimer = window.setInterval(() => {
      if (
        this.ctx !== ctx ||
        ctx.state !== 'running' ||
        this.outputProfile !== 'auto'
      ) {
        this.stopOutputPolling();
        return;
      }
      this.checkLatencyOnly(ctx);
    }, 2000);
  }

  private resolveWithoutContext(): void {
    const seq = ++this.outputDetectSeq;
    const syncInfo = this.resolveSyncInfo(null);
    this.applyResolvedOutputInfo(syncInfo, null);

    if (this.outputProfile === 'auto') {
      void detectOutputProfileInfo(null).then((asyncInfo) => {
        if (
          seq !== this.outputDetectSeq ||
          this.outputProfile !== 'auto' ||
          this.ctx !== null
        ) {
          return;
        }
        this.applyResolvedOutputInfo(asyncInfo, null);
      });
    }
  }

  private resolveAndApplyOutputProfile(
    ctx: AudioContext,
    scheduleSettle = false,
  ): void {
    const seq = ++this.outputDetectSeq;
    if (this.outputProfile !== 'auto') {
      this.clearOutputSettleTimers();
      this.stopOutputPolling();
      this.applyResolvedOutputInfo(this.resolveSyncInfo(ctx), ctx, true);
      return;
    }

    if (this.resolvedOutputInfo.reason !== 'device-label') {
      const syncInfo = this.resolveSyncInfo(ctx);
      this.applyResolvedOutputInfo(syncInfo, ctx, true);
    }

    void detectOutputProfileInfo(ctx).then((asyncInfo) => {
      if (
        seq !== this.outputDetectSeq ||
        this.ctx !== ctx ||
        this.outputProfile !== 'auto'
      ) {
        return;
      }
      this.applyResolvedOutputInfo(asyncInfo, ctx, true);
    });

    if (scheduleSettle) {
      this.scheduleOutputSettleChecks(ctx);
    }
    this.syncOutputPolling(ctx);
  }

  private getOrCreateIr(
    ctx: AudioContext,
    mode: Exclude<AmbienceMode, 'dry'>,
  ): AudioBuffer {
    const cached = this.irCache.get(mode);
    if (cached) return cached;
    const ir = createAmbienceImpulseResponse(ctx, mode);
    this.irCache.set(mode, ir);
    return ir;
  }

  private initGraph(): AudioContext | null {
    if (this.ctx) return this.ctx;
    if (typeof window === 'undefined') return null;

    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext })
        .webkitAudioContext;
    if (!AudioCtx) return null;

    const ctx = new AudioCtx({ latencyHint: 'playback' });
    this.sharedResources = createVoiceSharedResources(ctx);

    const chordBus = ctx.createGain();
    chordBus.gain.value = this.isDucked ? DUCKED_CHORD_BUS_GAIN : 1.0;

    const chordLevelGain = ctx.createGain();
    chordLevelGain.gain.value = chordSliderToGain(this.chordVolume);

    const melodyBus = ctx.createGain();
    melodyBus.gain.value = 1.0;

    const melodyLevelGain = ctx.createGain();
    melodyLevelGain.gain.value = melodySliderToGain(this.melodyVolume);

    const warmthFilter = ctx.createBiquadFilter();
    warmthFilter.type = 'lowpass';
    warmthFilter.frequency.value = 6500;
    warmthFilter.Q.value = 0.5;

    const presenceShelf = ctx.createBiquadFilter();
    presenceShelf.type = 'highshelf';
    presenceShelf.frequency.value = 1600;
    presenceShelf.gain.value = 1.2;

    // Dynamic midrange pocket EQ engaged during narration so bass and top air
    // remain warm and intact while vocal clarity sits cleanly in the center.
    const voicePocketEq = ctx.createBiquadFilter();
    voicePocketEq.type = 'peaking';
    voicePocketEq.frequency.value = VOICE_POCKET_FREQ_HZ;
    voicePocketEq.Q.value = VOICE_POCKET_Q;
    voicePocketEq.gain.value = this.isDucked ? VOICE_POCKET_CUT_DB : 0;

    const ambCfg = AMBIENCE_CONFIGS[this.ambience];

    const dryGain = ctx.createGain();
    dryGain.gain.value = ambCfg.dryGain;

    const wetGain = ctx.createGain();
    wetGain.gain.value = ambCfg.wetGain;

    const reverbHpf = ctx.createBiquadFilter();
    reverbHpf.type = 'highpass';
    reverbHpf.frequency.value = 180;
    reverbHpf.Q.value = 0.707;

    const convolver = ctx.createConvolver();
    convolver.buffer = this.getOrCreateIr(
      ctx,
      this.ambience === 'dry' ? 'warm-room' : this.ambience,
    );

    const voiceBus = ctx.createGain();
    voiceBus.gain.value = voiceSliderToGain(this.voiceVolume);

    const drumBus = ctx.createGain();
    drumBus.gain.value = 1.0;

    const drumLevelGain = ctx.createGain();
    drumLevelGain.gain.value = drumSliderToGain(this.drumVolume);

    const drumReverbSend = ctx.createGain();
    drumReverbSend.gain.value = DRUM_REVERB_SEND_BY_AMBIENCE[this.ambience];

    const drumNoiseBuffer = createDrumNoiseBuffer(ctx);

    const initialInfo = this.resolveSyncInfo(ctx);
    const masterChain = new MasterOutputChain(ctx, initialInfo.profile);
    this.applyResolvedOutputInfo(initialInfo, ctx, false);

    chordBus.connect(chordLevelGain);
    chordLevelGain.connect(warmthFilter);
    warmthFilter.connect(presenceShelf);
    presenceShelf.connect(voicePocketEq);
    melodyBus.connect(melodyLevelGain);
    melodyLevelGain.connect(voicePocketEq);
    voicePocketEq.connect(dryGain);
    voicePocketEq.connect(reverbHpf);
    reverbHpf.connect(convolver);
    convolver.connect(wetGain);

    drumBus.connect(drumLevelGain);
    drumLevelGain.connect(masterChain.input);
    drumLevelGain.connect(drumReverbSend);
    drumReverbSend.connect(reverbHpf);

    dryGain.connect(masterChain.input);
    wetGain.connect(masterChain.input);
    voiceBus.connect(masterChain.voicePresenceEq);
    masterChain.output.connect(ctx.destination);

    const onStateChange = () => {
      const state = ctx.state as string;
      this.syncOutputPolling(ctx);
      if (state === 'running' && this.outputProfile === 'auto') {
        this.resolveAndApplyOutputProfile(ctx, true);
      }
      for (const listener of this.stateListeners) {
        listener(state);
      }
    };
    ctx.addEventListener('statechange', onStateChange);

    const onSinkChange = () => {
      if (this.ctx === ctx && this.outputProfile === 'auto') {
        this.resolveAndApplyOutputProfile(ctx, true);
      }
    };
    try {
      (ctx as unknown as EventTarget).addEventListener?.(
        'sinkchange',
        onSinkChange,
      );
      this.sinkChangeBound = onSinkChange;
    } catch {
      // Ignore if AudioContext sinkchange event is unsupported.
    }

    if (
      typeof navigator !== 'undefined' &&
      navigator.mediaDevices &&
      typeof navigator.mediaDevices.addEventListener === 'function'
    ) {
      const onDeviceChange = () => {
        if (this.ctx === ctx && this.outputProfile === 'auto') {
          this.resolveAndApplyOutputProfile(ctx, true);
        }
      };
      try {
        navigator.mediaDevices.addEventListener('devicechange', onDeviceChange);
        this.deviceChangeBound = onDeviceChange;
      } catch {
        // Ignore restricted mediaDevices environments.
      }
    }

    if (typeof navigator !== 'undefined') {
      const audioSession = (
        navigator as Navigator & { audioSession?: EventTarget }
      ).audioSession;
      if (audioSession && typeof audioSession.addEventListener === 'function') {
        const onAudioSessionChange = () => {
          if (this.ctx === ctx && this.outputProfile === 'auto') {
            this.resolveAndApplyOutputProfile(ctx, true);
          }
        };
        try {
          audioSession.addEventListener('statechange', onAudioSessionChange);
          this.audioSessionChangeBound = onAudioSessionChange;
        } catch {
          // Ignore unsupported audioSession event listeners.
        }
      }
    }

    if (typeof document !== 'undefined') {
      const onVisibilityChange = () => {
        if (
          this.ctx === ctx &&
          this.outputProfile === 'auto' &&
          document.visibilityState === 'visible'
        ) {
          this.resolveAndApplyOutputProfile(ctx, true);
        }
      };
      document.addEventListener('visibilitychange', onVisibilityChange);
      this.visibilityChangeBound = onVisibilityChange;
    }

    this.ctx = ctx;
    this.chordBus = chordBus;
    this.chordLevelGain = chordLevelGain;
    this.melodyBus = melodyBus;
    this.melodyLevelGain = melodyLevelGain;
    this.drumBus = drumBus;
    this.drumLevelGain = drumLevelGain;
    this.drumReverbSend = drumReverbSend;
    this.drumNoiseBuffer = drumNoiseBuffer;
    this.voicePocketEq = voicePocketEq;
    this.dryGain = dryGain;
    this.wetGain = wetGain;
    this.convolver = convolver;
    this.voiceBus = voiceBus;
    this.masterChain = masterChain;
    this.graphNodes = [
      chordBus,
      chordLevelGain,
      melodyBus,
      melodyLevelGain,
      drumBus,
      drumLevelGain,
      drumReverbSend,
      warmthFilter,
      presenceShelf,
      voicePocketEq,
      dryGain,
      wetGain,
      reverbHpf,
      convolver,
      voiceBus,
      ...masterChain.nodes,
    ];
    this.stateChangeBound = onStateChange;

    if (this.outputProfile === 'auto') {
      this.resolveAndApplyOutputProfile(ctx, true);
    }

    return ctx;
  }

  async ensureContext(): Promise<void> {
    const ctx = this.initGraph();
    if (!ctx) return;
    if (ctx.state !== 'running') {
      try {
        await ctx.resume();
      } catch {
        // Browsers may reject if called outside gesture; handled on state checks.
      }
    }
    if (this.outputProfile === 'auto') {
      this.resolveAndApplyOutputProfile(ctx, true);
    }
  }

  getAudioContext(): AudioContext | null {
    return this.ctx ?? this.initGraph();
  }

  getCompressorInput(): AudioNode | null {
    if (!this.ctx) this.initGraph();
    return this.masterChain?.input ?? null;
  }

  getVoiceInput(): AudioNode | null {
    if (!this.ctx) this.initGraph();
    return this.voiceBus;
  }

  getCurrentTime(): number {
    return this.ctx ? this.ctx.currentTime : 0;
  }

  getContextState(): string {
    return this.ctx ? (this.ctx.state as string) : 'suspended';
  }

  onStateChange(cb: (state: string) => void): () => void {
    this.stateListeners.add(cb);
    return () => {
      this.stateListeners.delete(cb);
    };
  }

  setDucked(ducked: boolean, atTime?: number, timeConstantSec = 0.08): void {
    this.isDucked = ducked;
    if (!this.ctx || !this.chordBus) return;
    const t = Math.max(this.ctx.currentTime, atTime ?? this.ctx.currentTime);
    const tau = Math.max(0.004, timeConstantSec);
    this.chordBus.gain.setTargetAtTime(
      ducked ? DUCKED_CHORD_BUS_GAIN : 1.0,
      t,
      tau,
    );
    if (this.voicePocketEq) {
      this.voicePocketEq.gain.setTargetAtTime(
        ducked ? VOICE_POCKET_CUT_DB : 0,
        t,
        tau,
      );
    }
  }

  setChordVolume(volume: number): void {
    this.chordVolume = Math.max(0, Math.min(1, volume));
    if (!this.ctx || !this.chordLevelGain) return;
    this.chordLevelGain.gain.setTargetAtTime(
      chordSliderToGain(this.chordVolume),
      this.ctx.currentTime,
      0.04,
    );
  }

  setMelodyVolume(volume: number): void {
    this.melodyVolume = Math.max(0, Math.min(1, volume));
    if (!this.ctx || !this.melodyLevelGain) return;
    this.melodyLevelGain.gain.setTargetAtTime(
      melodySliderToGain(this.melodyVolume),
      this.ctx.currentTime,
      0.04,
    );
  }

  setVoiceVolume(volume: number): void {
    this.voiceVolume = Math.max(0, Math.min(1, volume));
    if (!this.ctx || !this.voiceBus) return;
    this.voiceBus.gain.setTargetAtTime(
      voiceSliderToGain(this.voiceVolume),
      this.ctx.currentTime,
      0.04,
    );
  }

  setDrumVolume(volume: number): void {
    this.drumVolume = Math.max(0, Math.min(1, volume));
    if (!this.ctx || !this.drumLevelGain) return;
    this.drumLevelGain.gain.setTargetAtTime(
      drumSliderToGain(this.drumVolume),
      this.ctx.currentTime,
      0.04,
    );
  }

  setAmbience(mode: AmbienceMode): void {
    this.ambience = mode;
    if (!this.ctx || !this.dryGain || !this.wetGain || !this.convolver) return;

    const now = this.ctx.currentTime;
    const cfg = AMBIENCE_CONFIGS[mode];
    this.dryGain.gain.setTargetAtTime(cfg.dryGain, now, 0.04);
    this.drumReverbSend?.gain.setTargetAtTime(
      DRUM_REVERB_SEND_BY_AMBIENCE[mode],
      now,
      0.04,
    );

    if (mode === 'dry') {
      this.wetGain.gain.setTargetAtTime(0, now, 0.04);
      return;
    }

    const nextIr = this.getOrCreateIr(this.ctx, mode);
    if (this.convolver.buffer !== nextIr) {
      this.convolver.buffer = nextIr;
    }
    this.wetGain.gain.setTargetAtTime(cfg.wetGain, now, 0.05);
  }

  setOutputProfile(profile: AudioOutputProfile): void {
    this.outputProfile = profile;
    if (this.ctx && this.masterChain) {
      this.resolveAndApplyOutputProfile(this.ctx, profile === 'auto');
      return;
    }
    this.clearOutputSettleTimers();
    this.stopOutputPolling();
    this.resolveWithoutContext();
  }

  refreshOutputProfile(): void {
    if (this.ctx && this.masterChain) {
      this.resolveAndApplyOutputProfile(
        this.ctx,
        this.outputProfile === 'auto',
      );
      return;
    }
    this.resolveWithoutContext();
  }

  getResolvedOutputProfile(): ResolvedOutputProfile {
    return this.resolvedOutputProfile;
  }

  getResolvedOutputInfo(): ResolvedOutputInfo {
    return { ...this.resolvedOutputInfo };
  }

  onOutputProfileChange(cb: (info: ResolvedOutputInfo) => void): () => void {
    this.outputProfileListeners.add(cb);
    return () => {
      this.outputProfileListeners.delete(cb);
    };
  }

  async preloadTimbre(timbre: TimbreId): Promise<void> {
    if (timbre === 'satb-choir') {
      const ctx = this.initGraph();
      if (!ctx) return;
      await this.choirBank.preload(ctx);
      return;
    }
    if (isAcousticSampleTimbre(timbre)) {
      const ctx = this.initGraph();
      if (!ctx) return;
      await this.sampleBank.preload(ctx, timbre);
    }
  }

  async preloadDrumKit(kit: DrumKitId): Promise<void> {
    if (!isSampledDrumKit(kit)) return;
    const ctx = this.initGraph();
    if (!ctx) return;
    await this.drumBank.preload(ctx, kit);
  }

  playDrumBar(
    hits: readonly ScheduledDrumHit[],
    startTime: number,
    kit: DrumKitId,
  ): ChordVoiceHandle {
    const ctx = this.initGraph();
    if (!ctx || !this.drumBus || !this.drumNoiseBuffer || hits.length === 0) {
      return { release: () => {} };
    }

    const baseStart = Math.max(ctx.currentTime + 0.005, startTime);
    const orderedHits = [...hits].sort((a, b) => a.offsetSec - b.offsetSec);
    const handles: DrumVoiceHandle[] = [];

    for (const hit of orderedHits) {
      const handle = scheduleDrumHit({
        ctx,
        destination: this.drumBus,
        kit,
        hit,
        chordStart: baseStart,
        noiseBuffer: this.drumNoiseBuffer,
        drumBank: this.drumBank,
      });

      const isClosingHat =
        hit.piece === 'hihat-closed' ||
        hit.piece === 'hihat-closed-alt' ||
        hit.piece === 'hihat-pedal';
      if (
        isClosingHat &&
        this.activeOpenHat &&
        handle.startTime > this.activeOpenHat.startTime
      ) {
        this.activeOpenHat.choke(handle.startTime);
        this.activeOpenHat = null;
      }
      if (hit.piece === 'hihat-open') {
        this.activeOpenHat = {
          startTime: handle.startTime,
          choke: handle.choke,
        };
      }
      handles.push(handle);
    }

    let released = false;
    const entry: InternalVoiceEntry = {
      release: (atTime: number, customFadeSec = 0.04) => {
        if (released) return;
        released = true;
        this.activeVoices.delete(entry);
        for (const h of handles) {
          h.cancelOrFade(atTime, customFadeSec);
        }
      },
    };
    this.activeVoices.add(entry);

    return {
      release: (atTime: number, customFadeSec?: number) => {
        entry.release(atTime, customFadeSec);
      },
    };
  }

  playChord(
    notes: readonly ScheduledNote[],
    startTime: number,
    timbre: TimbreId,
  ): ChordVoiceHandle {
    const ctx = this.initGraph();
    if (!ctx || !this.chordBus || !this.sharedResources) {
      return { release: () => {} };
    }
    const chordDestination = this.chordBus;
    const melodyDestination = this.melodyBus ?? this.chordBus;
    const shared = this.sharedResources;

    const baseStart = Math.max(ctx.currentTime + 0.005, startTime);
    const chordNoteCount = notes.filter((n) => n.role !== 'melody').length;
    const chordCountScale = 1 / Math.sqrt(Math.max(1, chordNoteCount));
    const noteReleases: ((atTime: number, customFadeSec?: number) => void)[] = [];

    notes.forEach((note, index) => {
      const isMelody = note.role === 'melody';
      const pan = note.pan ?? computeVoicePan(index, notes.length, note.role);
      const releaseFn = this.scheduleSingleNote(
        ctx,
        isMelody ? melodyDestination : chordDestination,
        note,
        index,
        baseStart,
        isMelody ? MELODY_COUNT_SCALE : chordCountScale,
        note.timbre ?? timbre,
        pan,
        shared,
      );
      noteReleases.push(releaseFn);
    });

    let released = false;
    const entry: InternalVoiceEntry = {
      release: (atTime: number, customFadeSec?: number) => {
        if (released) return;
        released = true;
        this.activeVoices.delete(entry);
        for (const fn of noteReleases) {
          fn(atTime, customFadeSec);
        }
      },
    };
    this.activeVoices.add(entry);

    return {
      release: (atTime: number, customFadeSec?: number) => {
        entry.release(atTime, customFadeSec);
      },
    };
  }

  private scheduleSingleNote(
    ctx: AudioContext,
    destination: AudioNode,
    note: ScheduledNote,
    voiceIndex: number,
    chordStart: number,
    countScale: number,
    timbre: TimbreId,
    pan: number,
    shared: VoiceSharedResources,
  ): (atTime: number, customFadeSec?: number) => void {
    const now = ctx.currentTime;
    const t0 = Math.max(now + 0.004, chordStart + note.offsetSec);
    const freq = midiToFreq(note.midi);
    const peakGain = note.velocity * countScale * 0.44;

    // Dual-gain architecture: envGain handles attack/decay undisturbed while
    // releaseGain stays strictly at 1.0 until linear fade-out to zero.
    const envGain = ctx.createGain();
    envGain.gain.setValueAtTime(0, now);
    envGain.gain.setValueAtTime(0, t0);

    const releaseGain = ctx.createGain();
    releaseGain.gain.setValueAtTime(1.0, now);

    const built = buildInstrumentVoice(timbre, {
      ctx,
      now,
      t0,
      freq,
      peakGain,
      note,
      voiceIndex,
      envGain,
      shared,
      choirBank: this.choirBank,
      sampleBank: this.sampleBank,
    });

    envGain.connect(releaseGain);

    const extraNodes: AudioNode[] = [envGain, releaseGain];
    if (typeof ctx.createStereoPanner === 'function') {
      const panner = ctx.createStereoPanner();
      panner.pan.setValueAtTime(pan, now);
      releaseGain.connect(panner);
      panner.connect(destination);
      extraNodes.push(panner);
    } else {
      releaseGain.connect(destination);
    }

    const cleanup = () => {
      for (const osc of built.oscs) {
        try {
          osc.disconnect();
        } catch {
          // Ignore already-disconnected nodes.
        }
      }
      for (const src of built.bufferSources) {
        try {
          src.disconnect();
        } catch {
          // Ignore
        }
      }
      for (const node of [...built.auxNodes, ...extraNodes]) {
        try {
          node.disconnect();
        } catch {
          // Ignore
        }
      }
    };

    const cleanupDriver = built.oscs[0] ?? built.bufferSources[0];
    if (cleanupDriver) {
      cleanupDriver.onended = cleanup;
    }

    for (const osc of built.oscs) {
      osc.start(t0);
    }
    for (const src of built.bufferSources) {
      src.start(t0);
    }

    const stopSourcesAt = (when: number) => {
      for (const osc of built.oscs) {
        try {
          osc.stop(when);
        } catch {
          // Ignore if oscillator has not started or already stopped.
        }
      }
      for (const src of built.bufferSources) {
        try {
          src.stop(when);
        } catch {
          // Noise burst normally finishes on its own in 50ms.
        }
      }
    };

    const natReleaseStart =
      note.durationSec !== null ? t0 + note.durationSec : null;
    if (natReleaseStart !== null) {
      releaseGain.gain.setValueAtTime(1.0, natReleaseStart);
      releaseGain.gain.linearRampToValueAtTime(
        0,
        natReleaseStart + built.defaultReleaseSec,
      );
      stopSourcesAt(natReleaseStart + built.defaultReleaseSec + 0.04);
    }

    let forcedReleased = false;
    const triggerRelease = (atTime: number, customFadeSec?: number) => {
      if (forcedReleased) return;
      forcedReleased = true;

      const fadeSec = customFadeSec ?? built.defaultReleaseSec;
      const nowNow = ctx.currentTime;
      const reqTime = Math.max(atTime, nowNow);

      // Cancel pending future notes cleanly before onset so zero ghost notes sound.
      if (reqTime < t0) {
        releaseGain.gain.cancelScheduledValues?.(nowNow);
        envGain.gain.cancelScheduledValues?.(nowNow);
        releaseGain.gain.setValueAtTime(0, nowNow);
        stopSourcesAt(t0 + 0.005);
        return;
      }

      const releaseStart = Math.max(reqTime, t0 + 0.015);
      if (natReleaseStart !== null && releaseStart >= natReleaseStart + built.defaultReleaseSec) {
        return;
      }

      const startLevel =
        natReleaseStart !== null && releaseStart > natReleaseStart
          ? Math.max(
              0,
              1 - (releaseStart - natReleaseStart) / Math.max(0.001, built.defaultReleaseSec),
            )
          : 1.0;

      releaseGain.gain.cancelScheduledValues?.(releaseStart);
      releaseGain.gain.setValueAtTime(startLevel, releaseStart);
      releaseGain.gain.linearRampToValueAtTime(0, releaseStart + fadeSec);
      stopSourcesAt(releaseStart + fadeSec + 0.04);
    };

    return triggerRelease;
  }

  releaseAll(fadeSec = 0.06): void {
    const now = this.getCurrentTime();
    this.activeOpenHat = null;
    for (const entry of Array.from(this.activeVoices)) {
      entry.release(now, fadeSec);
    }
    this.activeVoices.clear();
  }

  dispose(): void {
    this.outputDetectSeq++;
    this.clearOutputSettleTimers();
    this.stopOutputPolling();
    this.releaseAll(0.02);
    if (this.ctx && this.stateChangeBound) {
      this.ctx.removeEventListener('statechange', this.stateChangeBound);
    }
    this.stateChangeBound = null;
    if (this.ctx && this.sinkChangeBound) {
      try {
        (this.ctx as unknown as EventTarget).removeEventListener?.(
          'sinkchange',
          this.sinkChangeBound,
        );
      } catch {
        // Ignore
      }
    }
    this.sinkChangeBound = null;
    if (
      this.deviceChangeBound &&
      typeof navigator !== 'undefined' &&
      navigator.mediaDevices &&
      typeof navigator.mediaDevices.removeEventListener === 'function'
    ) {
      try {
        navigator.mediaDevices.removeEventListener(
          'devicechange',
          this.deviceChangeBound,
        );
      } catch {
        // Ignore
      }
    }
    this.deviceChangeBound = null;
    if (this.audioSessionChangeBound && typeof navigator !== 'undefined') {
      const audioSession = (
        navigator as Navigator & { audioSession?: EventTarget }
      ).audioSession;
      if (
        audioSession &&
        typeof audioSession.removeEventListener === 'function'
      ) {
        try {
          audioSession.removeEventListener(
            'statechange',
            this.audioSessionChangeBound,
          );
        } catch {
          // Ignore
        }
      }
    }
    this.audioSessionChangeBound = null;
    if (this.visibilityChangeBound && typeof document !== 'undefined') {
      document.removeEventListener(
        'visibilitychange',
        this.visibilityChangeBound,
      );
    }
    this.visibilityChangeBound = null;
    this.outputProfileListeners.clear();
    this.stateListeners.clear();
    if (this.ctx && this.ctx.state !== 'closed') {
      void this.ctx.close().catch(() => {});
    }
    for (const node of this.graphNodes) {
      try {
        node.disconnect();
      } catch {
        // Ignore already-disconnected nodes.
      }
    }
    this.graphNodes = [];
    this.irCache.clear();
    this.choirBank.clear();
    this.sampleBank.clear();
    this.drumBank.clear();
    this.drumNoiseBuffer = null;
    this.activeOpenHat = null;
    this.sharedResources = null;
    this.ctx = null;
    this.chordBus = null;
    this.chordLevelGain = null;
    this.melodyBus = null;
    this.melodyLevelGain = null;
    this.drumBus = null;
    this.drumLevelGain = null;
    this.drumReverbSend = null;
    this.voicePocketEq = null;
    this.dryGain = null;
    this.wetGain = null;
    this.convolver = null;
    this.voiceBus = null;
    this.masterChain?.dispose();
    this.masterChain = null;
  }
}
