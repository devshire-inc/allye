import { AccountRepository } from "../../../../modules/account/account.repository.js";

/**
 * ALY-274 AC-14 / D-13 pin: `deleteAccount` already deletes the user's web push subscriptions inside its deletion transaction
 * (AccountRepository.deletePersonalData). This pins that line without a database: every Prisma delegate of a recording transaction
 * client answers empty, and the test reads which delete was made for `live_push_subscriptions`.
 */
const USER = "33333333-3333-4333-8333-333333333333";

function recordingTx() {
  const calls: Array<{ model: string; method: string; args: unknown }> = [];
  const delegate = (model: string) =>
    new Proxy({}, {
      get: (_t, method: string) => async (args: unknown) => {
        calls.push({ model, method, args });
        return method === "findMany" ? [] : method === "findUnique" ? null : { count: 0 };
      },
    });
  const tx = new Proxy({}, {
    get: (_t, name: string) => (name.startsWith("$") ? async () => [] : delegate(name)),
  });
  return { tx, calls };
}

describe("AccountRepository.deletePersonalData deletes the push subscriptions (ALY-274 AC-14)", () => {
  it("deletes every livePushSubscription row of the user, scoped by user_id", async () => {
    const { tx, calls } = recordingTx();
    const counts = await new AccountRepository().deletePersonalData(tx as never, USER, "someone@example.test");
    const pushDeletes = calls.filter((c) => c.model === "livePushSubscription");
    expect(pushDeletes).toEqual([{ model: "livePushSubscription", method: "deleteMany", args: { where: { user_id: USER } } }]);
    expect(counts).toHaveProperty("livePushSubscriptions", 0);
  });
});

describe("AccountRepository.deletePersonalData deletes the passkeys (ALY-404 BR-14)", () => {
  it("deletes those of every host: the row of the person stays, so no cascade runs", async () => {
    const { tx, calls } = recordingTx();
    const counts = await new AccountRepository().deletePersonalData(tx as never, USER, "someone@example.test");
    expect(calls.filter((c) => c.model === "passkey")).toEqual([{ model: "passkey", method: "deleteMany", args: { where: { user_id: USER } } }]);
    expect(counts).toHaveProperty("passkeys", 0);
  });
});

describe("AccountRepository.anonymizeIdentity ends the session records", () => {
  it("deletes the signed-out sign-ins and nulls sessions_valid_from as the account becomes deleted", async () => {
    const { tx, calls } = recordingTx();

    await new AccountRepository().anonymizeIdentity(tx as never, USER, []);

    expect(calls).toContainEqual({ model: "endedSession", method: "deleteMany", args: { where: { user_id: USER } } });
    const account = calls.find((c) => c.model === "user" && c.method === "update");
    expect(account?.args).toMatchObject({ data: { status: "deleted", sessions_valid_from: null } });
  });
});
