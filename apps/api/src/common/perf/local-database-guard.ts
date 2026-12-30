/**
 * Measurement and seed tooling (ALY-180 BR-09) runs only against a disposable local or CI database.
 * Anything else, a production or staging URL included, is refused; staging needs the owner's explicit go
 * and a deliberate change here, never a flag. Errors never contain the URL, its credentials or its host.
 */
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "postgres", "host.docker.internal"]);

export function assertLocalDatabaseUrl(value: string | undefined, env: NodeJS.ProcessEnv = process.env): void {
  if (!value) throw new Error("DATABASE_URL is required");
  if (env.NODE_ENV === "production") throw new Error("refusing to run with NODE_ENV=production");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("DATABASE_URL is not a valid URL");
  }
  if (!/^postgres(ql)?:$/.test(url.protocol)) throw new Error("DATABASE_URL is not a PostgreSQL URL");
  if (!LOCAL_HOSTS.has(url.hostname.toLowerCase())) {
    throw new Error("refusing to run: DATABASE_URL does not point at a local or CI database");
  }
}
