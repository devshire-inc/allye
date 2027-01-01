// Starts the image of the API on the network of this computer and reads its health. For check.yml and for a try at home.
//   node scripts/start-image.mjs <image> <database address>
// Every key is made for this one start. No outside service is called: the address of Supabase is a closed local port.
import { execFileSync, spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const PORT = '3999';

/** The settings that the API needs to start. */
export function settings(database, port = PORT) {
  const origin = `http://127.0.0.1:${port}`;
  const hex = () => randomBytes(32).toString('hex');
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  return {
    NODE_ENV: 'test',
    PORT: port,
    HOST: '127.0.0.1',
    APP_RELEASE_SHA: 'image-check',
    DATABASE_URL: database,
    OAUTH_DATABASE_URL: database,
    SUPABASE_URL: 'http://127.0.0.1:1',
    SUPABASE_ANON_KEY: 'test-word',
    SUPABASE_SERVICE_ROLE_KEY: 'test-word',
    ENCRYPTION_KEY: hex(),
    API_JWT_PRIVATE_KEY: generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    API_JWT_KID: 'image-check',
    SKILL_DISTRIBUTION_EXECUTION_ISSUER: 'image-check',
    SKILL_DISTRIBUTION_EXECUTION_KID: 'image-check',
    SKILL_DISTRIBUTION_EXECUTION_PRIVATE_KEY: rsa.export({ type: 'pkcs8', format: 'pem' }).toString(),
    OAUTH_ISSUER_URL: `${origin}/oauth/v2`,
    OAUTH_MCP_RESOURCES: JSON.stringify(['http://127.0.0.1:35891/mcp']),
    OAUTH_INTERNAL_RESOURCE: `${origin}/internal/mcp`,
    OAUTH_MCP_CLIENT_ID: 'allye-mcp-internal',
    OAUTH_MCP_CLIENT_SECRET: hex(),
    OAUTH_JWKS: JSON.stringify({ keys: [{ ...rsa.export({ format: 'jwk' }), kid: 'image-check', use: 'sig', alg: 'RS256' }] }),
    OAUTH_COOKIE_KEYS: JSON.stringify([hex()]),
    FRONTEND_URL: 'http://127.0.0.1:3000',
  };
}

/** The health answer, or an error after 60 seconds or as soon as the program ended. */
export async function health(ended, port = PORT) {
  for (let second = 0; second < 60; second += 1) {
    if (ended()) throw new Error('the API ended before it answered');
    const response = await fetch(`http://127.0.0.1:${port}/health`).catch(() => null);
    if (response?.ok) return response.json();
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new Error('the API did not answer /health within 60 seconds');
}

async function main([image, database]) {
  if (!image || !database) throw new Error('usage: node scripts/start-image.mjs <image> <database address>');
  const env = settings(database);
  // Only the names are arguments of the command: docker takes the values from its own environment.
  const names = Object.keys(env).flatMap(name => ['--env', name]);
  const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', env: { ...process.env, ...env } }).trim();
  const container = docker('run', '--detach', '--network', 'host', ...names, image);
  try {
    const answer = await health(() => docker('inspect', '--format', '{{.State.Running}}', container) !== 'true');
    const major = fs.readFileSync(path.resolve(import.meta.dirname, '../.node-version'), 'utf8').split('.')[0];
    // The answer of the API may be in an envelope.
    const { status, node } = answer.data ?? answer;
    if (status !== 'ok' || node !== major) throw new Error(`/health answered status ${status} and node ${node}, not ok and ${major}`);
    // Docker needs the PID column to tell which processes belong to the container.
    const users = docker('top', container, '-eo', 'pid,uid,comm').split('\n').slice(1).map(line => line.trim().split(/\s+/)[1]);
    if (users.length === 0 || users.includes('0')) throw new Error('a process of the image runs as root');
    console.log(`The image starts, answers /health with Node ${node}, and no process runs as root.`);
  } catch (error) {
    const logs = spawnSync('docker', ['logs', '--tail', '50', container], { encoding: 'utf8' });
    console.error(logs.stdout + logs.stderr);
    throw error;
  } finally {
    docker('rm', '--force', container);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
