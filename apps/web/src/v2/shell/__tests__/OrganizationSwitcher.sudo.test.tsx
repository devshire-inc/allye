import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import axios, { AxiosError, type InternalAxiosRequestConfig } from "axios";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { AuthProvider } from "@/contexts/auth.context";
import { SudoProvider } from "@/contexts/sudo.context";
import { loadPageAgain, resetSessionTakeoverForTests } from "@/lib/session-takeover";
import { api, setOnSudoRequiredCallback } from "@/services/api";
import { createMockAccessToken, createMockTeamMembership, createMockTenant, createMockUser } from "@/test/mocks/factories";
import { OrganizationSwitcher } from "../OrganizationSwitcher";

// ALY-331 AC-12: the real session, request client and code dialog; only the network and the page load are replaced.
// After an idle time the switch first renews the expired token, and only its repetition is asked for a code.

vi.mock("@/lib/session-takeover", async (original) => ({ ...(await original<object>()), loadPageAgain: vi.fn() }));
vi.mock("@/lib/sse-service", async (original) => ({
  ...(await original<object>()),
  sseService: { connect: vi.fn(), disconnect: vi.fn(), isConnected: vi.fn(() => false), on: vi.fn(), off: vi.fn() },
}));

document.elementFromPoint = document.elementFromPoint ?? (() => null); // the code field asks for it; jsdom has none

const token = (name: string, organization = "org-a") => createMockAccessToken("u1", name, organization);
const adapter = api.defaults.adapter;
/** The names of the tokens the switch was sent with. */
let switches: string[];

function network(config: InternalAxiosRequestConfig) {
  const url = config.url ?? "";
  const sender = String(config.headers.Authorization).replace("Bearer ", "").split(".")[0];
  const reply = (data: unknown) => Promise.resolve({ data: { data }, status: 200, statusText: "", headers: {}, config });
  const refuse = (status: number, code?: string) =>
    Promise.reject(new AxiosError("refused", "ERR_BAD_REQUEST", config, undefined, {
      status, statusText: "", headers: {}, config, data: { error: { message: code ? { code, message: "Refused" } : "Unauthorized" } },
    }));
  if (url.endsWith("/auth/switch-organization")) {
    switches.push(sender);
    if (sender === "expired") return refuse(401);
    if (sender === "renewed") return refuse(403, "SUDO_REQUIRED");
    return reply({ accessToken: token("switched", "org-b"), refreshToken: "switched-r" });
  }
  if (url.endsWith("/mfa/sudo-start")) return reply({ mfaTicket: "ticket" });
  if (url.endsWith("/mfa/sudo-verify")) return reply({ accessToken: token("confirmed"), refreshToken: "confirmed-r" });
  if (url.endsWith("/auth/profile")) {
    const team = { id: "team-1", name: "Team" };
    return reply({
      user: createMockUser({ id: "u1" }), tenant: createMockTenant({ id: "org-a" }), teams: [createMockTeamMembership(team)], team, permissions: [],
      organizations: [{ id: "org-a", name: "Acme" }, { id: "org-b", name: "Bravo" }],
    });
  }
  return reply({});
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  resetSessionTakeoverForTests();
  switches = [];
  localStorage.setItem("access_token", token("expired"));
  localStorage.setItem("refresh_token", "open-r");
  api.defaults.adapter = network as never;
  vi.spyOn(axios, "post").mockResolvedValue({ data: { data: { accessToken: token("renewed"), refreshToken: "renewed-r" } } });
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}")));
});
afterEach(() => {
  api.defaults.adapter = adapter;
  setOnSudoRequiredCallback(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

async function pickBravo() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <AuthProvider><SudoProvider><MemoryRouter><OrganizationSwitcher surface="screen" /></MemoryRouter></SudoProvider></AuthProvider>
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Bravo" }));
  return user;
}

it("asks for the code after the token was renewed, then switches", async () => {
  const user = await pickBravo();
  expect(await screen.findByText("Confirm your identity")).toBeInTheDocument();
  await waitFor(() => expect(screen.getByRole("textbox")).toBeInTheDocument());
  await user.type(screen.getByRole("textbox"), "123456");
  await waitFor(() => expect(loadPageAgain).toHaveBeenCalledWith("/"), { timeout: 4000 });
  expect(switches).toEqual(["expired", "renewed", "confirmed"]);
  expect(localStorage.getItem("access_token")).toBe(token("switched", "org-b"));
});

it("asks only once when the person closes that dialog", async () => {
  const user = await pickBravo();
  await user.click(await screen.findByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Bravo" })).not.toHaveAttribute("aria-disabled"));
  expect(screen.queryByText("Confirm your identity")).toBeNull();
  expect(switches).toEqual(["expired", "renewed"]);
  expect(localStorage.getItem("access_token")).toBe(token("renewed"));
});
