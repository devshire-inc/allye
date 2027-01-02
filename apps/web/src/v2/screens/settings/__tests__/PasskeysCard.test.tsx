import { ConfirmProvider } from "@v2/ui";
import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AxiosError, type InternalAxiosRequestConfig } from "axios";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The real prompt, hooks, services, request client and browser package: only the server and the device are fakes.
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn(), message: vi.fn() }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("sonner", async (importOriginal) => ({ ...(await importOriginal<typeof import("sonner")>()), toast: Object.assign(vi.fn(), toasts) }));

import { forgetPasskeysEnabled } from "@/lib/api/passkeys";
import { storeReauthReturn } from "@/lib/reauth-return";
import { resetSessionTakeoverForTests } from "@/lib/session-takeover";
import api from "@/services/api";
import { createMockAccessToken } from "@/test/mocks/factories";
import { alreadyThere, cancelled, CREDENTIAL_ID, installPasskeyDevice, REGISTRATION_OPTIONS, SIGN_IN_OPTIONS, type FakePasskeyDevice } from "@/test/passkey-device";
import { createTestQueryClient } from "@/test/query-client";

import { PasskeysCard } from "../PasskeysCard";
import { makeAuth } from "./harness";

type Answer = { status: number; data?: unknown; code?: string };
type Entry = { id: string; name: string; createdAt: string; lastUsedAt: string | null; synced: boolean };
const ROUTE = "/api/auth/passkeys";
const ORIGINAL_ADAPTER = api.defaults.adapter;
const FRESH = createMockAccessToken("u1", "new");
const PHONE: Entry = { id: "p1", name: "Phone", createdAt: "2027-01-02T10:00:00.000Z", lastUsedAt: null, synced: true };
const LAPTOP: Entry = { id: "p2", name: "Laptop", createdAt: "2027-01-01T10:00:00.000Z", lastUsedAt: "2027-01-03T10:00:00.000Z", synced: false };

let device: FakePasskeyDevice;
let stored: Entry[];
let sent: { call: string; body: Record<string, unknown> }[];
let answers: Record<string, (body: Record<string, unknown>) => Answer>;
const onChanged = vi.fn();

const calls = (call: string) => sent.filter((request) => request.call === call);
const confirmed = () => localStorage.getItem("access_token") === FRESH;
/** The rule of the API for every change: a confirmation at most 5 minutes old. */
const needsConfirmation = (answer: () => Answer) => () => (confirmed() ? answer() : { status: 403, code: "REAUTH_REQUIRED" });

function view(mobile = false) {
  const client = createTestQueryClient();
  return {
    client,
    ...render(
      <QueryClientProvider client={client}>
        <ConfirmProvider>
          <PasskeysCard mobile={mobile} onChanged={onChanged} />
        </ConfirmProvider>
      </QueryClientProvider>,
    ),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  device = installPasskeyDevice();
  forgetPasskeysEnabled();
  resetSessionTakeoverForTests();
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem("access_token", "old");
  localStorage.setItem("refresh_token", "old-r");
  auth.current = makeAuth();
  stored = [PHONE, LAPTOP];
  sent = [];
  answers = {
    [`get ${ROUTE}/availability`]: () => ({ status: 200, data: { enabled: true } }),
    [`get ${ROUTE}`]: () => ({ status: 200, data: stored }),
    "get /api/auth/mfa/status": () => ({ status: 200, data: { enrolled: false, passkeys: stored.length, passkeyOnly: false } }),
    [`post ${ROUTE}/confirm/options`]: () => ({ status: 200, data: SIGN_IN_OPTIONS }),
    [`post ${ROUTE}/confirm/verify`]: () => ({ status: 200, data: { accessToken: FRESH, refreshToken: "new-r" } }),
    [`post ${ROUTE}/registration/options`]: needsConfirmation(() => ({ status: 200, data: REGISTRATION_OPTIONS })),
    [`post ${ROUTE}/registration/verify`]: (body) =>
      needsConfirmation(() => {
        const entry = { ...PHONE, id: "p3", name: String(body.name) };
        stored = [...stored, entry];
        return { status: 201, data: entry };
      })(),
    [`patch ${ROUTE}/p1`]: (body) =>
      needsConfirmation(() => {
        stored = stored.map((entry) => (entry.id === "p1" ? { ...entry, name: String(body.name) } : entry));
        return { status: 200, data: stored[0] };
      })(),
    [`delete ${ROUTE}/p1`]: needsConfirmation(() => {
      stored = stored.filter((entry) => entry.id !== "p1");
      return { status: 204 };
    }),
  };
  api.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
    const call = `${config.method} ${config.url}`;
    const body = config.data ? (JSON.parse(config.data as string) as Record<string, unknown>) : {};
    sent.push({ call, body });
    const { status, data, code } = answers[call]?.(body) ?? { status: 404 };
    const response = { status, statusText: "", headers: {}, config, data: code ? { error: { statusCode: status, message: { code, message: "server text" } } } : { data } };
    if (status >= 400) throw new AxiosError("Request failed", "ERR_BAD_REQUEST", config, undefined, response);
    return response;
  };
});
afterEach(() => {
  api.defaults.adapter = ORIGINAL_ADAPTER;
  device.remove();
  Reflect.deleteProperty(window, "electronAPI");
});

