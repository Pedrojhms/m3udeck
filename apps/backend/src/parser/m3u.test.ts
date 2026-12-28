import { describe, expect, it } from 'vitest';
import { parseExtendedM3u } from './m3u.js';

describe('parseExtendedM3u', () => {
  it('parseia #EXTM3U, #EXTINF com atributos entre aspas e título', () => {
    const text = [
      '#EXTM3U',
      '#EXTINF:-1 tvg-id="globo.br" tvg-name="Globo" tvg-logo="https://x/globo.png" group-title="Aberta",Globo SP',
      'https://stream.example/globo.m3u8',
    ].join('\n');
    const result = parseExtendedM3u(text);
    expect(result.warningsCount).toBe(0);
    expect(result.entries).toHaveLength(1);
    const entry = result.entries[0]!;
    expect(entry.title).toBe('Globo SP');
    expect(entry.streamUrl).toBe('https://stream.example/globo.m3u8');
    expect(entry.durationSec).toBeNull();
    expect(entry.tvgId).toBe('globo.br');
    expect(entry.tvgName).toBe('Globo');
    expect(entry.tvgLogo).toBe('https://x/globo.png');
    expect(entry.groupTitle).toBe('Aberta');
  });

  it('aceita atributos sem aspas e duração positiva', () => {
    const text = [
      '#EXTM3U',
      '#EXTINF:120 tvg-id=record.br group-title=News,Record TV',
      'http://stream.example/record.ts',
    ].join('\n');
    const result = parseExtendedM3u(text);
    expect(result.warningsCount).toBe(0);
    const entry = result.entries[0]!;
    expect(entry.durationSec).toBe(120);
    expect(entry.tvgId).toBe('record.br');
    expect(entry.groupTitle).toBe('News');
  });

  it('suporta UTF-8 BOM e CRLF', () => {
    const text =
      '\uFEFF#EXTM3U\r\n#EXTINF:-1 group-title="Filmes",Matrix\r\nhttps://vod.example/matrix.mp4\r\n';
    const result = parseExtendedM3u(text);
    expect(result.warningsCount).toBe(0);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]!.title).toBe('Matrix');
    expect(result.entries[0]!.streamUrl).toBe('https://vod.example/matrix.mp4');
  });

  it('aplica #EXTGRP e #EXTVLCOPT (user-agent/referrer) à próxima entrada', () => {
    const text = [
      '#EXTM3U',
      '#EXTGRP:Esportes',
      '#EXTVLCOPT:http-user-agent=VLC/3.0',
      '#EXTVLCOPT:http-referrer=https://example.com',
      '#EXTINF:-1,Canal Esporte',
      'https://stream.example/esporte.m3u8',
    ].join('\n');
    const result = parseExtendedM3u(text);
    expect(result.warningsCount).toBe(0);
    const entry = result.entries[0]!;
    expect(entry.groupTitle).toBe('Esportes');
    expect(entry.headers).toEqual({
      userAgent: 'VLC/3.0',
      referrer: 'https://example.com',
    });
  });

  it('group-title do EXTINF sobrescreve #EXTGRP', () => {
    const text = [
      '#EXTM3U',
      '#EXTGRP:Grupo A',
      '#EXTINF:-1 group-title="Grupo B",Canal',
      'https://stream.example/a.m3u8',
    ].join('\n');
    const result = parseExtendedM3u(text);
    expect(result.entries[0]!.groupTitle).toBe('Grupo B');
  });

  it('linha malformada e diretiva desconhecida incrementam warnings sem abortar', () => {
    const text = [
      '#EXTM3U',
      '#EXTINF:-1 grupo-sem-virgula',
      '#EXTINF:-1,Valido',
      'https://stream.example/valido.m3u8',
      '#EXTXYZ:algo',
      '#EXTINF:-1,Titulo Vazio ok',
      'https://stream.example/outro.m3u8',
    ].join('\n');
    const result = parseExtendedM3u(text);
    expect(result.warningsCount).toBe(2); // EXTINF sem vírgula + EXTXYZ desconhecida
    expect(result.entries).toHaveLength(2);
    expect(result.entries[0]!.title).toBe('Valido');
    expect(result.entries[1]!.title).toBe('Titulo Vazio ok');
  });

  it('URL sem esquema em playlist remota é rejeitada com aviso', () => {
    const text = ['#EXTM3U', '#EXTINF:-1,Local relativo', 'stream/relativo.m3u8'].join('\n');
    const result = parseExtendedM3u(text);
    expect(result.warningsCount).toBe(1);
    expect(result.entries).toHaveLength(0);
  });

  it('rejeita URLs iniciadas por "-" (argument injection) e esquemas não http/https', () => {
    const text = [
      '#EXTM3U',
      '#EXTINF:-1,Injetada',
      '-no-audio',
      '#EXTINF:-1,Ftp',
      'ftp://stream.example/arquivo.ts',
      '#EXTINF:-1,Ok',
      'https://stream.example/ok.m3u8',
    ].join('\n');
    const result = parseExtendedM3u(text);
    expect(result.warningsCount).toBe(2);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]!.streamUrl).toBe('https://stream.example/ok.m3u8');
  });

  it('sanitiza headers EXTVLCOPT contra CRLF injection e flags', () => {
    const text = [
      '#EXTM3U',
      '#EXTVLCOPT:http-user-agent=Malicioso\r\n#EXTVLCOPT:http-referrer=https://ok.example',
      '#EXTINF:-1,Canal',
      'https://stream.example/canal.m3u8',
    ].join('\n');
    // O valor com CRLF é dividido em duas diretivas válidas; nenhum dos valores
    // contém \r\n e o referrer legítimo é aplicado.
    const result = parseExtendedM3u(text);
    expect(result.warningsCount).toBe(0);
    expect(result.entries).toHaveLength(1);
    const entry = result.entries[0]!;
    expect(entry.headers?.userAgent).toBe('Malicioso');
    expect(entry.headers?.referrer).toBe('https://ok.example');
  });

  it('rejeita valores EXTVLCOPT iniciados por "-" (flag injection)', () => {
    const text = [
      '#EXTM3U',
      '#EXTVLCOPT:http-referrer=-flag-injection',
      '#EXTINF:-1,Canal',
      'https://stream.example/canal.m3u8',
    ].join('\n');
    const result = parseExtendedM3u(text);
    expect(result.warningsCount).toBe(1);
    expect(result.entries[0]!.headers).toBeUndefined();
  });

  it('entrada rejeitada não vaza metadados para a próxima entrada', () => {
    const text = [
      '#EXTM3U',
      '#EXTINF:-1 group-title="Vazamento",Rejeitada',
      '#EXTVLCOPT:http-user-agent=UA',
      'ftp://stream.example/x.ts',
      '#EXTINF:-1,Proxima',
      'https://stream.example/ok.m3u8',
    ].join('\n');
    const result = parseExtendedM3u(text);
    expect(result.warningsCount).toBe(1);
    expect(result.entries).toHaveLength(1);
    const entry = result.entries[0]!;
    expect(entry.title).toBe('Proxima');
    expect(entry.groupTitle).toBe('');
    expect(entry.headers).toBeUndefined();
  });

  it('suporta quebras de linha CR-only', () => {
    const text = '#EXTM3U\r#EXTINF:-1,Canal CR\rhttps://stream.example/cr.m3u8\r';
    const result = parseExtendedM3u(text);
    expect(result.warningsCount).toBe(0);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]!.title).toBe('Canal CR');
  });

  it('rejeita URL http/https malformada (hostname vazio)', () => {
    const text = ['#EXTM3U', '#EXTINF:-1,Malformada', 'http://'].join('\n');
    const result = parseExtendedM3u(text);
    expect(result.warningsCount).toBe(1);
    expect(result.entries).toHaveLength(0);
  });

  it('aceita caminhos locais quando allowLocalPaths está ativo', () => {
    const text = [
      '#EXTM3U',
      '#EXTINF:-1,Arquivo local',
      'C:\\plays\\lista.m3u',
      '#EXTINF:-1,Remoto',
      'https://stream.example/x.m3u8',
    ].join('\n');
    const result = parseExtendedM3u(text, { allowLocalPaths: true });
    expect(result.warningsCount).toBe(0);
    expect(result.entries).toHaveLength(2);
    expect(result.entries[0]!.streamUrl).toBe('C:\\plays\\lista.m3u');
  });

  it('entrada sem EXTINF usa o basename da URL como título', () => {
    const text = ['#EXTM3U', 'https://stream.example/canal%20um.m3u8'].join('\n');
    const result = parseExtendedM3u(text);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]!.title).toBe('canal um');
  });
});