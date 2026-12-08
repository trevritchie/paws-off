import type { DrumPiece } from '../music/drums';
import type { DrumKitId } from '../types/settings';

export type SampledDrumKitId = 'acoustic-kit' | 'lofi-kit';

export const DRUM_SAMPLES_VERSION = '2';

export const SAMPLED_DRUM_KITS: readonly SampledDrumKitId[] = [
  'acoustic-kit',
  'lofi-kit',
];

export const ALL_DRUM_PIECES: readonly DrumPiece[] = [
  'kick',
  'snare',
  'snare-ghost',
  'rim',
  'hihat-closed',
  'hihat-closed-alt',
  'hihat-open',
  'hihat-pedal',
  'ride',
  'tom-high',
  'tom-low',
  'shaker',
];

export function isSampledDrumKit(id: DrumKitId): id is SampledDrumKitId {
  return id === 'acoustic-kit' || id === 'lofi-kit';
}

export function getDrumSampleUrl(
  kit: SampledDrumKitId,
  piece: DrumPiece,
): string {
  const rawBase =
    (typeof import.meta !== 'undefined' &&
      (import.meta as { env?: { BASE_URL?: string } }).env?.BASE_URL) ||
    '/';
  const base = rawBase.endsWith('/') ? rawBase : `${rawBase}/`;
  return `${base}drums/${kit}/${piece}.mp3?v=${DRUM_SAMPLES_VERSION}`;
}

/**
 * Lazy-loaded decoded AudioBuffer cache for sampled CC0 drum kits.
 * Fetches and decodes one-shot MP3s only when a sampled drum kit is used.
 */
export class DrumSampleBank {
  private buffers = new Map<string, AudioBuffer>();
  private loadingByKit = new Map<SampledDrumKitId, Promise<void>>();
  private loadedKits = new Set<SampledDrumKitId>();
  private readonly fetcher: typeof fetch;

  constructor(fetcher?: typeof fetch) {
    this.fetcher =
      fetcher ??
      ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));
  }

  private key(kit: SampledDrumKitId, piece: DrumPiece): string {
    return `${kit}:${piece}`;
  }

  isKitLoaded(kit: SampledDrumKitId): boolean {
    return this.loadedKits.has(kit);
  }

  async preload(ctx: AudioContext, kit: SampledDrumKitId): Promise<void> {
    if (this.loadedKits.has(kit)) return;
    const inflight = this.loadingByKit.get(kit);
    if (inflight) return inflight;
    if (typeof this.fetcher !== 'function') return;

    let loadedCount = 0;
    const tasks = ALL_DRUM_PIECES.map((piece) => {
      const k = this.key(kit, piece);
      if (this.buffers.has(k)) {
        loadedCount++;
        return Promise.resolve();
      }
      const url = getDrumSampleUrl(kit, piece);
      return this.fetcher(url)
        .then(async (res) => {
          if (!res.ok) return;
          const bytes = await res.arrayBuffer();
          const decoded = await ctx.decodeAudioData(bytes.slice(0));
          this.buffers.set(k, decoded);
          loadedCount++;
        })
        .catch(() => {
          // Fall back cleanly to Web Audio synthesized drums when offline.
        });
    });

    const promise = Promise.all(tasks)
      .then(() => {
        if (loadedCount > 0) {
          this.loadedKits.add(kit);
        }
      })
      .finally(() => {
        this.loadingByKit.delete(kit);
      });

    this.loadingByKit.set(kit, promise);
    return promise;
  }

  getSample(kit: SampledDrumKitId, piece: DrumPiece): AudioBuffer | null {
    return this.buffers.get(this.key(kit, piece)) ?? null;
  }

  clear(): void {
    this.buffers.clear();
    this.loadingByKit.clear();
    this.loadedKits.clear();
  }
}
