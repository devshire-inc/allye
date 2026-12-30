/**
 * Repository URL normalization (ALY-15 D-01, D-21, D-26): the single implementation shared by app
 * create/update, `POST /project-apps/resolve` and scripts/backfill-app-repo-normalized.ts.
 * No relative imports: the backfill script loads this file through ts-node.
 */

/** Max length of `project_apps.repository_url_normalized` (VARCHAR(500)). */
const REPOSITORY_URL_NORMALIZED_MAX_LENGTH = 500;

const ACCEPTED_PROTOCOLS: ReadonlySet<string> = new Set(["https:", "http:", "ssh:", "git:", "git+ssh:"]);

// eslint-disable-next-line no-control-regex
const WHITESPACE_OR_CONTROL = /[\s\u0000-\u001f\u007f-\u009f]/;
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const EMPTY_AUTHORITY = /^[a-z][a-z0-9+.-]*:\/\/\//i;
/** scp form `[user@]host:path`: no `/` before the `:`. */
const SCP_FORM = /^(?:([^@/:]+)@)?([^@/:]+):(.+)$/;

/** D-01 steps 1–4: trim and reject, rewrite the scp and scheme-less forms, parse, accept git transports. */
function parseRepositoryUrl(input: string | null | undefined): URL | null {
  if (typeof input !== "string") return null;
  // 1. trim; reject whitespace or control characters.
  let value = input.trim();
  if (value === "" || WHITESPACE_OR_CONTROL.test(value)) return null;
  // ';' (path parameters such as ;token=) and '\\' (read as '/' by URL) can smuggle credentials.
  if (value.includes(";") || value.includes("\\")) return null;

  if (!HAS_SCHEME.test(value)) {
    const scp = SCP_FORM.exec(value);
    if (scp && (scp[1] !== undefined || scp[2].includes("."))) {
      // 2. scp form → ssh://[user@]host/path. The host must carry a user or a dot, so that
      //    `mailto:x` / `javascript:x` are not mistaken for a host.
      const [, user, host, path] = scp;
      value = `ssh://${user !== undefined ? `${user}@` : ""}${host}/${path.replace(/^\/+/, "")}`;
    } else if (value.split("/", 1)[0].includes(".")) {
      // 3. scheme-less host/path (first segment contains a dot) → https (D-26).
      value = `https://${value}`;
    }
  }
  if (EMPTY_AUTHORITY.test(value)) return null;

  // 4. parse; accept only git transports with a host.
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (!ACCEPTED_PROTOCOLS.has(url.protocol) || url.hostname === "") return null;
  // An '@' left in the path means userinfo the parser did not treat as such.
  if (url.pathname.includes("@")) return null;
  return url;
}

/**
 * Returns `host/path` (lowercase, no userinfo, port, query, fragment, trailing `/` or `.git`),
 * or null when the input is absent or cannot be normalized. Steps follow D-01 in order.
 */
export function normalizeRepositoryUrl(input: string | null | undefined): string | null {
  const url = parseRepositoryUrl(input);
  if (url === null) return null;

  // 5. only host and path are kept (userinfo, port, query and fragment dropped). 6. lowercase.
  const host = url.hostname.toLowerCase();
  let path = url.pathname.toLowerCase();

  // 7. strip trailing '/', then a trailing '.git', then a trailing '/'.
  path = path.replace(/\/+$/, "");
  if (path.endsWith(".git")) path = path.slice(0, -".git".length);
  path = path.replace(/\/+$/, "");
  if (path === "") return null;

  // 8. host/path with every segment (GitLab subgroups).
  const normalized = `${host}${path.startsWith("/") ? "" : "/"}${path}`;
  return normalized.length > REPOSITORY_URL_NORMALIZED_MAX_LENGTH ? null : normalized;
}

/**
 * ALY-15 a stored app URL safe to return — parsed like the normalizer (steps 1–4), with
 * userinfo, query and fragment removed (scheme, host, port and path kept). Null when it cannot be parsed,
 * never the raw value.
 */
export function stripRepositoryUrlSecrets(input: string | null | undefined): string | null {
  const url = parseRepositoryUrl(input);
  if (url === null) return null;
  url.username = "";
  url.password = "";
  url.search = "";
  url.hash = "";
  return url.href;
}

/** A login name of a git host (`git`, `org-123`): short and plain, so an encoded or long value is not one. */
const SSH_LOGIN = /^[a-z0-9_][a-z0-9_.-]{0,31}$/i;
/** Beginnings of access tokens of git hosts (GitHub, GitLab, Bitbucket, Hugging Face, npm). */
const TOKEN_START = /^(?:gh[a-z]_|github_pat_|gl[a-z]{2,}-|atbb|atctt|atatt|hf_|npm_)/i;

function isSshLogin(user: string): boolean {
  return SSH_LOGIN.test(user) && !TOKEN_START.test(user);
}

/**
 * The address without its password, query and fragment, which can all carry a credential, and without its user: over
 * https the user can be a token. Only the login of an SSH address without a password stays, because the address does
 * not work without it (`org-1@host:path`, `ssh://org-1@host/path`). An address that has none of these is returned as
 * it is. Null when it has one and cannot be parsed.
 */
export function withoutUrlCredentials(input: string | null | undefined): string | null {
  if (!input) return null;
  if (!/[@?#;\\]/.test(input)) return input;
  if (/^mailto:[^?#]+$/i.test(input)) return input;
  // `user@host:path` or `ssh://user@host/path` and nothing else that could hide a credential: returned as it is.
  const ssh = /^(?:(?:git\+)?ssh:\/\/([^@:/?#;\\\s]+)@|([^@:/?#;\\\s]+)@[^@:/?#;\\\s]+:)[^@?#;\\\s]+$/i.exec(input);
  if (ssh && isSshLogin(ssh[1] ?? ssh[2]) && parseRepositoryUrl(input) !== null) return input;

  const url = parseRepositoryUrl(input);
  const login = url !== null && /^(?:git\+)?ssh:$/.test(url.protocol) && url.password === "" ? url.username : "";
  const stripped = stripRepositoryUrlSecrets(input);
  if (stripped === null || !isSshLogin(login)) return stripped;
  return stripped.replace("://", `://${login}@`);
}
