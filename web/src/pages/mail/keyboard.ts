/**
 * 邮件列表快捷键的判定（纯函数）。
 * 只在非输入态、没有 Ctrl/Alt/Meta 修饰键时生效；Enter 交给 DataTable 的行本身，
 * 这里不抢，免得和行内按钮冲突。
 */
export type MailKeyAction =
  | 'next'
  | 'prev'
  | 'toggleSelect'
  | 'toggleSeen'
  | 'toggleFlag'
  | 'reply'
  | 'search'
  | 'close'

export interface MailKeyInput {
  key: string
  /** 焦点在输入框 / 文本域 / 下拉 / contenteditable 里 */
  editable?: boolean
  /** Ctrl / Alt / Meta 任一按下 */
  modified?: boolean
}

/** u 键的目标 seen 值：当前已读 → false（标未读），当前未读 → true（标已读） */
export function toggledSeen(currentSeen: boolean): boolean {
  return !currentSeen
}

export function mailKeyAction({ key, editable, modified }: MailKeyInput): MailKeyAction | null {
  if (editable || modified) return null
  switch (key) {
    case 'j':
      return 'next'
    case 'k':
      return 'prev'
    case 'x':
      return 'toggleSelect'
    case 'u':
      return 'toggleSeen'
    case 's':
      return 'toggleFlag'
    case 'r':
      return 'reply'
    case '/':
      return 'search'
    case 'Escape':
      return 'close'
    default:
      return null
  }
}
