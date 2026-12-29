import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { IPC_CHANNELS, IPTV_API_GLOBAL_KEY } from '@m3udeck/contracts';

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const preloadSource = readFileSync(path.join(moduleDir, 'preload.cts'), 'utf8');

function extractChannels(source: string): Record<string, string> {
  const blockMatch = /const IPC_CHANNELS = \{([\s\S]*?)\} as const;/.exec(source);
  expect(blockMatch, 'bloco IPC_CHANNELS não encontrado no preload').not.toBeNull();
  const channels: Record<string, string> = {};
  const re = /([A-Z_]+):\s*'([^']+)'/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(blockMatch![1]!)) !== null) {
    channels[match[1]!] = match[2]!;
  }
  return channels;
}

describe('preload ↔ contracts (constantes IPC)', () => {
  it('IPTV_API_GLOBAL_KEY espelha o contrato', () => {
    const match = /const IPTV_API_GLOBAL_KEY = '([^']+)'/.exec(preloadSource);
    expect(match).not.toBeNull();
    expect(match![1]).toBe(IPTV_API_GLOBAL_KEY);
  });

  it('todos os canais do contrato existem no preload com o mesmo valor', () => {
    const channels = extractChannels(preloadSource);
    for (const [key, value] of Object.entries(IPC_CHANNELS)) {
      expect(channels[key], `canal ${key} ausente no preload`).toBe(value);
    }
  });

  it('preload não declara canais a mais', () => {
    const channels = extractChannels(preloadSource);
    expect(Object.keys(channels).sort()).toEqual(Object.keys(IPC_CHANNELS).sort());
  });
});