import type { Response } from 'express';

/**
 * Códigos de erro do gateway — exatamente o enum do contrato
 * (docs/openapi/v1.yaml, schema Error): unauthorized | not_found |
 * bad_request | rate_limited | internal.
 */
export type GatewayErrorCode =
  | 'unauthorized'
  | 'not_found'
  | 'bad_request'
  | 'rate_limited'
  | 'internal';

/** HTTP status mapeado de cada código de erro do contrato. */
export const ERROR_STATUS: Record<GatewayErrorCode, number> = {
  unauthorized: 401,
  not_found: 404,
  bad_request: 400,
  rate_limited: 429,
  internal: 500,
};

/** Erro de domínio do gateway; o handler central o converte no shape do contrato. */
export class GatewayError extends Error {
  readonly code: GatewayErrorCode;
  readonly status: number;

  constructor(code: GatewayErrorCode, message: string) {
    super(message);
    this.name = 'GatewayError';
    this.code = code;
    this.status = ERROR_STATUS[code];
  }
}

/** Responde no shape do contrato: { error: { code, message } }. */
export function sendError(res: Response, code: GatewayErrorCode, message: string): void {
  res.status(ERROR_STATUS[code]).json({ error: { code, message } });
}