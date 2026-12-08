import { describe, expect, it } from 'vitest';
import {
  ALL_CHORD_IDS,
  ALL_SECONDARY_DOMINANT_IDS,
  CHORD_DEFS,
  DIATONIC_CHORD_IDS,
  formatChordDisplay,
  getAllowedInversionsForChord,
  getChordAvailableTensionOffsets,
  getChordScalePitchClasses,
  getMajorScalePitchClasses,
  getScaleDegreePitchClass,
  getSpokenChordPhrase,
  isSeventhChordId,
  isSecondaryDominantId,
  MAJOR_KEYS,
  SECONDARY_SEVENTH_IDS,
  SECONDARY_TRIAD_IDS,
} from '../chords';
import {
  drumBarToScheduledHits,
  generateProgressionDrums,
} from '../drums';
import {
  assignProgressionInversions,
  generateProgression,
  getOrientationChords,
  pickRandomNextKey,
} from '../generator';
import {
  generateProgressionMelody,
  melodyBarToScheduledNotes,
} from '../melody';
import {
  computeProgressionVoicePans,
  generateRandomVoicePans,
  getOrderedVoicePans,
  getSatbVoicePans,
  matchUpperVoicePans,
} from '../panning';
import { RootBassVoiceLedStrategy } from '../voicing';
import {
  DEFAULT_SETTINGS,
  type ChordId,
  type ChordInversion,
  type DiatonicChordId,
  type PitchClass,
  type ProgressionChord,
} from '../../types/settings';

function upperMotionDistance(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
): number {
  return (
    Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2])
  );
}

function naiveRootPositionDistance(
  chords: readonly ChordId[],
  key: PitchClass,
): number {
  const stacks = chords.map((id) => {
    const def = CHORD_DEFS[id];
    const rootMidi = 60 + ((key + def.rootOffset) % 12);
    return [
      rootMidi + def.upperIntervals[0],
      rootMidi + def.upperIntervals[1],
      rootMidi + def.upperIntervals[2],
    ] as [number, number, number];
  });
  let total = 0;
  for (let i = 1; i < stacks.length; i++) {
    total += upperMotionDistance(stacks[i - 1], stacks[i]);
  }
  return total;
}

