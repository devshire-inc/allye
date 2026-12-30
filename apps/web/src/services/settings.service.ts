import api from "./api";

/** GET/PATCH /api/user-settings (ALY-257 D-04): per user, no team. Both keys are optional. */
export interface UserSettings {
  theme?: string;
  /** "Detailed Live": absent means the server did not say (the app defaults to true). */
  detailedLive?: boolean;
}

/** Keeps only well-typed known keys of the `{data}` envelope or a bare body; anything else is dropped. */
function toUserSettings(body: unknown): UserSettings {
  const record = body && typeof body === "object" ? (body as Record<string, unknown>) : null;
  const inner = record?.data && typeof record.data === "object" ? (record.data as Record<string, unknown>) : record;
  const settings: UserSettings = {};
  if (typeof inner?.theme === "string") settings.theme = inner.theme;
  if (typeof inner?.detailedLive === "boolean") settings.detailedLive = inner.detailedLive;
  return settings;
}

export const settingsService = {
  async get(): Promise<UserSettings> {
    const response = await api.get("/api/user-settings");
    return toUserSettings(response.data);
  },

  /** Sends exactly the given keys (PATCH accepts either): a theme save never carries detailedLive, and vice versa. */
  async update(data: { theme?: string; detailedLive?: boolean }): Promise<UserSettings> {
    const response = await api.patch("/api/user-settings", data);
    return toUserSettings(response.data);
  },
};
