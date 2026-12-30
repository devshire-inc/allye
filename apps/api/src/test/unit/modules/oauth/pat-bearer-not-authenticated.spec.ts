import "reflect-metadata";
import { ExecutionContext } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { AuthBoundaryError } from "../../../../common/http/auth-boundary-error.js";
import { JwtService } from "../../../../access/jwt/jwt.service.js";
import { McpServiceGuard } from "../../../../access/permissions/guards/mcp-service.guard.js";
import { AuthGuard } from "../../../../access/permissions/guards/auth.guard.js";
import { IdentityForConsentService } from "../../../../modules/oauth/identity-for-consent.service.js";
import { OAuthSigningKeysService } from "../../../../modules/oauth/oauth-signing-keys.service.js";
import type { OAuthTransactionService } from "../../../../modules/oauth/infrastructure/oauth-transaction.service.js";
import { DistributionExecutionController } from "../../../../modules/skills/distribution-execution.controller.js";
import { OAuthGrantsController } from "../../../../modules/oauth/oauth-grants.controller.js";

/** ALY-213 AC-12: a PAT-shaped bearer (throwaway value) is never authenticated as a PAT on the non-AuthGuard surfaces. */
describe("PAT bearers on surfaces outside AuthGuard (ALY-213 AC-12)", () => {
  const throwaway = (prefix: string) => `${prefix}${randomBytes(24).toString("hex")}`;

  describe("internal MCP grant check (McpServiceGuard)", () => {
    // Real verifyServiceBearer logic; the OAuth config is a throwaway shape so no env or key material is read.
    const signingKeys: OAuthSigningKeysService = Object.assign(Object.create(OAuthSigningKeysService.prototype), {
      config: { issuer: "https://api.example.test", internalResource: "https://api.example.test/internal", serviceClientId: "svc" },
      verificationKeys: new Map(),
    });
    const guard = new McpServiceGuard(signingKeys);
    const contextWith = (authorization: string) => {
      const request: Record<string, unknown> = { headers: { authorization }, rawHeaders: ["Authorization", authorization] };
      return { context: { switchToHttp: () => ({ getRequest: () => request }) } as unknown as ExecutionContext, request };
    };

    it.each(["fnx_", "pat_"])("refuses a %s bearer with MCP_SERVICE_UNAUTHORIZED and sets no principal", (prefix) => {
      const { context, request } = contextWith(`Bearer ${throwaway(prefix)}`);
      expect(() => guard.canActivate(context)).toThrow(AuthBoundaryError);
      try {
        guard.canActivate(context);
      } catch (e) {
        expect((e as AuthBoundaryError).getResponse()).toMatchObject({ code: "MCP_SERVICE_UNAUTHORIZED" });
      }
      expect(request.mcpServicePrincipal).toBeUndefined();
      expect(request.user).toBeUndefined();
    });
  });

  describe("oauth/grants consent bearer (IdentityForConsentService)", () => {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const values: Record<string, string> = {
      API_JWT_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      API_JWT_KID: "test-kid",
    };
    const jwt = new JwtService({ get: (key: string) => values[key] } as unknown as ConfigService);
    const query = jest.fn();
    const service = new IdentityForConsentService(jwt, { query } as unknown as OAuthTransactionService);

    it.each(["fnx_", "pat_"])("refuses a %s bearer before any user lookup", async (prefix) => {
      await expect(service.authenticate(`Bearer ${throwaway(prefix)}`)).rejects.toMatchObject({ status: 401 });
      expect(query).not.toHaveBeenCalled();
    });
  });

  describe("public routes carry no AuthGuard", () => {
    const guardsOf = (target: object): unknown[] => Reflect.getMetadata("__guards__", target) ?? [];

    it("skills/distribution-execution/jwks has no guard on class or handler", () => {
      expect(guardsOf(DistributionExecutionController)).not.toContain(AuthGuard);
      expect(guardsOf(DistributionExecutionController.prototype.jwks)).not.toContain(AuthGuard);
    });

    it("oauth/grants has no AuthGuard (it authenticates the consent bearer itself)", () => {
      expect(guardsOf(OAuthGrantsController)).not.toContain(AuthGuard);
      expect(guardsOf(OAuthGrantsController.prototype.list)).not.toContain(AuthGuard);
    });
  });
});
