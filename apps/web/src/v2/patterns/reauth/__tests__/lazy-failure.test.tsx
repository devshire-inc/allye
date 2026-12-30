import { render, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { LazyReauthPrompt } from "../index";

vi.mock("../ReauthPrompt", () => {
  throw new Error("chunk failed");
});

describe("LazyReauthPrompt failed load", () => {
  it("closes the prompt with false when the chunk cannot load", async () => {
    const onClose = vi.fn();
    render(
      <LazyReauthPrompt
        open
        step="loading"
        providers={[]}
        offerProviderRedirect={false}
        busy={false}
        submitPassword={vi.fn()}
        submitCode={vi.fn()}
        signInWithProvider={vi.fn()}
        onClose={onClose}
      />,
    );
    await waitFor(() => expect(onClose).toHaveBeenCalledWith(false));
  });
});
