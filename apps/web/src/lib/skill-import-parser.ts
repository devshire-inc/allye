import type { SkillCategory, SkillScope } from "@/types/skills.types";

export interface ParsedSkillFile {
  fileName: string;
  name: string;
  description: string;
  content: string;
  category: SkillCategory;
  scope: SkillScope;
  confidence: number;
}

const CATEGORY_KEYWORDS: Record<SkillCategory, string[]> = {
  frontend: [
    "react", "vue", "angular", "svelte", "next.js", "nextjs", "nuxt", "remix",
    "tailwind", "css", "html", "jsx", "tsx", "component", "dom", "browser",
    "webpack", "vite", "esbuild", "styled-components", "sass", "scss",
  ],
  backend: [
    "express", "nestjs", "fastify", "django", "flask", "rails", "spring",
    "api", "endpoint", "controller", "service", "middleware", "rest",
    "graphql", "grpc", "node.js", "nodejs", "deno", "bun",
  ],
  mobile: [
    "react native", "flutter", "ios", "android", "swift", "kotlin",
    "capacitor", "ionic", "expo", "mobile", "app store", "play store",
  ],
  fullstack: [
    "fullstack", "full-stack", "full stack", "monorepo", "turborepo",
    "t3", "blitz", "redwood",
  ],
  devops: [
    "docker", "kubernetes", "k8s", "ci/cd", "pipeline", "deploy", "terraform",
    "ansible", "helm", "github actions", "gitlab ci", "jenkins", "argo",
  ],
  infrastructure: [
    "aws", "gcp", "azure", "nginx", "redis", "postgres", "mysql", "mongodb",
    "database", "monitoring", "grafana", "prometheus", "elasticsearch",
    "supabase", "firebase", "vercel", "cloudflare",
  ],
  architecture: [
    "clean architecture", "solid", "design pattern", "microservice", "ddd",
    "hexagonal", "onion", "cqrs", "event sourcing", "event-driven",
    "domain-driven", "modular", "bounded context",
  ],
  code_review: [
    "code review", "review", "lint", "eslint", "prettier", "code quality",
    "pull request", "pr review", "static analysis", "sonar",
  ],
  testing: [
    "test", "vitest", "jest", "cypress", "playwright", "coverage",
    "unit test", "e2e", "integration test", "tdd", "bdd", "mock",
    "testing library", "storybook",
  ],
  security: [
    "auth", "oauth", "jwt", "encryption", "cors", "csrf", "xss",
    "security", "authentication", "authorization", "rbac", "mfa",
    "rate limit", "sanitize", "vulnerability",
  ],
  documentation: [
    "readme", "docs", "documentation", "changelog", "adr",
    "api docs", "swagger", "openapi", "jsdoc", "typedoc",
  ],
  performance: [
    "optimization", "cache", "lazy", "bundle", "lighthouse", "performance",
    "web vitals", "memoize", "virtualize", "code splitting", "tree shaking",
    "profiling", "benchmark",
  ],
  other: [],
};

function detectCategory(content: string, fileName: string): { category: SkillCategory; confidence: number } {
  const text = `${fileName} ${content}`.toLowerCase();
  const scores: Partial<Record<SkillCategory, number>> = {};

  for (const [cat, keywords] of Object.entries(CATEGORY_KEYWORDS)) {
    if (cat === "other") continue;
    let score = 0;
    for (const kw of keywords) {
      const regex = new RegExp(`\\b${kw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "gi");
      const matches = text.match(regex);
      if (matches) score += matches.length;
    }
    if (score > 0) scores[cat as SkillCategory] = score;
  }

  const entries = Object.entries(scores).sort(([, a], [, b]) => b - a);
  if (entries.length === 0) return { category: "other", confidence: 0 };

  const [topCat, topScore] = entries[0];
  const confidence = Math.min(topScore / 5, 1);
  return { category: topCat as SkillCategory, confidence };
}

function extractName(content: string, fileName: string): string {
  const h1Match = content.match(/^#\s+(.+)$/m);
  if (h1Match) return h1Match[1].trim();

  const frontmatterMatch = content.match(/^---[\s\S]*?^(?:title|name|description):\s*(.+)$/m);
  if (frontmatterMatch) return frontmatterMatch[1].trim().replace(/^["']|["']$/g, "");

  return fileName
    .replace(/\.(md|mdc|txt|markdown)$/i, "")
    .replace(/[-_]/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}

function extractDescription(content: string): string {
  const withoutFrontmatter = content.replace(/^---[\s\S]*?---\n*/m, "");
  const withoutH1 = withoutFrontmatter.replace(/^#\s+.+\n*/m, "");
  const lines = withoutH1.trim().split("\n");

  const descLines: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (descLines.length > 0) break;
      continue;
    }
    if (trimmed.startsWith("#") || trimmed.startsWith("```") || trimmed.startsWith("- ") || trimmed.startsWith("* ")) break;
    descLines.push(trimmed);
  }

  const desc = descLines.join(" ").slice(0, 200);
  return desc || "";
}

function stripFrontmatter(content: string): string {
  return content.replace(/^---\n[\s\S]*?\n---\n*/m, "").trim();
}

export function splitSkillMarkdown(content: string): { prefix: string; body: string } {
  const match = content.match(/^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)(?:\r?\n)*/);
  if (!match) return { prefix: "", body: content };
  return { prefix: match[0], body: content.slice(match[0].length) };
}

export function parseMarkdownFile(text: string, fileName: string): ParsedSkillFile {
  // Canonical packages retain their source verbatim; stripping frontmatter
  // would make API validation and persistence disagree about SKILL.md.
  const content = text;
  const name = extractName(text, fileName);
  const description = extractDescription(content);
  const { category, confidence } = detectCategory(content, fileName);

  return {
    fileName,
    name,
    description,
    content,
    category,
    scope: "personal",
    confidence,
  };
}

export function readFileAsText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsText(file);
  });
}

export const ACCEPTED_EXTENSIONS = ".md,.mdc,.txt,.markdown";
