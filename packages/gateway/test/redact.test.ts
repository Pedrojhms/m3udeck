import { describe, expect, it } from 'vitest';
import { redactLocation, redactMessage, redactUrlCredentials } from '../src/redact.js';

describe('redactUrlCredentials', () => {
  it('remove user:pass@ de URLs http(s)', () => {
    expect(redactUrlCredentials('http://user:pass@example.com/x.m3u')).toBe(
      'http://example.com/x.m3u',
    );
    expect(redactUrlCredentials('https://a:***@host.io:8443/y')).toBe('https://host.io:8443/y');
  });

  it('preserva URL sem credenciais e valores não-URL', () => {
    expect(redactUrlCredentials('http://example.com/x.m3u')).toBe('http://example.com/x.m3u');
    expect(redactUrlCredentials('C:\\plays\\x.m3u')).toBe('C:\\plays\\x.m3u');
  });
});

describe('redactLocation', () => {
  it('http(s) perde credenciais; caminhos locais viram string vazia', () => {
    expect(redactLocation('http://user:pass@example.com/x.m3u')).toBe('http://example.com/x.m3u');
    expect(redactLocation('https://example.com/x.m3u')).toBe('https://example.com/x.m3u');
    expect(redactLocation('C:\\Users\\joe\\plays\\x.m3u')).toBe('');
    expect(redactLocation('\\\\servidor\\share\\x.m3u')).toBe('');
    expect(redactLocation('/media/x.m3u')).toBe('');
    expect(redactLocation('file:///C:/videos/x.mkv')).toBe('');
  });
});

describe('redactMessage', () => {
  it('remove credenciais e redige caminhos absolutos em mensagens livres', () => {
    expect(
      redactMessage('Falha ao baixar http://user:secret@boom.example/x.m3u em C:\\dados\\x.m3u'),
    ).toBe('Falha ao baixar http://boom.example/x.m3u em [caminho]');
    expect(redactMessage('Timeout de 30000ms aguardando dados de https://a:b@host/x')).toBe(
      'Timeout de 30000ms aguardando dados de https://host/x',
    );
    expect(redactMessage('Falha ao ler arquivo local: \\\\servidor\\share\\x.m3u')).toBe(
      'Falha ao ler arquivo local: [caminho]',
    );
    expect(redactMessage('Caminho local inválido: /media/x.m3u')).toBe(
      'Caminho local inválido: [caminho]',
    );
    expect(redactMessage('Esquema não suportado para playlist remota: file://')).toBe(
      'Esquema não suportado para playlist remota: [caminho]',
    );
  });

  it('não toca em caminhos relativos nem em segmentos de URL', () => {
    expect(redactMessage('Arquivo local deve ser um caminho absoluto: plays/x.m3u')).toBe(
      'Arquivo local deve ser um caminho absoluto: plays/x.m3u',
    );
    expect(redactMessage('fetch falhou para http://host/media/x.ts')).toBe(
      'fetch falhou para http://host/media/x.ts',
    );
  });

  it('é idempotente', () => {
    const once = redactMessage('Erro em C:\\dados\\x.m3u com http://u:p@h/y');
    expect(redactMessage(once)).toBe(once);
  });
});