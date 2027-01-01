import { defineRailway, project, service } from "railway/iac";

// Build and deploy settings of the allye-api service. Variables are set by the deploy workflows.
// `railway config apply` can remove what this file does not declare: read `railway config plan` first.
// The restart policy keeps Railway's default and is not declared (railwayapp/cli#1184).
export const partial = "allye-api";

export default defineRailway(() => {
  const allyeApi = service("allye-api", {
    // The image starts the API itself. The build folder is the root of the repository.
    build: { builder: "DOCKERFILE", dockerfilePath: "apps/api/Dockerfile" },
    healthcheck: "/health",
    healthcheckTimeout: 300,
    deploy: {
      limitOverride: { containers: { cpu: 2, memoryBytes: 2000000000 } },
    },
  });

  // The name of the Railway project is not part of this repository.
  const name = process.env.RAILWAY_PROJECT_NAME;
  if (!name) throw new Error("Set RAILWAY_PROJECT_NAME to the name of the Railway project");

  return project(name, {
    variables: { managed: false },
    resources: [allyeApi],
  });
});
