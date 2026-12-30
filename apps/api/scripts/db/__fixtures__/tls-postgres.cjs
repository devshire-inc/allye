'use strict';

// Test help for the certificate check (ALY-339): certificates made at run time in a temp folder (never
// committed; needs the openssl command) and a TLS server that speaks just enough of the PostgreSQL protocol to
// tell a refused handshake from an accepted one. 127.0.0.2 stands for a remote host: it is not in the list of
// local hosts of the code, and Linux answers on it without any setup.

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');

const REMOTE_HOST = '127.0.0.2';
const SSL_REQUEST_CODE = 80877103;
/** Sent after the handshake, as a real server would refuse a login. */
const PAST_HANDSHAKE = 'test server reached';

const OPENSSL_CONFIG = `
[req]
distinguished_name = dn
prompt = no
[dn]
CN = allye test
[authority]
basicConstraints = critical,CA:TRUE
keyUsage = critical,keyCertSign,cRLSign
subjectKeyIdentifier = hash
`;

function openssl(dir, args) {
  execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' });
}

function createCertificates() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'allye-tls-'));
  const file = name => path.join(dir, name);
  fs.writeFileSync(file('openssl.cnf'), OPENSSL_CONFIG);

  const key = name => openssl(dir, ['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', `${name}.key`]);

  /** Returns the path of a new authority's certificate. */
  function authority(name) {
    key(name);
    openssl(dir, ['req', '-x509', '-new', '-key', `${name}.key`, '-out', `${name}.cer`, '-days', '2',
      '-subj', `/CN=${name}`, '-config', 'openssl.cnf', '-extensions', 'authority']);
    return file(`${name}.cer`);
  }

  /** Returns { key, cert } of a server certificate, for example altName 'IP:127.0.0.2' or 'DNS:db.test'. */
  function server(name, authorityName, altName) {
    key(name);
    fs.writeFileSync(file(`${name}.ext`), `subjectAltName = ${altName}\nextendedKeyUsage = serverAuth\n`);
    openssl(dir, ['req', '-new', '-key', `${name}.key`, '-out', `${name}.csr`, '-subj', `/CN=${name}`, '-config', 'openssl.cnf']);
    openssl(dir, ['x509', '-req', '-in', `${name}.csr`, '-CA', `${authorityName}.cer`, '-CAkey', `${authorityName}.key`,
      '-CAcreateserial', '-out', `${name}.crt`, '-days', '2', '-extfile', `${name}.ext`]);
    return { key: fs.readFileSync(file(`${name}.key`)), cert: fs.readFileSync(file(`${name}.crt`)) };
  }

  return { dir, authority, server, remove: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function errorResponse(message) {
  const fields = Buffer.from(`SFATAL\0VFATAL\0C28P01\0M${message}\0\0`);
  const head = Buffer.alloc(5);
  head.write('E', 0);
  head.writeInt32BE(fields.length + 4, 1);
  return Buffer.concat([head, fields]);
}

/**
 * Starts the server. `logins()` counts the clients that sent their login data after an accepted handshake, `plain()`
 * those that sent it without encryption.
 */
async function startTlsPostgres(credentials, host = REMOTE_HOST) {
  let logins = 0;
  let plain = 0;
  const sockets = new Set();
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    socket.once('data', request => {
      if (request.length !== 8 || request.readInt32BE(4) !== SSL_REQUEST_CODE) {
        plain++;
        socket.end(errorResponse(PAST_HANDSHAKE));
        return;
      }
      const secure = new tls.TLSSocket(socket, { isServer: true, ...credentials });
      secure.on('error', () => socket.destroy());
      secure.once('data', () => {
        logins++;
        secure.end(errorResponse(PAST_HANDSHAKE));
      });
      socket.write('S');
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, resolve);
  });
  const { port } = server.address();
  return {
    port,
    url: (query = '', name = host) => `postgresql://reader:pw-canary@${name}:${port}/app${query}`,
    logins: () => logins,
    plain: () => plain,
    close: () => new Promise(resolve => {
      sockets.forEach(socket => socket.destroy());
      server.close(() => resolve());
    }),
  };
}

module.exports = { PAST_HANDSHAKE, REMOTE_HOST, createCertificates, startTlsPostgres };
