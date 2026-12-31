import { describe, expect, it } from 'vitest';
import type { ToolPolicy } from '../src/types/config.js';
import {
  describeRule,
  formatInZone,
  isValidTimeZone,
  nextRunAt,
  nextRuns,
  parseRule,
  parseTimeLimit,
  TIME_ZONE_PROBLEM,
  canonicalTimeZone,
  runChatTitle,
  scheduledPromptText,
  timedOutText,
  timeLimitText,
  unattendedWarnings,
  wallToInstant,
  type ScheduleRule,
} from '../src/domain/schedule.js';

const iso = (n: number): string => new Date(n).toISOString();
const at = (s: string): number => Date.parse(s);
const LONDON = 'Europe/London';

describe('wallToInstant', () => {
  it('turns a London wall-clock time into its instant, in summer time', () => {
    expect(iso(wallToInstant({ year: 2026, month: 10, day: 12 }, '09:00', LONDON))).toBe('2026-10-12T08:00:00.000Z');
  });

  it('moves a time in the spring gap forward by the gap (01:30 becomes 02:30 BST)', () => {
    expect(iso(wallToInstant({ year: 2026, month: 3, day: 29 }, '01:30', LONDON))).toBe('2026-03-29T01:30:00.000Z');
    expect(iso(wallToInstant({ year: 2026, month: 3, day: 8 }, '02:30', 'America/New_York'))).toBe('2026-03-08T07:30:00.000Z');
  });

  it('takes the first of a time that happens twice in the autumn fold', () => {
    expect(iso(wallToInstant({ year: 2026, month: 10, day: 25 }, '01:30', LONDON))).toBe('2026-10-25T00:30:00.000Z');
    expect(iso(wallToInstant({ year: 2026, month: 11, day: 1 }, '01:30', 'America/New_York'))).toBe('2026-11-01T05:30:00.000Z');
  });

  it("handles Lord Howe's 30-minute gap", () => {
    expect(iso(wallToInstant({ year: 2026, month: 10, day: 4 }, '02:15', 'Australia/Lord_Howe'))).toBe('2026-10-03T15:45:00.000Z');
  });
});

describe('nextRunAt', () => {
  const thursdays: ScheduleRule = { cadence: 'weekly', time: '09:00', weekdays: [4] };

  it('keeps 09:00 local across the October clock change', () => {
    const first = nextRunAt(thursdays, LONDON, at('2026-10-16T00:00:00Z'));
    expect(iso(first)).toBe('2026-10-22T08:00:00.000Z');
    expect(iso(nextRunAt(thursdays, LONDON, first))).toBe('2026-10-29T09:00:00.000Z');
  });

  it('runs a daily 01:30 once on the day the clocks go back', () => {
    const daily: ScheduleRule = { cadence: 'daily', time: '01:30' };
    const first = nextRunAt(daily, LONDON, at('2026-10-24T12:00:00Z'));
    expect(iso(first)).toBe('2026-10-25T00:30:00.000Z');
    expect(iso(nextRunAt(daily, LONDON, first))).toBe('2026-10-26T01:30:00.000Z');
  });

  it("runs monthly on the 31st on each shorter month's last day", () => {
    const rule: ScheduleRule = { cadence: 'monthly', time: '09:00', monthDay: 31 };
    const feb = nextRunAt(rule, LONDON, at('2026-02-01T00:00:00Z'));
    const mar = nextRunAt(rule, LONDON, feb);
    const apr = nextRunAt(rule, LONDON, mar);
    expect([iso(feb), iso(mar), iso(apr)]).toEqual(['2026-02-28T09:00:00.000Z', '2026-03-31T08:00:00.000Z', '2026-04-30T08:00:00.000Z']);
  });

  it('lands a Monday, Wednesday and Friday schedule on those days', () => {
    const rule: ScheduleRule = { cadence: 'weekly', time: '09:00', weekdays: [1, 3, 5] };
    const days: string[] = [];
    let t = at('2026-10-12T09:00:00Z'); // Monday 10:00 in London, after that day's slot
    for (let i = 0; i < 4; i++) {
      t = nextRunAt(rule, LONDON, t);
      days.push(formatInZone(t, LONDON, 'long'));
    }
    expect(days).toEqual(['Wednesday 14 October 2026, 09:00', 'Friday 16 October 2026, 09:00', 'Monday 19 October 2026, 09:00', 'Wednesday 21 October 2026, 09:00']);
  });

  it('is strictly after `after`, also when `after` is exactly a slot', () => {
    const daily: ScheduleRule = { cadence: 'daily', time: '09:00' };
    const slot = at('2026-10-12T08:00:00Z');
    expect(iso(nextRunAt(daily, LONDON, slot - 1))).toBe('2026-10-12T08:00:00.000Z');
    expect(iso(nextRunAt(daily, LONDON, slot))).toBe('2026-10-13T08:00:00.000Z');
    expect(iso(nextRunAt({ cadence: 'daily', time: '00:00' }, 'UTC', at('2026-10-12T00:00:00Z')))).toBe('2026-10-13T00:00:00.000Z');
  });

  it("doesn't skip a slot the clock change moved past midnight", () => {
    // Nuuk springs from -02 to -01 at 2026-03-29 01:00 UTC, so local 23:00 on
    // the 28th becomes 00:00 on the 29th: the 28th's 23:30 runs at 00:30 on the 29th.
    const daily: ScheduleRule = { cadence: 'daily', time: '23:30' };
    const after = Date.UTC(2026, 2, 29, 1, 10); // 29 Mar 00:10 in Nuuk
    expect(iso(nextRunAt(daily, 'America/Nuuk', after))).toBe(iso(Date.UTC(2026, 2, 29, 1, 30)));
    expect(iso(nextRunAt(daily, 'America/Godthab', after))).toBe(iso(Date.UTC(2026, 2, 29, 1, 30)));
  });
});

