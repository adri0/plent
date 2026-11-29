import { proto } from 'baileys';
import { describe, expect, it } from 'vitest';

import {
  closeAction,
  shouldSyncHistory,
  statusCode,
} from '../../../src/channels/whatsapp/socket.ts';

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

describe('shouldSyncHistory', () => {
  const T = proto.Message.HistorySyncType;

  it('takes the syncs with LID mappings and names, not message history', () => {
    expect(shouldSyncHistory({ syncType: T.INITIAL_BOOTSTRAP })).toBe(true);
    expect(shouldSyncHistory({ syncType: T.PUSH_NAME })).toBe(true);
    expect(shouldSyncHistory({ syncType: T.NON_BLOCKING_DATA })).toBe(true);
    expect(shouldSyncHistory({ syncType: T.RECENT })).toBe(false);
    expect(shouldSyncHistory({ syncType: T.FULL })).toBe(false);
    expect(shouldSyncHistory({ syncType: T.ON_DEMAND })).toBe(false);
    expect(shouldSyncHistory({ syncType: T.INITIAL_STATUS_V3 })).toBe(false);
    expect(shouldSyncHistory({})).toBe(false);
  });
});
