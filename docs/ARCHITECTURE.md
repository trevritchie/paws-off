# Paws Off Architecture

This document describes the module boundaries, audio signal routing, music generation pipeline, hands-free session loop, and mobile/pocket reliability mechanisms of **Paws Off**.

---

## 1. Layered Module Boundaries

Dependencies flow strictly downward in an acyclic graph:

```text
src/types/settings.ts
  -> src/music/*
  -> src/audio/*
  -> src/engine/*
  -> src/hooks/useEarTrainer.ts
  -> src/components/* + src/App.tsx
```

`src/types/settings.ts` must remain free of runtime imports from `src/audio/` so that music, audio, engine, and UI layers can all import `SessionSettings` without circular dependencies.

---

## 2. Hands-Free Session State Machine (`src/engine/sessionController.ts`)

`SessionController` runs the continuous ear-training loop across these phases:

```text
idle
  -> orienting_voice      (announces key, e.g. "Key of C")
  -> orienting_cadence    (plays I - IV - V - I cadence, melody muted)
  -> inter_phase_pause
  -> question_playing     (plays progression + optional melody)
  -> repeat_pause         (optional repeats when questionRepeats > 1)
  -> pre_answer_pause     (thinking time before reveal)
  -> answer_revealing     (speaks chord names, optional chords behind speech, melody muted)
  -> post_answer_pause
  -> post_answer_replay   (optional replay of question + melody after reveal)
  -> next_question_pause  (loops to question_playing, or orienting_voice on key rotation)
```

Key behavioral safeguards:
- **Epoch guard:** Every `stop()`, `skip()`, `replay()`, or session restart increments an internal `epoch` counter. Any pending timer or asynchronous speech callback captures the current `epoch` and aborts immediately if it no longer matches.
- **Hybrid Answer Reveal:** Paces spoken chord names against chord bar duration (`answerRevealBpm`), supports optional chords playing softly behind speech (`playChordsDuringReveal`), and avoids overlapping speech with cadence/question playback.
- **Melody & Drum gating:** Melody and procedural drums play identically during `question_playing`, repeats, and `post_answer_replay`, and stay muted during `orienting_cadence` and `answer_revealing` so orientation and spoken answers remain unobstructed.
- **Idle previews:** While `idle`, toggling a chord or adjusting melody settings can trigger short non-looping chord or progression previews without entering the session loop.

---

## 3. Music Theory, SATB Voicing & Melody Pipeline (`src/music/`)

- **Chord Catalog (`src/music/chords.ts`):**
  - 23 chords total: 7 diatonic triads (`I`..`viio`), 7 diatonic sevenths (`Imaj7`..`viiø7`), 4 secondary dominant triads (`V/ii`, `V/iii`, `V/V`, `V/vi`), and 5 secondary dominant sevenths (`V7/ii`, `V7/iii`, `V7/IV`, `V7/V`, `V7/vi`). `V/IV` triad is omitted because its pitch classes are identical to tonic `I`.
  - 5 inversion display and spoken modes: `inversion-name`, `figured-bass`, `bass-tone`, `scale-degree`, and `solfege`.
  - Exposes `getChordAvailableTensionOffsets` and `getChordScalePitchClasses` for melody generation.
- **Progression & Inversion Generator (`src/music/generator.ts`):**
  - Weighted progression selection supporting strict or free secondary dominant resolution (`resolveSecondaryDominants`).
  - `generateProgressionWithInversions` and `assignProgressionInversions` apply global inversion defaults plus per-chord overrides, supporting both musical and random inversion selection.
- **4-Voice SATB Voicer (`src/music/voicing.ts`):**
  - `RootBassVoiceLedStrategy` uses Viterbi dynamic programming across SATB voices.
  - Enforces bass bounds `[E2, G3]`, classical doubling rules (doubles bass on `6/4` and `viio6`; avoids doubling the leading tone on `V6` and `V6/x`), and penalizes minor-2nd inner-voice clashes and parallel 5ths/8ves.
  - When melody is enabled, constrains upper chord range (`{ maxUpperMidi: 72, upperCenterTarget: 63 }`) to leave clear headroom for the top-line melody.
