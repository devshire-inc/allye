import { defineRailway, project, service } from "railway/iac";

// Build and deploy settings of the allye-mcp service. Variables are set by the deploy workflows.
// `railway config apply` can remove what this file does not declare: read `railway config plan` first.
// The restart policy keeps Railway's default and is not declared (railwayapp/cli#1184).
export const partial = "allye-mcp";

export default defineRailway(() => {
  const allyeMcp = service("allye-mcp", {
    // The build folder is the root of the repository. The name of the service is the one of the Python server it replaces.
    build: { builder: "DOCKERFILE", dockerfilePath: "apps/mcp/Dockerfile" },
    deploy: {
      numReplicas: 1,
      // Without this line an apply clears the limits of the service.
      limitOverride: { containers: { cpu: 1, memoryBytes: 1000000000 } },
    },
    healthcheck: "/health",
    healthcheckTimeout: 10,
  });

  // The name of the Railway project is not part of this repository.
  const name = process.env.RAILWAY_PROJECT_NAME;
  if (!name) throw new Error("Set RAILWAY_PROJECT_NAME to the name of the Railway project");

  return project(name, {
    variables: { managed: false },
    resources: [allyeMcp],
  });
});
