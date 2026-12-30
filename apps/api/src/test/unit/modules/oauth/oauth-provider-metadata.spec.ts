import type { Configuration } from "oidc-provider";
import { OAuthProviderService } from "../../../../modules/oauth/oauth-provider.service.js";

/**
 * ALY-96 (class C10): the provider registers `jwks_uri` and
 * `sector_identifier_uri` as client metadata, which would make oidc-provider
 * fetch them. The validator must keep rejecting any public MCP client that
 * sends either, so the provider never fetches a client-supplied URL.
 */

class InvalidClientMetadata extends Error {}
let capturedSettings: Configuration | undefined;

jest.mock("../../../../modules/oauth/infrastructure/oidc-provider-loader.js", () => {
  class FakeProvider {
    silent = false;
    proxy = false;
    constructor(_issuer: string, settings: Configuration) {
      capturedSettings = settings;
    }
    on() {}
    use() {}
  }
  class Check {}
  return {
    loadOidcProvider: async () => ({
      Provider: FakeProvider,
      errors: {
        InvalidClientMetadata,
        InvalidTarget: Error,
        InvalidGrant: Error,
        OIDCProviderError: Error,
      },
      interactionPolicy: {
        Check,
        base: () => ({
          get: () => ({ checks: { remove: () => undefined, add: () => undefined } }),
        }),
      },
    }),
  };
});

jest.mock("../../../../modules/oauth/infrastructure/postgres-oidc.adapter.js", () => ({
  createPostgresOidcAdapter: () => class FakeAdapter {},
}));

describe("OAuthProviderService client metadata (ALY-96.5)", () => {
  const config = {
    issuer: "https://issuer.test/oauth/v2",
    serviceClientId: "service-client",
    serviceClientSecret: "throwaway-secret",
    internalResource: "https://internal.test",
    resources: ["https://mcp.test"],
    jwks: { keys: [{ kid: "test-kid" }] },
    cookieKeys: ["k"],
    secureCookies: false,
  };

  const publicClient = (extra: Record<string, unknown> = {}) => ({
    client_id: "public-client",
    grant_types: ["authorization_code", "refresh_token"],
    scope: "mcp:tools",
    token_endpoint_auth_method: "none",
    invalidate: jest.fn(),
    ...extra,
  });

  let validator: (
    ctx: unknown,
    key: string,
    value: unknown,
    metadata: Record<string, unknown>,
  ) => void;

  beforeAll(async () => {
    capturedSettings = undefined;
    const service = new OAuthProviderService(
      {} as never,
      {} as never,
      {} as never,
      { config } as never,
    );
    await service.getProvider();
    validator = capturedSettings!.extraClientMetadata!.validator as typeof validator;
  });

  it("accepts a public client that sends neither URL", () => {
    expect(() => validator({}, "grant_types", undefined, publicClient())).not.toThrow();
  });

  it.each(["jwks_uri", "sector_identifier_uri"])(
    "rejects a public client that sends %s",
    (field) => {
      const metadata = publicClient({ [field]: "http://169.254.169.254/jwks" });

      expect(() => validator({}, "grant_types", undefined, metadata)).toThrow(
        InvalidClientMetadata,
      );
      expect(metadata.invalidate).toHaveBeenCalledTimes(1);
    },
  );
});
