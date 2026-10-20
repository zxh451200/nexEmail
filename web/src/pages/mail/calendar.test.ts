import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  calendarNameOf,
  dayKey,
  durationMs,
  eventEnd,
  groupEventsByDay,
  timeLabel,
  validateNewEvent,
} from './calendarView.ts'

test('durationMs：常见 ISO 8601 duration', () => {
  assert.equal(durationMs('PT1H'), 3_600_000)
  assert.equal(durationMs('PT30M'), 1_800_000)
  assert.equal(durationMs('PT1H30M'), 5_400_000)
  assert.equal(durationMs('P1D'), 86_400_000)
  assert.equal(durationMs('P1DT2H'), 93_600_000)
})

test('durationMs：解析不了就是 0（不瞎猜，也不抛）', () => {
  assert.equal(durationMs(''), 0)
  assert.equal(durationMs(undefined), 0)
  assert.equal(durationMs('1 hour'), 0)
  assert.equal(durationMs('PT'), 0)
})

test('eventEnd：start + duration；start 不合法返回 null', () => {
  const end = eventEnd({ start: '2026-11-01T10:00:00', duration: 'PT1H' })
  assert.equal(end?.getHours(), 11)
  assert.equal(eventEnd({ start: 'not-a-date', duration: 'PT1H' }), null)
})

test('groupEventsByDay：按本地日期分组、组内按时间排序、组间按日期升序', () => {
  const events = [
    { id: 'b', start: '2026-11-02T09:00:00' },
    { id: 'a2', start: '2026-11-01T15:00:00' },
    { id: 'a1', start: '2026-11-01T08:30:00' },
    { id: 'bad', start: '2026-11-01Txx:00:00' },
  ]
  const groups = groupEventsByDay(events)
  assert.deepEqual(groups.map((g) => g.key), ['2026-11-01', '2026-11-02'])
  assert.deepEqual(groups[0].events.map((e) => e.id), ['a1', 'a2'])
  assert.deepEqual(groups[1].events.map((e) => e.id), ['b'])
})

test('dayKey/timeLabel：用本地墙上时间，不做 UTC 偏移', () => {
  const d = new Date(2026, 10, 1, 8, 5) // 本地 2026-11-01 08:05
  assert.equal(dayKey(d), '2026-11-01')
  assert.equal(timeLabel('2026-11-01T08:05:00'), '08:05')
  assert.equal(timeLabel('bad'), '')
})

test('validateNewEvent：标题与时间缺一不可', () => {
  assert.equal(validateNewEvent({ title: '', date: '2026-11-01', time: '10:00' }), 'title')
  assert.equal(validateNewEvent({ title: '会议', date: '', time: '10:00' }), 'when')
  assert.equal(validateNewEvent({ title: '会议', date: '2026-11-01', time: '' }), 'when')
  assert.equal(validateNewEvent({ title: '会议', date: '2026-11-01', time: '10:00' }), null)
})

test('calendarNameOf：从 calendarIds 里挑出展示名', () => {
  const cals = [{ id: 'c1', name: '工作' }, { id: 'c2', name: '个人' }]
  assert.equal(calendarNameOf(cals, { calendarIds: { c2: true } }), '个人')
  assert.equal(calendarNameOf(cals, { calendarIds: {} }), '')
  assert.equal(calendarNameOf(cals, { calendarIds: { ghost: true } }), '')
})
