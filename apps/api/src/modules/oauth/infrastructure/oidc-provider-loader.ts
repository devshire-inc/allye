import type * as Oidc from 'oidc-provider';
type OidcModule = typeof Oidc;
// Constant specifier: preserve native ESM loading in this CommonJS application.
const nativeImport = new Function("return import('oidc-provider')") as () => Promise<OidcModule>;
let loaded: Promise<OidcModule> | undefined;

export function loadOidcProvider(): Promise<OidcModule> {
  return loaded ??= nativeImport();
}