describe('music theory & chord definitions', () => {
  it('places all 14 diatonic chords strictly inside the major scale across all 12 keys', () => {
    for (const keyInfo of MAJOR_KEYS) {
      const scale = getMajorScalePitchClasses(keyInfo.pitchClass);
      for (const chordId of DIATONIC_CHORD_IDS) {
        const def = CHORD_DEFS[chordId];
        const rootPC = (keyInfo.pitchClass + def.rootOffset) % 12;
        for (const interval of def.intervals) {
          const pc = (rootPC + interval) % 12;
          expect(scale.has(pc)).toBe(true);
        }
      }
    }
  });

  it('defines all 9 secondary dominants a fifth above their target with chromatic tones and concise spoken labels', () => {
    expect(SECONDARY_TRIAD_IDS).toEqual(['V/ii', 'V/iii', 'V/V', 'V/vi']);
    expect(SECONDARY_SEVENTH_IDS).toEqual([
      'V7/ii',
      'V7/iii',
      'V7/IV',
      'V7/V',
      'V7/vi',
    ]);

    for (const keyInfo of MAJOR_KEYS) {
      const scale = getMajorScalePitchClasses(keyInfo.pitchClass);
      for (const secId of ALL_SECONDARY_DOMINANT_IDS) {
        const def = CHORD_DEFS[secId];
        expect(def.resolvesTo).toBeDefined();
        const targetRootOffset = CHORD_DEFS[def.resolvesTo![0]].rootOffset;
        // Root must be a perfect fifth (+7 semitones) above its target chord
        expect(def.rootOffset).toBe((targetRootOffset + 7) % 12);

        const rootPC = (keyInfo.pitchClass + def.rootOffset) % 12;
        const chordPCs = def.intervals.map((i) => (rootPC + i) % 12);
        // Every secondary dominant introduces at least one chromatic (out-of-key) tone
        expect(chordPCs.some((pc) => !scale.has(pc))).toBe(true);
      }
    }

    expect(getSpokenChordPhrase('V/ii', 'half-diminished').text).toBe(
      'Five of two',
    );
    expect(getSpokenChordPhrase('V/V', 'half-diminished', true).text).toBe(
      'Five of five',
    );
    expect(getSpokenChordPhrase('V7/IV', 'half-diminished').text).toBe(
      'Five seven of four',
    );
    expect(getSpokenChordPhrase('V7/vi', 'half-diminished', true).text).toBe(
      'Five seven of six',
    );
  });

  it('omits triad quality words by default and announces major/minor/diminished when enabled while keeping sevenths unchanged', () => {
    // Default (announceTriadQuality = false): numbers only for all 7 triads
    expect(getSpokenChordPhrase('I', 'half-diminished').text).toBe('One');
    expect(getSpokenChordPhrase('ii', 'half-diminished').text).toBe('Two');
    expect(getSpokenChordPhrase('iii', 'half-diminished').text).toBe('Three');
    expect(getSpokenChordPhrase('IV', 'half-diminished').text).toBe('Four');
    expect(getSpokenChordPhrase('V', 'half-diminished').text).toBe('Five');
    expect(getSpokenChordPhrase('vi', 'half-diminished').text).toBe('Six');
    expect(getSpokenChordPhrase('viio', 'half-diminished').text).toBe('Seven');

    // Enabled (announceTriadQuality = true): includes major on I/IV/V, minor on ii/iii/vi, diminished on vii°
    expect(getSpokenChordPhrase('I', 'half-diminished', true)).toEqual({
      text: 'One major',
      estimatedSyllables: 3,
    });
    expect(getSpokenChordPhrase('ii', 'half-diminished', true).text).toBe('Two minor');
    expect(getSpokenChordPhrase('iii', 'half-diminished', true).text).toBe('Three minor');
    expect(getSpokenChordPhrase('IV', 'half-diminished', true).text).toBe('Four major');
    expect(getSpokenChordPhrase('V', 'half-diminished', true).text).toBe('Five major');
    expect(getSpokenChordPhrase('vi', 'half-diminished', true).text).toBe('Six minor');
    expect(getSpokenChordPhrase('viio', 'half-diminished', true)).toEqual({
      text: 'Seven diminished',
      estimatedSyllables: 5,
    });

    // Seventh chords stay identical regardless of announceTriadQuality
    expect(getSpokenChordPhrase('V7', 'half-diminished')).toEqual({
      text: 'Five seven',
      estimatedSyllables: 3,
    });
    for (const seventhId of [
      'Imaj7',
      'ii7',
      'iii7',
      'IVmaj7',
      'V7',
      'vi7',
      'viihalfdim7',
    ] as const) {
      expect(getSpokenChordPhrase(seventhId, 'half-diminished', true)).toEqual(
        getSpokenChordPhrase(seventhId, 'half-diminished', false),
      );
    }
  });

  it('supports both spoken phrasings for viiø7 with accurate syllable counts', () => {
    const halfDim = getSpokenChordPhrase('viihalfdim7', 'half-diminished');
    expect(halfDim).toEqual({
      text: 'Seven half diminished',
      estimatedSyllables: 6,
    });

    const min7b5 = getSpokenChordPhrase('viihalfdim7', 'minor-seven-flat-five');
    expect(min7b5).toEqual({
      text: 'Seven minor seven flat five',
      estimatedSyllables: 8,
    });
  });

  it('resolves scale degrees 1-7 relative to any active major key', () => {
    // Key of C (0): 1=C(0), 3=E(4), 5=G(7), 7=B(11)
    expect(getScaleDegreePitchClass(0, 1)).toBe(0);
    expect(getScaleDegreePitchClass(0, 3)).toBe(4);
    expect(getScaleDegreePitchClass(0, 5)).toBe(7);
    expect(getScaleDegreePitchClass(0, 7)).toBe(11);

    // Key of G (7): 1=G(7), 4=C(0), 5=D(2), 7=F#(6)
    expect(getScaleDegreePitchClass(7, 1)).toBe(7);
    expect(getScaleDegreePitchClass(7, 4)).toBe(0);
    expect(getScaleDegreePitchClass(7, 5)).toBe(2);
    expect(getScaleDegreePitchClass(7, 7)).toBe(6);
  });

  it('resolves global vs per-chord inversion precedence and formats display & speech across all 3 notation modes', () => {
    expect(
      getAllowedInversionsForChord('I', {
        triadInversions: [0, 1],
        seventhInversions: [0, 2],
        chordInversionOverrides: {},
      }),
    ).toEqual([0, 1]);
    expect(
      getAllowedInversionsForChord('V/ii', {
        triadInversions: [0, 1],
        seventhInversions: [0, 2],
        chordInversionOverrides: { 'V/ii': [1, 2] },
      }),
    ).toEqual([1, 2]);
    expect(
      getAllowedInversionsForChord('V7', {
        triadInversions: [0],
        seventhInversions: [0, 3],
        chordInversionOverrides: { V7: [1] },
      }),
    ).toEqual([1]);

    // Root position stays clean across display & speech
    expect(formatChordDisplay('I', 0, 'inversion-name')).toEqual({
      primary: 'I',
      inline: 'I',
    });
    expect(
      getSpokenChordPhrase('I', 'half-diminished', false, 0, 'inversion-name')
        .text,
    ).toBe('One');

    // Inversion name mode
    expect(formatChordDisplay('I', 1, 'inversion-name')).toEqual({
      primary: 'I',
      secondary: '1st',
      inline: 'I (1st)',
    });
    expect(
      getSpokenChordPhrase('I', 'half-diminished', false, 1, 'inversion-name')
        .text,
    ).toBe('One first inversion');
    expect(
      getSpokenChordPhrase(
        'Imaj7',
        'half-diminished',
        false,
        3,
        'inversion-name',
      ).text,
    ).toBe('One major seven third inversion');
    expect(
      getSpokenChordPhrase('V7', 'half-diminished', false, 3, 'inversion-name')
        .text,
    ).toBe('Five seven third inversion');

    // Figured bass mode: visual figured bass, speech matches inversion name mode
    expect(formatChordDisplay('I', 1, 'figured-bass').inline).toBe('I⁶');
    expect(formatChordDisplay('I', 2, 'figured-bass').inline).toBe('I⁶₄');
    expect(formatChordDisplay('Imaj7', 1, 'figured-bass').inline).toBe(
      'Imaj⁶₅',
    );
    expect(formatChordDisplay('V7', 2, 'figured-bass').inline).toBe('V⁴₃');
    expect(formatChordDisplay('V7', 3, 'figured-bass').inline).toBe('V⁴₂');
    expect(formatChordDisplay('V7/IV', 3, 'figured-bass').inline).toBe(
      'V⁴₂/IV',
    );
    expect(
      getSpokenChordPhrase('I', 'half-diminished', false, 1, 'figured-bass')
        .text,
    ).toBe('One first inversion');

    // Bass tone mode
    expect(formatChordDisplay('I', 1, 'bass-tone')).toEqual({
      primary: 'I',
      secondary: '3rd in bass',
      inline: 'I (3rd in bass)',
    });
    expect(
      getSpokenChordPhrase('I', 'half-diminished', false, 1, 'bass-tone').text,
    ).toBe('One third in bass');
    expect(
      getSpokenChordPhrase('V7', 'half-diminished', false, 3, 'bass-tone').text,
    ).toBe('Five seven seventh in bass');

    // Scale degree in bass mode
    expect(formatChordDisplay('V', 1, 'scale-degree')).toEqual({
      primary: 'V',
      secondary: 'over 7',
      inline: 'V (over 7)',
    });
    expect(
      getSpokenChordPhrase('V', 'half-diminished', false, 1, 'scale-degree')
        .text,
    ).toBe('Five over degree seven');
    expect(formatChordDisplay('I', 1, 'scale-degree').inline).toBe('I (over 3)');
    expect(
      getSpokenChordPhrase('I', 'half-diminished', false, 1, 'scale-degree')
        .text,
    ).toBe('One over degree three');
    expect(formatChordDisplay('V7', 3, 'scale-degree').inline).toBe(
      'V7 (over 4)',
    );
    expect(
      getSpokenChordPhrase('V7', 'half-diminished', false, 3, 'scale-degree')
        .text,
    ).toBe('Five seven over degree four');

    // Chromatic bass tones on secondary dominants
    expect(formatChordDisplay('V/ii', 1, 'scale-degree').inline).toBe(
      'V/ii (over ♯1)',
    );
    expect(
      getSpokenChordPhrase('V/ii', 'half-diminished', false, 1, 'scale-degree')
        .text,
    ).toBe('Five of two over degree sharp one');
    expect(
      getSpokenChordPhrase('V/iii', 'half-diminished', false, 1, 'scale-degree')
        .text,
    ).toBe('Five of three over degree sharp two');
    expect(
      getSpokenChordPhrase('V/V', 'half-diminished', false, 1, 'scale-degree')
        .text,
    ).toBe('Five of five over degree sharp four');
    expect(
      getSpokenChordPhrase('V/vi', 'half-diminished', false, 1, 'scale-degree')
        .text,
    ).toBe('Five of six over degree sharp five');
    expect(formatChordDisplay('V7/IV', 3, 'scale-degree').inline).toBe(
      'V7/IV (over ♭7)',
    );
    expect(
      getSpokenChordPhrase('V7/IV', 'half-diminished', false, 3, 'scale-degree')
        .text,
    ).toBe('Five seven of four over degree flat seven');
    expect(
      getSpokenChordPhrase('I', 'half-diminished', false, 0, 'scale-degree')
        .text,
    ).toBe('One');

    // Solfege over bass mode
    expect(formatChordDisplay('V', 1, 'solfege')).toEqual({
      primary: 'V',
      secondary: 'over Ti',
      inline: 'V (over Ti)',
    });
    expect(
      getSpokenChordPhrase('V', 'half-diminished', false, 1, 'solfege').text,
    ).toBe('Five over ti');
    expect(formatChordDisplay('I', 1, 'solfege').inline).toBe('I (over Mi)');
    expect(
      getSpokenChordPhrase('I', 'half-diminished', false, 1, 'solfege').text,
    ).toBe('One over mi');
    expect(formatChordDisplay('V7', 3, 'solfege').inline).toBe('V7 (over Fa)');
    expect(
      getSpokenChordPhrase('V7', 'half-diminished', false, 3, 'solfege').text,
    ).toBe('Five seven over fa');
    expect(
      getSpokenChordPhrase('V/ii', 'half-diminished', false, 1, 'solfege').text,
    ).toBe('Five of two over di');
    expect(
      getSpokenChordPhrase('V/iii', 'half-diminished', false, 1, 'solfege')
        .text,
    ).toBe('Five of three over ri');
    expect(
      getSpokenChordPhrase('V/V', 'half-diminished', false, 1, 'solfege').text,
    ).toBe('Five of five over fi');
    expect(
      getSpokenChordPhrase('V/vi', 'half-diminished', false, 1, 'solfege').text,
    ).toBe('Five of six over si');
    expect(
      getSpokenChordPhrase('V7/IV', 'half-diminished', false, 3, 'solfege')
        .text,
    ).toBe('Five seven of four over te');
    expect(
      getSpokenChordPhrase('V7', 'half-diminished', false, 0, 'solfege').text,
    ).toBe('Five seven');
  });
});

