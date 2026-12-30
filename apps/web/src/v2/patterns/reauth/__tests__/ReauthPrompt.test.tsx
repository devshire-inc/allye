import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { ReauthPrompt } from "../ReauthPrompt";
import { LazyReauthPrompt } from "../index";
import type { ReauthPromptProps } from "../types";

const FAKE_PASSWORD = "fake-password-for-tests";
const GUIDANCE =
  "Signed up with Google or GitHub and have no password? Sign in again with your provider, then retry within 5 minutes.";

function props(over: Partial<ReauthPromptProps> = {}): ReauthPromptProps {
  return {
    open: true,
    step: "password",
    providers: ["google", "github"],
    offerProviderRedirect: false,
    busy: false,
    submitPassword: vi.fn(),
    submitCode: vi.fn(),
    signInWithProvider: vi.fn(),
    onClose: vi.fn(),
    ...over,
  };
}

describe("ReauthPrompt password step", () => {
  it("sends the typed password as the argument of one submit intent and clears the field", async () => {
    const p = props();
    const user = userEvent.setup();
    render(<ReauthPrompt {...p} />);
    const field = screen.getByLabelText("Password");
    expect(screen.getByText(/Confirm your password/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Confirm" })).toBeDisabled();
    await user.type(field, FAKE_PASSWORD);
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    expect(p.submitPassword).toHaveBeenCalledTimes(1);
    expect(p.submitPassword).toHaveBeenCalledWith(FAKE_PASSWORD);
    expect(field).toHaveValue("");
  });

  it("always shows the provider guidance under the password", () => {
    render(<ReauthPrompt {...props()} />);
    expect(screen.getByText(GUIDANCE)).toBeInTheDocument();
  });

  it("maps a raw error to the field alert", () => {
    render(<ReauthPrompt {...props({ error: new Error("Invalid credentials") })} />);
    expect(screen.getByRole("alert")).toBeInTheDocument();
  });

  it("Cancel and Escape send onClose(false)", async () => {
    const p = props();
    const user = userEvent.setup();
    render(<ReauthPrompt {...p} />);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(p.onClose).toHaveBeenCalledWith(false);
    await user.keyboard("{Escape}");
    expect(p.onClose).toHaveBeenCalledTimes(2);
  });

  it("renders nothing while closed", () => {
    render(<ReauthPrompt {...props({ open: false })} />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});

describe("ReauthPrompt code step", () => {
  it("keeps six digits, enables Confirm at six and sends the code", async () => {
    const p = props({ step: "code" });
    const user = userEvent.setup();
    render(<ReauthPrompt {...p} />);
    const code = screen.getByLabelText("Authentication code");
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Confirm" })).toBeDisabled();
    await user.type(code, "12a34b56");
    expect(code).toHaveValue("123456");
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    expect(p.submitCode).toHaveBeenCalledWith("123456");
    expect(code).toHaveValue("");
  });

  it("shows the error as an alert", () => {
    render(<ReauthPrompt {...props({ step: "code", error: new Error("Invalid code") })} />);
    expect(screen.getByRole("alert")).toBeInTheDocument();
  });
});

describe("ReauthPrompt provider step", () => {
  it("offers a button per provider with the redirect and no password field", async () => {
    const p = props({ step: "provider", offerProviderRedirect: true, providers: ["github"] });
    const user = userEvent.setup();
    render(<ReauthPrompt {...p} />);
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Continue with Google/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Continue with GitHub/ }));
    expect(p.signInWithProvider).toHaveBeenCalledWith("github");
    expect(screen.queryByRole("button", { name: "Confirm" })).not.toBeInTheDocument();
  });

  it("shows an alert for a failed start", () => {
    render(<ReauthPrompt {...props({ step: "provider", offerProviderRedirect: true, error: new Error("x") })} />);
    expect(screen.getByRole("alert")).toBeInTheDocument();
  });

  it("without the redirect shows the guidance and Cancel only", () => {
    render(<ReauthPrompt {...props({ step: "provider", offerProviderRedirect: false })} />);
    expect(screen.getByText(GUIDANCE)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Continue with/ })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual(expect.arrayContaining(["Cancel"]));
    expect(screen.queryByRole("button", { name: "Confirm" })).not.toBeInTheDocument();
  });
});

describe("LazyReauthPrompt", () => {
  it("renders nothing until it opens, then loads the prompt", async () => {
    const closed = props({ open: false });
    const { rerender } = render(<LazyReauthPrompt {...closed} />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    rerender(<LazyReauthPrompt {...props()} />);
    await waitFor(() => expect(screen.getByLabelText("Password")).toBeInTheDocument());
  });
});
