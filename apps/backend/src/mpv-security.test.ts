import { describe, expect, it } from 'vitest';
import { buildHttpHeaderFields, sanitizeHttpHeaders, sanitizeStreamUrl } from './mpv-security.js';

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
    expect(() => sanitizeStreamUrl('file:///c:/a.ts')).toThrow(/Esquema de stream não permitido/);
  });

  it('rejeita caracteres de controle', () => {
    expect(() => sanitizeStreamUrl('https://example.com/a\u0000.ts')).toThrow(/caracteres de controle/);
  });

  it('rejeita vazia e relativa', () => {
    expect(() => sanitizeStreamUrl('   ')).toThrow(/vazia/);
    expect(() => sanitizeStreamUrl('streams/a.ts')).toThrow(/inválida/);
  });

  it('aceita caminho local absoluto (importação explícita)', () => {
    expect(sanitizeStreamUrl('C:\\midia\\video.mkv')).toBe('C:\\midia\\video.mkv');
    expect(sanitizeStreamUrl('\\\\srv\\share\\video.mkv')).toBe('\\\\srv\\share\\video.mkv');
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

describe('buildHttpHeaderFields', () => {
  it('monta campos no formato --http-header-fields do mpv', () => {
    expect(buildHttpHeaderFields({ userAgent: 'UA', referrer: 'https://ref' })).toBe(
      'User-Agent: UA,Referer: https://ref',
    );
  });

  it('retorna undefined sem headers', () => {
    expect(buildHttpHeaderFields(undefined)).toBeUndefined();
    expect(buildHttpHeaderFields({})).toBeUndefined();
  });
});