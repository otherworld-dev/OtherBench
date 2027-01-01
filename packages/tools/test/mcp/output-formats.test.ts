import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv-provider.js';
import type { JsonSchemaType } from '@modelcontextprotocol/sdk/validation/types.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { McpClient } from '../../src/mcp/client.js';
import { OutputFormats } from '../../src/mcp/output-formats.js';

const LIVE_FIXTURE = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'live-server.js');
const format = (field: string): JsonSchemaType => ({ type: 'object', properties: { [field]: { type: 'string' } }, required: [field] });

afterEach(() => vi.restoreAllMocks());

describe('OutputFormats', () => {
  it('compiles the same format once, though each listing brings a new object', () => {
    const compile = vi.spyOn(AjvJsonSchemaValidator.prototype, 'getValidator');
    const formats = new OutputFormats();
    const first = formats.getValidator(format('a'));
    for (let i = 0; i < 20; i++) expect(formats.getValidator(format('a'))).toBe(first);
    expect(compile).toHaveBeenCalledTimes(1);
  });

  it('tells formats apart and still checks against them', () => {
    const formats = new OutputFormats();
    const a = formats.getValidator(format('a'));
    const b = formats.getValidator(format('b'));
    expect(a({ a: 'x' }).valid).toBe(true);
    expect(a({ b: 'x' }).valid).toBe(false);
    expect(b({ b: 'x' }).valid).toBe(true);
  });

  it('starts afresh at its limit, and checkers handed out before still work', () => {
    const compile = vi.spyOn(AjvJsonSchemaValidator.prototype, 'getValidator');
    const formats = new OutputFormats(2);
    const a = formats.getValidator(format('a'));
    formats.getValidator(format('b'));
    formats.getValidator(format('c'));
    formats.getValidator(format('c'));
    expect(compile).toHaveBeenCalledTimes(3);
    // Let go of with the old compiler, so it is compiled again.
    formats.getValidator(format('a'));
    expect(compile).toHaveBeenCalledTimes(4);
    expect(a({ a: 'x' }).valid).toBe(true);
    expect(a({}).valid).toBe(false);
  });
});

describe('McpClient health checks', () => {
  it("don't compile the tools' output formats again", async () => {
    const compile = vi.spyOn(AjvJsonSchemaValidator.prototype, 'getValidator');
    const asked = vi.spyOn(OutputFormats.prototype, 'getValidator');
    const client = new McpClient('live', { transport: 'stdio', command: process.execPath, args: [LIVE_FIXTURE], env: {} }, { healthCheckIntervalMs: 5 });
    try {
      await client.connect();
      expect(client.status).toBe('ok');
      const formats = asked.mock.calls.length;
      expect(formats).toBeGreaterThan(0);
      const compiled = compile.mock.calls.length;
      await vi.waitFor(() => expect(asked.mock.calls.length).toBeGreaterThanOrEqual(formats * 5), { timeout: 10_000 });
      expect(compile.mock.calls.length).toBe(compiled);
    } finally {
      await client.disconnect();
    }
  });
});
