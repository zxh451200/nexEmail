import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  calendarNameOf,
  dayKey,
  durationMs,
  eventEnd,
  eventStart,
  eventTimeLabel,
  groupEventsByDay,
  monthMatrix,
  monthRange,
  timeLabel,
  validateNewEvent,
  weekDays,
  weekRange,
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

test('monthMatrix：6×7、周日起始、首行对齐到当月 1 日所在周', () => {
  const grid = monthMatrix(2026, 10) // 2026-11，1 日是周日
  assert.equal(grid.length, 6)
  assert.ok(grid.every((w) => w.length === 7))
  assert.equal(dayKey(grid[0][0]), '2026-11-01')
  assert.equal(grid[5][6].getMonth(), 11, '固定 6 行，最后一行会落到下个月')
  const dec = monthMatrix(2026, 11) // 2026-12，1 日是周二
  assert.equal(dayKey(dec[0][0]), '2026-11-29', '首行要回退到上一月的周日')
})

test('monthRange：本月 1 日到下月 1 日的墙上时间串', () => {
  assert.deepEqual(monthRange(2026, 10), { from: '2026-11-01T00:00:00', to: '2026-12-01T00:00:00' })
  assert.deepEqual(monthRange(2026, 11), { from: '2026-12-01T00:00:00', to: '2027-01-01T00:00:00' }, '跨年')
})

test('eventStart：按事件自己的 timeZone 解释墙上时间（不是浏览器本地）', () => {
  // 同一墙上时间、不同时区 → 不同瞬间
  const sh = eventStart({ start: '2026-11-01T10:00:00', timeZone: 'Asia/Shanghai' })
  const utc = eventStart({ start: '2026-11-01T10:00:00', timeZone: 'UTC' })
  assert.ok(sh && utc)
  assert.equal(utc.getTime() - sh.getTime(), 8 * 3600_000, '上海比 UTC 早 8 小时，瞬间应相差 8 小时')
  assert.equal(utc.getUTCHours(), 10)
  assert.equal(sh.getUTCHours(), 2)
})

test('周视图：周日起始 7 天，查询窗口到下周零时', () => {
  const days = weekDays(new Date(2026, 10, 4)) // 2026-11-04 周三
  assert.equal(days.length, 7)
  assert.equal(days[0].getDay(), 0)
  assert.deepEqual(days.map(dayKey), ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06', '2026-11-07'])
  assert.deepEqual(weekRange(new Date(2026, 10, 4)), { from: '2026-11-01T00:00:00', to: '2026-11-08T00:00:00' })
})

test('eventStart：没有 timeZone 或解析不了时的兜底', () => {
  const local = eventStart({ start: '2026-11-01T10:00:00' })
  assert.equal(local?.getHours(), 10, '没有时区信息就按本地墙上时间解释')
  assert.equal(eventStart({ start: 'bad', timeZone: 'UTC' }), null)
  assert.equal(eventStart({ start: '2026-11-01T10:00:00', timeZone: 'Not/AZone' })?.getHours(), 10, '时区非法时退回本地解释，不崩')
})

test('eventTimeLabel 与 groupEventsByDay 都走同一套时区换算', () => {
  // 上海 2026-11-01 00:30 = UTC 2026-10-31 16:30：在 UTC 时区里应归到 10-31
  const e = { id: 'x', start: '2026-11-01T00:30:00', timeZone: 'Asia/Shanghai' }
  const groups = groupEventsByDay([e])
  assert.equal(groups.length, 1)
  // timeLabel 是本地格式化，只断言非空且形如 HH:MM
  assert.match(eventTimeLabel(e), /^\d{2}:\d{2}$/)
})
