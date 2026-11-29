import { describe, expect, it } from 'vitest';

import { timeZoneForPhone, knownZones } from '../../../src/domain/phone-zones.ts';
import { AttemptLimiter } from '../../../src/router/activation.ts';
import {
  isAdminCommandText,
  isDeleteConfirmation,
  parseAdminCommand,
  parseUserCommand,
} from '../../../src/router/commands.ts';
import { activated, clock } from '../../../src/router/texts.ts';

describe('user commands', () => {
  it('match the whole message only', () => {
    expect(parseUserCommand('privacy')).toBe('privacy');
    expect(parseUserCommand('  Delete our data! ')).toBe('delete_data');
    expect(parseUserCommand('delete my data')).toBe('delete_data');
    expect(parseUserCommand('Forget me.')).toBe('forget_me');
    expect(parseUserCommand('what about privacy?')).toBeUndefined();
    expect(parseUserCommand('please forget me tomorrow')).toBeUndefined();
  });

  it('confirm deletion only with DELETE in capitals', () => {
    expect(isDeleteConfirmation('DELETE')).toBe(true);
    expect(isDeleteConfirmation(' DELETE. ')).toBe(true);
    expect(isDeleteConfirmation('delete')).toBe(false);
    expect(isDeleteConfirmation('DELETE it')).toBe(false);
  });
});

describe('admin commands', () => {
  it('parse', () => {
    expect(isAdminCommandText(' /code')).toBe(true);
    expect(isAdminCommandText('code')).toBe(false);
    expect(parseAdminCommand('/code')).toEqual({ name: 'code' });
    expect(parseAdminCommand('/HOUSEHOLDS')).toEqual({ name: 'households' });
    expect(parseAdminCommand('/deactivate 1a2b3c4d')).toEqual({
      name: 'deactivate',
      householdId: '1a2b3c4d',
    });
    expect(parseAdminCommand('/deactivate')).toEqual({ name: 'unknown', given: '/deactivate' });
    expect(parseAdminCommand('/nope')).toEqual({ name: 'unknown', given: '/nope' });
  });
});

describe('time zone from the phone number', () => {
  it('takes the longest matching calling code', () => {
    expect(timeZoneForPhone('48600000001@s.whatsapp.net')).toBe('Europe/Warsaw');
    expect(timeZoneForPhone('+351 912 345 678')).toBe('Europe/Lisbon');
    expect(timeZoneForPhone('34600000000')).toBe('Europe/Madrid');
    expect(timeZoneForPhone('12125550100@s.whatsapp.net')).toBe('America/New_York');
    expect(timeZoneForPhone('999123')).toBe('UTC');
    expect(timeZoneForPhone(undefined)).toBe('UTC');
  });

  it('only names zones Temporal knows', () => {
    for (const zone of knownZones()) {
      expect(() => Temporal.Now.zonedDateTimeISO(zone)).not.toThrow();
    }
  });
});

describe('activation texts', () => {
  it('show the time zone and reminder time', () => {
    expect(clock('09:00:00')).toBe('9:00');
    expect(clock('18:30')).toBe('18:30');
    expect(activated('group', { timezone: 'Europe/Warsaw', reminderTime: '09:00:00' })).toContain(
      'Time zone: Europe/Warsaw, daily reminders at 9:00. Say "@Ent change reminder time"',
    );
  });
});

describe('AttemptLimiter', () => {
  it('allows 5 wrong codes per chat per hour', () => {
    const limiter = new AttemptLimiter();
    const t0 = 1_000_000;
    for (let i = 4; i >= 0; i--) expect(limiter.recordWrong('a', t0)).toBe(i);
    expect(limiter.left('a', t0 + 1)).toBe(0);
    expect(limiter.left('b', t0 + 1)).toBe(5);
    expect(limiter.left('a', t0 + 60 * 60 * 1000)).toBe(5);
  });
});
