import { createPublicKey, X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TlsFilesError } from '../../src/remote/errors.js';
import { loadOrCreatePinnedTls, pinOf } from '../../src/remote/pinned-tls.js';

// The desktop app's remote access certificate: one kept key that devices pin, and a self-signed certificate made
// again whenever the address changes, without the pin changing.

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'otherbench-pinned-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const NOW = 1_800_000_000_000;
const make = (names: string[], now = NOW) => loadOrCreatePinnedTls({ dir, names, nodeName: 'Megabyte', now: () => now });

describe('loadOrCreatePinnedTls', () => {
  it('makes a key and a self-signed certificate for the address, and the pin is the key\'s', () => {
    const tls = make(['192.168.1.20']);
    expect(tls.createdKey).toBe(true);
    const cert = new X509Certificate(tls.certPem);
    expect(cert.subjectAltName).toBe('IP Address:192.168.1.20');
    expect(cert.verify(cert.publicKey)).toBe(true);
    expect(cert.ca).toBe(false);
    expect(tls.pin).toBe(pinOf(cert.publicKey));
    expect(tls.pin).toBe(pinOf(createPublicKey(tls.keyPem)));
    expect(tls.pin).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('reuses both on the next start', () => {
    const first = make(['192.168.1.20']);
    const again = make(['192.168.1.20']);
    expect(again.createdKey).toBe(false);
    expect(again.certPem).toBe(first.certPem);
    expect(again.pin).toBe(first.pin);
  });

  it('keeps the key and the pin when the address changes, with a new certificate for the new address', () => {
    const first = make(['192.168.1.20']);
    const moved = make(['192.168.1.57']);
    expect(moved.createdKey).toBe(false);
    expect(moved.pin).toBe(first.pin);
    expect(moved.certPem).not.toBe(first.certPem);
    expect(new X509Certificate(moved.certPem).subjectAltName).toBe('IP Address:192.168.1.57');
  });

  it('makes the certificate again near its end, with the same pin', () => {
    const first = make(['192.168.1.20']);
    const late = make(['192.168.1.20'], first.notAfter - 86_400_000);
    expect(late.pin).toBe(first.pin);
    expect(late.certPem).not.toBe(first.certPem);
    expect(late.notAfter).toBeGreaterThan(first.notAfter);
  });

  it("makes the certificate again when it isn't this key's, and never trusts a key file it can't read as one", () => {
    const first = make(['192.168.1.20']);
    const otherDir = mkdtempSync(join(tmpdir(), 'otherbench-pinned-other-'));
    try {
      const other = loadOrCreatePinnedTls({ dir: otherDir, names: ['192.168.1.20'], nodeName: 'x', now: () => NOW });
      writeFileSync(join(dir, 'server.crt'), other.certPem);
      const fixed = make(['192.168.1.20']);
      expect(fixed.pin).toBe(first.pin);
      expect(fixed.certPem).not.toBe(other.certPem);
      expect(pinOf(new X509Certificate(fixed.certPem).publicKey)).toBe(first.pin);
    } finally {
      rmSync(otherDir, { recursive: true, force: true });
    }
    writeFileSync(join(dir, 'server.key'), 'not a key');
    expect(() => make(['192.168.1.20'])).toThrow(TlsFilesError);
    // The broken file is left as it is.
    expect(readFileSync(join(dir, 'server.key'), 'utf8')).toBe('not a key');
  });
});