describe('nextRunAt for every N hours', () => {
  const runs = (rule: ScheduleRule, tz: string, after: string, count: number): string[] => nextRuns(rule, tz, at(after), count).map(iso);

  it('steps from the start time and starts again from it each day', () => {
    const rule: ScheduleRule = { cadence: 'hourly', time: '08:00', everyHours: 3 };
    expect(runs(rule, 'UTC', '2026-10-12T19:30:00Z', 3)).toEqual(['2026-10-12T20:00:00.000Z', '2026-10-12T23:00:00.000Z', '2026-10-13T08:00:00.000Z']);
    // 22:00 + 5 h is the next day, so it runs once a day.
    expect(runs({ cadence: 'hourly', time: '22:00', everyHours: 5 }, 'UTC', '2026-10-12T00:00:00Z', 2)).toEqual(['2026-10-12T22:00:00.000Z', '2026-10-13T22:00:00.000Z']);
  });

  it('keeps to its weekdays', () => {
    const rule: ScheduleRule = { cadence: 'hourly', time: '08:00', everyHours: 4, weekdays: [1, 2, 3, 4, 5] };
    // Friday 16 October 20:30: the day's last slot has gone, so Monday 08:00.
    expect(runs(rule, 'UTC', '2026-10-16T20:30:00Z', 2)).toEqual(['2026-10-19T08:00:00.000Z', '2026-10-19T12:00:00.000Z']);
  });

  it('runs a slot in the spring gap once, moved forward, as a daily schedule does', () => {
    // London, 29 March 2026: 01:30 doesn't exist and becomes 02:30 BST, the same instant as the 02:30 slot.
    const rule: ScheduleRule = { cadence: 'hourly', time: '00:30', everyHours: 1 };
    expect(runs(rule, LONDON, '2026-03-29T00:00:00Z', 3)).toEqual(['2026-03-29T00:30:00.000Z', '2026-03-29T01:30:00.000Z', '2026-03-29T02:30:00.000Z']);
  });

  it('runs a slot in the autumn fold once, at the first time, as a daily schedule does', () => {
    // London, 25 October 2026: 01:30 happens twice; the run is at 01:30 BST and the next slot is 02:30 GMT.
    const rule: ScheduleRule = { cadence: 'hourly', time: '00:30', everyHours: 1 };
    expect(runs(rule, LONDON, '2026-10-24T23:00:00Z', 3)).toEqual(['2026-10-24T23:30:00.000Z', '2026-10-25T00:30:00.000Z', '2026-10-25T02:30:00.000Z']);
  });
});