- **Counterpoint Melody & Procedural Drums (`src/music/melody.ts`, `src/music/drums.ts`):**
  - `melody.ts` generates 2-4 note lyrical bar rhythms and runs a stochastic counterpoint beam search (`beamWidth = 24`) with `Chord tones only` vs. `Allow tensions`.
  - `drums.ts` generates cohesive 2-bar `A-B-A-B'` drum grooves across `Auto` + 6 styles (`pop-rock`, `lofi-chill`, `jazz-swing`, `bossa-latin`, `funk-pocket`, `half-time`) using metric hierarchy anchors, moderate syncopation, ghost notes, high-BPM thinning, open hi-hat choke pairing, and optional stereo drum placement.
- **Arrangement & Panning (`src/music/arrangement.ts`, `src/music/panning.ts`):**
  - `WarmBlockArrangement` emits `ScheduledNote` events tagged with `role: 'bass' | 'harmony' | 'melody'`, plus optional per-note `timbre`, `pan`, and choir `vowel`.
  - Stereo panning supports `left-to-right`, `satb`, and voice-led `random`.

---

## 4. Web Audio Signal Graph (`src/audio/synth.ts`, `src/audio/mastering.ts`, `src/audio/instruments/`)

```text
Chord voices  --> chordBus  --> chordLevelGain  --> warmthFilter --> presenceShelf --+
                                                                                     v
Melody voices --> melodyBus --> melodyLevelGain ---------------------------------> voicePocketEq
                                                                                     |
                   +-----------------------------------------------------------------+
                   v
       [ dryGain & reverbHpf (180 Hz) -> convolver -> wetGain ] --> masterInput
                                                                       ^
Drum hits     --> drumBus   --> drumLevelGain -------------------------+
                                    |                                  |
                                    +--> drumReverbSend -> reverbHpf   |
                                                                       |
Voice clips   --> voiceBus --> voicePresenceEq ------------------------+
Tonic drone   --> ChromaticDrone --------------------------------------+
                                                                       |
                                                                       v
   masterInput --> [ subHpf (105/30 Hz) || 4x bassExciter (140-440 Hz) ] --> tonalSum
               --> presenceEq --> airShelf --> loudnessDrive --> glueCompressor
               --> 4x softClipper --> safetyLimiter (-1.8 dB, 20:1) --> outputTrim (0.89) --> destination
```

- **30 Timbres & 4 Drum Kits:** 14 pure Web Audio synths (`velvet-pad`, `felt-piano`, `warm-rhodes`, `soft-vibes`, `wurlitzer`, `juno-poly`, `jazz-organ`, `glass-celesta`, `lofi-tape`, `harpsichord`, `kalimba`, `analog-brass`, `retro-8bit`, `shimmer-pad`), 1 sampled+formant choir (`satb-choir`), and 15 sampled acoustic instruments (`grand-piano`, `warm-strings`, `chamber-cello`, `french-horn`, `concert-harp`, `nylon-guitar`, `clean-guitar`, `harmonium`, `pipe-organ`, `marimba`, `woodwind-choir`, `steel-guitar`, `pizzicato-strings`, `warm-sax`, `warm-trombone`), plus 2 pure Web Audio drum machines (`drum-machine-crisp` `Electro 909` default at `75%` volume and `drum-machine-808` in `src/audio/drumSynth.ts`) and 2 CC0 1.0 sampled kits (`acoustic-kit` studio acoustic and `lofi-kit` chill-hop study drums in `src/audio/drumSampleBank.ts`). `drumLevelGain` feeds `masterInput` dry for tight transient punch alongside a gentle ambience-scaled `drumReverbSend`, while `playDrumBar` enforces hi-hat open/closed choke.
- **Output Profiles (`AudioOutputProfile`):** Defaults to `'auto'`, resolving best-effort via exposed `audiooutput` labels (AirPods, CarPlay, Bluetooth, AUX, USB), hardware `outputLatency` (40 ms threshold on iOS/iPadOS to catch wired ~55 ms CarPlay, wireless CarPlay, and AirPods while keeping built-in ~20 ms speakers on `'phone-speaker'`; 100 ms threshold on Android), and mobile vs. desktop form factor without mic permission prompts. `PolySynth` monitors `statechange`, `sinkchange`, `devicechange`, `audioSession`, `visibilitychange`, and short active settling checks, and publishes `ResolvedOutputInfo` so **Advanced settings** displays a live status hint under `Auto` (with manual override between `'phone-speaker'` at 105 Hz high-pass / `4x` bass exciter / +4.5 dB drive and `'headphones'` at 30 Hz extension / flat studio EQ / +3.2 dB drive). Both route through a `4x` transparent linear-to-tanh soft-clipper (`0.78..0.92`) and 20:1 brickwall safety limiter (`-1.0 dBFS` trim).
- **Studio Ambience (`src/audio/reverb.ts`):** `createAmbienceImpulseResponse` synthesizes stereo-decorrelated impulse responses with discrete multi-tap early reflections (`12-52 ms` Warm Room, `24-76 ms` Lush Hall), progressive HF air damping, and an upstream `180 Hz` reverb high-pass filter.
- **Independent Harmony/Melody Scaling:** `PolySynth.playChord` computes `chordCountScale` from chord voice count separately from `MELODY_COUNT_SCALE` (`0.58`) so enabling melody never ducks chord accompaniment, and `melodyBus` bypasses `warmthFilter` to cut cleanly above the harmony.
- **Clean Early Cancellation:** `scheduleSingleNote` separates natural note-end release from explicit `releaseAll()` cancellation so stopping or skipping mid-phrase never leaves future scheduled notes playing ghost audio.

