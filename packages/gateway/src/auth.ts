import { timingSafeEqual } from 'node:crypto';
import type { RequestHandler } from 'express';
import { GatewayError } from './errors.js';

/**
 * Middleware de autenticação Bearer: `Authorization: Bearer <token>` com
 * comparação em tempo constante. O esquema é case-insensitive (RFC 7235 §2.1:
 * `bearer`/`BEARER` são válidos — nitpick #3 da review do M6). O token nunca é
 * logado. Ausência de header, esquema errado ou token divergente → 401.
 */
export function requireBearerToken(token: string): RequestHandler {
  const expected = Buffer.from(token, 'utf8');
  return (req, _res, next) => {
    const header = req.header('authorization') ?? '';
    const match = /^bearer (.+)$/i.exec(header);
    if (!match) {
      next(new GatewayError('unauthorized', 'Authorization: Bearer <token> ausente ou malformado.'));
      return;
    }
    const received = Buffer.from(match[1] ?? '', 'utf8');
    const ok = received.length === expected.length && timingSafeEqual(received, expected);
    if (!ok) {
      next(new GatewayError('unauthorized', 'Token Bearer inválido.'));
      return;
    }
    next();
  };
}