describe('nextRunAt for a cron rule', () => {
  const cron = (text: string): ScheduleRule => ({ cadence: 'cron', cron: text });
  const runs = (text: string, tz: string, after: string, count: number): string[] => nextRuns(cron(text), tz, at(after), count).map(iso);

  it('runs weekday mornings in the zone, across the October clock change', () => {
    expect(runs('0 9 * * 1-5', LONDON, '2026-10-22T12:00:00Z', 3)).toEqual(['2026-10-23T08:00:00.000Z', '2026-10-26T09:00:00.000Z', '2026-10-27T09:00:00.000Z']);
  });

  it('runs either the date or the weekday when both are restricted', () => {
    // 1 October 2026 is a Thursday.
    expect(runs('0 9 1 * 1', 'UTC', '2026-10-01T00:00:00Z', 3)).toEqual(['2026-10-01T09:00:00.000Z', '2026-10-05T09:00:00.000Z', '2026-10-12T09:00:00.000Z']);
  });

  it('skips months without the day, and finds 29 February years away', () => {
    expect(runs('0 9 31 * *', LONDON, '2026-02-01T00:00:00Z', 2)).toEqual(['2026-03-31T08:00:00.000Z', '2026-05-31T08:00:00.000Z']);
    expect(runs('0 0 29 2 *', 'UTC', '2026-01-01T00:00:00Z', 1)).toEqual(['2028-02-29T00:00:00.000Z']);
    expect(runs('0 0 29 2 *', 'UTC', '2096-03-01T00:00:00Z', 1)).toEqual(['2104-02-29T00:00:00.000Z']);
    expect(runs('0 12 28-31 * *', 'UTC', '2026-02-27T00:00:00Z', 3)).toEqual(['2026-02-28T12:00:00.000Z', '2026-03-28T12:00:00.000Z', '2026-03-29T12:00:00.000Z']);
  });

  it('runs a slot in the spring gap once, moved forward, as a daily schedule does', () => {
    expect(runs('30 1 * * *', LONDON, '2026-03-28T12:00:00Z', 2)).toEqual(['2026-03-29T01:30:00.000Z', '2026-03-30T00:30:00.000Z']);
    // 01:00 and 02:00 BST are one instant, as are 01:30 and 02:30: four slots, two runs.
    expect(runs('*/30 1-2 29 3 *', LONDON, '2026-03-29T00:00:00Z', 3)).toEqual(['2026-03-29T01:00:00.000Z', '2026-03-29T01:30:00.000Z', '2027-03-29T00:00:00.000Z']);
  });

  it('runs a slot in the autumn fold once, at the first time, as a daily schedule does', () => {
    expect(runs('30 1 * * *', LONDON, '2026-10-24T12:00:00Z', 2)).toEqual(['2026-10-25T00:30:00.000Z', '2026-10-26T01:30:00.000Z']);
    expect(runs('30 1 * * *', 'America/New_York', '2026-10-31T12:00:00Z', 2)).toEqual(['2026-11-01T05:30:00.000Z', '2026-11-02T06:30:00.000Z']);
  });

  it('runs on the last day, the last weekday, the nearest weekday and the third Friday', () => {
    expect(runs('0 9 L * *', LONDON, '2026-02-01T00:00:00Z', 3)).toEqual(['2026-02-28T09:00:00.000Z', '2026-03-31T08:00:00.000Z', '2026-04-30T08:00:00.000Z']);
    expect(runs('0 9 LW * *', 'UTC', '2026-10-01T00:00:00Z', 3)).toEqual(['2026-10-30T09:00:00.000Z', '2026-11-30T09:00:00.000Z', '2026-12-31T09:00:00.000Z']);
    expect(runs('0 9 1W * *', 'UTC', '2026-07-15T00:00:00Z', 3)).toEqual(['2026-08-03T09:00:00.000Z', '2026-09-01T09:00:00.000Z', '2026-10-01T09:00:00.000Z']);
    expect(runs('0 9 * * 5#3', 'UTC', '2026-10-01T00:00:00Z', 3)).toEqual(['2026-10-16T09:00:00.000Z', '2026-11-20T09:00:00.000Z', '2026-12-18T09:00:00.000Z']);
  });

  it('meets a clock change on a last-Sunday rule as a daily schedule does', () => {
    // London changes its clocks on the last Sunday of March and of October: the 01:30 slot is in the gap, then the fold.
    expect(runs('30 1 * 3,10 0L', LONDON, '2026-03-01T00:00:00Z', 3)).toEqual(['2026-03-29T01:30:00.000Z', '2026-10-25T00:30:00.000Z', '2027-03-28T01:30:00.000Z']);
  });

  it('runs every minute, and the shortcuts', () => {
    expect(runs('* * * * *', LONDON, '2026-10-12T08:00:30Z', 3)).toEqual(['2026-10-12T08:01:00.000Z', '2026-10-12T08:02:00.000Z', '2026-10-12T08:03:00.000Z']);
    expect(runs('* * * * *', LONDON, '2026-03-29T00:58:00Z', 3)).toEqual(['2026-03-29T00:59:00.000Z', '2026-03-29T01:00:00.000Z', '2026-03-29T01:01:00.000Z']);
    expect(runs('@hourly', 'UTC', '2026-10-12T08:00:00Z', 2)).toEqual(['2026-10-12T09:00:00.000Z', '2026-10-12T10:00:00.000Z']);
    expect(runs('@weekly', 'UTC', '2026-10-12T08:00:00Z', 1)).toEqual(['2026-10-18T00:00:00.000Z']);
  });
});

