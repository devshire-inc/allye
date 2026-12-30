// Starter sources for an empty diagram (ALY-138.1; D-02, BR-02). Static text: nothing here comes from the user or
// the server. Each one must parse under the hardened config (__tests__/mermaid-templates.test.ts runs the real
// `mermaid.parse` on all five).

export type MermaidTemplateId = "flowchart" | "sequence" | "state" | "erDiagram" | "gantt";

export interface MermaidTemplate {
  id: MermaidTemplateId;
  label: string;
  source: string;
}

export const MERMAID_TEMPLATES: readonly MermaidTemplate[] = [
  {
    id: "flowchart",
    label: "Flowchart",
    source: ["flowchart TD", "  A[Start] --> B{Decision}", "  B -->|Yes| C[Do it]", "  B -->|No| D[Skip it]", "  C --> E[End]", "  D --> E"].join("\n"),
  },
  {
    id: "sequence",
    label: "Sequence",
    source: [
      "sequenceDiagram",
      "  participant U as User",
      "  participant S as System",
      "  U->>S: Request",
      "  S-->>U: Response",
    ].join("\n"),
  },
  {
    id: "state",
    label: "State",
    source: ["stateDiagram-v2", "  [*] --> Draft", "  Draft --> Review", "  Review --> Approved", "  Review --> Draft", "  Approved --> [*]"].join("\n"),
  },
  {
    id: "erDiagram",
    label: "Entity relationship",
    source: [
      "erDiagram",
      "  CUSTOMER ||--o{ ORDER : places",
      "  ORDER ||--|{ LINE_ITEM : contains",
      "  CUSTOMER {",
      "    string name",
      "    string email",
      "  }",
    ].join("\n"),
  },
  {
    id: "gantt",
    label: "Gantt",
    source: [
      "gantt",
      "  title Plan",
      "  dateFormat YYYY-MM-DD",
      "  section Build",
      "  Design :a1, 2026-01-01, 7d",
      "  Implement :after a1, 14d",
    ].join("\n"),
  },
] as const;
