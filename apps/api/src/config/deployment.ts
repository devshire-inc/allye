const DEPLOYMENT_SETTING = "ALLYE_DEPLOYMENT";

/** `cloud`: Allye's own servers. `self_hosted`: a server somebody runs for themselves (ALY-342 D-09). */
export type DeploymentMode = "cloud" | "self_hosted";

/** Injection token of the mode, read once at start from the server's setting; no request can change it (BR-11). */
export const DEPLOYMENT_MODE = "DEPLOYMENT_MODE";

/** Name of the plan a new organization gets on each kind of server. */
export const NEW_ORGANIZATION_PLAN: Readonly<Record<DeploymentMode, string>> = {
  cloud: "Free",
  self_hosted: "Self-hosted",
};

/** Unset or blank is `cloud`. Any other unknown value stops startup; the error names the setting, never its value. */
export function parseDeploymentMode(raw: string | undefined): DeploymentMode {
  const value = raw?.trim() ?? "";
  if (value === "") return "cloud";
  if (value === "cloud" || value === "self_hosted") return value;
  throw new Error(`${DEPLOYMENT_SETTING} must be cloud or self_hosted`);
}

export function readDeploymentMode(): DeploymentMode {
  return parseDeploymentMode(process.env[DEPLOYMENT_SETTING]);
}
