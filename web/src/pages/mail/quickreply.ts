/**
 * 阅读区快速回复的载荷（纯函数）。
 * 只走现有 JMAP 发送链路：不新建后端接口，也不改 Stalwart。
 * 快速回复保持纯文本输入，发送时转义成 HTML；签名沿用发件身份，引用/附件仍走完整撰写框。
 */
import type { EmailAddress, Id } from './api.ts'
import type { DraftPayload } from './draft.ts'
import { appendSignature, signatureParts } from './signature.ts'
import { textToHtml } from './composebody.ts'

export interface QuickReplyInput {
  text: string
  subject?: string | null
  from: EmailAddress
  to: EmailAddress[]
  messageId?: string[] | null
  references?: string[] | null
  threadId?: Id | null
  draftsMailboxId: Id
  signature?: string | null
}

export function quickReplySubject(subject: string | null | undefined): string {
  const value = (subject ?? '').trim()
  if (!value) return 'Re:'
  return /^\s*re\s*:/i.test(value) ? value.replace(/^\s*re\s*:/i, 'Re:') : `Re: ${value}`
}

export function buildQuickReplyPayload(input: QuickReplyInput): DraftPayload {
  const htmlPartId = 'quick-html'
  const textPartId = 'quick-text'
  const signature = signatureParts(input.signature)
  const signed = appendSignature(textToHtml(input.text), input.text, signature, !!signature)
  const messageId = input.messageId ?? []
  return {
    subject: quickReplySubject(input.subject),
    from: [input.from],
    to: input.to,
    cc: [],
    bcc: [],
    htmlBodyPartId: htmlPartId,
    textBodyPartId: textPartId,
    bodyValues: {
      [htmlPartId]: { partId: htmlPartId, value: signed.html },
      [textPartId]: { partId: textPartId, value: signed.text },
    },
    mailboxIds: { [input.draftsMailboxId]: true },
    keywords: { '\\Seen': true, '\\Answered': true },
    attachments: [],
    inReplyTo: messageId,
    references: [...(input.references ?? []), ...messageId],
    threadId: input.threadId ?? null,
  }
}
