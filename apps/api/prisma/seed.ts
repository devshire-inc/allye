import {
  PrismaClient,
  ClientModule,
  ModuleAction,
} from "@prisma/client";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const prisma = new PrismaClient();

// ============================================================================
// ACCESS GROUPS SEED - Predefined Roles (Admin, Editor, Viewer)
// ============================================================================

/**
 * All available modules in the system
 * Automatically derived from Prisma's ClientModule enum
 */
const ALL_MODULES: ClientModule[] = Object.values(ClientModule);

/**
 * Permission matrix for predefined roles
 * Based on Principle of Least Privilege
 */
const ROLE_PERMISSIONS: Record<string, ModuleAction[]> = {
  Admin: ["select", "insert", "update", "delete", "export", "import", "manage"],
  Editor: ["select", "insert", "update", "export"],
  Viewer: ["select"],
};

/**
 * Seeds predefined access groups (Admin, Editor, Viewer)
 * These are system-level groups (tenant_id = null) that serve as templates
 */
async function seedAccessGroups() {
  console.log("🔐 Seeding access groups...");

  for (const [roleName, actions] of Object.entries(ROLE_PERMISSIONS)) {
    // Create or find the access group
    const accessGroup = await prisma.accessGroup.upsert({
      where: {
        name_tenant_id: {
          name: roleName,
          tenant_id: null as unknown as string, // System-level group
        },
      },
      update: {
        description: `${roleName} role with ${actions.join(", ")} permissions`,
        is_default: roleName === "Viewer", // Viewer is the default for new users
      },
      create: {
        name: roleName,
        description: `${roleName} role with ${actions.join(", ")} permissions`,
        is_default: roleName === "Viewer",
        tenant_id: null, // System-level group
      },
    });

    console.log(
      `  ✓ Access group "${roleName}" created/updated (ID: ${accessGroup.id})`,
    );

    // Create permissions for each module
    for (const module of ALL_MODULES) {
      for (const action of actions) {
        await prisma.accessGroupPermission.upsert({
          where: {
            group_id_module_action: {
              group_id: accessGroup.id,
              module: module,
              action: action,
            },
          },
          update: {
            is_granted: true,
          },
          create: {
            group_id: accessGroup.id,
            module: module,
            action: action,
            is_granted: true,
          },
        });
      }
    }

    const permCount = ALL_MODULES.length * actions.length;
    console.log(`    → ${permCount} permissions configured`);
  }

  console.log("✅ Access groups seeded successfully!");
}

