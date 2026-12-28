import type { StreamHttpHeaders } from '@iptv/contracts';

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

function parseExtInf(line: string, warnings: { count: number }): PendingEntry | null {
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
    warnings.count += 1;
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
    warnings.count += 1;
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

/**
 * Parser Extended M3U/M3U8 tolerante a falhas (ADR-002).
 * Nunca lança em linhas malformadas: contabiliza `warningsCount` e segue.
 */
export function parseExtendedM3u(text: string, options: ParseOptions = {}): ParseResult {
  const allowLocalPaths = options.allowLocalPaths ?? false;
  const warnings = { count: 0 };
  const entries: ParsedEntry[] = [];

  const normalized = text.replace(/^\uFEFF/, ''); // UTF-8 BOM
  const lines = normalized.split(/\r\n|\r|\n/); // CRLF/LF/CR-only

  let pending: (PendingEntry & { title?: string }) | null = null;

  const flushPending = (urlLine: string) => {
    const urlCheck = validateStreamUrl(urlLine, allowLocalPaths);
    if (!urlCheck.ok) {
      warnings.count += 1;
      // Entrada descartada é isolada: o estado acumulado (EXTINF/EXTGRP/EXTVLCOPT)
      // não vaza para a próxima entrada válida.
      pending = null;
      return;
    }
    const title =
      pending?.title && pending.title.length > 0
        ? pending.title
        : titleFromUrl(urlLine);
    const headers: StreamHttpHeaders = {};
    if (pending?.userAgent !== undefined) headers.userAgent = pending.userAgent;
    if (pending?.referrer !== undefined) headers.referrer = pending.referrer;
    const entry: ParsedEntry = {
      title,
      streamUrl: urlLine,
      durationSec: pending?.durationSec ?? null,
      groupTitle: pending?.groupTitle ?? '',
      headers:
        headers.userAgent !== undefined || headers.referrer !== undefined
          ? headers
          : undefined,
    };
    if (pending?.tvgId !== undefined) entry.tvgId = pending.tvgId;
    if (pending?.tvgName !== undefined) entry.tvgName = pending.tvgName;
    if (pending?.tvgLogo !== undefined) entry.tvgLogo = pending.tvgLogo;
    entries.push(entry);
    pending = null;
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.length === 0) continue;

    if (line.startsWith('#')) {
      const upper = line.toUpperCase();
      if (upper.startsWith('#EXTM3U')) continue;
      if (upper.startsWith('#EXTINF:')) {
        const parsed = parseExtInf(line, warnings);
        if (parsed === null) {
          pending = null;
        } else {
          // Mescla com estado acumulado por #EXTGRP/#EXTVLCOPT anteriores.
          if (pending !== null) {
            if (parsed.groupTitle.length === 0) parsed.groupTitle = pending.groupTitle;
            if (parsed.userAgent === undefined) parsed.userAgent = pending.userAgent;
            if (parsed.referrer === undefined) parsed.referrer = pending.referrer;
          }
          pending = parsed;
        }
        continue;
      }
      if (upper.startsWith('#EXTGRP:')) {
        const group = line.slice('#EXTGRP:'.length).trim();
        if (pending === null) pending = { durationSec: null, groupTitle: group };
        else pending.groupTitle = group;
        continue;
      }
      if (upper.startsWith('#EXTVLCOPT:')) {
        const payload = line.slice('#EXTVLCOPT:'.length).trim();
        const eq = payload.indexOf('=');
        if (eq < 0) {
          warnings.count += 1;
          continue;
        }
        const key = payload.slice(0, eq).trim().toLowerCase();
        const rawValue = payload.slice(eq + 1);
        if (pending === null) pending = { durationSec: null, groupTitle: '' };
        if (key === 'http-user-agent' || key === 'http-referrer') {
          const safe = sanitizeHeaderValue(rawValue);
          if (safe === null) {
            warnings.count += 1;
          } else if (key === 'http-user-agent') {
            pending.userAgent = safe;
          } else {
            pending.referrer = safe;
          }
        } else {
          warnings.count += 1; // EXTVLCOPT desconhecido
        }
        continue;
      }
      if (upper.startsWith('#EXT')) {
        warnings.count += 1; // diretiva EXT desconhecida
        continue;
      }
      continue; // comentário comum: ignora silenciosamente
    }

    flushPending(line);
  }

  return { entries, warningsCount: warnings.count };
}