const addButton = () => screen.findByRole("button", { name: "Add a passkey" });
const prompt = () => screen.findByRole("dialog", { name: "Confirm it is you" });
async function confirmWithPasskey(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await within(await prompt()).findByRole("button", { name: "Use your passkey" }));
}
/** Opens the dialog and goes on after its explanation. */
async function start(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await addButton());
  const dialog = await screen.findByRole("dialog", { name: "Add a passkey" });
  await user.click(within(dialog).getByRole("button", { name: "Continue" }));
}
async function nameIt(user: ReturnType<typeof userEvent.setup>, name = "Tablet") {
  await user.type(await screen.findByLabelText("Name"), name);
  await user.click(screen.getByRole("button", { name: "Create passkey" }));
}

describe("the list", () => {
  it("shows name and dates of each passkey, and that finger and face stay on the device", async () => {
    view();
    const phone = await screen.findByTestId("passkey-p1");
    expect(phone).toHaveTextContent("Phone");
    expect(phone).toHaveTextContent("Synced");
    expect(phone).toHaveTextContent(/Added Jan 2, 2027/);
    expect(phone).toHaveTextContent(/Never used/);
    expect(screen.getByTestId("passkey-p2")).toHaveTextContent(/Last used Jan 3, 2027/);
    expect(screen.getByText(/fingerprint and face data stay on your device/i)).toBeInTheDocument();
  });

  it("says so when there is none, and when it cannot be loaded, with another try", async () => {
    stored = [];
    const first = view();
    expect(await screen.findByText("No passkeys yet.")).toBeInTheDocument();
    first.unmount();
    const list = answers[`get ${ROUTE}`];
    answers[`get ${ROUTE}`] = () => ({ status: 503, code: "AUTH_UNAVAILABLE" });
    view();
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.queryByText("No passkeys yet.")).not.toBeInTheDocument();
    answers[`get ${ROUTE}`] = list;
    stored = [PHONE];
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByTestId("passkey-p1")).toBeInTheDocument();
  });

  it("does not exist where the server has no passkeys", async () => {
    answers[`get ${ROUTE}/availability`] = () => ({ status: 200, data: { enabled: false } });
    const { container } = view();
    await waitFor(() => expect(calls(`get ${ROUTE}/availability`)).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(container).toBeEmptyDOMElement();
    expect(sent).toHaveLength(1);
  });

  it("does not exist in the desktop app, and nothing is asked", async () => {
    Object.assign(window, { electronAPI: {} });
    const { container } = view();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(container).toBeEmptyDOMElement();
    expect(sent).toEqual([]);
  });

  it("in a browser without passkeys keeps the list, to rename and remove, without the button to add one", async () => {
    device.remove();
    view();
    expect(await screen.findByRole("button", { name: "Remove Phone" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add a passkey" })).not.toBeInTheDocument();
  });
});

describe("adding one", () => {
  it("explains it, asks for the confirmation, takes a name, and shows it in the list", async () => {
    const user = userEvent.setup();
    const { client } = view();
    await user.click(await addButton());
    expect(await screen.findByRole("dialog", { name: "Add a passkey" })).toHaveTextContent(/fingerprint, face or device PIN/);
    expect(calls(`post ${ROUTE}/registration/options`)).toEqual([]);
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await confirmWithPasskey(user);
    await nameIt(user, "  Tablet  ");
    expect(await screen.findByTestId("passkey-p3")).toHaveTextContent("Tablet");
    expect(calls(`post ${ROUTE}/registration/verify`).map(({ body }) => body)).toEqual([
      { requestId: "request-2", name: "Tablet", response: expect.objectContaining({ id: CREDENTIAL_ID }) },
    ]);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(toasts.success).toHaveBeenCalledWith("Passkey added");
    expect(onChanged).toHaveBeenCalledTimes(1);
    const kept = JSON.stringify([{ ...localStorage }, { ...sessionStorage }, client.getQueryCache().getAll().map((query) => query.state), client.getMutationCache().getAll().map((m) => m.state)]);
    expect(kept).not.toContain(CREDENTIAL_ID);
    expect(kept).not.toContain("request-2");
  });

  it("without a confirmation nothing goes on", async () => {
    const user = userEvent.setup();
    view();
    await start(user);
    await user.click(within(await prompt()).getByRole("button", { name: "Cancel" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Confirm that it is you to continue.");
    expect(screen.queryByLabelText("Name")).not.toBeInTheDocument();
    expect(device.create).not.toHaveBeenCalled();
  });

  it("a confirmation that became too old in between is asked for again, and the same answer of the device is sent once more", async () => {
    localStorage.setItem("access_token", FRESH);
    const user = userEvent.setup();
    view();
    await start(user);
    await screen.findByLabelText("Name");
    localStorage.setItem("access_token", "old");
    await nameIt(user);
    await confirmWithPasskey(user);
    expect(await screen.findByTestId("passkey-p3")).toBeInTheDocument();
    expect(device.create).toHaveBeenCalledTimes(1);
    const [first, second] = calls(`post ${ROUTE}/registration/verify`);
    expect(second.body).toEqual(first.body);
  });

  it.each([
    [cancelled, "No passkey was used. Try again or sign in another way."],
    [alreadyThere, "This device already has a passkey for your account."],
  ])("when the device refuses, the dialog says why and another try works", async (thrown, text) => {
    localStorage.setItem("access_token", FRESH);
    const user = userEvent.setup();
    view();
    await start(user);
    device.create.mockRejectedValueOnce(thrown());
    await nameIt(user);
    expect(await screen.findByRole("alert")).toHaveTextContent(text);
    expect(calls(`post ${ROUTE}/registration/verify`)).toEqual([]);
    expect(screen.getByLabelText("Name")).toHaveValue("Tablet");
    await user.click(screen.getByRole("button", { name: "Create passkey" }));
    expect(await screen.findByTestId("passkey-p3")).toBeInTheDocument();
    expect(calls(`post ${ROUTE}/registration/options`)).toHaveLength(1);
  });

  it("after a refused answer the next try opens a new request", async () => {
    localStorage.setItem("access_token", FRESH);
    const verify = answers[`post ${ROUTE}/registration/verify`];
    answers[`post ${ROUTE}/registration/verify`] = () => ({ status: 401, code: "PASSKEY_INVALID" });
    const user = userEvent.setup();
    view();
    await start(user);
    await nameIt(user);
    expect(await screen.findByRole("alert")).toHaveTextContent("This passkey did not work.");
    answers[`post ${ROUTE}/registration/verify`] = verify;
    await user.click(screen.getByRole("button", { name: "Create passkey" }));
    expect(await screen.findByTestId("passkey-p3")).toBeInTheDocument();
    expect(calls(`post ${ROUTE}/registration/options`)).toHaveLength(2);
    expect(localStorage.getItem("refresh_token")).toBe("old-r");
  });

  it("a request older than 4 minutes is opened again before the device is asked", async () => {
    localStorage.setItem("access_token", FRESH);
    const options = `post ${ROUTE}/registration/options`;
    answers[options] = () => ({ status: 200, data: { ...REGISTRATION_OPTIONS, requestId: `opened-${calls(options).length}` } });
    const user = userEvent.setup();
    view();
    await start(user);
    await screen.findByLabelText("Name");
    expect(calls(options)).toHaveLength(1);
    const later = Date.now() + 4 * 60_000 + 1;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => later);
    try {
      const make = device.create.getMockImplementation()!;
      let openedBefore = 0;
      device.create.mockImplementationOnce((request) => {
        openedBefore = calls(options).length;
        return make(request);
      });
      await nameIt(user);
      expect(await screen.findByTestId("passkey-p3")).toBeInTheDocument();
      expect(openedBefore).toBe(2);
      expect(calls(`post ${ROUTE}/registration/verify`).map(({ body }) => body.requestId)).toEqual(["opened-2"]);
    } finally {
      clock.mockRestore();
    }
  });

  it("an e-mail address that is not confirmed is said before the device is asked", async () => {
    answers[`post ${ROUTE}/registration/options`] = () => ({ status: 403, code: "EMAIL_NOT_CONFIRMED" });
    const user = userEvent.setup();
    view();
    await start(user);
    expect(await screen.findByRole("alert")).toHaveTextContent("server text");
    expect(device.create).not.toHaveBeenCalled();
  });

  it("needs a name of 1 to 60 characters", async () => {
    localStorage.setItem("access_token", FRESH);
    const user = userEvent.setup();
    view();
    await start(user);
    const create = () => screen.getByRole("button", { name: "Create passkey" });
    await user.type(await screen.findByLabelText("Name"), "   ");
    expect(create()).toBeDisabled();
    await user.clear(screen.getByLabelText("Name"));
    await user.click(screen.getByLabelText("Name"));
    await user.paste("x".repeat(70));
    expect(screen.getByLabelText("Name")).toHaveValue("x".repeat(60));
    expect(create()).toBeEnabled();
  });

  it("with 10 passkeys says that one has to go first", async () => {
    stored = Array.from({ length: 10 }, (_, i) => ({ ...PHONE, id: `p${i}`, name: `Key ${i}` }));
    view();
    await screen.findByTestId("passkey-p0");
    expect(await addButton()).toHaveAttribute("aria-disabled", "true");
    expect(await addButton()).toHaveAccessibleDescription("You can have up to 10 passkeys. Remove one first.");
  });

  it("goes on after a sign-in with a provider that confirmed it", async () => {
    storeReauthReturn({ tab: "security", action: "passkey-add" });
    view();
    expect(await screen.findByRole("dialog", { name: "Add a passkey" })).toBeInTheDocument();
  });
});

describe("renaming one", () => {
  it("shows the new name after the confirmation", async () => {
    const user = userEvent.setup();
    view();
    await user.click(await screen.findByRole("button", { name: "Rename Phone" }));
    const field = await screen.findByLabelText("Name");
    expect(field).toHaveValue("Phone");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    await user.clear(field);
    await user.type(field, "Old phone{Enter}");
    await confirmWithPasskey(user);
    await waitFor(() => expect(screen.getByTestId("passkey-p1")).toHaveTextContent("Old phone"));
    expect(calls(`patch ${ROUTE}/p1`).map(({ body }) => body)).toEqual([{ name: "Old phone" }, { name: "Old phone" }]);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("a failure stays in the dialog and keeps the old name", async () => {
    answers[`patch ${ROUTE}/p1`] = () => ({ status: 404, code: "PASSKEY_NOT_FOUND" });
    const user = userEvent.setup();
    view();
    await user.click(await screen.findByRole("button", { name: "Rename Phone" }));
    await user.type(await screen.findByLabelText("Name"), " 2{Enter}");
    expect(await within(screen.getByRole("dialog")).findByRole("alert")).toHaveTextContent("server text");
  });
});

describe("one that was removed elsewhere meanwhile", () => {
  const goneElsewhere = () => {
    stored = [LAPTOP];
    for (const method of ["patch", "delete"]) answers[`${method} ${ROUTE}/p1`] = () => ({ status: 404, code: "PASSKEY_NOT_FOUND" });
  };

  it.each(["Rename", "Remove"])("%s says so, and it leaves the list", async (action) => {
    const user = userEvent.setup();
    view();
    await user.click(await screen.findByRole("button", { name: `${action} Phone` }));
    goneElsewhere();
    if (action === "Rename") await user.type(await screen.findByLabelText("Name"), " 2{Enter}");
    else await user.click(await screen.findByRole("button", { name: "Remove passkey" }));
    await waitFor(() => expect(screen.queryByTestId("passkey-p1")).not.toBeInTheDocument());
    expect(screen.getByTestId("passkey-p2")).toBeInTheDocument();
    expect(await screen.findByRole("alert")).toHaveTextContent("server text");
  });
});

describe("removing one", () => {
  const ask = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(await screen.findByRole("button", { name: "Remove Phone" }));
    return screen.findByRole("alertdialog", { name: "Remove this passkey?" });
  };

  it("asks first, says that open sign-ins go on, and removes it after the confirmation", async () => {
    const user = userEvent.setup();
    view();
    const question = await ask(user);
    expect(question).toHaveTextContent(/Phone/);
    expect(question).toHaveTextContent(/stops working at once/);
    expect(question).toHaveTextContent(/stay signed in/);
    expect(question).toHaveTextContent(/Sign out everywhere/);
    expect(calls(`delete ${ROUTE}/p1`)).toEqual([]);
    await user.click(within(question).getByRole("button", { name: "Remove passkey" }));
    await confirmWithPasskey(user);
    await waitFor(() => expect(screen.queryByTestId("passkey-p1")).not.toBeInTheDocument());
    expect(screen.getByTestId("passkey-p2")).toBeInTheDocument();
    expect(calls(`delete ${ROUTE}/p1`)).toHaveLength(2);
    expect(toasts.success).toHaveBeenCalledWith("Passkey removed");
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it("does nothing when the person says no", async () => {
    const user = userEvent.setup();
    view();
    await user.click(within(await ask(user)).getByRole("button", { name: "Cancel" }));
    expect(calls(`delete ${ROUTE}/p1`)).toEqual([]);
  });

  it("the last proof in an organization that requires two steps stays, and the card says what to do", async () => {
    answers[`delete ${ROUTE}/p1`] = () => ({ status: 409, code: "PASSKEY_LAST_FACTOR" });
    const user = userEvent.setup();
    view();
    await user.click(within(await ask(user)).getByRole("button", { name: "Remove passkey" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Your organization requires two-step verification. Add another passkey or an authenticator app first.",
    );
    expect(screen.getByTestId("passkey-p1")).toBeInTheDocument();
    expect(onChanged).not.toHaveBeenCalled();
  });
});
