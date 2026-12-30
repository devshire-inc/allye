import { readdirSync, readFileSync, statSync } from "fs";
import { join } from "path";

const KB_DIR = join(__dirname, "..", "..", "..", "..", "modules", "kb");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? sourceFiles(full) : full.endsWith(".ts") ? [full] : [];
  });
}

/** Module specifiers of `import ... from "x"`, `import "x"`, `require("x")` and `import("x")`. */
function specifiers(text: string): string[] {
  const out: string[] = [];
  const re = /(?:\bfrom\s+|\bimport\s+|\brequire\s*\(\s*|\bimport\s*\(\s*)["']([^"']+)["']/g;
  for (let m = re.exec(text); m; m = re.exec(text)) out.push(m[1]);
  return out;
}

const FORBIDDEN_PACKAGE = /^(?:openai|ai|@google\/.+|@google-cloud\/.+|@anthropic-ai\/.+|@langchain\/.+|langchain|cohere-ai|@mistralai\/.+|ollama|@huggingface\/.+|@xenova\/.+|voyageai|groq-sdk|together-ai|@ai-sdk\/.+|@aws-sdk\/client-bedrock.*|@azure\/openai)(?:\/.*)?$/;
const FORBIDDEN_LOCAL =
  /(?:^|\/)modules\/(?:llm|embeddings|user-llm-providers)(?:\/|$)|^(?:\.\.\/)+(?:llm|embeddings|user-llm-providers)(?:\/|$)|gemini-rate-limiter/;
/** Model-name literals: a quoted string that names a model or a model family. */
const MODEL_LITERAL = /["'`][^"'`\n]*\b(?:gpt-[\w.-]+|text-embedding-[\w.-]+|o[134]-(?:mini|preview)|claude-[\w.-]+|gemini-[\w.-]+|text-embedding|embedding-00\d|nomic-embed[\w.-]*|bge-[\w.-]+|llama-?\d[\w.-]*|mistral-[\w.-]+)\b[^"'`\n]*["'`]/i;

describe("no direct embedding or LLM SDK under src/modules/kb (ALY-43 AC-22)", () => {
  const files = sourceFiles(KB_DIR);

  it("walks the kb sources", () => {
    expect(files.length).toBeGreaterThan(20);
  });

  it("imports no embedding or LLM SDK package", () => {
    const offenders = files.flatMap((file) =>
      specifiers(readFileSync(file, "utf8")).filter((s) => FORBIDDEN_PACKAGE.test(s)).map((s) => `${file}: ${s}`),
    );
    expect(offenders).toEqual([]);
  });

  it("imports no llm or embeddings module of the application", () => {
    const offenders = files.flatMap((file) =>
      specifiers(readFileSync(file, "utf8")).filter((s) => FORBIDDEN_LOCAL.test(s)).map((s) => `${file}: ${s}`),
    );
    expect(offenders).toEqual([]);
  });

  it("contains no model-name literal", () => {
    const offenders = files.filter((file) => MODEL_LITERAL.test(readFileSync(file, "utf8")));
    expect(offenders).toEqual([]);
  });

  it("the detector itself flags what it must (self-check, so the lint cannot rot into a no-op)", () => {
    expect(specifiers(`import OpenAI from "openai";\nconst x = require("@anthropic-ai/sdk");`).filter((s) => FORBIDDEN_PACKAGE.test(s))).toHaveLength(2);
    expect(FORBIDDEN_LOCAL.test("../../embeddings/embeddings.service.js")).toBe(true);
    expect(FORBIDDEN_LOCAL.test("../../../modules/llm/llm.service.js")).toBe(true);
    expect(MODEL_LITERAL.test('const m = "text-embedding-3-small";')).toBe(true);
    expect(MODEL_LITERAL.test("const m = 'gemini-1.5-pro';")).toBe(true);
    expect(MODEL_LITERAL.test("// the embedding step bounds its input")).toBe(false);
    for (const pkg of ["@ai-sdk/openai", "groq-sdk", "@aws-sdk/client-bedrock-runtime", "@azure/openai", "together-ai"]) {
      expect(FORBIDDEN_PACKAGE.test(pkg)).toBe(true);
    }
    expect(FORBIDDEN_PACKAGE.test("@aws-sdk/client-s3")).toBe(false);
    expect(FORBIDDEN_LOCAL.test("../../user-llm-providers/user-llm-providers.service.js")).toBe(true);
    expect(FORBIDDEN_LOCAL.test("../common/gemini-rate-limiter.js")).toBe(true);
    expect(specifiers(`import { Foo } from "./ai-helper.js";`).filter((s) => FORBIDDEN_PACKAGE.test(s))).toHaveLength(0);
  });
});
