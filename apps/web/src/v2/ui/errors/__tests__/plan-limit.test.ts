import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from "axios";
import { describe, expect, it, vi } from "vitest";

import { KbApiError } from "@/services/kb.service";

import { runWithSudoRetry } from "../run-with-sudo";
import { toUserError } from "../to-user-error";

// ALY-239.4 (AC-10, AC-12, BR-03/04/05, D-77): a 403 PLAN_LIMIT_REACHED maps to per-feature copy and never
// reaches the sudo or permission paths. The code is read only from response.data.error.message.code.

function planLimit(details?: unknown, opts: { retry?: boolean } = {}): AxiosError {
  const config = { headers: new AxiosHeaders(), ...(opts.retry ? { _retry: true } : {}) } as InternalAxiosRequestConfig;
  return new AxiosError("Request failed", "ERR_BAD_REQUEST", config, {}, {
    status: 403,
    statusText: "Forbidden",
    headers: {},
    config,
    data: { error: { message: { code: "PLAN_LIMIT_REACHED", message: "Plan limit reached", ...(details === undefined ? {} : { details }) } } },
  });
}

function sudoRequired(): AxiosError {
  const config = { headers: new AxiosHeaders() } as InternalAxiosRequestConfig;
  return new AxiosError("Request failed", "ERR_BAD_REQUEST", config, {}, {
    status: 403,
    statusText: "Forbidden",
    headers: {},
    config,
    data: { error: { message: { code: "SUDO_REQUIRED", message: "Sudo required" } } },
  });
}

const text = (e: unknown): string => {
  const u = toUserError(e);
  return `${u?.title ?? ""} ${u?.message ?? ""}`;
};

describe("PLAN_LIMIT_REACHED copy", () => {
  it("max_pats says the exact sentence with the limit", () => {
    const u = toUserError(planLimit({ feature: "max_pats", limit: 5, current: 5 }));
    expect(u?.message).toBe(
      "You have reached the limit of 5 personal access tokens. Revoke a token you no longer use in Settings, then try again.",
    );
    expect(u?.code).toBe("PLAN_LIMIT_REACHED");
    expect(u?.status).toBe(403);
    expect(u?.isUnexpected).toBe(false);
  });

  it("max_projects names limit and current and says to archive", () => {
    const m = toUserError(planLimit({ feature: "max_projects", limit: 3, current: 3 }))?.message;
    expect(m).toBe("You have reached the limit of 3 projects (3 in use). Archive a project you no longer need, then try again.");
  });

  it("storage_mb shows used of limit in MB and says to delete attachments", () => {
    const m = toUserError(planLimit({ feature: "storage_mb", limit: 100, current: 98 }))?.message;
    expect(m).toBe("Storage is full: used 98 of 100 MB. Delete attachments you no longer need, then try again.");
  });

  // ALY-343.1 (BR-05): each limit names what is full, the numbers and how to free a place.
  it.each([
    ["max_teams", 1, "You have reached the limit of 1 team (1 in use). Delete a team you no longer need, then try again."],
    ["max_members", 2, "You have reached the limit of 2 members (2 in use). Remove a member or a pending invitation, then try again."],
    ["max_memories", 500, "You have reached the limit of 500 memories (500 in use). Delete a memory you no longer need, then try again."],
    ["max_skills", 10, "You have reached the limit of 10 skills (10 in use). Move a skill you no longer need to the trash, then try again."],
    ["max_kb_pages", 50, "You have reached the limit of 50 knowledge base pages (50 in use). Move a page you no longer need to the trash, then try again."],
  ])("%s has its own sentence", (feature, limit, sentence) => {
    expect(toUserError(planLimit({ feature, limit, current: limit }))?.message).toBe(sentence);
  });

  it("says how many were asked for when the server sends it", () => {
    expect(toUserError(planLimit({ feature: "max_kb_pages", limit: 50, current: 48, requested: 3 }))?.message).toContain(
      "(48 in use, 3 more asked)",
    );
  });

  it("a knowledge base refusal gets the same sentence and the link, never the server text (AC-08, AC-09)", () => {
    const u = toUserError(
      new KbApiError({ code: null, serverCode: "PLAN_LIMIT_REACHED", status: 403, message: "raw server text", details: { feature: "max_kb_pages", limit: 50, current: 50 } }),
    );
    expect(u).toEqual({
      title: "Plan limit reached.",
      message: "You have reached the limit of 50 knowledge base pages (50 in use). Move a page you no longer need to the trash, then try again.",
      code: "PLAN_LIMIT_REACHED",
      status: 403,
      action: { label: "Plan and usage", path: "/settings?tab=plan" },
      isUnexpected: false,
    });
  });

  it("an API refusal links to Plan and usage (AC-09)", () => {
    expect(toUserError(planLimit({ feature: "max_skills", limit: 10, current: 10 }))?.action).toEqual({
      label: "Plan and usage",
      path: "/settings?tab=plan",
    });
  });

  it("unknown feature falls back to a sentence with limit and current (AC-10)", () => {
    const m = toUserError(planLimit({ feature: "max_widgets", limit: 7, current: 8 }))?.message;
    expect(m).toContain("7");
    expect(m).toContain("8");
    expect(m).not.toContain("max_widgets");
  });

  it("degrades gracefully with missing or non-numeric details", () => {
    for (const details of [undefined, {}, null, "x", { feature: "max_pats" }, { feature: "storage_mb", limit: "a", current: NaN }, { feature: "zzz", limit: null }]) {
      const t = text(planLimit(details));
      expect(t, JSON.stringify(details)).not.toMatch(/undefined|NaN|null|\{|PLAN_LIMIT|403/);
      expect(toUserError(planLimit(details))?.message?.length).toBeGreaterThan(10);
    }
  });

  it("shows no permission copy and no status code", () => {
    const t = text(planLimit({ feature: "max_pats", limit: 5, current: 5 }));
    expect(t).not.toMatch(/permission|admin|forbidden|403/i);
  });

  it("reads the code only from error.message.code", () => {
    const e = planLimit({ feature: "max_pats", limit: 5, current: 5 });
    (e.response as { data: unknown }).data = { code: "PLAN_LIMIT_REACHED", error: { message: "Plan limit" } };
    expect(toUserError(e)?.code).not.toBe("PLAN_LIMIT_REACHED");
  });
});

describe("AC-12: plan limit never reaches the sudo path", () => {
  it("does not call requestSudo, does not retry, and surfaces the mapped error", async () => {
    const err = planLimit({ feature: "max_pats", limit: 5, current: 5 });
    const action = vi.fn().mockRejectedValue(err);
    const requestSudo = vi.fn().mockResolvedValue(true);
    await expect(runWithSudoRetry(action, requestSudo)).rejects.toBe(err);
    expect(requestSudo).not.toHaveBeenCalled();
    expect(action).toHaveBeenCalledTimes(1);
    expect(toUserError(err)?.message).toContain("personal access tokens");
  });

  it("a real SUDO_REQUIRED 403 still prompts once and retries once", async () => {
    const action = vi.fn().mockRejectedValueOnce(sudoRequired()).mockResolvedValueOnce("ok");
    const requestSudo = vi.fn().mockResolvedValue(true);
    await expect(runWithSudoRetry(action, requestSudo)).resolves.toBe("ok");
    expect(requestSudo).toHaveBeenCalledTimes(1);
    expect(action).toHaveBeenCalledTimes(2);
  });
});
