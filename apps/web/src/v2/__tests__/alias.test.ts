import * as accessViaAlias from "@v2/access";
import * as assetsViaAlias from "@v2/assets";
import * as patternsViaAlias from "@v2/patterns";
import * as screensViaAlias from "@v2/screens";
import * as shellViaAlias from "@v2/shell";
import * as switchViaAlias from "@v2/switch";
import * as tokensViaAlias from "@v2/tokens";
import * as uiViaAlias from "@v2/ui";
import * as accessViaPath from "../access";
import * as assetsViaPath from "../assets";
import * as patternsViaPath from "../patterns";
import * as screensViaPath from "../screens";
import * as shellViaPath from "../shell";
import * as switchViaPath from "../switch";
import * as tokensViaPath from "../tokens";
import * as uiViaPath from "../ui";

// Proves alias resolution only, whatever each barrel exports (folders get populated by later slices).
describe("@v2 alias", () => {
  it.each([
    ["tokens", tokensViaAlias, tokensViaPath],
    ["assets", assetsViaAlias, assetsViaPath],
    ["ui", uiViaAlias, uiViaPath],
    ["patterns", patternsViaAlias, patternsViaPath],
    ["shell", shellViaAlias, shellViaPath],
    ["screens", screensViaAlias, screensViaPath],
    ["access", accessViaAlias, accessViaPath],
    ["switch", switchViaAlias, switchViaPath],
  ])("resolves @v2/%s to the same module as src/v2/%s", (_name, viaAlias, viaPath) => {
    expect(viaAlias).toBe(viaPath);
  });
});
