import { GoneException } from "@nestjs/common";

export const MARKETPLACE_RETIRED_CODE = "MARKETPLACE_RETIRED";
export const MARKETPLACE_RETIRED_MESSAGE =
  "The public marketplace was retired; use the internal Skills library.";

/**
 * Stable, API-owned response for retired public marketplace clients.
 * It is deliberately independent of query parameters, request headers, tenant,
 * and historical rows: callers cannot use it to discover a catalog.
 */
export class MarketplaceRetirementError extends GoneException {
  constructor() {
    super({
      statusCode: 410,
      code: MARKETPLACE_RETIRED_CODE,
      message: MARKETPLACE_RETIRED_MESSAGE,
    });
  }
}

export function rejectMarketplace(): never {
  throw new MarketplaceRetirementError();
}
