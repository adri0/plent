import { describe, expect, it } from 'vitest';

import { closeAction, statusCode } from '../../../src/channels/whatsapp/socket.ts';

const boom = (code: number): Error =>
  Object.assign(new Error('closed'), { output: { statusCode: code } });

describe('closeAction', () => {
  it('tells the close reasons apart', () => {
    expect(closeAction(boom(401), false)).toBe('logged-out');
    expect(closeAction(boom(440), false)).toBe('replaced');
    expect(closeAction(boom(515), false)).toBe('restart');
    expect(closeAction(boom(428), false)).toBe('reconnect');
    expect(closeAction(new Error('socket hang up'), false)).toBe('reconnect');
    expect(closeAction(undefined, false)).toBe('reconnect');
    expect(closeAction(boom(401), true)).toBe('stopped');
  });

  it('reads the status code only from Boom-like errors', () => {
    expect(statusCode(boom(408))).toBe(408);
    expect(statusCode(new Error('x'))).toBeUndefined();
    expect(statusCode({ output: { statusCode: '408' } })).toBeUndefined();
  });
});
