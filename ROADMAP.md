# Paws Off Roadmap

## Architecture Boundaries

The codebase enforces clean boundaries so music theory, audio rendering, session orchestration, and UI stay decoupled:

| Layer | File / Interface | Current Implementation |
| --- | --- | --- |
| Chord & Theory | `src/music/chords.ts`, `generator.ts` | 23 chords (diatonic triads/7ths + secondary dominants), strict/free resolution, 5 inversion notation modes |
| Voicing, Melody & Drums | `src/music/voicing.ts`, `melody.ts`, `drums.ts` | `RootBassVoiceLedStrategy` (4-voice SATB Viterbi DP), counterpoint melody beam search, and procedural 2-bar drum groove generator (`Auto` + 6 styles) |
| Arrangement | `src/music/arrangement.ts`, `panning.ts` | `WarmBlockArrangement` (`bass` / `harmony` / `melody` roles) + stereo panning (`left-to-right`, `satb`, `random`) |
| Sound Engine | `src/audio/synth.ts`, `mastering.ts`, `instruments/`, `drumSynth.ts` | `PolySynth` with independent `chordBus`, `melodyBus`, and `drumBus`, 30 timbres, 4 drum kits (`Electro 909` default + `Classic 808` + 2 CC0 sampled kits), studio ER reverb, and `MasterOutputChain` (`Auto` / `Phone Speaker` / `Headphones`) |
| Voice Output | `src/engine/hybridAnnouncer.ts` | `HybridVoiceAnnouncer` (`AudioBufferAnnouncer` with 73 mastered MP3s + 2-clip chaining, `WebSpeechAnnouncer` fallback) |
| Session Loop | `src/engine/sessionController.ts` | Epoch-guarded state machine + `PocketManager` (Media Session, Wake Lock, `SilentKeepAlive`) + Web Worker clock |

---

## Shipped Milestones

- **Secondary Dominants:** `V/x` and `V7/x` chords with strict resolution mode and progression weighting.
- **4-Voice SATB Inversions & Progressive Disclosure:** Global + per-chord inversion toggles across triads, sevenths, and secondary dominants, with 5 display/spoken modes (`inversion-name`, `figured-bass`, `bass-tone`, `scale-degree`, `solfege`).
- **Pre-Rendered Voice Clips:** 73 broadcast-mastered `en-US-AvaNeural` MP3 clips with 2-clip overlap chaining (`CHAIN_OVERLAP_SEC = 0.19`) and documented offline TTS pipeline (`scripts/generate_voice_clips.py`).
- **14 Timbres & Sample Pipeline:** 4 Web Audio synths, sampled+formant `SATB Choir`, and 9 sampled acoustic instruments processed via `scripts/process_samples.py` and documented in `docs/AUDIO_PIPELINE.md`.
- **Counterpoint Melody Overlay:** Top-line melody (`Melody over chords`) with `Allow tensions`, melody volume slider, and auto-paired contrasting melody timbres with manual override.
- **Studio Mastering & Expanded 30-Timbre Library:** Native Web Audio `MasterOutputChain` (`Auto` output detection with `Phone Speaker` / `Headphones` override in Advanced settings, sub-bass HPF, `4x` missing-fundamental bass exciter, glue compressor, `4x` transparent soft-clipper, and brickwall safety limiter), multi-tap early-reflection reverb, category filter tabs (`All | Keys | Strings | Winds | Synths`), 6 new sampled acoustic packs (`Rosewood Marimba`, `Woodwind Choir`, `Steel Guitar`, `Pizzicato Strings`, `Warm Saxophone`, `Trombone Choir`), and 10 new pure Web Audio synths (`Wurlitzer EP`, `Juno Poly`, `Jazz Organ`, `Glass Celesta`, `Lo-Fi Tape Keys`, `Harpsichord`, `Kalimba`, `Analog Brass`, `Retro 8-Bit`, `Shimmer Pad`).
- **Procedural Drum Grooves & 4 Drum Kits:** Off-by-default procedural **Drum groove** engine (`Auto` + `Pop`, `Lo-Fi`, `Jazz`, `Bossa`, `Funk`, `Half-Time`) with 2-bar phrasing, ghost notes, hi-hat open/closed choking, tempo adaptation, `75%` default volume, and 4 kits (`Electro 909` default, `Lo-Fi Kit`, `Acoustic Kit`, `Classic 808`).

---

## Planned Features

- **Variable Rhythms & Comping Patterns:** Beyond block chords into broken arpeggios, Alberti bass, waltz, bossa nova, and jazz comping.
- **Minor Keys, Modes & Custom Templates:** Natural/harmonic/melodic minor, diatonic modes, modal interchange, and user-authored progression templates.
- **Native Mobile Shell:** Optional Capacitor wrapper for dedicated iOS/Android background audio session persistence if browser backgrounding proves limiting on specific devices.
