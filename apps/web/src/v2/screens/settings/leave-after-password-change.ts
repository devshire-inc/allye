import { loadPageAgain, maySend } from "@/lib/session-takeover";
import api from "@/services/api";

/**
 * Signs this device out after a password change and tells the sign-in page why (ALY-311). Unsaved drafts stay, as
 * in a forced sign-out: it is the same person signing in again, and they could not be saved with the ended session.
 */
export async function leaveAfterPasswordChange(): Promise<void> {
  // An API from before ALY-311 keeps sessions open, so ask: only a refused token may claim the other devices are out.
  const ended = await api
    .get("/api/auth/profile", { skipAuthRecovery: true, timeout: 5000 })
    .then(() => false)
    .catch((error: { response?: { status?: number } }) => error.response?.status === 401);
  // Somebody else signed in from another tab meanwhile: their tokens stay, and this page loads again (ALY-317)
  if (!maySend(localStorage.getItem("access_token"))) return;
  localStorage.removeItem("access_token");
  localStorage.removeItem("refresh_token");
  loadPageAgain(`/login?reason=${ended ? "password_changed" : "password_updated"}`);
}