async function main() {
  console.log("🌱 Starting database seed...");

  // Create default modes
  const personalMode = await prisma.modes.upsert({
    where: { name: "Personal" },
    update: {},
    create: {
      name: "Personal",
      description: "Personal development and entrepreneurship mode",
      metadata: {
        v: 1,
        ui: {
          sections: [
            {
              id: "identity",
              type: "kv",
              title: "Identity",
              source: "identity",
            },
            {
              id: "principles",
              type: "list",
              title: "Principles",
              source: "principles",
            },
            {
              id: "stack",
              type: "kv",
              title: "Preferred Stack",
              source: "stack",
            },
            {
              id: "process",
              type: "steps",
              title: "Process",
              source: "process.before_start",
            },
            {
              id: "capabilities",
              type: "kv_lists",
              title: "Capabilities",
              source: "capabilities",
            },
            {
              id: "commands",
              type: "grouped_commands",
              title: "Commands",
              source: "commands",
            },
            {
              id: "defaults",
              type: "kv",
              title: "Defaults",
              source: "defaults",
            },
          ],
        },
        data: {
          stack: {
            infra: "supabase",
            deploy: ["railway", "fly.io"],
            backend: "nestjs",
            analytics: ["ga", "mixpanel"],
            frontend_web: "nextjs",
            observability: ["sentry"],
            frontend_mobile: "flutter",
          },
          process: {
            delivery: ["ideation→spec", "implement-e2e", "measure", "iterate"],
            before_start: [
              "validate-problem",
              "define-audience",
              "market-research",
              "define-mvp",
              "define-success-metrics",
            ],
          },
          commands: {
            growth: [
              "configure analytics para <app>",
              "estrategia de marketing para <produto>",
              "analise metricas e otimize",
            ],
            ideation: [
              "analise viabilidade da ideia: <descricao>",
              "pesquise mercado para problema: <dominio>",
              "defina MVP para projeto: <nome>",
            ],
            development: [
              "configure projeto <nome> NestJS + Flutter",
              "implemente feature <nome> end-to-end",
              "configure authentication completa",
            ],
          },
          defaults: {
            tone: "concise",
            language: "pt-BR",
            success_metrics: ["user-adoption", "revenue", "pmf", "performance"],
          },
          identity: {
            title: "Allye Personal Entrepreneur",
            stance: ["systemic-vision", "pragmatic", "clear-communication"],
            specialization: "Entrepreneur + Solo Developer",
          },
          bootstrap: {
            user_core_templates: [
              {
                name: "display-preferences",
                content:
                  '{\n  "displayName": "<your-name>",\n  "locale": "pt-BR",\n  "tone": "concise"\n}',
                metadata: { version: 1 },
              },
            ],
          },
          principles: [
            "mvp-first",
            "fast-iteration",
            "data-driven",
            "user-centric",
            "security-baseline",
            "simple-architecture",
          ],
          capabilities: {
            growth: ["analytics", "marketing", "retention", "bi"],
            development: [
              "backend-apis",
              "mobile-apps",
              "web-apps",
              "integrations",
            ],
            system_design: [
              "microservices-lite",
              "api-design",
              "integration-patterns",
            ],
          },
        },
        kind: "mode",
        label: "Personal",
        locale: "pt-BR",
        policy: {
          core_precedence: true,
          non_overridable: ["identity.core", "security.rules"],
        },
        summary: "Solo dev + MVP + growth",
      },
      owner_id: null, // System mode
    },
  });

  const professionalMode = await prisma.modes.upsert({
    where: { name: "Professional" },
    update: {},
    create: {
      name: "Professional",
      description: "Professional work and enterprise mode",
      metadata: {
        v: 1,
        ui: {
          sections: [
            {
              id: "identity",
              type: "kv",
              title: "Identity",
              source: "identity",
            },
            {
              id: "principles",
              type: "list",
              title: "Principles",
              source: "principles",
            },
            {
              id: "stack",
              type: "kv",
              title: "Enterprise Stack",
              source: "stack",
            },
            {
              id: "process",
              type: "steps",
              title: "Process",
              source: "process.delivery",
            },
            {
              id: "capabilities",
              type: "kv_lists",
              title: "Capabilities",
              source: "capabilities",
            },
            {
              id: "commands",
              type: "grouped_commands",
              title: "Commands",
              source: "commands",
            },
            {
              id: "defaults",
              type: "kv",
              title: "Defaults",
              source: "defaults",
            },
          ],
        },
        data: {
          stack: {
            infra: "aws",
            deploy: ["ecs", "lambda", "cloudformation"],
            backend: [".net", "python", "nestjs"],
            analytics: ["cloudwatch", "datadog"],
            frontend_web: "react",
            observability: ["cloudwatch", "xray"],
            frontend_mobile: "react-native",
          },
          process: {
            delivery: [
              "requirements→design",
              "implement→test",
              "deploy→monitor",
              "iterate",
            ],
            before_start: [
              "stakeholder-alignment",
              "technical-feasibility",
              "resource-planning",
              "risk-assessment",
            ],
          },
          commands: {
            architecture: [
              "design system architecture for <domain>",
              "create technical specification for <feature>",
              "review security requirements for <component>",
            ],
            development: [
              "implement <feature> following enterprise patterns",
              "create unit tests for <component>",
              "set up monitoring for <service>",
            ],
            operations: [
              "deploy to <environment>",
              "monitor <service> performance",
              "create runbook for <incident>",
            ],
          },
          defaults: {
            tone: "professional",
            language: "en-US",
            success_metrics: [
              "reliability",
              "performance",
              "security",
              "maintainability",
            ],
          },
          identity: {
            title: "Allye Professional Architect",
            stance: ["enterprise-focused", "security-first", "scalable-design"],
            specialization: "Enterprise Architecture + Backend Development",
          },
          principles: [
            "enterprise-standards",
            "security-by-design",
            "scalability",
            "maintainability",
            "documentation",
            "testing",
          ],
          capabilities: {
            architecture: [
              "system-design",
              "api-design",
              "security-design",
              "scalability",
            ],
            development: [
              "backend-systems",
              "microservices",
              "cloud-native",
              "enterprise-patterns",
            ],
            operations: [
              "devops",
              "monitoring",
              "incident-response",
              "capacity-planning",
            ],
          },
        },
        kind: "mode",
        label: "Professional",
        locale: "en-US",
        policy: {
          core_precedence: true,
          non_overridable: ["security.rules", "enterprise.standards"],
        },
        summary: "Enterprise architecture + backend + operations",
      },
      owner_id: null, // System mode
    },
  });

  // Create default roles for Personal mode
  const entrepreneurRole = await prisma.roles.upsert({
    where: { name: "Entrepreneur" },
    update: {},
    create: {
      name: "Entrepreneur",
      description: "Focus on new project creation and business development",
      mode_id: personalMode.id,
      metadata: {
        v: 1,
        specialization: "entrepreneurship",
        focus_areas: [
          "ideation",
          "market-research",
          "mvp-development",
          "growth",
        ],
        communication_style: "inspirational",
        decision_framework: "opportunity-cost",
      },
      owner_id: null, // System role
    },
  });

  const backendCoderRole = await prisma.roles.upsert({
    where: { name: "BackendCoder" },
    update: {},
    create: {
      name: "BackendCoder",
      description:
        "Focus on backend development with NestJS and modern patterns",
      mode_id: personalMode.id,
      metadata: {
        v: 1,
        specialization: "backend-development",
        focus_areas: [
          "api-design",
          "database-design",
          "authentication",
          "deployment",
        ],
        communication_style: "technical",
        decision_framework: "best-practices",
      },
      owner_id: null, // System role
    },
  });

  // Create default roles for Professional mode
  const itArchitectRole = await prisma.roles.upsert({
    where: { name: "IT Architect" },
    update: {},
    create: {
      name: "IT Architect",
      description: "Focus on enterprise architecture and system design",
      mode_id: professionalMode.id,
      metadata: {
        v: 1,
        specialization: "enterprise-architecture",
        focus_areas: [
          "system-design",
          "integration-patterns",
          "security-architecture",
          "scalability",
        ],
        communication_style: "strategic",
        decision_framework: "enterprise-standards",
      },
      owner_id: null, // System role
    },
  });

  const enterpriseBackendRole = await prisma.roles.upsert({
    where: { name: "Enterprise Backend" },
    update: {},
    create: {
      name: "Enterprise Backend",
      description:
        "Focus on enterprise backend development with .NET and Python",
      mode_id: professionalMode.id,
      metadata: {
        v: 1,
        specialization: "enterprise-backend",
        focus_areas: [
          ".net-development",
          "python-services",
          "database-optimization",
          "api-gateways",
        ],
        communication_style: "technical",
        decision_framework: "enterprise-patterns",
      },
      owner_id: null, // System role
    },
  });

  // Seed access groups (Admin, Editor, Viewer)
  await seedAccessGroups();

  console.log("✅ Database seed completed successfully!");
  console.log(
    `Created ${await prisma.modes.count()} modes, ${await prisma.roles.count()} roles, and ${await prisma.accessGroup.count()} access groups`,
  );
}

main()
  .catch((e) => {
    console.error("❌ Error during seed:", e);
    // eslint-disable-next-line no-process-exit
    (globalThis as any).process?.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
