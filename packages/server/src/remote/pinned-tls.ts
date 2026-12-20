import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, X509Certificate, type KeyObject } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { basicConstraints, certificate, certificatePem, extKeyUsageServerAuth, ipBytes, keyIdOf, keyUsage, subjectAltName, subjectKeyId } from '../peer/x509.js';
import { TlsFilesError } from './errors.js';
import { AUTO_CERT_DAYS, RENEW_WITHIN_MS } from './tls.js';

const DAY_MS = 86_400_000;

/**
 * The desktop app's remote access certificate (docs/features/remote-access-desktop.md): one key that is made once
 * and kept, and a self-signed certificate for it that is made again whenever the address changes or it nears its
 * end. A device trusts the key, not the certificate: it is given the key's pin (`pin`, in the QR code Settings
 * shows) and accepts exactly that key, so a new address or a renewal never asks it to trust anything again.
 * No CA: there is nothing a device would install, and nothing that could sign for another name.
 */
export interface PinnedTls {
  keyPem: string;
  certPem: string;
  /** SHA-256 of the key's SubjectPublicKeyInfo, base64url: what a device pins. */
  pin: string;
  notAfter: number;
  names: string[];
  /** True when a new key was made this call: every device has to be set up again. */
  createdKey: boolean;
}

/** A SAN as a set member: an IP by its bytes (OpenSSL prints IPv6 expanded), a DNS name in lower case. */
const nameKey = (name: string): string => (isIP(name) ? `ip:${ipBytes(name).toString('hex')}` : `dns:${name.toLowerCase()}`);

function sanNames(cert: X509Certificate): string[] {
  return (cert.subjectAltName ?? '')
    .split(', ')
    .flatMap((entry) => (entry.startsWith('DNS:') ? [entry.slice(4)] : entry.startsWith('IP Address:') ? [entry.slice(11)] : []));
}

/** The pin of a public key: SHA-256 of its SubjectPublicKeyInfo (DER), base64url. */
export function pinOf(publicKey: KeyObject): string {
  return createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('base64url');
}

/** A file's text, or null when it isn't there. Any other error refuses: a transient read error must never remake the key. */
function readOrNull(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new TlsFilesError(`Couldn't read ${path}: ${(err as Error).message}. OtherBench's remote access key was left as it is.`);
  }
}

/**
 * `<dir>/server.key` and `<dir>/server.crt`. The key is reused whenever it is there and parses; the certificate is
 * reused when it is this key's, names every one of `names` and has more than 30 days left, and made again otherwise
 * (same key, so the same pin).
 */
export function loadOrCreatePinnedTls(opts: { dir: string; names: string[]; nodeName: string; now?: () => number }): PinnedTls {
  const now = (opts.now ?? Date.now)();
  const keyPath = join(opts.dir, 'server.key');
  const certPath = join(opts.dir, 'server.crt');

  let privateKey: KeyObject | null = null;
  let createdKey = false;
  const keyText = readOrNull(keyPath);
  if (keyText !== null) {
    try {
      privateKey = createPrivateKey(keyText);
    } catch {
      throw new TlsFilesError(`${keyPath} isn't a private key OtherBench can read. Move it away to have a new one made; every device then has to be set up again.`);
    }
  }
  if (privateKey === null) {
    privateKey = generateKeyPairSync('ec', { namedCurve: 'secp384r1' }).privateKey;
    createdKey = true;
    mkdirSync(opts.dir, { recursive: true });
    // Written whole or not at all (temp file, then rename): a half-written key would be refused on every start.
    const tmp = `${keyPath}.${process.pid}.tmp`;
    writeFileSync(tmp, privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), { mode: 0o600 });
    try {
      chmodSync(tmp, 0o600);
    } catch {
      // A no-op on Windows, as for the secrets key.
    }
    renameSync(tmp, keyPath);
  }
  const publicKey = createPublicKey(privateKey);
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const pin = pinOf(publicKey);

  const certText = createdKey ? null : readOrNull(certPath);
  if (certText !== null) {
    try {
      const cert = new X509Certificate(certText);
      const covered = new Set(sanNames(cert).map(nameKey));
      const notAfter = cert.validToDate.getTime();
      if (cert.checkPrivateKey(privateKey) && opts.names.every((n) => covered.has(nameKey(n))) && notAfter - now > RENEW_WITHIN_MS) {
        return { keyPem, certPem: certText, pin, notAfter, names: sanNames(cert), createdKey };
      }
    } catch {
      // Not a certificate: made again below.
    }
  }

  const cn = `OtherBench ${opts.nodeName}`.slice(0, 64);
  const der = certificate({
    subjectCn: cn,
    issuerCn: cn,
    publicKey,
    signingKey: privateKey,
    notBefore: new Date(now - DAY_MS),
    notAfter: new Date(now + AUTO_CERT_DAYS * DAY_MS),
    extensions: [
      basicConstraints(false),
      keyUsage('digitalSignature'),
      extKeyUsageServerAuth(),
      subjectAltName({ dns: opts.names.filter((n) => !isIP(n)), ips: opts.names.filter((n) => isIP(n)) }),
      subjectKeyId(keyIdOf(publicKey)),
    ],
  });
  const certPem = certificatePem(der);
  mkdirSync(opts.dir, { recursive: true });
  writeFileSync(certPath, certPem);
  return { keyPem, certPem, pin, notAfter: new X509Certificate(der).validToDate.getTime(), names: [...opts.names], createdKey };
}
