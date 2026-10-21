/**
 * 写信发送前的轻量检查（纯函数）。
 * 这里只判断“用户提到过附件”，命中后由界面弹确认让用户自己决定，不替用户拦截发送。
 */
const ATTACHMENT_HINT = /(附件|附上|见附|attach(?:ed|ment|ments)?|enclos(?:e|ed|ure))/i

export function mentionsAttachment(subject: string, body: string): boolean {
  return ATTACHMENT_HINT.test(`${subject}\n${body}`)
}