describe('canonicalTimeZone', () => {
  it('takes an IANA zone, in its canonical spelling', () => {
    expect(canonicalTimeZone('Europe/London')).toBe('Europe/London');
    expect(canonicalTimeZone('america/new_york')).toBe('America/New_York');
    expect(canonicalTimeZone('UTC')).toBe('UTC');
  });

  it('refuses anything else, an offset included, with a message for the API', () => {
    for (const bad of ['Mars/Olympus', '+05:00', '-0800', '', ' ', 5, null, undefined, `Europe/${'x'.repeat(80)}`]) expect(canonicalTimeZone(bad), String(bad)).toBeNull();
    expect(TIME_ZONE_PROBLEM).toBe('"timezone" must be an IANA time zone, such as "Europe/London".');
  });
});

describe('parseRule', () => {
  it('accepts each cadence and sorts and deduplicates weekdays', () => {
    expect(parseRule({ cadence: 'daily', time: '00:00' })).toEqual({ cadence: 'daily', time: '00:00' });
    expect(parseRule({ cadence: 'weekly', time: '09:00', weekdays: [5, 1, 1, 3] })).toEqual({ cadence: 'weekly', time: '09:00', weekdays: [1, 3, 5] });
    expect(parseRule({ cadence: 'monthly', time: '23:59', monthDay: 31 })).toEqual({ cadence: 'monthly', time: '23:59', monthDay: 31 });
    expect(parseRule({ cadence: 'hourly', time: '08:00', everyHours: 3 })).toEqual({ cadence: 'hourly', time: '08:00', everyHours: 3 });
    expect(parseRule({ cadence: 'hourly', time: '08:00', everyHours: 23, weekdays: [5, 1, 1] })).toEqual({ cadence: 'hourly', time: '08:00', everyHours: 23, weekdays: [1, 5] });
    expect(parseRule({ cadence: 'cron', cron: '  0  9 * *   1-5 ' })).toEqual({ cadence: 'cron', cron: '0 9 * * 1-5' });
    expect(parseRule({ cadence: 'cron', cron: '@Daily', time: 'ignored' })).toEqual({ cadence: 'cron', cron: '@daily' });
  });

  it('names the bad field of the hourly and cron rules', () => {
    expect(parseRule({ cadence: 'hourly', time: '08:00' })).toBe('"rule.everyHours" must be a whole number from 1 to 23.');
    expect(parseRule({ cadence: 'hourly', time: '08:00', everyHours: 24 })).toBe('"rule.everyHours" must be a whole number from 1 to 23.');
    expect(parseRule({ cadence: 'hourly', time: '08:00', everyHours: 0 })).toBe('"rule.everyHours" must be a whole number from 1 to 23.');
    expect(parseRule({ cadence: 'hourly', time: '08:00', everyHours: 2.5 })).toBe('"rule.everyHours" must be a whole number from 1 to 23.');
    expect(parseRule({ cadence: 'hourly', time: '08:00', everyHours: 2, weekdays: [] })).toBe('"rule.weekdays" must be a non-empty list of days, 0 (Sunday) to 6 (Saturday).');
    expect(parseRule({ cadence: 'hourly', time: '8', everyHours: 2 })).toBe('"rule.time" must be HH:MM, from 00:00 to 23:59.');
    expect(parseRule({ cadence: 'cron' })).toBe('"rule.cron" must be a cron rule, such as "0 9 * * 1-5".');
    expect(parseRule({ cadence: 'cron', cron: '0 9 * *' })).toBe('"rule.cron": A cron rule has five fields (minute, hour, day of month, month, day of week); this has 4.');
    expect(parseRule({ cadence: 'cron', cron: '0 0 30 2 *' })).toBe('"rule.cron": It never runs: none of those months has any of those days.');
  });

  it('names the bad field', () => {
    expect(parseRule(null)).toBe('"rule" must be an object.');
    expect(parseRule({ cadence: 'daily', time: '24:00' })).toBe('"rule.time" must be HH:MM, from 00:00 to 23:59.');
    expect(parseRule({ cadence: 'daily', time: '9:00' })).toBe('"rule.time" must be HH:MM, from 00:00 to 23:59.');
    expect(parseRule({ cadence: 'yearly', time: '09:00' })).toBe('"rule.cadence" must be "daily", "weekly", "monthly", "hourly" or "cron".');
    expect(parseRule({ cadence: 'weekly', time: '09:00', weekdays: [] })).toBe('"rule.weekdays" must be a non-empty list of days, 0 (Sunday) to 6 (Saturday).');
    expect(parseRule({ cadence: 'weekly', time: '09:00', weekdays: [7] })).toBe('"rule.weekdays" must be a non-empty list of days, 0 (Sunday) to 6 (Saturday).');
    expect(parseRule({ cadence: 'monthly', time: '09:00', monthDay: 0 })).toBe('"rule.monthDay" must be a whole number from 1 to 31.');
    expect(parseRule({ cadence: 'monthly', time: '09:00', monthDay: 1.5 })).toBe('"rule.monthDay" must be a whole number from 1 to 31.');
  });
});