describe('RootBassVoiceLedStrategy', () => {
  const strategy = new RootBassVoiceLedStrategy();

  it('keeps bass in [40, 55], upper voices in [max(57, bass+5), 76], and avoids minor-2nd clashes', () => {
    for (const keyInfo of MAJOR_KEYS) {
      const voiced = strategy.voiceSequence(ALL_CHORD_IDS, keyInfo.pitchClass);
      expect(voiced).toHaveLength(ALL_CHORD_IDS.length);

      for (const chord of voiced) {
        expect(chord.bassMidi).toBeGreaterThanOrEqual(40);
        expect(chord.bassMidi).toBeLessThanOrEqual(55);
        expect(chord.upperMidis).toHaveLength(3);

        const [u0, u1, u2] = chord.upperMidis;
        expect(u0).toBeLessThan(u1);
        expect(u1).toBeLessThan(u2);
        expect(u0).toBeGreaterThanOrEqual(Math.max(57, chord.bassMidi + 5));
        expect(u2).toBeLessThanOrEqual(76);

        // No 1-semitone minor-2nd clusters inside the voicing
        expect(u1 - u0).toBeGreaterThanOrEqual(2);
        expect(u2 - u1).toBeGreaterThanOrEqual(2);
      }
    }
  });

  it('achieves strictly less voice motion than naive root-position stacking', () => {
    const sequences: ChordId[][] = [
      ['I', 'IV', 'V', 'I'],
      ['ii7', 'V7', 'Imaj7'],
      ['I', 'vi', 'IV', 'V7'],
    ];

    for (const seq of sequences) {
      const voiced = strategy.voiceSequence(seq, 0);
      let dpDistance = 0;
      for (let i = 1; i < voiced.length; i++) {
        dpDistance += upperMotionDistance(
          voiced[i - 1].upperMidis,
          voiced[i].upperMidis,
        );
      }
      const naiveDistance = naiveRootPositionDistance(seq, 0);
      expect(dpDistance).toBeLessThan(naiveDistance);
    }
  });

  it('voices all inversions across all 12 keys with proper SATB bass, doubling, and no parallel 5ths/8ves', () => {
    for (const keyInfo of MAJOR_KEYS) {
      for (const chordId of ALL_CHORD_IDS) {
        const def = CHORD_DEFS[chordId];
        const maxInv = isSeventhChordId(chordId) ? 3 : 2;
        for (let inv = 0; inv <= maxInv; inv++) {
          const [voiced] = strategy.voiceSequence(
            [{ chordId, inversion: inv as ChordInversion }],
            keyInfo.pitchClass,
          );
          const rootPc = (keyInfo.pitchClass + def.rootOffset) % 12;
          const expectedBassPc = (rootPc + def.intervals[inv]) % 12;
          expect(voiced.bassMidi % 12).toBe(expectedBassPc);
          expect(voiced.bassMidi).toBeGreaterThanOrEqual(40);
          expect(voiced.bassMidi).toBeLessThanOrEqual(55);

          const [u0, u1, u2] = voiced.upperMidis;
          expect(u0).toBeLessThan(u1);
          expect(u1).toBeLessThan(u2);
          expect(u1 - u0).toBeGreaterThanOrEqual(2);
          expect(u2 - u1).toBeGreaterThanOrEqual(2);

          const allPcs = voiced.allMidis.map((m) => m % 12);
          // 7th chords always have all 4 distinct tones
          if (isSeventhChordId(chordId)) {
            expect(new Set(allPcs).size).toBe(4);
          } else {
            expect(new Set(allPcs).size).toBe(3);
          }

          // 6/4 triads always double the bass (5th)
          if (!isSeventhChordId(chordId) && inv === 2) {
            expect(allPcs.filter((pc) => pc === expectedBassPc)).toHaveLength(
              2,
            );
          }

          // V6 and secondary V6/x never double the leading-tone bass
          if (
            inv === 1 &&
            (chordId === 'V' || def.category === 'secondary-triad')
          ) {
            expect(allPcs.filter((pc) => pc === expectedBassPc)).toHaveLength(
              1,
            );
          }

          // vii°6 doubles its stable bass (3rd = scale degree 2)
          if (chordId === 'viio' && inv === 1) {
            expect(allPcs.filter((pc) => pc === expectedBassPc)).toHaveLength(
              2,
            );
          }
        }
      }
    }

    // Classic inverted progressions produce zero parallel 5ths/octaves across all 6 pairs
    const cadences: ProgressionChord[][] = [
      [
        { chordId: 'I', inversion: 0 },
        { chordId: 'V', inversion: 1 },
        { chordId: 'vi', inversion: 0 },
      ],
      [
        { chordId: 'I', inversion: 0 },
        { chordId: 'I', inversion: 2 },
        { chordId: 'V7', inversion: 0 },
        { chordId: 'I', inversion: 0 },
      ],
      [
        { chordId: 'I', inversion: 0 },
        { chordId: 'V7', inversion: 3 },
        { chordId: 'I', inversion: 1 },
      ],
    ];
    for (const prog of cadences) {
      const voiced = strategy.voiceSequence(prog, 0);
      for (let i = 1; i < voiced.length; i++) {
        const p = voiced[i - 1].allMidis;
        const c = voiced[i].allMidis;
        for (let a = 0; a < 4; a++) {
          for (let b = a + 1; b < 4; b++) {
            const da = c[a] - p[a];
            const db = c[b] - p[b];
            if (da !== 0 && db !== 0 && Math.sign(da) === Math.sign(db)) {
              const pi = (((p[b] - p[a]) % 12) + 12) % 12;
              const ci = (((c[b] - c[a]) % 12) + 12) % 12;
              expect((pi === 0 && ci === 0) || (pi === 7 && ci === 7)).toBe(
                false,
              );
            }
          }
        }
      }
    }
  });
});

