import { describe, expect, it } from 'vitest';
import { buildHeaderArgs, sanitizeHttpHeaders, sanitizeStreamUrl } from './mpv-security.js';

describe('sanitizeStreamUrl', () => {
  it('aceita URLs http e https', () => {
    expect(sanitizeStreamUrl('http://example.com/stream.ts')).toBe('http://example.com/stream.ts');
    expect(sanitizeStreamUrl('https://example.com/playlist.m3u8')).toBe(
      'https://example.com/playlist.m3u8',
    );
  });

  it('apara espaços nas extremidades', () => {
    expect(sanitizeStreamUrl('  https://example.com/a.m3u8  ')).toBe('https://example.com/a.m3u8');
  });

  it('rejeita strings iniciadas por "-" (argument injection no mpv)', () => {
    expect(() => sanitizeStreamUrl('-noconfig')).toThrow(/iniciar com "-"$/);
  });

  it('rejeita esquemas fora da allowlist', () => {
    expect(() => sanitizeStreamUrl('ftp://example.com/a.ts')).toThrow(/Esquema de stream não permitido/);
    // fileURLToPath converte para caminho local (drive em minúsculo no Windows)
    expect(sanitizeStreamUrl('file:///c:/a.ts')).toBe('c:\\a.ts');
    // file:// com host vira UNC — rejeitado (R2-B1/nitpick 14)
    expect(() => sanitizeStreamUrl('file://server/share/x.ts')).toThrow(/Caminho UNC/);
    // esquemas malformados
    expect(() => sanitizeStreamUrl('file://')).toThrow(/inválida/);
  });

  it('rejeita caracteres de controle', () => {
    expect(() => sanitizeStreamUrl('https://example.com/a\u0000.ts')).toThrow(/caracteres de controle/);
  });

  it('rejeita vazia e relativa', () => {
    expect(() => sanitizeStreamUrl('   ')).toThrow(/vazia/);
    expect(() => sanitizeStreamUrl('streams/a.ts')).toThrow(/inválida/);
  });

  it('aceita caminho local absoluto de unidade (importação explícita)', () => {
    expect(sanitizeStreamUrl('C:\\midia\\video.mkv')).toBe('C:\\midia\\video.mkv');
  });

  it('rejeita caminho UNC (vazamento de NTLM no SMB)', () => {
    // todas as formas UNC são rejeitadas (R2-B1: `/` também é separador no Windows)
    expect(() => sanitizeStreamUrl('\\\\srv\\share\\video.mkv')).toThrow(/UNC/);
    expect(() => sanitizeStreamUrl('//srv/share/video.mkv')).toThrow(/UNC/);
    expect(() => sanitizeStreamUrl('/\\srv\\share\\video.mkv')).toThrow(/UNC/);
    expect(() => sanitizeStreamUrl('\\\\?\\C:\\video.mkv')).toThrow(/UNC/);
  });
});

describe('sanitizeHttpHeaders', () => {
  it('preserva headers válidos', () => {
    expect(
      sanitizeHttpHeaders({ userAgent: 'VLC/3.0', referrer: 'https://example.com' }),
    ).toEqual({ userAgent: 'VLC/3.0', referrer: 'https://example.com' });
  });

  it('remove caracteres de controle e vírgulas dos valores', () => {
    expect(
      sanitizeHttpHeaders({ userAgent: 'UA\r\nX: injected, outro', referrer: 'https://a.b,c' }),
    ).toEqual({ userAgent: 'UAX: injected  outro', referrer: 'https://a.b c' });
  });

  it('descarta valores que ficam vazios e retorna undefined quando tudo cai', () => {
    expect(sanitizeHttpHeaders({ userAgent: '  ', referrer: 'https://a.b' })).toEqual({
      referrer: 'https://a.b',
    });
    expect(sanitizeHttpHeaders({ userAgent: '  ' })).toBeUndefined();
    expect(sanitizeHttpHeaders(undefined)).toBeUndefined();
  });
});

describe('buildHeaderArgs', () => {
  it('monta flags dedicadas --user-agent/--referrer do mpv', () => {
    expect(buildHeaderArgs({ userAgent: 'UA', referrer: 'https://ref' })).toEqual([
      '--user-agent=UA',
      '--referrer=https://ref',
    ]);
  });

  it('retorna lista vazia sem headers', () => {
    expect(buildHeaderArgs(undefined)).toEqual([]);
    expect(buildHeaderArgs({})).toEqual([]);
  });
});