describe('parseTimeLimit', () => {
  it('takes whole minutes from 1 to a day, or null for no limit', () => {
    expect(parseTimeLimit(null)).toBeNull();
    expect(parseTimeLimit(1)).toBe(1);
    expect(parseTimeLimit(1440)).toBe(1440);
    for (const bad of [0, -1, 1441, 2.5, '30', undefined, true, Number.NaN]) {
      expect(parseTimeLimit(bad), String(bad)).toBe('"timeLimitMinutes" must be a whole number of minutes from 1 to 1440, or null for no limit.');
    }
  });
});

describe('isValidTimeZone', () => {
  it('knows IANA zones and refuses made-up ones', () => {
    expect(isValidTimeZone(LONDON)).toBe(true);
    expect(isValidTimeZone('UTC')).toBe(true);
    expect(isValidTimeZone('Mars/Olympus')).toBe(false);
  });
});

describe('describeRule', () => {
  it('words each rule', () => {
    expect(describeRule({ cadence: 'daily', time: '09:00' })).toBe('Every day at 09:00');
    expect(describeRule({ cadence: 'weekly', time: '09:00', weekdays: [1, 2, 3, 4, 5] })).toBe('Weekdays at 09:00');
    expect(describeRule({ cadence: 'weekly', time: '09:00', weekdays: [1] })).toBe('Mondays at 09:00');
    expect(describeRule({ cadence: 'weekly', time: '09:00', weekdays: [1, 3, 5] })).toBe('Mon, Wed and Fri at 09:00');
    expect(describeRule({ cadence: 'weekly', time: '09:00', weekdays: [0, 6] })).toBe('Sat and Sun at 09:00');
    expect(describeRule({ cadence: 'weekly', time: '09:00', weekdays: [0, 1, 2, 3, 4, 5, 6] })).toBe('Every day at 09:00');
    expect(describeRule({ cadence: 'monthly', time: '09:00', monthDay: 1 })).toBe('Monthly on the 1st at 09:00');
    expect(describeRule({ cadence: 'monthly', time: '09:00', monthDay: 22 })).toBe('Monthly on the 22nd at 09:00');
    expect(describeRule({ cadence: 'monthly', time: '09:00', monthDay: 31 })).toBe("Monthly on the 31st (or the month's last day) at 09:00");
    expect(describeRule({ cadence: 'hourly', time: '08:00', everyHours: 3 })).toBe('Every 3 hours from 08:00 to 23:00');
    expect(describeRule({ cadence: 'hourly', time: '09:30', everyHours: 1, weekdays: [1, 2, 3, 4, 5] })).toBe('Every hour from 09:30 to 23:30 on weekdays');
    expect(describeRule({ cadence: 'hourly', time: '08:00', everyHours: 4, weekdays: [1, 3] })).toBe('Every 4 hours from 08:00 to 20:00 on Mon and Wed');
    expect(describeRule({ cadence: 'hourly', time: '08:00', everyHours: 4, weekdays: [0, 1, 2, 3, 4, 5, 6] })).toBe('Every 4 hours from 08:00 to 20:00');
    expect(describeRule({ cadence: 'hourly', time: '22:00', everyHours: 5 })).toBe('Every 5 hours from 22:00, once a day');
    expect(describeRule({ cadence: 'cron', cron: '0 9 * * 1-5' })).toBe('Cron rule 0 9 * * 1-5');
  });
});

