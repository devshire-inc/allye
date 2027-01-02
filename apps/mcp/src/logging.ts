export const LEVELS = ['CRITICAL', 'ERROR', 'WARNING', 'INFO', 'DEBUG'] as const;
export type Level = (typeof LEVELS)[number];

/** Extra fields of a log line. Never an error object, a request address, an argument or text of the API. */
export type Fields = Readonly<Record<string, string | number | boolean | null | undefined>>;

export interface Logger {
  debug(message: string, fields?: Fields): void;
  info(message: string, fields?: Fields): void;
  warning(message: string, fields?: Fields): void;
  error(message: string, fields?: Fields): void;
}

/** Access tokens, hook credentials and signed tokens (JWT), whole: no part of one is ever logged. */
const TOKEN = /(?<![A-Za-z0-9])(?:fnx_|pat_|alyh_)[A-Za-z0-9._-]{8,}|eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*){1,2}/g;
const redact = (text: string): string => text.replace(TOKEN, '[redacted]');

interface Output {
  level: Level;
  /** One JSON object per line, for the log search of the host; otherwise one text line. */
  json: boolean;
  write: (line: string) => void;
}

// Standard output belongs to the protocol in the stdio mode: every line goes to standard error.
const standardError = (line: string): void => void process.stderr.write(line);
let output: Output = { level: 'WARNING', json: false, write: standardError };

export function configureLogging(options: { level: Level; json: boolean; write?: Output['write'] }): void {
  output = { write: standardError, ...options };
}

/** JSON on Railway and other hosts, text on a developer's machine. */
export const wantsJsonLog = (env: NodeJS.ProcessEnv): boolean => Boolean(env.RAILWAY_ENVIRONMENT || env.PRODUCTION);

function log(name: string, level: Level, message: string, fields: Fields = {}): void {
  if (LEVELS.indexOf(level) > LEVELS.indexOf(output.level)) return;
  const time = new Date().toISOString().slice(0, 19);
  if (!output.json) {
    output.write(`${redact(`${time.replace('T', ' ')} | ${name} | ${level} | ${message}`)}\n`);
    return;
  }
  const line = { asctime: time, levelname: level, name, message, ...fields, level: level.toLowerCase(), logger: name };
  output.write(`${JSON.stringify(line, (_key, value) => (typeof value === 'string' ? redact(value) : value))}\n`);
}

export function getLogger(name: string): Logger {
  return {
    debug: (message, fields) => log(name, 'DEBUG', message, fields),
    info: (message, fields) => log(name, 'INFO', message, fields),
    warning: (message, fields) => log(name, 'WARNING', message, fields),
    error: (message, fields) => log(name, 'ERROR', message, fields),
  };
}
