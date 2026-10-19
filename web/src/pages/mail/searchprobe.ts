/**
 * 搜索索引的"活体探针"（纯逻辑部分）。
 *
 * 为什么需要它：本机实测过一台 Stalwart 对**确实匹配**的值返回空 `ids` 且不报任何错
 * （`canCalculateChanges:true`、方法层 ok）。这种假阴性在界面上长得和"没有匹配"一模一样，
 * 于是用户会以为邮件不存在。光靠"结果为空"没法区分，必须拿一条**必然应该命中**的词再问一次：
 * 从当前文件夹里真实存在的一封邮件取主题里的词，搜它；搜不到，就是索引不可用，而不是没有匹配。
 */

/** 常见前缀/停顿词不当作探针：它们几乎每封邮件都有，命中与否说明不了问题。 */
const STOP = new Set(['re', 'fw', 'fwd', 'aw', 'sv', 'the', 'and', 'for', 'you', 'your', 'with'])

/**
 * 从主题里挑一个探针词：去掉 Re:/Fwd: 这类前缀，取最长的一段连续字母/数字，
 * 长度不足 4 个字符就放弃（太短的词在全文索引里噪声太大）。
 * 返回 null 表示这封邮件不适合做探针，调用方应当换一封或放弃，而不是拿主题整串去搜。
 */
export function probeTokenFrom(subject: string | null | undefined): string | null {
  const raw = String(subject ?? '').trim()
  if (!raw) return null
  const stripped = raw.replace(/^((re|fw|fwd|aw|sv)\s*:\s*)+/i, '')
  const words = (stripped.match(/[\p{L}\p{N}]{4,}/gu) ?? []).filter((w) => !STOP.has(w.toLowerCase()))
  // 优先含有字母的词：纯数字（日期、编号）在全文索引里命中面太宽，证明力弱。
  // 没有字母词时才退回数字。
  const lettered = words.filter((w) => /\p{L}/u.test(w))
  const pool = lettered.length > 0 ? lettered : words
  let best: string | null = null
  for (const w of pool) {
    if (best === null || w.length > best.length) best = w
  }
  return best
}

/**
 * 探针的结论：只有在"文件夹里确实有邮件、且能用它自己的主题词搜到它"时，才认为搜索可用。
 * 这条函数存在的意义是把判定写成可测的纯逻辑，别让页面里出现"if (hits === 0) 报警"那种
 * 一句话散落逻辑——它还要被单元测试钉住边界。
 */
export function searchIndexVerdict(input: {
  /** 文件夹里有没有任何邮件（没有就无法证明索引坏了） */
  folderHasMail: boolean
  /** 从一封真实邮件的主题里挑出来的探针词（挑不出就不能判） */
  token: string | null
  /** 用这个探针词搜到的命中数 */
  hits: number
}): 'ok' | 'broken' | 'inconclusive' {
  if (!input.folderHasMail || !input.token) return 'inconclusive'
  return input.hits > 0 ? 'ok' : 'broken'
}
