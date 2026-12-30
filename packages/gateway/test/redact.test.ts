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

  it('redige caminhos com espaços por inteiro (não para no primeiro espaço)', () => {
    expect(redactMessage('Falha em C:\\Meus Listas\\canais.m3u (ver log)')).toBe(
      'Falha em [caminho] (ver log)',
    );
    expect(redactMessage('UNC com espaço \\\\servidor\\meus share\\x.m3u')).toBe(
      'UNC com espaço [caminho]',
    );
    expect(redactMessage('POSIX com espaço /media/meus videos/x.m3u')).toBe(
      'POSIX com espaço [caminho]',
    );
  });

  it('redige conteúdo entre aspas que começa por caminho (erro Node EACCES)', () => {
    expect(
      redactMessage("EACCES: permission denied, open 'C:\\Users\\Joao Pedro\\Listas\\a b.m3u'"),
    ).toBe("EACCES: permission denied, open '[caminho]'");
    expect(redactMessage('open "C:\\Meus Listas\\a b.m3u" ok')).toBe('open "[caminho]" ok');
  });

  it('substitui caminho conhecido literalmente (espaços e delimitadores)', () => {
    expect(
      redactMessage('Falha em C:\\Listas, 2024\\x.m3u ao ler', ['C:\\Listas, 2024\\x.m3u']),
    ).toBe('Falha em [caminho] ao ler');
    // Caminho http(s) conhecido NÃO é substituído literalmente — credenciais
    // continuam sendo removidas pela regex de userinfo.
    expect(redactMessage('Baixou http://u:***@h/x', ['http://u:***@h/x'])).toBe(
      'Baixou http://h/x',
    );
  });

  it('não confunde barra solta com caminho nem senha com @ sem codificar', () => {
    expect(redactMessage('HTTP 404 / Not Found')).toBe('HTTP 404 / Not Found');
    expect(redactMessage('Falha em http://u:***@ss@host/x')).toBe('Falha em http://host/x');
  });

  it('casa caminho Windows após _ ou dígito', () => {
    expect(redactMessage('_C:\\dados\\x.m3u')).toBe('_[caminho]');
    expect(redactMessage('2C:\\dados\\x.m3u')).toBe('2[caminho]');
  });

  it('literal conhecido consome a cauda do caminho (B1 rodada 3)', () => {
    // A cauda é consumida inteira (espaços são delimitadores tolerados —
    // over-redaction é o lado seguro do trade-off).
    expect(redactMessage('Erro em C:\\base\\sub\\x.m3u ao abrir', ['C:\\base'])).toBe(
      'Erro em [caminho]',
    );
    // Comparação sem diferenciar maiúsculas e separadores (N6).
    expect(redactMessage('c:\\listas/x.m3u', ['C:\\Listas'])).toBe('[caminho]');
  });

  it('literal raiz/curto não quebra a remoção de credenciais (B2 rodada 3)', () => {
    expect(redactMessage('x https://a:***@host/y', ['/'])).toBe('x https://host/y');
    expect(redactMessage('x https://a:***@host/y', ['C:\\'])).toBe('x https://host/y');
  });

  it('query string não é engolida como userinfo (N4)', () => {
    expect(redactMessage('http://h?x=a@b')).toBe('http://h?x=a@b');
  });

  it('é idempotente', () => {
    const once = redactMessage('Erro em C:\\dados\\x.m3u com http://u:p@h/y');
    expect(redactMessage(once)).toBe(once);
  });
});
