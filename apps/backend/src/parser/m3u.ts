import type { Readable } from 'node:stream';
import { createInterface } from 'node:readline';
import type { StreamHttpHeaders } from '@m3udeck/contracts';

export interface ParsedEntry {
  title: string;
  streamUrl: string;
  durationSec: number | null;
  groupTitle: string;
  tvgId?: string;
  tvgName?: string;
  tvgLogo?: string;
  headers?: StreamHttpHeaders;
}

export interface ParseResult {
  entries: ParsedEntry[];
  warningsCount: number;
}

export interface ParseOptions {
  /** Quando true (fontes de arquivo local), caminhos absolutos e `file:` são aceitos além de http/https. */
  allowLocalPaths?: boolean;
}

/** Estatísticas de um parse em streaming (warnings acumulados durante a iteração). */
export interface StreamParseStats {
  warningsCount: number;
}

interface PendingEntry {
  durationSec: number | null;
  groupTitle: string;
  tvgId?: string;
  tvgName?: string;
  tvgLogo?: string;
  userAgent?: string;
  referrer?: string;
}

const ATTR_RE = /([A-Za-z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+))/g;

/**
 * Diretivas HLS conhecidas que aparecem em playlists .m3u8 reais
 * (ex.: `#EXT-X-SESSION-DATA` do Xtream_codes) e não contam como aviso.
 */
const KNOWN_HLS_DIRECTIVES = [
  '#EXT-X-SESSION-DATA',
  '#EXT-X-VERSION',
  '#EXT-X-TARGETDURATION',
  '#EXT-X-MAP',
  '#EXT-X-STREAM-INF',
  '#EXT-X-ENDLIST',
] as const;

function sanitizeHeaderValue(raw: string): string | null {
  // Segurança: bloqueia quebra de linha (CRLF injection) e flag injection (valores iniciados por '-').
  const cleaned = raw.replace(/[\r\n]+/g, ' ').trim();
  if (cleaned.length === 0 || cleaned.startsWith('-')) return null;
  return cleaned;
}

