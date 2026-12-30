/**
 * ALY-274.4 (D-02): the push reachability window and the retention age, in ONE place.
 *
 * A subscription whose `last_ok_at` (a successful send or a client heartbeat, database clock) is inside the window is reachable: it
 * is audience for `answerable` and `no_audience`, and the push is sent to it. A row outside it is neither sent to nor counted.
 * The 60 s rule for a live owner client is a different rule and stays in requests.service.ts (LIVE_PRESENCE_WINDOW_MS).
 */
export const LIVE_PUSH_WINDOW_SECONDS = 30 * 24 * 60 * 60;

/** AC-15: the module's retention sweep deletes a row whose `last_ok_at` is older than this, or null this long after `created_at`. */
export const LIVE_PUSH_RETENTION_SECONDS = 60 * 24 * 60 * 60;

/** Structured log metrics (AC-09): one line each, never a user id, tenant, request id, endpoint or key. */
export const LIVE_PUSH_CIRCUIT_TRIP_METRIC = "live_push_circuit_trip";
export const LIVE_UNSEEN_EXPIRY_METRIC = "live_request_unseen_expiry";