describe('progression & key generators', () => {
  it('avoids consecutive duplicate chords when pool has >= 2 chords (up to 8-chord progressions)', () => {
    const pool: DiatonicChordId[] = ['I', 'IV', 'V', 'vi'];
    for (const len of [4, 5, 8]) {
      for (let run = 0; run < 15; run++) {
        const seq = generateProgression(pool, len);
        expect(seq).toHaveLength(len);
        for (let i = 0; i < seq.length; i++) {
          expect(pool).toContain(seq[i]);
          if (i > 0) {
            expect(seq[i]).not.toBe(seq[i - 1]);
          }
        }
      }
    }
  });

  it('strictly resolves secondary dominants to their target chord and never places them last', () => {
    const diatonicPool: DiatonicChordId[] = ['I', 'IV', 'V', 'vi'];
    let secDomSeen = 0;

    for (const len of [2, 3, 4, 6, 8]) {
      for (let run = 0; run < 30; run++) {
        const seq = generateProgression(
          diatonicPool,
          len,
          undefined,
          Math.random,
          ALL_SECONDARY_DOMINANT_IDS,
        );
        expect(seq).toHaveLength(len);
        // Never ends on a secondary dominant
        expect(isSecondaryDominantId(seq[seq.length - 1])).toBe(false);

        for (let i = 0; i < seq.length; i++) {
          if (i > 0) {
            expect(seq[i]).not.toBe(seq[i - 1]);
          }
          if (isSecondaryDominantId(seq[i])) {
            secDomSeen++;
            const expectedTargets = CHORD_DEFS[seq[i]].resolvesTo!;
            expect(expectedTargets).toContain(seq[i + 1]);
          }
        }
      }
    }

    expect(secDomSeen).toBeGreaterThan(20);

    // When diatonic pool is sevenths-only and target isn't checked, resolves to seventh target
    const seventhFallbackSeq = generateProgression(
      ['Imaj7', 'IVmaj7'],
      2,
      undefined,
      () => 0.05,
      ['V7/ii'],
    );
    expect(seventhFallbackSeq).toEqual(['V7/ii', 'ii7']);

    // With strictSecondaryResolution=false, secondary dominants can move freely & land last without consecutive duplicates
    let endedOnSecDom = false;
    let nonTargetFollow = false;
    for (let run = 0; run < 120; run++) {
      const seq = generateProgression(
        ['I', 'IV'],
        4,
        undefined,
        Math.random,
        ['V7/V', 'V7/vi'],
        false,
      );
      expect(seq).toHaveLength(4);
      if (isSecondaryDominantId(seq[seq.length - 1])) {
        endedOnSecDom = true;
      }
      for (let i = 0; i < seq.length; i++) {
        if (i > 0) {
          expect(seq[i]).not.toBe(seq[i - 1]);
        }
        if (
          isSecondaryDominantId(seq[i]) &&
          i < seq.length - 1 &&
          !CHORD_DEFS[seq[i]].resolvesTo!.includes(seq[i + 1] as never)
        ) {
          nonTargetFollow = true;
        }
      }
    }
    expect(endedOnSecDom).toBe(true);
    expect(nonTargetFollow).toBe(true);
  });

  it('handles a 1-chord pool safely without crashing', () => {
    const seq = generateProgression(['Imaj7'], 4);
    expect(seq).toEqual(['Imaj7', 'Imaj7', 'Imaj7', 'Imaj7']);
  });

  it('assigns inversions with both musical weighting and purely random selection', () => {
    const allowedFn = (id: ChordId) =>
      getAllowedInversionsForChord(id, {
        ...DEFAULT_SETTINGS,
        triadInversions: [0, 1, 2],
        seventhInversions: [0, 1, 2, 3],
      });

    // Musical weighting favors V4/2 -> I6 (stepwise down to 1st inversion) more often than I root
    let resolvedToI6 = 0;
    for (let run = 0; run < 60; run++) {
      const assigned = assignProgressionInversions(
        ['V7', 'I'],
        (id) => (id === 'V7' ? [3] : [0, 1, 2]),
        0,
        true,
      );
      expect(assigned).toHaveLength(2);
      if (assigned[1].inversion === 1) resolvedToI6++;
    }
    expect(resolvedToI6).toBeGreaterThan(25);

    // Non-musical mode respects arbitrary allowed pools cleanly
    const randomAssigned = assignProgressionInversions(
      ['I', 'V7', 'vi', 'IV'],
      allowedFn,
      0,
      false,
    );
    expect(randomAssigned).toHaveLength(4);
    randomAssigned.forEach((item) => {
      expect(allowedFn(item.chordId)).toContain(item.inversion);
    });
  });

  it('never picks the current key on key rotation', () => {
    for (const keyInfo of MAJOR_KEYS) {
      for (let i = 0; i < 15; i++) {
        const next = pickRandomNextKey(keyInfo.pitchClass);
        expect(next).not.toBe(keyInfo.pitchClass);
        expect(next).toBeGreaterThanOrEqual(0);
        expect(next).toBeLessThanOrEqual(11);
      }
    }
  });

  it('returns configured orientation chord sequences', () => {
    expect(getOrientationChords('cadence')).toEqual(['I', 'IV', 'V', 'I']);
    expect(getOrientationChords('tonic')).toEqual(['I']);
    expect(getOrientationChords('none')).toEqual([]);
  });
});