describe('texts', () => {
  const slot = at('2026-10-12T08:00:00Z');
  const base = { name: 'Weekly report', prompt: 'hello', timezone: LONDON };

  it('formats an instant in its zone', () => {
    expect(formatInZone(slot, LONDON, 'long')).toBe('Monday 12 October 2026, 09:00');
    expect(formatInZone(slot, LONDON, 'date')).toBe('Monday 12 October 2026');
    expect(formatInZone(slot, LONDON, 'short')).toBe('12 Oct 2026');
    expect(formatInZone(slot, LONDON, 'time')).toBe('09:00');
    expect(formatInZone(at('2026-09-01T12:00:00Z'), 'UTC', 'short')).toBe('1 Sep 2026');
  });

  it('opens a run with the schedule, the date and time, the previous run and the refusal warning', () => {
    expect(scheduledPromptText({ ...base, trigger: 'scheduled', at: slot, dueAt: slot, previousAt: at('2026-10-05T08:00:00Z') })).toBe(
      '[Scheduled run "Weekly report": Monday 12 October 2026, 09:00 (Europe/London). The previous run was Monday 5 October 2026. Nobody is watching this run, so tool calls that need approval will be refused.]\n\nhello'
    );
  });

  it('says a first run is the first, a late run when it was due, and a Run now that it was run by hand', () => {
    expect(scheduledPromptText({ ...base, trigger: 'late', at: slot + 3 * 3_600_000, dueAt: slot, previousAt: null })).toBe(
      '[Scheduled run "Weekly report": Monday 12 October 2026, 12:00 (Europe/London). It was due Monday 12 October 2026, 09:00. This is the first run. Nobody is watching this run, so tool calls that need approval will be refused.]\n\nhello'
    );
    expect(scheduledPromptText({ ...base, trigger: 'manual', at: slot, dueAt: null, previousAt: null })).toBe(
      '[Run by hand from schedule "Weekly report": Monday 12 October 2026, 09:00 (Europe/London). This is the first run. Nobody is watching this run, so tool calls that need approval will be refused.]\n\nhello'
    );
  });

  it('says what happens to tool calls in a run whose schedule has auto mode on', () => {
    expect(scheduledPromptText({ ...base, trigger: 'scheduled', at: slot, dueAt: slot, previousAt: null, autoMode: true })).toBe(
      '[Scheduled run "Weekly report": Monday 12 October 2026, 09:00 (Europe/London). This is the first run. Nobody is watching this run: auto mode is on, and any call that would still need approval will be refused.]\n\nhello'
    );
  });

  it('gives the time limit last, and nothing for no limit', () => {
    const first = '[Scheduled run "Weekly report": Monday 12 October 2026, 09:00 (Europe/London). This is the first run. Nobody is watching this run, so tool calls that need approval will be refused.';
    expect(scheduledPromptText({ ...base, trigger: 'scheduled', at: slot, dueAt: slot, previousAt: null, timeLimitMinutes: 90 })).toBe(
      `${first} It is stopped if it is still going after 1 hour 30 minutes.]

hello`
    );
    expect(scheduledPromptText({ ...base, trigger: 'scheduled', at: slot, dueAt: slot, previousAt: null, timeLimitMinutes: null })).toBe(`${first}]

hello`);
  });

  it('says a time limit in hours and minutes', () => {
    expect(timeLimitText(1)).toBe('1 minute');
    expect(timeLimitText(30)).toBe('30 minutes');
    expect(timeLimitText(60)).toBe('1 hour');
    expect(timeLimitText(61)).toBe('1 hour 1 minute');
    expect(timeLimitText(150)).toBe('2 hours 30 minutes');
    expect(timeLimitText(1440)).toBe('24 hours');
    expect(timedOutText(240)).toBe("Stopped at the schedule's time limit of 4 hours.");
  });

  it('titles a run chat with the name and the short date, uncut', () => {
    expect(runChatTitle('Weekly report', slot, LONDON)).toBe('Weekly report · 12 Oct 2026');
    expect(runChatTitle('x'.repeat(80), slot, LONDON)).toBe(`${'x'.repeat(80)} · 12 Oct 2026`);
  });
});