function titleFromUrl(url: string): string {
  try {
    const withoutQuery = url.replace(/[?#].*$/, '');
    const base = withoutQuery.split(/[\\/]/).pop() ?? withoutQuery;
    const decoded = decodeURIComponent(base);
    const withoutExt = decoded.replace(/\.[A-Za-z0-9]{2,5}$/, '');
    return withoutExt.length > 0 ? withoutExt : decoded;
  } catch {
    return url;
  }
}

function validateStreamUrl(raw: string, allowLocalPaths: boolean): { ok: boolean; reason?: string } {
  if (raw.startsWith('-')) return { ok: false, reason: 'URL iniciada por "-" (argument injection)' };
  if (/^https?:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw);
      if (parsed.hostname.length === 0) return { ok: false, reason: 'URL http/https malformada' };
      return { ok: true };
    } catch {
      return { ok: false, reason: 'URL http/https malformada' };
    }
  }
  if (allowLocalPaths) {
    if (/^file:\/\//i.test(raw)) return { ok: true };
    if (/^[A-Za-z]:[\\/]/.test(raw)) return { ok: true }; // caminho absoluto Windows
    if (raw.startsWith('\\\\')) return { ok: true }; // UNC
    if (raw.startsWith('/')) return { ok: true }; // caminho absoluto POSIX
    return { ok: false, reason: 'caminho local inválido' };
  }
  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(raw);
  if (schemeMatch) return { ok: false, reason: `esquema não suportado: ${schemeMatch[1]}:` };
  return { ok: false, reason: 'não é uma URL http/https' };
}

/**
 * Processador de linhas com estado acumulado (#EXTGRP/#EXTVLCOPT/#EXTINF).
 * Compartilhado entre o parser síncrono (texto inteiro) e o streaming
 * (readline sobre um stream), garantindo a MESMA semântica de warnings,
 * mesclagem do pendente e isolamento de entrada rejeitada.
 */
class LineProcessor {
  private pending: (PendingEntry & { title?: string }) | null = null;
  warningsCount = 0;

  constructor(private readonly allowLocalPaths: boolean) {}

  /** Processa uma linha; devolve a entrada quando a linha era uma URL válida. */
  processLine(rawLine: string, isFirstLine: boolean): ParsedEntry | null {
    let line = rawLine.trim();
    if (isFirstLine) line = line.replace(/^\uFEFF/, ''); // UTF-8 BOM
    if (line.length === 0) return null;

    if (line.startsWith('#')) {
      const upper = line.toUpperCase();
      if (upper.startsWith('#EXTM3U')) return null;
      if (upper.startsWith('#EXTINF:')) {
        const parsed = this.parseExtInf(line);
        if (parsed === null) {
          this.pending = null;
        } else {
          // Mescla com estado acumulado por #EXTGRP/#EXTVLCOPT anteriores.
          if (this.pending !== null) {
            if (parsed.groupTitle.length === 0) parsed.groupTitle = this.pending.groupTitle;
            if (parsed.userAgent === undefined) parsed.userAgent = this.pending.userAgent;
            if (parsed.referrer === undefined) parsed.referrer = this.pending.referrer;
          }
          this.pending = parsed;
        }
        return null;
      }
      if (upper.startsWith('#EXTGRP:')) {
        const group = line.slice('#EXTGRP:'.length).trim();
        if (this.pending === null) this.pending = { durationSec: null, groupTitle: group };
        else this.pending.groupTitle = group;
        return null;
      }
      if (upper.startsWith('#EXTVLCOPT:')) {
        const payload = line.slice('#EXTVLCOPT:'.length).trim();
        const eq = payload.indexOf('=');
        if (eq < 0) {
          this.warningsCount += 1;
          return null;
        }
        const key = payload.slice(0, eq).trim().toLowerCase();
        const rawValue = payload.slice(eq + 1);
        if (this.pending === null) this.pending = { durationSec: null, groupTitle: '' };
        if (key === 'http-user-agent' || key === 'http-referrer') {
          const safe = sanitizeHeaderValue(rawValue);
          if (safe === null) {
            this.warningsCount += 1;
          } else if (key === 'http-user-agent') {
            this.pending.userAgent = safe;
          } else {
            this.pending.referrer = safe;
          }
        } else {
          this.warningsCount += 1; // EXTVLCOPT desconhecido
        }
        return null;
      }
      if (KNOWN_HLS_DIRECTIVES.some((directive) => upper.startsWith(directive))) {
        return null; // diretiva HLS conhecida: não conta aviso
      }
      if (upper.startsWith('#EXT')) {
        this.warningsCount += 1; // diretiva EXT desconhecida
        return null;
      }
      return null; // comentário comum: ignora silenciosamente
    }

    return this.flushPending(line);
  }

  private parseExtInf(line: string): PendingEntry | null {
    const rest = line.slice('#EXTINF:'.length);
    // A vírgula que separa atributos do título não pode estar dentro de aspas.
    let commaIdx = -1;
    let inQuote: string | null = null;
    for (let i = 0; i < rest.length; i += 1) {
      const ch = rest[i];
      if (inQuote !== null) {
        if (ch === inQuote) inQuote = null;
      } else if (ch === '"' || ch === "'") {
        inQuote = ch;
      } else if (ch === ',') {
        commaIdx = i;
        break;
      }
    }
    if (commaIdx < 0) {
      this.warningsCount += 1;
      return null;
    }
    const attrPart = rest.slice(0, commaIdx);
    const titlePart = rest.slice(commaIdx + 1).trim();

    const pending: PendingEntry = { durationSec: null, groupTitle: '' };

    const tokens = attrPart.trim().split(/\s+/).filter((t) => t.length > 0);
    const durationToken = tokens[0];
    if (durationToken !== undefined && /^-?\d+(\.\d+)?$/.test(durationToken)) {
      const parsed = Number.parseFloat(durationToken);
      pending.durationSec = parsed < 0 ? null : parsed;
    } else if (durationToken !== undefined) {
      // Duração malformada não aborta a entrada; apenas contabiliza aviso.
      this.warningsCount += 1;
    }

    ATTR_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = ATTR_RE.exec(attrPart)) !== null) {
      const key = match[1]!.toLowerCase();
      const value = match[2] ?? match[3] ?? match[4] ?? '';
      if (key === 'tvg-id') pending.tvgId = value;
      else if (key === 'tvg-name') pending.tvgName = value;
      else if (key === 'tvg-logo') pending.tvgLogo = value;
      else if (key === 'group-title') pending.groupTitle = value.trim();
    }

    if (titlePart.length > 0) {
      (pending as PendingEntry & { title?: string }).title = titlePart;
    }
    return pending;
  }

  private flushPending(urlLine: string): ParsedEntry | null {
    const urlCheck = validateStreamUrl(urlLine, this.allowLocalPaths);
    if (!urlCheck.ok) {
      this.warningsCount += 1;
      // Entrada descartada é isolada: o estado acumulado (EXTINF/EXTGRP/EXTVLCOPT)
      // não vaza para a próxima entrada válida.
      this.pending = null;
      return null;
    }
    const title =
      this.pending?.title && this.pending.title.length > 0
        ? this.pending.title
        : titleFromUrl(urlLine);
    const headers: StreamHttpHeaders = {};
    if (this.pending?.userAgent !== undefined) headers.userAgent = this.pending.userAgent;
    if (this.pending?.referrer !== undefined) headers.referrer = this.pending.referrer;
    const entry: ParsedEntry = {
      title,
      streamUrl: urlLine,
      durationSec: this.pending?.durationSec ?? null,
      groupTitle: this.pending?.groupTitle ?? '',
      headers:
        headers.userAgent !== undefined || headers.referrer !== undefined
          ? headers
          : undefined,
    };
    if (this.pending?.tvgId !== undefined) entry.tvgId = this.pending.tvgId;
    if (this.pending?.tvgName !== undefined) entry.tvgName = this.pending.tvgName;
    if (this.pending?.tvgLogo !== undefined) entry.tvgLogo = this.pending.tvgLogo;
    this.pending = null;
    return entry;
  }
}

