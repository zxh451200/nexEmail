/**
 * 写信发送前的轻量检查（纯函数）。
 * 这里只判断“用户提到过附件”，命中后由界面弹确认让用户自己决定，不替用户拦截发送。
 */
const ATTACHMENT_HINT = /(附件|附上|见附|attach(?:ed|ment|ments)?|enclos(?:e|ed|ure))/i

export function mentionsAttachment(subject: string, body: string): boolean {
  return ATTACHMENT_HINT.test(`${subject}\n${body}`)
}

/** 去掉回复/转发前缀：判断“用户自己提到附件”时，Re:/Fwd: 只是邮件客户端加的壳 */
export function stripSubjectPrefixes(subject: string): string {
  return subject.replace(/^\s*(?:(?:re|fwd?)\s*:\s*)+/i, '')
}

/**
 * 发送前是否该提醒“忘了附件”。
 * 回复：主题是继承来的，只看用户自己写的正文；
 * 新邮件/转发：看剥掉前缀的主题与正文，转发还要看引用正文（原附件不会被转发带走）。
 */
export function shouldWarnMissingAttachment(opts: {
  subject: string
  body: string
  isReply: boolean
  quote?: string
}): boolean {
  const subject = opts.isReply ? '' : stripSubjectPrefixes(opts.subject)
  return mentionsAttachment(subject, `${opts.body}\n${opts.quote ?? ''}`)
}