describe('unattendedWarnings', () => {
  const policy = (over: Partial<ToolPolicy> = {}): ToolPolicy => ({ fs: 'off', shell: false, mcpServerIds: [], approvalMode: 'ask_on_mutate', recall: false, ...over });

  it('says everything is refused under "Ask before every call", and nothing when nothing asks', () => {
    expect(unattendedWarnings(policy({ approvalMode: 'always_ask' }), 'anthropic', true)).toEqual(['This profile asks before every tool call, so every tool call will be refused.']);
    expect(unattendedWarnings(policy({ fs: 'read' }), 'anthropic', true)).toEqual([]);
  });

  it('names a host shell, file changes, MCP tools and recall on an API profile', () => {
    expect(unattendedWarnings(policy({ shell: true, fs: 'readwrite', mcpServerIds: ['s'], recall: true }), 'openai', true)).toEqual([
      'Shell commands on this machine need approval. Run the shell in the sandbox to use it unattended.',
      'File changes need approval unless an Always grant covers them.',
      'MCP tools not marked read-only need approval.',
      'Searching past chats asks first in each chat, so it will be refused.',
    ]);
  });

  it("names Claude Code's file changes and shell only when it has a folder", () => {
    expect(unattendedWarnings(policy({ shell: true, fs: 'readwrite' }), 'claude_code', true)).toEqual([
      'File changes need approval unless an Always grant covers them.',
      "Claude Code's shell commands need approval.",
    ]);
    expect(unattendedWarnings(policy({ shell: true, fs: 'readwrite' }), 'claude_code', false)).toEqual([]);
  });

  it('gives a sandboxed shell no "needs approval" line, only the refused hosts, on either engine; a host shell keeps its line', () => {
    const hosts = "Sandboxed commands' requests for hosts that aren't on the profile's list are refused, unless a grant already covers the host (an Always grant, or one for the schedule's own chat).";
    expect(unattendedWarnings(policy({ shell: true, shellRuns: 'sandbox' }), 'anthropic', true)).toEqual([hosts]);
    expect(unattendedWarnings(policy({ shell: true, shellRuns: 'sandbox' }), 'claude_code', true)).toEqual([hosts]);
    // Claude Code with no folder gets no run_command at all.
    expect(unattendedWarnings(policy({ shell: true, shellRuns: 'sandbox' }), 'claude_code', false)).toEqual([]);
    expect(unattendedWarnings(policy({ shell: true, shellRuns: 'host' }), 'anthropic', true)).toEqual([
      'Shell commands on this machine need approval. Run the shell in the sandbox to use it unattended.',
    ]);
    expect(unattendedWarnings(policy({ shell: true, shellRuns: 'host' }), 'claude_code', true)).toEqual(["Claude Code's shell commands need approval."]);
    // shellRuns without the shell on is no shell at all.
    expect(unattendedWarnings(policy({ shell: false, shellRuns: 'sandbox' }), 'anthropic', true)).toEqual([]);
  });

  describe('on Codex', () => {
    const quiet = { agentWeb: false, chatMessages: false };
    const leaves = "A command that has to leave Codex's sandbox is refused, whatever you have allowed. Anything that needs the network is one.";
    const git = "Git's own files are read-only to Codex's commands, so a scheduled run can't use git add or git commit.";
    const setup = 'A change to a file that sets up an AI, such as AGENTS.md, is refused, whatever you have allowed.';
    const mcp = 'MCP tools not marked read-only need an Always grant.';
    const web = 'Where Codex can search the web, that needs an Always grant.';
    const chats = 'Messages to other chats are refused.';
    const all = policy({ shell: true, fs: 'readwrite', mcpServerIds: ['s'], recall: true });

    it('without Auto names its commands, file changes, and all else that would ask', () => {
      expect(unattendedWarnings(all, 'codex', true)).toEqual([
        "Codex's commands need approval, bar simple looks such as git status, unless an Always grant covers them.",
        leaves,
        git,
        'File changes need approval unless an Always grant covers them.',
        setup,
        mcp,
        web,
        'Searching past chats asks first in each chat, so it will be refused.',
        chats,
      ]);
      expect(unattendedWarnings(policy({ ...all, approvalMode: 'always_ask' }), 'codex', true)).toEqual(['This profile asks before every tool call, so every tool call will be refused.']);
    });

    it('with Auto says what it may do on its own, and what is refused all the same', () => {
      const auto = 'Auto mode lets Codex work on its own, in its sandbox and this chat\'s folders. Whatever would still ask you is refused.';
      const outside = "A command that names a place outside the chat's folders needs an Always grant.";
      expect(unattendedWarnings(all, 'codex', true, true)).toEqual([auto, leaves, git, outside, setup, mcp, web, chats]);
      expect(unattendedWarnings(policy({ ...all, approvalMode: 'always_ask' }), 'codex', true, true)).toEqual([auto, leaves, git, outside, setup, 'MCP tools need an Always grant.', web, chats]);
      expect(unattendedWarnings(policy(quiet), 'codex', true, true)).toEqual([auto]);
    });

    it("names the file tools' change inside .git only where Codex has no commands of its own, and only with Auto", () => {
      const files = policy({ ...quiet, fs: 'readwrite' });
      expect(unattendedWarnings(files, 'codex', true, true)).toContain('A change inside a .git folder needs an Always grant.');
      expect(unattendedWarnings(files, 'codex', true)).not.toContain('A change inside a .git folder needs an Always grant.');
      expect(unattendedWarnings(files, 'codex', false, true)).toHaveLength(1);
    });

    it('says nothing of a sandbox host with no folder, where there is no sandbox to use', () => {
      expect(unattendedWarnings(policy({ ...quiet, shell: true, shellRuns: 'sandbox' }), 'codex', false)).toEqual([]);
    });

    it('says nothing of commands or files with no folder, and names a website, the screen and a sandbox host in both', () => {
      expect(unattendedWarnings(policy({ ...quiet, shell: true, fs: 'readwrite' }), 'codex', false)).toEqual([]);
      for (const auto of [true, false]) {
        const lines = unattendedWarnings(policy({ ...quiet, shell: true, shellRuns: 'sandbox', browser: true, computer: true }), 'codex', true, auto).slice(auto ? 1 : 0);
        expect(lines).toEqual([expect.stringMatching(/^Sandboxed commands'/), expect.stringMatching(/^The browser/), expect.stringMatching(/^Computer use/)]);
      }
    });
  });

  // Integration with sub-agents: one run as another profile is held to both policies, the stricter approval mode included.
  it('says a sub-agent run as an always-ask profile gets nothing done, for an API profile with sub-agents on', () => {
    const line = 'A sub-agent run as a profile that asks before every tool call will have every tool call refused.';
    expect(unattendedWarnings(policy({ fs: 'read', subagents: true }), 'anthropic', true)).toEqual([line]);
    expect(unattendedWarnings(policy({ fs: 'read', subagents: false }), 'anthropic', true)).toEqual([]);
    expect(unattendedWarnings(policy({ fs: 'read' }), 'anthropic', true)).toEqual([]);
    // Claude Code never gets OtherBench's subagent tool, and an always-ask profile already says everything is refused.
    expect(unattendedWarnings(policy({ fs: 'read', subagents: true }), 'claude_code', true)).toEqual([]);
    expect(unattendedWarnings(policy({ approvalMode: 'always_ask', subagents: true }), 'anthropic', true)).toEqual(['This profile asks before every tool call, so every tool call will be refused.']);
  });

  // Integration with the model's browser: it asks once per website, on both engines, with or without a folder.
  it('says a new website is refused for a profile with the browser on, on either engine and in a clean chat', () => {
    const line = "The browser asks before each new website, so using a site is refused unless the profile's site list or a grant already covers it (an Always grant, or one for the schedule's own chat).";
    expect(unattendedWarnings(policy({ browser: true }), 'anthropic', true)).toEqual([line]);
    expect(unattendedWarnings(policy({ browser: true }), 'claude_code', true)).toEqual([line]);
    expect(unattendedWarnings(policy({ browser: true }), 'claude_code', false)).toEqual([line]);
    expect(unattendedWarnings(policy({ browser: false }), 'anthropic', true)).toEqual([]);
    expect(unattendedWarnings(policy(), 'anthropic', true)).toEqual([]);
    expect(unattendedWarnings(policy({ approvalMode: 'always_ask', browser: true }), 'anthropic', true)).toEqual(['This profile asks before every tool call, so every tool call will be refused.']);
  });

  it('says computer use is refused for a profile with it on, on either engine and in a clean chat, Always grants or not', () => {
    const line = 'Computer use needs someone at the machine, so every computer action is refused, a screenshot included.';
    expect(unattendedWarnings(policy({ computer: true }), 'anthropic', true)).toEqual([line]);
    expect(unattendedWarnings(policy({ computer: true }), 'claude_code', true)).toEqual([line]);
    expect(unattendedWarnings(policy({ computer: true }), 'claude_code', false)).toEqual([line]);
    expect(unattendedWarnings(policy({ computer: false }), 'anthropic', true)).toEqual([]);
    expect(unattendedWarnings(policy(), 'anthropic', true)).toEqual([]);
    expect(unattendedWarnings(policy({ approvalMode: 'always_ask', computer: true }), 'anthropic', true)).toEqual(['This profile asks before every tool call, so every tool call will be refused.']);
  });

  it("with the schedule's Auto on a Claude Code profile: auto mode decides, and only what it can't settle, a sandbox host and computer use are named", () => {
    const decides = "Auto mode decides Claude Code's tool calls. One it blocks is refused, and so is one it would still ask you about.";
    const hosts = "Sandboxed commands' requests for hosts that aren't on the profile's list are refused, unless a grant already covers the host (an Always grant, or one for the schedule's own chat).";
    const computer = 'Computer use needs someone at the machine, so every computer action is refused, a screenshot included.';
    const all = policy({ shell: true, shellRuns: 'sandbox', fs: 'readwrite', mcpServerIds: ['s'], recall: true, browser: true, computer: true });
    expect(unattendedWarnings(all, 'claude_code', true, true)).toEqual([decides, hosts, computer]);
    // Always ask doesn't mean every call is refused: auto mode still decides them.
    expect(unattendedWarnings(policy({ ...all, approvalMode: 'always_ask' }), 'claude_code', true, true)).toEqual([decides, hosts, computer]);
    expect(unattendedWarnings(all, 'claude_code', false, true)).toEqual([decides, computer]);
    // Auto is Claude Code's: an API profile's warnings don't change.
    expect(unattendedWarnings(policy({ recall: true }), 'anthropic', true, true)).toEqual(['Searching past chats asks first in each chat, so it will be refused.']);
  });
});