describe('voice-led stereo panning', () => {
  it('returns low-to-high ordered stereo pans, traditional SATB section pans, and randomized seats', () => {
    expect(getOrderedVoicePans(4)).toEqual([-0.84, -0.28, 0.28, 0.84]);
    // [Bass, Tenor, Alto, Soprano] -> S left (-0.72), T center-left (-0.24), B center-right (+0.24), A right (+0.72)
    expect(getSatbVoicePans(4)).toEqual([0.24, -0.24, 0.72, -0.72]);
    const topVoicePositions = new Set<number>();
    for (let run = 0; run < 40; run++) {
      const pans = generateRandomVoicePans(4);
      expect(pans).toHaveLength(4);
      expect([...pans].sort((a, b) => a - b)).toEqual([
        -0.84, -0.28, 0.28, 0.84,
      ]);
      topVoicePositions.add(pans[3]);
    }
    // Over 40 draws, the highest voice should not stay stuck in a single seat
    expect(topVoicePositions.size).toBeGreaterThan(1);
  });

  it('keeps common tones and closest voice-led steps locked to their previous stereo pan', () => {
    // I (C4, E4, G4) -> vi (A3, C4, E4): common tones C4 and E4 must keep their pans!
    const nextPans = matchUpperVoicePans(
      [60, 64, 67],
      [-0.6, 0.2, 0.55],
      [57, 60, 64],
    );
    expect(nextPans).toEqual([0.55, -0.6, 0.2]);

    // Across a full voiced progression, bass stays in its seat and upper pan set is preserved
    const strategy = new RootBassVoiceLedStrategy();
    const voiced = strategy.voiceSequence(['ii7', 'V7', 'Imaj7'], 0);
    const progPans = computeProgressionVoicePans(
      voiced,
      undefined,
      [-0.55, -0.2, 0.22, 0.6],
    );
    expect(progPans).toHaveLength(3);
    // Bass keeps its pan seat across every chord
    expect(progPans[0][0]).toBe(-0.55);
    expect(progPans[1][0]).toBe(-0.55);
    expect(progPans[2][0]).toBe(-0.55);
    // Upper voice pan set is strictly preserved (voices never jump to brand-new random spots)
    for (const chordPans of progPans) {
      expect([...chordPans.slice(1)].sort((a, b) => a - b)).toEqual([
        -0.2, 0.22, 0.6,
      ]);
    }
  });
});

