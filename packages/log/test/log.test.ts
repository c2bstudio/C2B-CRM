import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { acceptTraceId, createLogger, currentTrace, runWithTrace, traced } from '../src/index.js';

function capture() {
  const lines: Record<string, unknown>[] = [];
  const destination = new Writable({
    write(chunk, _enc, done) {
      for (const l of String(chunk).split('\n').filter(Boolean)) lines.push(JSON.parse(l));
      done();
    },
  });
  return { lines, log: createLogger({ service: 'api', destination }) };
}

describe('logger', () => {
  it('writes JSON with service, level and time', () => {
    const { lines, log } = capture();
    log.info({ status: 200 }, 'done');
    expect(lines[0]).toMatchObject({ service: 'api', level: 'info', status: 200, msg: 'done' });
    expect(typeof lines[0]?.time).toBe('string');
  });

  it('redacts secrets and emails, also one level down', () => {
    const { lines, log } = capture();
    log.info({ password: 'p', token: 't', email: 'a@b.c', body: { password: 'p', email: 'a@b.c' }, headers: { authorization: 'Bearer x', cookie: 'c' } });
    const text = JSON.stringify(lines[0]);
    for (const secret of ['"p"', '"t"', 'a@b.c', 'Bearer x', '"c"']) expect(text).not.toContain(secret);
    expect(lines[0]?.password).toBe('[redacted]');
  });

  it('adds the trace to every line, across awaits', async () => {
    const { lines, log } = capture();
    await runWithTrace({ requestId: 'req-12345678' }, async () => {
      await new Promise((r) => setTimeout(r, 1));
      currentTrace()!.userId = 'u1';
      log.info('inside');
    });
    log.info('outside');
    expect(lines[0]).toMatchObject({ requestId: 'req-12345678', userId: 'u1' });
    expect(lines[1]?.requestId).toBeUndefined();
  });
});

describe('trace ids', () => {
  it('accepts plain tokens only', () => {
    expect(acceptTraceId('8a7c1f0e-1111-4222-8333-444455556666')).toBeDefined();
    for (const bad of ['short', 'has space here', 'x'.repeat(200), '<script>alert(1)</script>', 'a\nb-forged-line', 42]) {
      expect(acceptTraceId(bad)).toBeUndefined();
    }
  });

  it('carries the request id into job data', () => {
    expect(traced({ a: 1 })).toEqual({ a: 1 });
    runWithTrace({ requestId: 'req-12345678' }, () => expect(traced({ a: 1 })).toEqual({ a: 1, traceId: 'req-12345678' }));
  });
});