---

## 5. Voice Announcements & Pocket Reliability (`src/engine/`)

- **Voice Routing (`hybridAnnouncer.ts`, `audioAnnouncer.ts`, `speech.ts`):**
  - `HybridVoiceAnnouncer` defaults to `'recorded'` (`AudioBufferAnnouncer`) using 73 pre-rendered MP3s in `public/voice/` (`VOICE_CLIPS_VERSION = '10'`), falling back to `WebSpeechAnnouncer` (`'speech-synthesis'`) if offline or uncached.
  - Inverted chord phrases chain 2 clips (`[baseUrl, suffixUrl]`) with `CHAIN_OVERLAP_SEC = 0.19` for natural spoken cadence.
- **Background & Lock-Screen Stability:**
  - `workerTimer.ts` + `timerWorker.ts` run a 25 ms Web Worker lookahead clock so browser tab throttling does not stall transitions.
  - `PocketManager` (`pocketManager.ts`) integrates Media Session API lock-screen controls (`play`, `pause`, `stop`, `previoustrack`, `nexttrack`), Screen Wake Lock (re-acquired on `visibilitychange`), and `SilentKeepAlive` (`silentKeepAlive.ts`) to keep mobile audio sessions active in a pocket.

---

## 6. Persistence & Settings Migrations (`src/types/settings.ts`)

- Settings persist to `localStorage` under `paws-off:settings:v2` and pass through `sanitizeSettings` on load to clamp numeric bounds, drop unknown chord IDs, and fill newly added defaults.
- `volumeCalibrationVersion` (`VOLUME_CALIBRATION_VERSION = 2`) handles one-time mix migrations.
- Switching the chord sound defaults `melodyTimbre` to match the selected chord timbre, while preserving manual melody timbre overrides.

---

## 7. Key Architectural Decisions

- **Pre-rendered `AvaNeural` MP3s + 2-clip chaining over Web Speech alone:** Eliminates mobile TTS latency/voice inconsistency and scales to all 23 chords x 5 inversion modes using 73 clips instead of hundreds of combinatorial recordings.
- **`64k` mono MP3 samples + Web Audio stereo panning:** Keeps per-instrument bundles small (~140-260 KB) for fast mobile decoding while letting `StereoPannerNode` shape SATB width dynamically.
- **`V/IV` triad omitted:** In major keys, `V/IV` is pitch-class identical to tonic `I`, whereas `V7/IV` introduces the distinctive `b7` (`fa` -> `mi`) and is included.
