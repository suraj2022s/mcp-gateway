/**
 * Tests for the store-timezone window arithmetic.
 *
 * These exist because "what orders came in today" is the demo's centrepiece and
 * is wrong by five and a half hours for an Indian store if you reason in UTC.
 * The IST midnight cases below are the ones that actually break naive code.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { resolvePeriod, toWooDateParam, parseUserDate, toLocalDisplay } from '../src/woo/time.ts';

const IST = 'Asia/Kolkata';

test('today in IST starts at 18:30 UTC the previous day', () => {
  // 2026-10-11 09:00 IST == 2026-10-11 03:30 UTC
  const now = new Date('2026-10-11T03:30:00Z');
  const w = resolvePeriod('today', IST, now);
  assert.equal(w.startUtc.toISOString(), '2026-10-10T18:30:00.000Z');
  assert.equal(w.endUtc.toISOString(), '2026-10-11T18:30:00.000Z');
  assert.match(w.description, /2026-10-11/);
});

test('an order placed at 00:30 IST belongs to that IST day, not the previous UTC day', () => {
  // 00:30 IST on the 11th is 19:00 UTC on the 10th. Naive UTC logic would put
  // this order on the 10th and the agent would answer "no orders today".
  const now = new Date('2026-10-10T19:00:00Z');
  const w = resolvePeriod('today', IST, now);
  assert.equal(w.startUtc.toISOString(), '2026-10-10T18:30:00.000Z');
  assert.ok(now >= w.startUtc && now < w.endUtc, 'the order must fall inside today');
});

test('an order placed at 23:45 IST is still today, though it is tomorrow in UTC', () => {
  // 23:45 IST on the 11th is 18:15 UTC on the 11th.
  const now = new Date('2026-10-11T18:15:00Z');
  const w = resolvePeriod('today', IST, now);
  assert.ok(now >= w.startUtc && now < w.endUtc);
  assert.equal(w.endUtc.toISOString(), '2026-10-11T18:30:00.000Z');
});

test('UTC store gives plain midnight boundaries', () => {
  const w = resolvePeriod('today', 'UTC', new Date('2026-10-11T12:00:00Z'));
  assert.equal(w.startUtc.toISOString(), '2026-10-11T00:00:00.000Z');
  assert.equal(w.endUtc.toISOString(), '2026-10-12T00:00:00.000Z');
});

test('yesterday is the full previous IST day', () => {
  const w = resolvePeriod('yesterday', IST, new Date('2026-10-11T03:30:00Z'));
  assert.equal(w.startUtc.toISOString(), '2026-10-09T18:30:00.000Z');
  assert.equal(w.endUtc.toISOString(), '2026-10-10T18:30:00.000Z');
});

test('last_7_days covers seven IST days ending today', () => {
  const w = resolvePeriod('last_7_days', IST, new Date('2026-10-11T03:30:00Z'));
  assert.equal(w.startUtc.toISOString(), '2026-10-04T18:30:00.000Z');
  assert.equal(w.endUtc.toISOString(), '2026-10-11T18:30:00.000Z');
  const days = (w.endUtc.getTime() - w.startUtc.getTime()) / 86_400_000;
  assert.equal(days, 7);
});

test('month boundaries roll over the year correctly', () => {
  const w = resolvePeriod('this_month', IST, new Date('2026-12-15T06:00:00Z'));
  assert.equal(w.startUtc.toISOString(), '2026-11-30T18:30:00.000Z');
  assert.equal(w.endUtc.toISOString(), '2026-12-31T18:30:00.000Z');
});

test('day arithmetic crosses a month boundary', () => {
  // 1 Nov 2026 in IST; "yesterday" must be 31 Oct, not day 0 of November.
  const w = resolvePeriod('yesterday', IST, new Date('2026-11-01T06:00:00Z'));
  assert.equal(w.startUtc.toISOString(), '2026-10-30T18:30:00.000Z');
  assert.equal(w.endUtc.toISOString(), '2026-10-31T18:30:00.000Z');
});

test('a DST zone shifts its offset across the transition', () => {
  // Europe/London is UTC+1 in summer, UTC+0 in winter.
  const summer = resolvePeriod('today', 'Europe/London', new Date('2026-07-15T12:00:00Z'));
  assert.equal(summer.startUtc.toISOString(), '2026-07-14T23:00:00.000Z');
  const winter = resolvePeriod('today', 'Europe/London', new Date('2026-01-15T12:00:00Z'));
  assert.equal(winter.startUtc.toISOString(), '2026-01-15T00:00:00.000Z');
});

test('half-hour and 45-minute offsets are handled', () => {
  const kathmandu = resolvePeriod('today', 'Asia/Kathmandu', new Date('2026-10-11T06:00:00Z'));
  // Nepal is UTC+05:45
  assert.equal(kathmandu.startUtc.toISOString(), '2026-10-10T18:15:00.000Z');
});

test('WooCommerce date params carry no zone suffix', () => {
  // A trailing Z is a zone designator; combined with dates_are_gmt=true we must
  // send a bare ISO instant. An unencoded +05:30 would decode to a space.
  const s = toWooDateParam(new Date('2026-10-10T18:30:00.000Z'));
  assert.equal(s, '2026-10-10T18:30:00');
  assert.ok(!s.endsWith('Z'));
  assert.ok(!s.includes('+'));
});

test('a bare date is read as a wall-clock day in the store zone', () => {
  const from = parseUserDate('2026-10-11', IST, false);
  assert.equal(from.toISOString(), '2026-10-10T18:30:00.000Z');
  // end-of-day is exclusive: the start of the NEXT IST day
  const to = parseUserDate('2026-10-11', IST, true);
  assert.equal(to.toISOString(), '2026-10-11T18:30:00.000Z');
});

test('a full ISO instant is respected as given', () => {
  const d = parseUserDate('2026-10-11T10:00:00Z', IST, false);
  assert.equal(d.toISOString(), '2026-10-11T10:00:00.000Z');
});

test('an unparseable date fails loudly', () => {
  assert.throws(() => parseUserDate('last tuesday', IST), /could not parse date/);
});

test('local display renders in the store zone', () => {
  // 18:45 UTC == 00:15 IST the next day
  assert.equal(toLocalDisplay(new Date('2026-10-11T18:45:00Z'), IST), '2026-10-12 00:15');
});