/**
 * Parser Extended M3U/M3U8 síncrono (ADR-002), para fixtures pequenas e
 * textos já em memória. Para arquivos grandes (300+ MB) use
 * {@link parseExtendedM3uStream} ou {@link iterateExtendedM3u}: o split do
 * texto inteiro estoura o limite de string do V8 e trava a UI.
 * Nunca lança em linhas malformadas: contabiliza `warningsCount` e segue.
 */
export function parseExtendedM3u(text: string, options: ParseOptions = {}): ParseResult {
  const processor = new LineProcessor(options.allowLocalPaths ?? false);
  const entries: ParsedEntry[] = [];
  const normalized = text.replace(/^\uFEFF/, ''); // UTF-8 BOM
  const lines = normalized.split(/\r\n|\r|\n/); // CRLF/LF/CR-only
  let isFirst = true;
  for (const rawLine of lines) {
    const entry = processor.processLine(rawLine, isFirst);
    isFirst = false;
    if (entry !== null) entries.push(entry);
  }
  return { entries, warningsCount: processor.warningsCount };
}

/**
 * Parser streaming por linhas (readline sobre um Readable): não carrega o
 * arquivo inteiro em memória. Mesma semântica de warnings/pendente do parser
 * síncrono. Coleta todas as entradas — para playlists enormes prefira
 * {@link iterateExtendedM3u}, que emite uma entrada por vez.
 */
export async function parseExtendedM3uStream(
  readable: Readable,
  options: ParseOptions = {},
): Promise<ParseResult> {
  const gen = iterateExtendedM3u(readable, options);
  const entries: ParsedEntry[] = [];
  let stats: StreamParseStats | undefined;
  for (;;) {
    const next = await gen.next();
    if (next.done === true) {
      stats = next.value;
      break;
    }
    entries.push(next.value);
  }
  return { entries, warningsCount: stats?.warningsCount ?? 0 };
}

/**
 * Generator assíncrono: emite cada entrada parseada conforme as linhas chegam
 * e devolve as estatísticas (warnings) no `return`. Base do sync em lotes.
 */
export async function* iterateExtendedM3u(
  readable: Readable,
  options: ParseOptions = {},
): AsyncGenerator<ParsedEntry, StreamParseStats> {
  const processor = new LineProcessor(options.allowLocalPaths ?? false);
  const rl = createInterface({ input: readable, crlfDelay: Infinity });
  let isFirst = true;
  try {
    for await (const rawLine of rl) {
      const entry = processor.processLine(rawLine, isFirst);
      isFirst = false;
      if (entry !== null) yield entry;
    }
  } finally {
    rl.close();
  }
  return { warningsCount: processor.warningsCount };
}