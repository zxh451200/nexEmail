import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseContactsCsv, parseCsv, toContactsCsv } from './contactsCsv.ts'
import type { MailContact } from './api.ts'

test('CSV 解析：引号、逗号、换行、BOM', () => {
  const rows = parseCsv('\uFEFFname,notes\r\n"A, B","第一行\n第二行"\r\nC,"说""好"""\r\n')
  assert.deepEqual(rows, [
    ['name', 'notes'],
    ['A, B', '第一行\n第二行'],
    ['C', '说"好"'],
  ])
})

test('联系人导入支持中英文表头并跳过空行', () => {
  const list = parseContactsCsv('姓名,邮箱,电话,公司,备注\n张三,zhang@example.test,123,甲公司,负责采购\n,,,,,,\n李四,,,乙公司,\n')
  assert.equal(list.length, 2)
  assert.deepEqual(list[0], { name: '张三', email: 'zhang@example.test', phone: '123', company: '甲公司', notes: '负责采购', shared: false })
  assert.equal(list[1].name, '李四')
})

test('联系人导出会转义并带 BOM/表头', () => {
  const rows = [{ id: '1', name: 'A, B', email: 'a@x', phone: '', company: 'C', notes: '说"好"', shared: false, mine: true }] as MailContact[]
  const csv = toContactsCsv(rows)
  assert.ok(csv.startsWith('\uFEFFname,email,phone,company,notes\r\n'))
  assert.ok(csv.includes('"A, B",a@x,,C,"说""好""'))
})
