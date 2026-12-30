import axios, { AxiosError, type AxiosAdapter, type AxiosResponse, type InternalAxiosRequestConfig } from "axios";
import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resetSessionTakeoverForTests, whenTaken, workFor } from "@/lib/session-takeover";
import api from "@/services/api";
import { createMockAccessToken } from "@/test/mocks/factories";

import { leaveAfterPasswordChange } from "../leave-after-password-change";
import { useProfileSettings } from "../hooks/use-profile-settings";

vi.mock("@/contexts/sudo.context", () => ({ useSudo: () => ({ requestSudo: vi.fn() }) }));
vi.mock("@/hooks/use-profile", () => ({ useProfile: () => ({ profile: null, loading: false }) }));
vi.mock("@/services/logger.service", () => ({ Logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));

const realLocation = window.location;
/** Every address the page was sent to. */
let visited: string[] = [];
const data = { currentPassword: "old-secret", newPassword: "new-secret-1" };

const answer = (config: InternalAxiosRequestConfig, status: number): Promise<AxiosResponse> => {
  const response = { data: {}, status, statusText: "", headers: {}, config } as AxiosResponse;
  if (status < 400) return Promise.resolve(response);
  return Promise.reject(new AxiosError("refused", "ERR_BAD_REQUEST", config, {}, response));
};

/** The API by URL: `profile` is what the access token gets after the change; the refresh is always refused. */
function serve(statuses: { change?: number; profile?: number }, duringChange?: () => Promise<unknown>) {
  const adapter: AxiosAdapter = async (config) => {
    const url = config.url ?? "";
    if (url.includes("/auth/refresh-token")) return answer(config, 401);
    if (url.includes("/auth/change-password")) {
      await duringChange?.();
      return answer(config, statuses.change ?? 200);
    }
    if (url.includes("/auth/profile")) return answer(config, statuses.profile ?? 200);
    return answer(config, 401);
  };
  api.defaults.adapter = adapter;
  axios.defaults.adapter = adapter;
}

const change = () => renderHook(() => useProfileSettings()).result.current.changePassword(data);

describe("password change signs this device out (ALY-311)", () => {
  const adapters = [api.defaults.adapter, axios.defaults.adapter];

  beforeEach(() => {
    visited = [];
    localStorage.setItem("access_token", "access");
    localStorage.setItem("refresh_token", "refresh");
    Object.defineProperty(window, "location", { configurable: true, value: {
      pathname: "/hq/settings", search: "",
      set href(url: string) { visited.push(url); },
    } });
  });
  afterEach(() => {
    Object.defineProperty(window, "location", { configurable: true, value: realLocation });
    [api.defaults.adapter, axios.defaults.adapter] = adapters;
    localStorage.clear();
  });

  it("says every device is out when the API refuses the old token, also if another request failed first", async () => {
    // a background request hits the ended session while the change is still in flight
    serve({ profile: 401 }, () => api.get("/api/todos").catch(() => undefined));
    sessionStorage.setItem("allye:kb:recover:page-1", "unsaved");

    await change();

    await vi.waitFor(() => expect(visited).toEqual(["/hq/login?reason=password_changed"]));
    expect(localStorage.getItem("access_token")).toBeNull();
    expect(localStorage.getItem("refresh_token")).toBeNull();
    expect(sessionStorage.getItem("allye:kb:recover:page-1")).toBe("unsaved");
  });

  it("claims nothing about other devices when the API still accepts the token", async () => {
    serve({ profile: 200 });

    await change();

    await vi.waitFor(() => expect(visited).toEqual(["/hq/login?reason=password_updated"]));
  });

  it("leaves the tokens of somebody who signed in from another tab meanwhile (ALY-317)", async () => {
    const taken = vi.fn();
    const forget = whenTaken(taken);
    localStorage.setItem("access_token", createMockAccessToken("author"));
    workFor(localStorage.getItem("access_token"));
    serve({ profile: 401 });
    const leaving = leaveAfterPasswordChange();
    await vi.waitFor(() => undefined);
    localStorage.setItem("access_token", createMockAccessToken("somebody-else"));
    localStorage.setItem("refresh_token", "theirs");
    await leaving;
    expect(localStorage.getItem("refresh_token")).toBe("theirs");
    expect(visited).toEqual([]);
    expect(taken).toHaveBeenCalled();
    forget();
    resetSessionTakeoverForTests();
  });

  it("stays signed in when the change fails, and the usual redirect works again", async () => {
    serve({ change: 400 });

    await expect(change()).rejects.toBeDefined();
    expect(localStorage.getItem("refresh_token")).toBe("refresh");
    expect(visited).toEqual([]);

    await api.get("/api/todos").catch(() => undefined);
    expect(visited.at(-1)).toBe("/hq/login");
  });

  it("the usual redirect works again when the page is still there a few seconds later", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      serve({ profile: 401 });
      await change();
      await vi.waitFor(() => expect(visited).toHaveLength(1));

      vi.advanceTimersByTime(5000);
      localStorage.setItem("refresh_token", "refresh");
      await api.get("/api/todos").catch(() => undefined);
      expect(visited.at(-1)).toBe("/hq/login");
    } finally {
      vi.useRealTimers();
    }
  });
});
