import type { Request } from 'express';
import { AuthBoundaryError, type AuthBoundaryErrorCode } from '../../../common/http/auth-boundary-error.js';
import type { ServicePrincipal } from '../../../modules/oauth/oauth-contracts.js';
import type { McpDelegatedPrincipal } from '../mcp-delegation.service.js';

export interface McpBoundaryRequest extends Request {
  mcpDelegation?: McpDelegatedPrincipal;
  mcpServicePrincipal?: ServicePrincipal;
  user?: Record<string, unknown>;
}

interface HeaderOptions {
  required: boolean;
  code: AuthBoundaryErrorCode;
  maxBytes?: number;
}

interface RequiredHeaderOptions extends HeaderOptions {
  required: true;
}

interface OptionalHeaderOptions extends HeaderOptions {
  required: false;
}

export function readSingleHeader(
  request: McpBoundaryRequest,
  name: string,
  options: RequiredHeaderOptions,
): string;
export function readSingleHeader(
  request: McpBoundaryRequest,
  name: string,
  options: OptionalHeaderOptions,
): string | undefined;
export function readSingleHeader(
  request: McpBoundaryRequest,
  name: string,
  options: HeaderOptions,
): string | undefined {
  const normalizedName = name.toLowerCase();
  let rawOccurrences = 0;
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    if (request.rawHeaders[index]?.toLowerCase() === normalizedName) rawOccurrences += 1;
  }
  const value = request.headers[normalizedName];
  if (rawOccurrences > 1 || Array.isArray(value)) throw new AuthBoundaryError(options.code);
  if (value === undefined) {
    if (options.required) throw new AuthBoundaryError(options.code);
    return undefined;
  }
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value ||
      /[\x00-\x1f\x7f]/.test(value) || (options.maxBytes !== undefined && Buffer.byteLength(value) > options.maxBytes)) {
    throw new AuthBoundaryError(options.code);
  }
  return value;
}

export function rejectForgedDelegationIdentity(request: McpBoundaryRequest): void {
  const hasHeader = request.headers['x-user-id'] !== undefined || request.headers['x-tenant-id'] !== undefined;
  const query = request.query as Record<string, unknown>;
  const hasQuery = Object.prototype.hasOwnProperty.call(query, 'tenantId') || Object.prototype.hasOwnProperty.call(query, 'token');
  if (hasHeader || hasQuery) throw new AuthBoundaryError('MCP_FORBIDDEN');
}