describe('counterpoint melody generator', () => {
  it('defines available tensions without avoid notes and chromatic secondary scales', () => {
    expect(getChordAvailableTensionOffsets('I')).toEqual([2, 9]);
    expect(getChordAvailableTensionOffsets('IVmaj7')).toEqual([2, 6, 9]);
    expect(getChordAvailableTensionOffsets('V7')).toEqual([2, 9]);
    expect(getChordScalePitchClasses('V/V', 0)).toEqual(
      new Set([0, 2, 4, 6, 7, 9, 11]),
    );
    expect(getChordScalePitchClasses('V7/IV', 0)).toEqual(
      new Set([0, 2, 4, 5, 7, 9, 10]),
    );
  });

  it('lowers upper chord voicing ceiling cleanly when requested for melody headroom across all 12 keys', () => {
    const strategy = new RootBassVoiceLedStrategy();
    for (const keyInfo of MAJOR_KEYS) {
      const voiced = strategy.voiceSequence(
        [
          { chordId: 'I', inversion: 1 },
          { chordId: 'V7/V', inversion: 1 },
          { chordId: 'V7', inversion: 3 },
          { chordId: 'I', inversion: 0 },
        ],
        keyInfo.pitchClass,
        undefined,
        { maxUpperMidi: 72, upperCenterTarget: 63 },
      );
      for (const chord of voiced) {
        expect(chord.upperMidis[2]).toBeLessThanOrEqual(75);
      }
    }
  });

  it('keeps chord-tones-only melodies strictly in the chord above soprano with counterpoint rules across 12 keys', () => {
    const strategy = new RootBassVoiceLedStrategy();
    const seeded = (seed: number) => {
      let s = seed >>> 0;
      return () => {
        s = (s * 1664525 + 1013904223) >>> 0;
        return s / 4294967296;
      };
    };

    for (let k = 0; k < MAJOR_KEYS.length; k++) {
      const key = MAJOR_KEYS[k].pitchClass;
      const voiced = strategy.voiceSequence(
        [
          { chordId: 'I', inversion: 0 },
          { chordId: 'V7/V', inversion: 1 },
          { chordId: 'V7', inversion: 2 },
          { chordId: 'vi', inversion: 0 },
        ],
        key,
        undefined,
        { maxUpperMidi: 72, upperCenterTarget: 63 },
      );
      const bars = generateProgressionMelody(voiced, key, {
        allowTensions: false,
        rng: seeded(100 + k),
      });
      expect(bars).toHaveLength(4);

      const flat = bars.flat();
      bars.forEach((bar, barIdx) => {
        if (barIdx < bars.length - 1) {
          expect(bar.length).toBeGreaterThanOrEqual(2);
          expect(bar.length).toBeLessThanOrEqual(4);
        } else {
          expect(bar.length).toBeGreaterThanOrEqual(1);
          expect(bar.length).toBeLessThanOrEqual(2);
        }
        const def = CHORD_DEFS[voiced[barIdx].chordId];
        const rootPc = (key + def.rootOffset) % 12;
        const chordPcs = new Set(def.intervals.map((iv) => (rootPc + iv) % 12));
        for (const ev of bar) {
          expect(ev.toneKind).toBe('chord');
          expect(chordPcs.has(ev.midi % 12)).toBe(true);
          expect(ev.midi).toBeGreaterThan(voiced[barIdx].upperMidis[2]);
        }
      });

      for (let i = 1; i < flat.length; i++) {
        const absDelta = Math.abs(flat[i].midi - flat[i - 1].midi);
        expect(absDelta).not.toBe(6);
        expect(absDelta).not.toBe(10);
        expect(absDelta).not.toBe(11);
        expect(absDelta).toBeLessThanOrEqual(12);
        if (i >= 2) {
          expect(
            flat[i].midi === flat[i - 1].midi &&
              flat[i - 1].midi === flat[i - 2].midi,
          ).toBe(false);
        }
      }
    }
  });

  it('enforces valid tensions on strong beats, stepwise entry/exit on weak passing tones, and emits role melody ScheduledNotes', () => {
    const strategy = new RootBassVoiceLedStrategy();
    let seenTension = false;
    let seenPassing = false;

    for (let run = 0; run < 20; run++) {
      let s = (run + 1) * 7919;
      const rng = () => {
        s = (s * 1664525 + 1013904223) >>> 0;
        return s / 4294967296;
      };
      const voiced = strategy.voiceSequence(
        ['I', 'IVmaj7', 'ii7', 'V7', 'Imaj7'],
        0,
        undefined,
        { maxUpperMidi: 72, upperCenterTarget: 63 },
      );
      const bars = generateProgressionMelody(voiced, 0, {
        allowTensions: true,
        rng,
      });
      const flat = bars.flat();

      for (let i = 0; i < flat.length; i++) {
        const ev = flat[i];
        const voicedBar = voiced[ev.barIndex];
        const def = CHORD_DEFS[voicedBar.chordId];
        const rootPc = def.rootOffset % 12;
        const chordPcs = new Set(def.intervals.map((iv) => (rootPc + iv) % 12));
        const tensionPcs = new Set(
          getChordAvailableTensionOffsets(voicedBar.chordId).map(
            (off) => (rootPc + off) % 12,
          ),
        );
        const pc = ev.midi % 12;

        if (ev.isStrongBeat) {
          expect(ev.toneKind).not.toBe('passing');
          expect(chordPcs.has(pc) || tensionPcs.has(pc)).toBe(true);
        }
        if (ev.toneKind === 'tension') seenTension = true;
        if (ev.toneKind === 'passing') {
          seenPassing = true;
          expect(ev.isStrongBeat).toBe(false);
          expect(i).toBeGreaterThan(0);
          expect(i).toBeLessThan(flat.length - 1);
          const dIn = Math.abs(ev.midi - flat[i - 1].midi);
          const dOut = Math.abs(flat[i + 1].midi - ev.midi);
          expect(dIn).toBeGreaterThanOrEqual(1);
          expect(dIn).toBeLessThanOrEqual(2);
          expect(dOut).toBeGreaterThanOrEqual(1);
          expect(dOut).toBeLessThanOrEqual(2);
        }
      }

      const scheduled = melodyBarToScheduledNotes(bars[0], 2.0, 'clean-guitar');
      for (const note of scheduled) {
        expect(note.role).toBe('melody');
        expect(note.timbre).toBe('clean-guitar');
        expect(note.pan).toBe(0);
        expect(note.durationSec).toBeGreaterThan(0);
      }
    }

    expect(seenTension).toBe(true);
    expect(seenPassing).toBe(true);
  });

  it('generates valid, non-colliding drum grooves across all styles and tempos with deterministic seeding', () => {
    const makeRng = (seed: number) => {
      let s = seed >>> 0;
      return () => {
        s = (s * 1664525 + 1013904223) >>> 0;
        return s / 4294967296;
      };
    };

    const styles = [
      'auto',
      'pop-rock',
      'lofi-chill',
      'jazz-swing',
      'bossa-latin',
      'funk-pocket',
      'half-time',
    ] as const;
    const tempos = [64, 88, 120, 148, 195] as const;

    expect(generateProgressionDrums(0, 120, { style: 'auto' })).toEqual([]);

    for (const style of styles) {
      for (const bpm of tempos) {
        const barsA = generateProgressionDrums(4, bpm, {
          style,
          rng: makeRng(42),
        });
        const barsB = generateProgressionDrums(4, bpm, {
          style,
          rng: makeRng(42),
        });
        expect(barsA).toEqual(barsB);
        expect(barsA).toHaveLength(4);

        // Bar 0 always anchors beat 1 cleanly
        expect(barsA[0].some((h) => h.beat < 0.05)).toBe(true);

        for (let b = 0; b < barsA.length; b++) {
          const bar = barsA[b];
          expect(bar.length).toBeGreaterThanOrEqual(4);

          const snareBeats = bar
            .filter((h) => h.piece === 'snare')
            .map((h) => h.beat);
          const hasRide = bar.some((h) => h.piece === 'ride');
          const hasHatTimekeeper = bar.some(
            (h) =>
              h.piece === 'hihat-closed' ||
              h.piece === 'hihat-closed-alt' ||
              h.piece === 'hihat-open',
          );
          expect(hasRide && hasHatTimekeeper).toBe(false);

          if (bpm >= 180) {
            // Fast tempos stay clean without 16th hi-hat clutter
            const hatCount = bar.filter(
              (h) =>
                h.piece === 'hihat-closed' ||
                h.piece === 'hihat-closed-alt' ||
                h.piece === 'hihat-open',
            ).length;
            expect(hatCount).toBeLessThanOrEqual(8);
          }

          for (const hit of bar) {
            expect(hit.barIndex).toBe(b);
            expect(hit.beat).toBeGreaterThanOrEqual(0);
            expect(hit.beat).toBeLessThan(4);
            expect(hit.velocity).toBeGreaterThanOrEqual(0.15);
            expect(hit.velocity).toBeLessThanOrEqual(1.0);
            if (hit.piece === 'snare-ghost') {
              for (const sb of snareBeats) {
                expect(Math.abs(hit.beat - sb)).toBeGreaterThanOrEqual(0.15);
              }
            }
            if (hit.piece === 'hihat-open') {
              const closedLaterInBar = bar.some(
                (other) =>
                  other.beat > hit.beat + 0.05 &&
                  (other.piece === 'hihat-closed' ||
                    other.piece === 'hihat-closed-alt' ||
                    other.piece === 'hihat-pedal'),
              );
              const closedNextDownbeat =
                b + 1 < barsA.length &&
                barsA[b + 1].some(
                  (other) =>
                    other.beat < 0.05 &&
                    (other.piece === 'hihat-closed' ||
                      other.piece === 'hihat-closed-alt' ||
                      other.piece === 'hihat-pedal'),
                );
              expect(closedLaterInBar || closedNextDownbeat).toBe(true);
            }
          }
        }
      }
    }
  });

  it('emits stereo or centered mono ScheduledDrumHits matching stereo setting', () => {
    let s = 1337;
    const rng = () => {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 4294967296;
    };
    const [bar] = generateProgressionDrums(1, 110, {
      style: 'pop-rock',
      rng,
    });
    const stereoHits = drumBarToScheduledHits(bar, 2.0, true);
    const monoHits = drumBarToScheduledHits(bar, 2.0, false);

    expect(stereoHits.length).toBe(bar.length);
    const kick = stereoHits.find((h) => h.piece === 'kick')!;
    const hat = stereoHits.find(
      (h) => h.piece === 'hihat-closed' || h.piece === 'hihat-closed-alt',
    )!;
    expect(kick.pan).toBe(0);
    expect(hat.pan).toBeLessThan(0);
    for (const h of monoHits) {
      expect(h.pan).toBe(0);
    }
  });
});
