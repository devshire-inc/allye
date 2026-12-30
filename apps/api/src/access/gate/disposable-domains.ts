import { Injectable } from '@nestjs/common';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { domainToASCII } from 'node:url';
import { LoggerService } from '../../common/logging/logger.service.js';

/**
 * Lower-case, trailing dots removed, IDNA/punycode (BR-14, AC-17). Returns '' for an unusable domain.
 */
export function normalizeGateDomain(raw: string): string {
  const text = String(raw ?? '').trim().toLowerCase().replace(/\.+$/, '');
  if (!text) return '';
  return domainToASCII(text).replace(/\.+$/, '');
}

/**
 * Disposable-domain check (ALY-243 D-55). The list is the vendored JSON src/common/disposable-domains.json, a JSON
 * array of lowercase domains in the format of the open-source `disposable-email-domains` data. A domain matches when
 * it, or ANY parent suffix with at least two labels, is on the list (a.b.mailinator.com matches mailinator.com); a
 * bare TLD never matches. Free mail providers are not disposable.
 *
 * The JSON is read from disk (the build has no resolveJsonModule and tsc does not copy it): next to the sources
 * (ts-jest, ts-node) or under <cwd>/src (the compiled dist, which runs from the repository root). If it cannot be
 * read the gate FAILS CLOSED: every domain counts as disposable, so nothing is auto-approved.
 */
@Injectable()
export class DisposableDomains {
  private readonly domains: ReadonlySet<string>;
  private readonly failedClosed: boolean;

  constructor() {
    let list: readonly string[] | null = null;
    try {
      list = DisposableDomains.loadVendored();
    } catch {
      LoggerService.logError('gate.disposable_list_unreadable', { service: 'DisposableDomains', data: { event: 'gate.disposable_list_unreadable' } });
    }
    this.failedClosed = list === null;
    this.domains = DisposableDomains.build(list ?? []);
  }

  static loadVendored(): string[] {
    const candidates = [join(__dirname, '../../common/disposable-domains.json'), join(process.cwd(), 'src/common/disposable-domains.json')];
    let lastError: unknown;
    for (const file of candidates) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
        if (Array.isArray(parsed) && parsed.every((d) => typeof d === 'string')) return parsed as string[];
        lastError = new Error('disposable list is not a string array');
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error('disposable list unreadable');
  }

  /** Test seam: a custom list. */
  static fromList(list: readonly string[]): DisposableDomains {
    const instance = Object.create(DisposableDomains.prototype) as { domains: ReadonlySet<string>; failedClosed: boolean };
    instance.domains = DisposableDomains.build(list);
    instance.failedClosed = false;
    return instance as unknown as DisposableDomains;
  }

  private static build(list: readonly string[]): Set<string> {
    const out = new Set<string>();
    for (const entry of list) {
      const domain = normalizeGateDomain(entry);
      if (domain.includes('.')) out.add(domain);
    }
    return out;
  }

  isDisposable(rawDomain: string): boolean {
    if (this.failedClosed) return true;
    const domain = normalizeGateDomain(rawDomain);
    if (!domain) return false;
    const labels = domain.split('.');
    for (let i = 0; i <= labels.length - 2; i += 1) {
      if (this.domains.has(labels.slice(i).join('.'))) return true;
    }
    return false;
  }
}
