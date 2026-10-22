import assert from 'node:assert/strict'
import { test } from 'node:test'
import { foldIcsLine, icsEscape, icsUtc, toIcs } from './calendarIcs.ts'

test('iCalendar 转义与 UTC 格式', () => {
  assert.equal(icsEscape('a,b;c\\d\ne'), 'a\\,b\\;c\\\\d\\ne')
  assert.equal(icsUtc(new Date(Date.UTC(2026, 10, 1, 8, 5, 3))), '20261101T080503Z')
})

test('折行不超过 75 octet，续行以空格开头', () => {
  const folded = foldIcsLine(`SUMMARY:${'中'.repeat(40)}`)
  assert.ok(folded.includes('\r\n '))
  for (const line of folded.split('\r\n')) {
    assert.ok(new TextEncoder().encode(line).length <= 75)
  }
})

test('事件导出为 UTC DTSTART/DTEND，主题被转义', () => {
  const ics = toIcs(
    [{
      id: 'e1',
      start: '2026-11-01T10:00:00',
      timeZone: 'UTC',
      duration: 'PT1H',
      calendarIds: { cal: true },
      title: 'A,B;C',
    }],
    { now: new Date(Date.UTC(2026, 9, 23, 0, 0, 0)), calendarName: '工作' },
  )
  assert.ok(ics.includes('BEGIN:VCALENDAR\r\n'))
  assert.ok(ics.includes('DTSTART:20261101T100000Z'))
  assert.ok(ics.includes('DTEND:20261101T110000Z'))
  assert.ok(ics.includes('SUMMARY:A\\,B\\;C'))
  assert.ok(ics.includes('UID:e1@nexemail'))
  assert.ok(ics.trimEnd().endsWith('END:VCALENDAR'))
})

test('空日历也有合法头尾', () => {
  const ics = toIcs([], { now: new Date(0) })
  assert.ok(ics.startsWith('BEGIN:VCALENDAR\r\n'))
  assert.ok(ics.endsWith('END:VCALENDAR\r\n'))
})
