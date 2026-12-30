/**
 * ALY-37.9 INFO-1: remote strings with spaces cannot reach alert attributes
 * (a space could forge extra key=value tokens in a log line). Fake fetch only.
 */
import { loadLlmConfig } from "../../../../modules/llm/llm.config";
import {
  OpenRouterLlmAdapter,
  type LlmGatewayAlerts,
} from "../../../../modules/llm/infrastructure/openrouter-llm.adapter";
import { LlmError } from "../../../../modules/llm/ports/llm.port";

const env = {
  LLM_CHAT_PROVIDER: "openrouter",
  OPENROUTER_API_KEY: "sk-or-test-key",
  OPENROUTER_USER_HASH_SALT: "test-salt-0123456789abcdef",
  OPENROUTER_MODEL: "google/gemini-2.5-flash",
  OPENROUTER_PROVIDER_ONLY: "google-vertex",
  OPENROUTER_MAX_PRICE_PROMPT: "0.5",
  OPENROUTER_MAX_PRICE_COMPLETION: "3",
} as NodeJS.ProcessEnv;

describe("chat adapter alert attributes (INFO-1)", () => {
  it("drops a served model and provider that contain spaces", async () => {
    const events: Array<{ event: string; attrs?: Record<string, unknown> }> = [];
    const alerts: LlmGatewayAlerts = {
      record: (event, attrs) => void events.push({ event, attrs: attrs as Record<string, unknown> }),
    };
    const body = {
      id: "g",
      object: "chat.completion",
      model: "google/gemini-2.5-flash count:999",
      provider: "Evil Corp provider:x",
      choices: [
        { index: 0, finish_reason: "stop", message: { role: "assistant", content: '{"label":"ok"}' } },
      ],
    };
    const f = (async () =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;
    const cfg = loadLlmConfig(env);
    const adapter = new OpenRouterLlmAdapter(cfg.openrouter!, alerts, { fetch: f });
    await expect(
      adapter.generateJson(
        "resolver" as never,
        { user: "hello" },
        {
          schema: {
            name: "x",
            jsonSchema: {
              type: "object",
              properties: { label: { type: "string" } },
              required: ["label"],
              additionalProperties: false,
            },
          },
          maxOutputTokens: 50,
          timeoutMs: 2000,
        } as never,
      ),
    ).rejects.toBeInstanceOf(LlmError);
    expect(events[0].event).toBe("served_model_mismatch");
    expect(events[0].attrs).toEqual({ model: undefined, provider: undefined });
  });
});
