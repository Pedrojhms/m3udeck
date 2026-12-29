import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { PlaylistSource } from '@iptv/contracts';
import { Store } from './store.js';
import { SyncService } from './sync.js';

const REAL_FILE = 'F:/Dev/iptv-windows-player/channels/Canais.m3u8';

describe('smoke playlist real channels/Canais.m3u8', () => {
  it.skipIf(!existsSync(REAL_FILE))(
    'sincroniza o arquivo real em streaming sem estourar memória',
    async () => {
      const dir = mkdtempSync(path.join(tmpdir(), 'iptv-smoke-'));
      const store = new Store(dir);
      const source: PlaylistSource = {
        id: 'smoke',
        name: 'Smoke real',
        kind: 'file',
        location: REAL_FILE,
        categoryHint: 'auto',
        enabled: true,
        autoRefresh: false,
        lastSyncedAt: null,
        itemCount: 0,
        lastError: null,
      };
      store.saveSources([source]);

      const heapBefore = process.memoryUsage().heapUsed;
      const sync = new SyncService(store);
      const t0 = performance.now();
      const result = await sync.syncSource(source);
      const ms = performance.now() - t0;
      const heapAfter = process.memoryUsage().heapUsed;

      const live = store.queryCatalog({ category: 'live', limit: 1, offset: 0 }).total;
      const series = store.queryCatalog({ category: 'series', limit: 1, offset: 0 }).total;
      const movie = store.queryCatalog({ category: 'movie', limit: 1, offset: 0 }).total;

      console.log(
        JSON.stringify({
          parsedCount: result.parsedCount,
          warningsCount: result.warningsCount,
          syncMs: Math.round(ms),
          heapBeforeMB: Math.round(heapBefore / 1024 / 1024),
          heapAfterMB: Math.round(heapAfter / 1024 / 1024),
          heapDeltaMB: Math.round((heapAfter - heapBefore) / 1024 / 1024),
          categories: { live, series, movie },
        }),
      );

      // Canais.m3u8 real tem 290.222 entradas (o card estimava 316k no total das 9 playlists).
      expect(result.parsedCount).toBe(290_222);
      expect(result.warningsCount).toBe(0);
      expect(live + series + movie).toBe(result.parsedCount);
      // Streaming: heap não pode crescer na ordem do arquivo (76 MB).
      expect(heapAfter - heapBefore).toBeLessThan(256 * 1024 * 1024);

      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
    300_000,
  );
});