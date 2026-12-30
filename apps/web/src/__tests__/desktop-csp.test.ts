// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { DESKTOP_CSP } from '../../../desktop/src-electron/csp';

function parse(csp: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const part of csp.split(';')) {
    const [name, ...values] = part.trim().split(/\s+/);
    if (name) out.set(name, values);
  }
  return out;
}

describe('desktop CSP', () => {
  const csp = parse(DESKTOP_CSP);

  it('allows https images (signed URLs) and keeps self and data', () => {
    const img = csp.get('img-src') ?? [];
    expect(img).toEqual(expect.arrayContaining(["'self'", 'data:', 'https:']));
  });

  it('connect-src includes the API origin and the Supabase storage host', () => {
    const connect = csp.get('connect-src') ?? [];
    expect(connect).toContain("'self'");
    expect(connect).toContain('https://allye-api.devshire.app');
    expect(connect).toContain('https://*.supabase.co');
  });

  it('keeps the hardening directives', () => {
    expect(csp.get('default-src')).toEqual(["'self'"]);
    expect(csp.get('script-src')).toEqual(["'self'"]);
    expect(csp.get('object-src')).toEqual(["'none'"]);
    expect(csp.get('base-uri')).toEqual(["'self'"]);
    expect(DESKTOP_CSP).not.toContain('unsafe-eval');
  });
});
