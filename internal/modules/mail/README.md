# 邮箱模块（mail）交付说明

V1 = 企业内部自用邮箱 webmail。邮件协议、存储、MIME、DKIM/SPF/DMARC、反垃圾、MTA 重投**全部由外部 Stalwart Mail Server 承担**，本项目一行不改它的源码，只通过 HTTP 调它的 JMAP 接口。本模块只做三件事：JMAP 信封代理、账号开通与凭据、webmail 页面。

## 进程边界

```
浏览器（只有 NexAdmin 会话）
  → /api/v1/mail/jmap        代理：校验 accountId 归属 → 注入服务端保管的凭据 → 转发
  → /api/v1/mail/blob/...    附件流式中转（不经 JSON）
    Stalwart v0.16.x         JMAP / IMAP / SMTP / CalDAV / CardDAV / 存储
```

- 浏览器**不持有任何 Stalwart 凭据**。`GET /mail/session` 返回的是代理改写过的 session：`apiUrl/uploadUrl/downloadUrl` 指向本系统路径，`eventSourceUrl`/`webSocketUrl`/`authenticationUrl` 一律摘除（一期不做推送）。
- **数据面（webmail 用的 JMAP session/api/upload/download）只接受 Basic**：实测 `Bearer <邮箱口令>` 返回 401（0.16.26），所以代理向 `POST {base}/jmap/` 注入的是 Basic 头，凭据就是该邮箱自己那把口令（见「双轨凭据」）。session 里三个模板在真机上的形状：`apiUrl` = `/jmap/`、`uploadUrl` = `/jmap/upload/{accountId}/`、`downloadUrl` = `/jmap/download/{accountId}/{blobId}/{name}?accept={type}`，`eventSourceUrl` 存在但被代理摘除。
- Stalwart 私有管理对象（方法名 `x:` 前缀、能力 `urn:stalwart:jmap`）**不能从数据面到达**，代理直接 403。实测（0.16.26）普通用户拿不到 `urn:stalwart:jmap` 能力，也就是说上游自己就不把管理面暴露给数据面——代理的 403 因此不是「多此一举的防御」，而是与上游一致的**纵深防御**：两边都拒绝，任何一侧回归成放行也不会立刻变成提权路径。管理面调用集中在 `internal/mail/stalwart/`（Stalwart 0.x schema 的唯一接触点，升级只改这里）。
- 转发目标主机必须等于配置的 base，跨主机重定向一律拒绝。
- 管理面入口是 `POST {base}/jmap/`；`{base}/api` 实测一律 404（旧文档里写的 `/api` 是错的）。

## 环境变量

| 变量 | 必需 | 说明 |
|---|---|---|
| `NEXADMIN_MAIL_URL` | 是 | Stalwart 基址，例如 `https://mail.intranet`。没配时代理返回 503，不会静默连到别处 |
| `NEXADMIN_MAIL_ADMIN_USER` | 社区版走这条 | 管理面 Basic 用户名（管理员邮箱，如 `admin@corp.example`） |
| `NEXADMIN_MAIL_ADMIN_PASSWORD` | 社区版走这条 | 管理面 Basic 口令。**实测唯一可用的管理面凭据**：`x:ApiKey` 对象存在但 create 一律 notFound，自助创建 API key 这条路做不到，所以社区版只能用「管理员邮箱 + 口令」 |
| `NEXADMIN_MAIL_ADMIN_KEY` | 可选 | 管理面 API key（Bearer）。留着是给企业版或上游能创建 key 的场景；**只用于域/账号的开通**，绝不进入 webmail 请求路径，不会被任何接口返回，也不会写进日志 |
| `NEXADMIN_MAIL_SERVER_IP` | 可选 | 发信出口 IP，**只给「域名体检」的 PTR 项用**（反查要按 IP 拼 in-addr.arpa）。留空时 PTR 那一项明确报「未提供出口 IP，已跳过」，其余六项照查；它不参与 `Ready()` 判定，也不是凭据（可以出现在配置回显里）。放部署级而不是域表字段：出口 IP 属于这台站点，不属于某个域名 |

`NEXADMIN_MAIL_URL` 缺、或（`ADMIN_KEY` 与 `ADMIN_USER`+`ADMIN_PASSWORD`）两组管理凭据都没配时，邮箱能力整体报未配置。三种管理凭据都只出现在管理面请求头里：不返回给前端、不进日志（`internal/mail/stalwart` 的日志只记方法名与状态码）。

**管理员凭据必须来自「完成过 web 安装」的实例（2026-10-19 实测，别再试第三条路）**：只用 recovery mode 播种出来的 Stalwart，在正常模式下**没有任何管理员主体**，开通流程一定失败——

- recovery 管理员（`STALWART_RECOVERY_ADMIN` 那个身份）只存在于 recovery mode：同一把凭据在正常模式连 `GET /jmap/session` 都是 401。
- 普通账号的 `roles` 字段，**create 与 update 都会被规范化成 `{"@type":"User"}`**：写 `{administrator:true}`、`{"@type":"Administrator"}`、`{"e":true}`（`e` = `x:Role` 里的 System Administrator，453 项权限）全都丢掉，而且 update 时照样回 `updated`（成功的假象）。
- `x:Role/set` 的 `roleIds:{"<主体id>":true}` **写得进去也读得回来**，但成员照样 `forbidden`——角色成员不是管理面的授权入口。
- `x:Principal/*`、`x:Group/*` 是 `unknownMethod`；`x:ApiKey` create 一律 notFound；`stalwart.exe` 只有 `-c/-e/-i/-o`，没有建管理员的命令行。

对部署方是一句话：**生产那台 Stalwart 必须完成过正常的 web 安装（bootstrap）**，`NEXADMIN_MAIL_ADMIN_USER/PASSWORD` 填安装时创建的管理员；把 recovery 播种的实例当生产实例交出去，等于交付一个开不出邮箱的系统。
**但这是生产配置要求，不是验证限制**（2026-10-19 更正我自己写早的一条结论）：把 `NEXADMIN_MAIL_URL` 指到 recovery 端口、管理凭据填 recovery 管理员，**后端管理面这条链完整跑得通**——同一台 scratch 实例上实测走完「向导初始化 → 建域 `e2e.test` → 建邮箱行 → `POST /mailaccounts/:id/provision` 返回 `provisioned:true`（回读 `stalwartAccountId=e`、`stalwartDomainId=c`、`lastSyncAt` 有值）→ `POST .../passwords` 拿到一次性口令」，全程 200；随后 `GET /mail/accounts`、`GET /mail/session` 都正常，session 的 `apiUrl=/api/v1/mail/jmap`、`downloadUrl=/api/v1/mail/blob/{accountId}/{blobId}?type={type}&name={name}`，客户端的 `firstUsableAccount` + `accountIdFromSession` 在真实回包上挑出 `accountId="e"`。
**这条能力的边界要看 store（两处观测不同，别当通用结论）**：上面那次用的是**先前跑过正常模式**的 store，recovery 端口对普通账号也供数据面；而今晚在一份**只经 recovery 播种、从未进过正常模式**的新 store 上（域名 `p2.test`），普通账号打 `/jmap/session` 与 `POST /jmap/` 一律 `403 You do not have enough permissions`，只有 recovery 管理员能用管理对象。所以「把 URL 指到 recovery 端口就能验普通用户视角」这句不要照抄——要验普通用户的数据面，仍需一台正常模式实例。正常模式默认监听 8080，但**端口可以提前在 recovery 态改掉**（2026-10-23 实测，纠正此前「六种形状全被拒」的结论）：`x:NetworkListener/set` 的 `bind` 是 `Map<SocketAddr>`，序列化成 **set 形式** `{"127.0.0.1:18082": true}`（数组/索引 map/`{host,port}` 都会报 `Invalid key/value for object property ["bind"]`）；建出显式 listener 后重启正常模式，默认监听器不再补建（`defaults.rs` 只在 `count_object(NetworkListener)==0` 时建），于是只绑 18082，8080 留给本机其它服务。
**怎么在本机起一台「正常模式 + 可用普通账号」的实例（2026-10-20 实测走通，取代此前"只能靠人工安装"的结论）**：

1. `stalwart.exe -c cfg.json`（cfg.json 是数据存储定义，如 `{"@type":"Sqlite","path":"…/main.db"}`），**同时**设 `STALWART_HOSTNAME` 与 `STALWART_RECOVERY_ADMIN=admin:<自定口令>`（钉住管理员，免去一次性口令）；
2. 等 `/admin/` 返回 200（首次启动它会从 GitHub 下载 WebUI；下载成功才有管理界面）；
3. 用该管理员经**管理面 JMAP** 建域与账号即可（`x:Domain/set`、`x:Account/set` —— 这一态下它们可用；纯 bootstrap 态会被 `only allowed in bootstrap mode` 拒，而试图 `x:Bootstrap/set` 更新则恒回 `data store already initialized`，两条老路都不通）；
4. **停掉，去掉 `STALWART_RECOVERY_ADMIN` 再启同一份 store** → 正常模式：默认监听 8080 + 25/443/465/993/995/4190 全部起来，普通账号的**数据面可用**（用账号自己的 Basic 打 `/jmap/`）。8080 被占用时，在第 3 步顺手用上面的 `x:NetworkListener/set` 建一个 18082 的 HTTP listener，重启后只绑它（不用抢 8080）。
   注意：recovery/钉住的管理员**只在那一态有效**，正常模式下它 401（实测）。

**开通并发是已知限制**（没有自动测试覆盖）：`doProvision` 只在开头查一次「是否已开通」，两个并发请求可能都通过这项检查、各自去上游建号。末步落库现在要求恰好命中 1 行，所以第二个写会被拒——但它已经在上游建出了第二个账号，留下孤儿。彻底的修法是入口按账号加互斥/幂等键，并补上「失败时回收上游账号」；在那之前，**同一账号的开通必须由调用方串行化**（别并发点）。

## 上游实测事实（本地 Stalwart 0.16.26 社区版，2026-10-17，Windows 单机 + RocksDB）

逐条 create/get/update 回读得到，代码里 `internal/mail/stalwart/admin.go` 结尾有同一份记录。改集成层时以这张表为准，不要按 Stalwart 文档的「应该有」写。

| 项 | 实测结论 |
|---|---|
| 管理面入口 | `POST {base}/jmap/`；`{base}/api` 一律 404 |
| 管理面鉴权 | Basic（管理员邮箱+口令）可用；API key 无法自助创建（`x:ApiKey` create 一律 notFound） |
| 数据面鉴权 | 只接受 Basic，`Bearer <邮箱口令>` 返回 401 |
| 建账号 | `{"@type":"User","name":"<本地部分>","domainId":"<域 id>","credentials":{"0":{"@type":"Password","secret":<口令>}}}`；`email` 不是属性，`emailAddress` 由服务端派生且不可写，`domainId` 在 create 与 update **都必填** |
| 账号 id | 普通账号的管理对象 id **就等于**它的 JMAP accountId |
| 凭据条数 | **每账号只允许一把 Password**（第二条报 `Only one password credential is allowed.`）；`credentials` 是整 map 替换；置空后登录立刻 401 而邮箱保留 —— 这就是「停用不删号」的实现点 |
| 应用专用口令 | **社区版做不到**：`x:AppPassword` 的 create 四种字段组合全部 notFound。第三方客户端只能用邮箱口令本身 |
| 账号配额 | **设不了**：`quota` 报 Invalid property，`quotas` 的 map 键一律 Invalid key，`x:Quota` unknownMethod |
| SCIM | `/scim/v2/Users` 返回 403 `SCIM provisioning is only available in the Enterprise edition`，域对象上还有 `allowScimProvisioning:false` |
| 口令过期 | `credentials.0.expiresAt`（RFC3339）**写得进去也回读得到，但上游根本不强制**：实测把它设成两天前，邮箱仍能用 Basic 登录（200）。所以后台**显式拒绝** `expireDays>0` —— 接住这个值等于给管理员一个假的安全边界。要失效只有重置口令或停用邮箱两条路（都实测有效） |
| 域容量 | 同样设不了：`x:Domain` 的 `quota`/`quotas`/`diskQuota` 一律 `Invalid property`（账号级三条路也全堵，见上）。容量控制这一版只能靠外部磁盘配额 |
| DNS 记录权威来源 | `x:Domain/get` 的条目带 `dnsZoneFile`：里面是**可直接粘贴的完整记录**（两个 `v1-{algorithm}-{date}._domainkey` 的 DKIM TXT、SPF、MX、DMARC 等）。这就是「selector 到底填什么」的答案，不用猜也不用去 WebAdmin 翻——域名体检已经直接读它（见下一行 DKIM） |
| 发信身份 | `Identity/get` 会把主地址与**每个别名**各返回成一个 Identity（实测 m1 + aliasc 两条）。所以撰写框有 1 个以上身份时给出下拉选择，「以别名发信」是可用的；From 头随所选身份一起变，不会出现「身份是 A、显示是 B」。属性名是 `textSignature`（写成 `signature` 拿不到值） |
| DKIM | 建域时 Stalwart **自动生成** DKIM 密钥，selector 模板 `v{version}-{algorithm}-{date-%Y%m%d}`，日志里可见 `dkim.signature-created`。体检页不再要求人工抄这个值：`dkim_selector` **留空时**会用 `x:Domain/get` 的 `dnsZoneFile` 现解析（两个 selector 里优先 RSA，与多数检查工具一致），所以换密钥后不需要再改后台字段；**填了就以人工值为准**（管理员可能要查旧选择器），两条都解析不到才退回按 `default` 查 |
| 管理面隔离 | 普通用户拿不到 `urn:stalwart:jmap` 能力，管理面对数据面不可达。**但实测账号级 `accountCapabilities` 里带着 `urn:stalwart:jmap`**，所以只洗顶层 `capabilities` 会漏一半——代理把**任何一层**的 `urn:stalwart:*` 键都摘掉（`rewrite.go` 的 `scrubAbsoluteURLs`） |
| session 取址 | `GET {base}/.well-known/jmap` 实测 **307 跳到 `{base}/jmap/session`**；代理跟跳（同主机校验），两处都拿得到同一份文档 |
| 默认 HTTP 监听 | 装机后默认监听 **8080**。`STALWART_*` 环境变量改不动它；在 recovery 态用 `x:NetworkListener/set` 建显式 listener（`bind` 写成 `{"IP:端口": true}` 的 set 形式）再重启正常模式，就只绑自定义端口，默认 8080 不再补建 |

### 数据面写路径与查询的实测形状（2026-10-19 补，0.16.26 单机）

其中标 **正常模式** 的行是 2026-10-19 在一台**正常模式、已完成 bootstrap、有真实邮箱账号**（域名 probe.test）的实例上重测的；更早那批结论来自一台 bootstrap 模式、搜索/解析链坏掉的探针实例——**那台机器读出的「服务器行为」有三条是假的**（preview、正文读写、发信级联），下面已按新事实更正，并注明当初为什么错。改客户端前先读这张表：

| 项 | 实测结论 |
|---|---|
| `Email/query` 的 `position` | 必须是**整数**。按 RFC 8620 发字符串 `"0"` 会被整条拒掉：`invalidArguments: invalid type: string "0", expected i32`，界面表现是列表全空。`calculateTotal` 同理要**布尔**，发规范里的 `"total"` 一样被拒 |
| `Email/query` 的筛选条件名 | 认：`inMailbox` `inMailboxOtherThan` `inThread` `hasKeyword` `notKeyword` `all/some/noneInThreadHaveKeyword` `hasAttachment` `from` `to` `cc` `subject` `body` `text` `after` `before`。**不认**（→ 方法层 `unsupportedFilter`，整条 query 没有结果）：`unseen` `flagged` `attached` `isUnread` `keywords` `NOT`。所以「只看未读」只能写 `notKeyword:"\\Seen"` |
| `keywords` 写语义 | **整体替换**，不是 RFC 8621 说的增量合并：`Email/set.update.keywords:{"\\Seen":true}` 会把 `$flagged` 等其余关键字全抹掉。客户端必须先读当前表、算出完整目标表再发（`keywords.ts` 的 `applyKeywords`），拿不到底数就不发 |
| 关键字键名归一 | 写 `\Seen` 读回来是 **`$seen`**（`\Flagged`→`$flagged`、`\Answered`→`$answered`、`\Forwarded`→`$forwarded`、`\Draft`→`$draft`，`$Important`→`$important`；未知关键字如 `$spikeCustom` 原样保留）。**正常模式实测**：写 `{"\\Seen":true,"\\Flagged":true,"$spikeCustom":true}` → `Email/get` 读回 `{"$spikeCustom":true,"$flagged":true,"$seen":true}`。读侧两种名字都要认，否则**每封信都显示未读** |
| 关键字查询按哪种拼写匹配（**正常模式实测**） | `Email/query.filter.hasKeyword`/`notKeyword` **两种拼写都匹配、且大小写不敏感**：同一封存成 `$seen` 的信，`"\Seen"`、`"$seen"`、`"\seen"`、`"$Seen"` 四次查询命中同一批；`"\Flagged"` 与 `"$flagged"` 也是。结论：**客户端继续发 `\Seen` 是安全的，不需要猜存形**（当初这里只有推断，因为坏实例上一律 `serverUnavailable`） |
| 移动邮件 | **只有 `Email/set` 改 `mailboxIds` 真的能移动**（`mailboxIds` 也是整体替换，`{a:false,b:true}` 的结果就是 `{b:true}`）。`Mailbox/set` 三条路全废：顶层 `updateEmails` 被**完全忽略**（回 ok 且 `oldState==newState`，一封都没动，客户端读到的是「成功」）；`update:{邮箱:{updateEmails:[...]}}` 与 `addEmails` 都回 `notUpdated:{邮箱:{type:"invalidProperties",properties:[…]}}`（失败按**邮箱 id** 键，不是邮件 id） |
| `ifInState` 冲突 | **方法层** `["error",{type:"stateMismatch"}]`，不是对象级的 `notUpdated`；state 匹配时正常回 set 响应。`Email/set` 与 `Mailbox/set` 都一样 |
| 部分成功 | 一次 set 里 create/update/destroy 各自记账：`created.good` + `updated.x` + `notCreated.bad` + `notDestroyed.zzz` 可以同时出现，方法层照旧 ok。`notDestroyed` 是 `{id:{type:"notFound"}}` 对象，不是 id 数组；**乱写的 id 会被服务器改写后回传**（`zzzzzznotexist`→`jzzzznotexist`），所以判定只能按「目标 id 有没有出现在成功键里」，不要拿失败键名去对号 |
| 创建引用 | `created` 的值是 `{id,threadId,blobId,size}` 对象；`EmailSubmission/set.create.emailId:"#别名"` 可用；但 `Email/set.update` 里用 `#别名` 当键 **不支持**（`notUpdated:{"#n1":{type:"notFound"}}`）。别名只在**同一请求**内有效，跨请求引用必然 notFound——发信要「建草稿+投递」就得一批两发 |
| `Email/set.update` 只认两个属性（**正常模式实测**） | 逐属性试过：**只有 `keywords` 与 `mailboxIds` 改得动**（这两个还能同一批一起写）。其余一律 `notUpdated:{邮件id:{type:"invalidProperties",description:"Invalid property or value.",properties:["<属性名>"]}}`：`subject`、`sentAt`、`to`、`cc`、`from`、`inReplyTo`、`references`、`messageId`、`headers`、`bodyValues`、`bodyStructure` 全在其中。更关键的是**一个坏属性会让整条 update 不落**——把 `subject` 和 `keywords` 混在一张补丁里发，两个都没写进去（不是半写）。所以「编辑草稿」在这条服务器上不存在；`subject` 那一行以前只说了它一个属性，规则其实是一条 |
| 那草稿怎么改（**正常模式实测**） | **同一批里 `create` 新的 + `destroy` 旧的**：`created.neu.id` 与 `destroyed:[旧id]` 同时出现，旧的那封随后 `Email/get` 读不回来（在 `notFound` 里）。客户端 `saveDraft` 因此走 `draft.ts` 的 `draftRebuildSet`，调用点必须**采纳新 id**（下一次保存销毁的是这一版），并且串行发（两次同时在飞会各建一份、只销毁同一个旧 id ⇒ 草稿箱多出一封孤儿）。`ifInState` 仍然可以带在这批上（冲突是方法层 `stateMismatch`） |
| 回复的线程归属（**正常模式实测**） | create 时给的 `inReplyTo`/`references` **会被读回来**，而且服务器把它们写进导出的 MIME 头（`In-Reply-To:` / `References:` 逐字可见）——所以收件端的邮件客户端能正常成链。但是**服务器不给同线程的 `threadId`**：三种邮箱组合（都在 Drafts、根在 Inbox、都在 Inbox）实测回复各自拿到一个新的 threadId，等 3 秒也不变，`Email/query` 的 `inThread:<根>` 也只命中根那一封。结论：**列表的线程分组必须按 `references`/`inReplyTo` 自己合并**（`threads.ts`），`threadId` 只能当辅助键，`collapseThreads` 与 `Thread/get` 的计数都不可信 |
| `Mailbox/set.create` 的父级 | 带 `parentId:<账号id>` 或 `parentAccountId` 都被拒；**只给 `name` 可以建**（落在顶层）。所以「建子文件夹」这条路目前是断的，界面上没有入口也就不算隐藏 bug |
| 参数被拒的通道会换形状 | 同一个坏参数（`position:"0"`）**在一条多方法的请求里**回 HTTP 400 `notRequest`（拿不到 `expected i32` 那句文案），**单独发**才是方法级 `invalidArguments`。所以闸不能只认一种通道：真机 spike 里 A1 两种都算「被拒」，但走 400 时明确 Logf 说明文案没判到 |
| 级联参数（分两条路，别再混为一谈） | **`Email/set` 一侧**：引用不存在对象的级联（`onStateChangeDestroyEmail:["坏id"]`）**静默忽略**，主对象照旧回 `updated`，方法层 ok——这条由真机 spike 的 A8 每次重判，界面上不依赖它。**`EmailSubmission/set.create` 一侧（正常模式实测，推翻旧记录）**：**任何**级联字段都不接受，与引用的对象在不在、键怎么拼都无关——`onSuccessUpdateEmail` 的「邮件真实 id 键」「`#`+创建别名键」「二元数组形式」「只 mailboxIds」「只 keywords」「两者都给」六种写法**一律** `notCreated:{"sub":{"type":"invalidProperties","description":"Field could not be set.","properties":["onSuccessUpdateEmail"]}}`；`onSuccessDestroyEmail:[id]` 同样被拒，properties 换成 `["onSuccessDestroyEmail"]`。同一批里 `Email/set` create + `EmailSubmission/set` create 用 `#别名` 引用**是可以的**（被拒的只是级联字段，草稿照样建出来）。旧记录写的「级联引用不存在的对象时静默忽略，所以发信后靠级联搬草稿」是把 bootstrap 坏实例上**根本没跑通**的观测当成了服务器能力 |
| 发信后草稿去哪了（**正常模式实测**） | 只给 `{identityId, emailId}` 时提交**成功**：`created:{"sub":{"id":"…","sendAt":"2026-10-19T02:39:28Z","undoStatus":"final"}}`，方法层 ok，`undoStatus` **直接是 `final`（没有撤销窗口，旧记录以为的 pending 是错的）**。但**草稿不会自动离开 Drafts**：提交后 `Email/get` 草稿仍是 `mailboxIds:{"d":true}`，Sent 邮箱 `totalEmails` 仍是 0。所以「发出去并把草稿挪进已发送」只能**客户端自己补一刀 `Email/set.update` 改 `mailboxIds`**（移动只有这条路，见上面那行）。这也意味着发信按钮的成败与「草稿有没有搬走」是两次写，**两次都得判 `created`/`updated` 的键在不在**，不能只看没报错 |
| 投递状态（**正常模式实测**） | `EmailSubmission/get` 的 `deliveryStatus` **是有值的**，按收件人地址键，每项含 `delivered`/`smtpReply`/`displayed`：实测 `{"someone@probe.test":{"delivered":"no","smtpReply":"550 5.1.2 Mailbox does not exist.","displayed":"unknown"}}`——这台机器上 SMTP **真的尝试了**并拿到了拒绝原文。所以「发信后看不见结果」不是 Stalwart 的限制，只是以前没有能跑通的实例；外部可达性与 IP 信誉仍然只有部署方能测 |
| 草稿的 `$draft` 标记 | **把邮件放进 Drafts 邮箱不会让服务器加上 `$draft`**：不带 keywords 建进 `role:drafts` 的邮件，`Email/get` 读回 `keywords:{}`。也就是说草稿身份只由 `mailboxIds` 决定，客户端不写就没人写 |
| 列表摘要 `preview`（**正常模式实测，推翻旧记录**） | **`preview` 是真实可用的属性**：`Email/get` 不给 `properties` 时默认属性集里就有它，值是正文前缀纯文本（实测正文 `SUBPARTS-PLAIN-BODY` → `preview:"SUBPARTS-PLAIN-BODY"`）；显式把 `preview` 写进 `properties` 也照样回。旧记录「服务器不返回 preview / 非规范名被静默忽略」**作废**——那是在一台 bootstrap 模式、解析链坏掉的实例上读的（它 `Email/query` 一律 `serverUnavailable`，整条读路径都不可信），把坏实例的观测当成了服务器行为。列表页摘要列直接用它，不要再自己造 |
| 正文写入（**正常模式实测**） | `Email/set.create.bodyStructure` 的部件表字段名是 **`subParts`**，不是 `parts`。写成 `parts:` 时服务器**静默忽略**：建得出来、`size` 只有 300 多字节、`bodyStructure.subParts` 读回是**空数组**、导出的 MIME 是只有 boundary 行的空身体（`Content-Type: multipart/alternative; boundary="…"\r\n\r\n\r\n--…--\r\n`）——全程零报错，界面表现就是「草稿存进去正文没了」。**客户端原来发的**正是这两种形状**（`parts` + `blobId:<partId>`），等于草稿与发出的信一直没有正文；2026-10-19 已改成 `subParts` + `{partId, type}`（`web/src/pages/mail/draft.ts`）。真机 spike 的 A9 把两种形状都钉成了硬断言——把客户端改回 `parts` 会直接红（已用变异验证过：只改那一个键名，A9 立刻在 595/613/619 三处报错）。改成 `subParts:` 后同样的部件表就能拼出完整 MIME（两个 7bit 部件，text/plain 与 text/html 各一段）。inline 文本用 `{partId:"tp1", type:"text/plain"}` + **同请求**的 `bodyValues:{tp1:{value:"…"}}` 就行，不需要 blob；嵌套也对（`multipart/mixed` 的 `subParts` 里放一个 `multipart/alternative`，其 `subParts` 再用 partId+bodyValues） |
| 部件的 blobId 必须是真 blob（**正常模式实测**） | 附件部件的形状是 `{type:"application/octet-stream", blobId:<真 blobId>, size:<n>, name:"note.bin"}`，其中 blobId 必须由 `POST /jmap/upload/{accountId}/` 上传回来。把 partId 之类**假引用**当 blobId 写、而那个 blob 不存在时，create 直接失败：`notCreated:{"c":{"type":"invalidProperties","description":"Cannot set property.","properties":["bodyStructure/blobId"]}}`。要出 `Content-Disposition: attachment; filename="…"` **必须显式给部件写 `disposition:"attachment"`**；只给 `name` 时服务器输出的是 `Content-Type: application/octet-stream; name="note.bin"`，**没有 Content-Disposition**（第三方客户端就看不到附件条）。顶层 `Email/set.create` 直接给 `blobId`（整封 MIME 导入）这条路**不通**：三种写法（只 blobId、blobId+keywords、blobId+subject 覆盖）一律 `notCreated:{"c":{"type":"invalidProperties","description":"Invalid property or value.","properties":["blobId"]}}` |
| 正文读取（**正常模式实测**） | `bodyValues` 在这台服务器上**永远是 `{}`**——`fetchBodyValues:true` 配 `maxBodyValueBytes` 1MB、不给 `properties` 走默认属性集、显式只请求 `textBody+bodyValues`，三种取法都拿到空 map。**别把「读不到正文」当成实例毛病**：正文的出口是部件自带的 `blobId`。`textBody`/`htmlBody` 的每个部件都回真 `blobId`，用 `/jmap/download/{accountId}/{partBlobId}/body?accept=<该部件 type>` 直接拿到该部件正文（实测 200，text/plain 部件返回 `SUBPARTS-PLAIN-BODY`，text/html 部件返回 `<p>SUBPARTS-HTML-BODY</p>`）。部件实测形状：`{"partId":"1","blobId":"cen29qf…gey","size":19,"name":null,"type":"text/plain","charset":"utf-8","disposition":null,"cid":null,"language":null,"location":null}`。两个坑：partId 是**服务器分配的** `"1"`/`"2"`（我们 create 时写的 `tp1`/`hp1` 不回显，不能拿它去索引），外层 multipart 的 `bodyStructure.partId` 是 **null**。还有一个会骗人的坑：整封 MIME（消息级 `blobId`）里的文本部件是 `Content-Transfer-Encoding: base64`，**直接对原始 MIME 做正则找正文一定找不到中文**——要判正文在不在，得按部件 `blobId` 下载（那条返回的是解码后的文本）或看 `preview`。顺带保留一条早期记下的客户端 bug（已修，与实例无关）：`getEmails` 的 `maxBodyValueBytes` 默认值原本是 `0`，语义是「每个正文部件最多回这么多字节」，等于一边 `fetchBodyValues:true` 一边把正文清空——在任何按规范实现的服务器上都是空白正文，现已改成 2MB |
| 删除关键字怎么发 | 被取消的关键字要**显式发 `false`**，不要靠省略键。省略在实测的替换语义下确实是删掉，但在 RFC 8621 描述的合并语义下含义正好相反（= 保持原样）——靠省略就等于把正确性押在「厂商不走规范」上，上游哪天回归规范，取消标星/取消已读会静默失效而单测一条都不红。`applyKeywords` 现在两种语义下都正确。 |
| 上游错误详情会回显请求体 | 参数解析失败时上游直接回 HTTP 400 `urn:ietf:params:jmap:error:notRequest`，`detail` 里**原样带上整个请求 JSON**。凭据不在体里（Basic 头由代理注入），而且代理 `forward` 是原样流式转发、不把响应体写进日志（`internal/mail/jmap/handlers.go`），所以这份回显只回到发起者自己手里——但排查时**别把这类响应体贴进工单或日志**，里面是完整的草稿正文 |
| 轮询第一帧怎么发（`Email/changes` / `Mailbox/changes`） | **`sinceState` 为 null 时必须整个键省略**，真机四种回答实测如下：`{"sinceState":null}` → 方法层 `invalidArguments`「invalid type: null, expected a borrowed string」；`"init"` 与 `""` → `invalidArguments`「invalid JMAP State」；**省略该键** → 正常返回基线（`oldState:"n"`，并把**每个已有 id 列进 `created`**）；带上一次拿到的 `newState` → `created/updated/destroyed` 全空且 `newState` 不变。这条之前客户端写法是 `{ sinceState }`（null 直接进 JSON），于是**每次首帧和每次出错重试都必定抛错**，界面上表现为"永不自动刷新"，而 mock 全绿。规则与闸见 `web/src/pages/mail/changes.ts` + `changes.test.ts` + `live_proxy_test.go` 的「轮询」子测试 |
| `*\/changes` 的增量字段名 | 是 `created`，**不是 `new`**（RFC 8620 §5.1，真机回包一致）。`ChangesResult` 早期声明成 `new`，`e.new ?? []` 恒 undefined，结果是**新邮件到站永远判不出 changed**——只有已读/删除（走 `updated`）才碰得到刷新。mock 当时也返回 `created`，两边各自都"对"，拼起来才是哑的 |
| `methodCalls` 的 JSON 形状 | 上游只认**数组形式** `[["Mailbox/changes",{…},"c1"]]`；写成对象形式 `[{"method":…,"arguments":…}]` 整批 HTTP 400 `notRequest`（生产 `jmap.ts:171` 用的是数组形式，所以这条只坑探针脚本——今晚那版一次性探针就死在这里，一整轮"上游全 400"是仪器坏了，不是服务器行为） |


**2026-10-20 用上述配方起了一台正常模式实例，把原先"本机验不了"的几条一次量完**：

| 项 | 结论 |
| --- | --- |
| 搜索命中语义 | **可用**。对刚建的一封邮件，`text` / `subject` / `body` / `from` / `after` **全部命中**（此前 recovery store 上的空结果是那台机器索引没建好的假象）。客户端"搜索为空时的活体探针"因此在健康服务器上不会误报 |
| Sieve 激活是否生效 | **不生效**。`SieveScript/set` 的 `activate:[id]` 被接受且不报错，`SieveScript/get` 也**从不回 `active`**；实测把规则写成 `fileinto "Sieve靶"` 并激活后，经 SMTP 投一封带 `X-Verify` 的信，信落在**垃圾邮件**而不是靶邮箱 → 这条路在本版本上不可用，界面别做 |
| 普通用户数据面 | **可用**（正常模式下普通账号自己的 Basic 能打 `/jmap/`；recovery/钉住管理员在正常模式 401） |
| 三条真机闸 | 全部通过：`spike_test` A1–A11、`live_proxy_test` 七个子测试（含今晚新增的轮询与删邮箱保护）、`stalwart-shapes` 四条（客户端载荷真的落到上游） |
| React 层对真代理点检 | **完成并抓出一个真 bug**：见下一节 |

**仍未验的只剩一条**：**出站 25 端口的真实可达性与 IP 段信誉**（要真实外发，只有部署方能在目标网络验）。

**取证环境与教训（2026-10-19 补）**：上面标 **正常模式实测** 的行出自一台 `http://127.0.0.1:8080` 上的 Stalwart 0.16.26 社区版，正常模式、已完成 bootstrap、有真实邮箱账号（域名 probe.test，账号 spike@probe.test，accountId `b`，邮箱 id a=Inbox / d=Drafts / e=Sent）。而更早那台探针实例（卡在 bootstrap 模式、搜索/解析链坏掉、唯一账号没有邮件地址）上得出的三条「服务器行为」——**不返回 `preview`、正文读写不通、发信级联可用**——全部是**坏实例的观测**，本表已逐条更正，旧口径见各行括注。教训值得留着：读路径整体不可信的机器上，「服务器不返回 X」这类结论一概不成立，只能记成「这台机器验不了 X」。取证用的实例与脚本都是一次性临时资产，**跑完即删**（`D:\tmp\stwrk-normal\` 已于 2026-10-19 按要求清掉，包括它的 Sqlite store、`start1/start2.ps1`、各轮探针脚本与 `*.txt` 原始输出）——**别把那份目录当依赖**，要重建就按上面「环境与配方」那几行来：`stalwart.exe -c cfg.json`（`cfg.json` 就是存储定义，例如 `{"@type":"Sqlite","path":".../db/main.db"}`）→ recovery 模式（`STALWART_RECOVERY_MODE=true` + `STALWART_RECOVERY_ADMIN=<用户:口令>` + `STALWART_RECOVERY_MODE_PORT=18081`）里 `x:Domain/set` 建域、`x:Account/set` 建号 → 同一份 store 切正常模式；三条真机闸（`spike_test.go`、`live_proxy_test.go`、`web/src/pages/mail/stalwart-shapes.test.ts`）都只吃环境变量，指哪个端口都行（recovery 端口同时供管理与数据面，不必去抢 8080）。

**闸门现状与跑法**：`internal/mail/jmap/spike_test.go` 的 A9（正文读写 + preview + 关键字匹配拼写）与 A10（发信链路 + 级联被拒 + 投递状态）已经是**硬断言**，不再是 `t.Skipf`。A1–A8 覆盖 position/calculateTotal 类型、筛选条件名白名单、关键字整表不变式、`Email/set.mailboxIds` 移动、方法层 `stateMismatch`、一次 set 四类键并存、`created` 对象/`updated` null、`Email/set` 级联静默忽略。

真机上还有两条同组环境变量的闸，跑法一样、缺变量就显式 skip：

| 闸 | 它管的事 | 为什么单独一份 |
|---|---|---|
| `internal/mail/jmap/live_proxy_test.go` | **我们自己的代理**在真实上游前是否成立：session 三个模板改写成站内相对路径、`subParts` 载荷建出正文、**部件 blobId 能穿过 `/mail/blob/...` 下载回来且 Content-Type 透传**、附件上传/下载逐字节相同、`parts:` 那种被静默忽略的形状代理不替它圆场、`x:` 与 PushSubscription 在真实路由上仍 403、别人的 accountId/blob 一律 403、提交→搬草稿→读投递状态整条过代理、任何响应里都不出现邮箱口令 | 阅读区改成按部件取正文之后，这条通路是**新增依赖**；spike 打的是上游、handlers_test 打的是假上游，两边都覆盖不到「过真代理」这一段 |
| `web/src/pages/mail/stalwart-shapes.test.ts` | 用**客户端真发出去的那份载荷**（直接 import `draft.ts`）打真实例：正文落库、部件可下载、`bodyValues` 恒空、`preview` 有值、编辑走 create+destroy 重建、提交不带级联字段 | 测试自己搭载荷照不出客户端自己的写法——`parts:`、`onSuccess*`、内容 update 这三个把功能整片弄坏的缺陷，全是这条测法查出来的，spike 当时全绿 |

```
NEXADMIN_MAIL_URL=<base> NEXADMIN_MAIL_SPIKE_ACCOUNT=<id> NEXADMIN_MAIL_SPIKE_CRED=<地址:口令> \
  go test ./internal/mail/jmap/ -run TestSpike -v
```

`NEXADMIN_MAIL_URL` 是**不含 `/jmap/` 的 base**（测试自己拼 `SessionPath`，多写一段会得到 404）。A10 还要额外给 `NEXADMIN_MAIL_SPIKE_SEND=1` 才跑——它会真的投递一封邮件（收件人用本域一定不存在的本地部分，只产生退信），没给就显式 SKIP 并写明「跳过 ≠ 通过」；没配那三个环境变量时整条 spike 干净跳过。纪律不变：**不许**因为"环境不行"就把断言降级成 `t.Logf` 或删掉——那等于把已知风险伪装成已验证；环境确实不具备时只允许显式 SKIP，且文案要带上本机判定值。

顺带记着当年为什么补不上（免得有人以为再试一次本地重启就行）：这台 Windows 单机上能玩管理面对象的只有 **recovery mode**（`STALWART_RECOVERY_MODE=true` + `STALWART_RECOVERY_ADMIN=<用户:口令>` + `STALWART_RECOVERY_MODE_PORT=18081`）。**2026-10-19 更正一条我自己写保守了的结论**：recovery mode 不只供管理面，**它也供正常数据面**——`/jmap/session`、`Mailbox/get`、`Email/set`、blob 上传/下载全部在 18081 上跑通（先前「两轮观测互相矛盾」是被一台 bootstrap 实例的假象带偏的）。意义很实际：**复验这些闸不必去抢本机钉死的 8080**（正常模式的 HTTP 监听 `STALWART_*` 改不动，只能 `x:NetworkListener/set` 改 store 再重启），把 `NEXADMIN_MAIL_URL` 指到 recovery 端口就能跑，8080 留给开发机上本来就在跑的后台。

运行期可调项走「参数管理」（表 `sys_config`，改完即生效，无需重启）：

| key | 默认 | 作用 |
|---|---|---|
| `mail.max_attachment_mb` | 25 | 单个附件上限，超限在转发前拒绝 |
| `mail.blocked_extensions` | `exe,scr,js,vbs,jar,bat,cmd,com,lnk,iso,img,msi` | 危险扩展名黑名单，命中即拒，不外送 |
| `mail.request_timeout_sec` | 30 | 代理到 Stalwart 的超时 |

### 二期前置能力实测（2026-10-19，同一台 0.16.26 实例、recovery 端口 18082，由 recovery 管理员代跑普通账号 `b`）

只列结论，每条都是这一轮直接问上游问出来的（一次性脚本，跑完即删）。做二期前先读这张表，别按 JMAP 规范想象上游的行为。

| 能力 | 实测结论 |
|---|---|
| 子文件夹 | **能做**，此前「子文件夹做不了」的记录作废：`Mailbox/set.create` 的 `parentId` 既认同批 `#别名`，也认真 id，`Mailbox/get` 原样读回 `parentId`（`{id:k,name:"p2-根/子",parentId:"j"}`）。当初那条错结论的成因是探针把**账号 id** 当 parentId 传了 |
| 删除有子级的邮箱 | `Mailbox/set.destroy` 回 `notDestroyed:{父id:{type:"mailboxHasChild",description:"Mailbox has at least one children."}}`，同批里子级删掉了、父级仍拒。界面必须按「先删子、再删父」的顺序，且不能把这种父级当成删除成功 |
| `Mailbox/set.update.role` | **真改得动**：`role:"archive"` 写进去读回来就是 `archive`，改回 `null` 也生效。所以 role 不是只读展示字段——邮箱管理页要么允许改并解释语义，要么显式锁住，别只做前者的一半 |
| `inMailbox` 递归性 | **不递归**：信在子级 `l` 里，`Email/query.filter.inMailbox=父id` 回 `ids:[]`。「连同子文件夹一起看/一起搜」得由客户端先收集后代 id 再发 `inMailbox:[…]`（数组），上游不会替你做 |
| Sieve 写脚本 | 方法名是 `SieveScript/set`（`Sieve/set` 仍 `unknownMethod`）。create **只认 `{name, blobId}`**：带 `active` 直接 `notCreated:{sv:{type:"invalidProperties",properties:["active"]}}`。激活走顶层 `activate:["<id>"]`（也接受同批 `#别名`），`deactivate`、`destroy` 都接受且不报错 |
| Sieve 激活状态怎么读 | 读不到。`SieveScript/get` 即使显式要 `active`/`size`/`totalSize`，也只回 `{id,name,blobId}`；`activate` 调用前后 `newState` 都不变。**「过滤器真的生效了吗」这条在本机上无法证实**，要靠真实收到一封信看它落进哪个邮箱，或在正常模式实例上复验 |
| 邮件搜索 | **可用**（2026-10-20 在正常模式实例上复验）：`text`/`subject`/`body`/`from`/`after` 对刚建的那封邮件**全部命中**。此前 recovery store 上"一律 `ids:[]` 且零错误"是那台机器**索引没建好**的假象（见下方"取证环境与教训"）。`textBody` 与 `collation` 这两个**名字**确实不在白名单（`unsupportedFilter`），别用 |
| 普通账号数据面 | **正常模式下可用**（普通账号自己的 Basic 直接打 `/jmap/`）；recovery/钉住的管理员在正常模式下 401 |
| `Email/copy` | 同账号内复制被直接拒：`invalidArguments`「From accountId is equal to fromAccountId」。跨文件夹搬邮件仍然只有 `Email/set.mailboxIds` 一条路 |
| `inMailbox` 只认单值（2026-10-20 复测） | 给**数组**（哪怕只有一个元素）不是方法级错误，而是**整批 HTTP 400 `notRequest`**，`detail` 回显整个请求体。`inMailboxOtherThan` 反过来是接受数组的。所以「连同子文件夹一起看」只能一个邮箱发一条查询、客户端自己并结果，上游不会替你递归 |
| 删非空邮箱（2026-10-20 复测） | `notDestroyed:{id:{type:"mailboxHasEmail",description:"Mailbox is not empty."}}`——**上游不会顺带把信删掉**。删文件夹的正确顺序是：先把它与后代里每个邮箱的信删干净（`Email/query inMailbox=<单个 id>` 分页扫 → `Email/set.destroy`），再一轮一层删邮箱（`mailboxHasChild`）。两件事都在 `MailboxManager.onDelete` 里 |
| 探针自己的坑 | `methodCalls` 在这台上游只认**数组形式** `[["Mailbox/get",{…},"c1"]]`；写成 `[{"method":…,"arguments":…}]` 整批 HTTP 400 `notRequest`。第一轮探针就是因为这个把"上游全 400"误当成服务器行为 |

### 已落地的二期能力：文件夹管理（2026-10-19）

上面那张表里「子文件夹可做」成立之后才动手的。代码在三处，各自的职责不要混：

| 位置 | 承担什么 |
|---|---|
| `web/src/pages/mail/folders.ts` | 纯逻辑：`childrenOf` / `descendantsOf`（后序）/ `destroyRounds`（**一轮一层**，因为同批先删子级救不了父级）/ `mailboxScopeIds`（`inMailbox` 不递归，查子树要自己带齐后代 id）/ `subtreeEmailCount` / `folderLabel` / `normalizeMailboxName`。闸：`folders.test.ts`（9 条，含"一轮全删"这个子——它必须且只让分层那条变红） |
| `web/src/pages/mail/jmap.ts` 的 `createMailbox` / `renameMailbox` / `destroyMailboxes` | 只有上游形状：create 发 `{name, parentId, role:null, sortOrder}`，判定走 `createdIdOf` / `setWriteFailed`（**判键不判真值**，`updated:{id:null}` 才是成功）；destroy 走 `destroyOutcome`——请求里的 id **必须出现在 `destroyed` 里才算删掉**，`notDestroyed` 或两边都没有的一律算失败（后者给 `jmap/missing-destroyed-entry`）。这一条是给「ok 但一封没动」那类静默忽略兜底的，清邮件（Email/set.destroy）与删邮箱（Mailbox/set.destroy）共用同一判据 |
| `web/src/pages/mail/paging.ts` | `collectPagedIds`：删文件夹前把邮箱里的信全扫出来时用的分页循环。**唯一会批量销毁数据的路径**，所以把循环从 I/O 里抠出来，用假分页器在 node 里穷举边界（整页/短页/触顶/重复 id/中途抛错）——中途失败必须整体 reject，`truncated` 必须能让调用方停下来说"没扫全"。闸：`paging.test.ts`（7 条，两个负控制分别让"满页就停"和"触顶不说"变红） |
| `web/src/pages/mail/MailboxManager.tsx` | 界面：`MailboxRail` 底部的「文件夹管理」入口，新建（父级用**下拉**，不让人敲 id——当初误判「子文件夹做不了」就是因为把账号 id 当 parentId 传）、行内改名、删除前报「连同 N 封邮件」。有 `role` 的系统邮箱不在这里管理 |

`mail.mock.ts` 同步补了实测形状：`parentId` 支持同批 `#别名` 与真 id、父级不存在记进 `notCreated`、`destroy` 真的实现了并演 `mailboxHasChild`（**同一批里子级删了父级照样拒**）与 `mailboxHasEmail`（**非空邮箱删不掉**，以前 mock 会"顺手把信也删了"，等于替上游圆场）。删除流程因此是「先清邮件、再一轮一层删邮箱」，确认框**不再报封数**（那个数字只能来自缓存里的 `totalEmails`，轮询只告诉你有变化，拿它承诺当下事实一定会说谎），真实数字等删完再报。

**界面刻意不做的三件事**（不是漏了）：① 有 `role` 的系统邮箱不进管理列表——删掉收件箱会把默认视图整个弄坏；② 不暴露 `role` 的写入口——上游确实允许改（实测写 `archive` 读回就是 `archive`），但它会改变客户端的系统视图语义，要不要开放得产品拍板，不该顺手放出去；③ **「连同子文件夹一起看」已经提供**（2026-10-20 落地）：`inMailbox` 只认单值，所以是对范围内每个邮箱各发一条查询、客户端合并分页，范围上限 20 个邮箱，详见「二期：含子文件夹视图」一节。

**两处 mock 自己撒谎、被真机闸/负控制抓出来的例子，留着当教材**：① `Mailbox/set.update` 恒回 `updated:{}`，客户端据此把一次真改名读成 `missing-updated-entry`；② 新加的"非空不许删"守卫第一版直接在 email 顶层找 `mailboxIds`，而 mock 的信是 `MockEmail`（在 `.fields` 里）——守卫于是从不触发，把真机必拒的删除在本地演成了成功。两次都是**先有一条对着真上游的闸或一次负控制**才暴露，不是靠读代码看出来的。

非空邮箱的拒绝形态**已经实测**：`notDestroyed:{id:{type:"mailboxHasEmail",description:"Mailbox is not empty."}}`，所以删除流程是「先清邮件、再一轮一层删邮箱」，不是「删邮箱顺带删信」。对着真实代理的肉眼确认仍卡在「需要一台普通账号能用数据面的正常模式实例（要占 8080）」，见上面第 41–43 行那段。

**mock 模式下已经点过的（2026-10-19，Playwright + 真 DOM 事件驱动）**：新建顶层夹、按父级下拉建子夹（列表出现 `父 / 子`、侧栏按 `parentId` 缩进 16px）、改名（toast「已改名为…」）、删除有子级的父夹（确认框 → 一轮一层删干净、侧栏同步消失）。这一轮**顺带抓出 mock 自己的一个契约洞**：`Mailbox/set` 的 `update` 分支恒回 `updated:{}`，于是客户端按"成功键里有没有我改的那个 id"判定时把一次**真的改名**读成 `jmap/missing-updated-entry` —— 判定口径没错，是第二份契约漏了键，已补（`updated[id] = null`）。
同一套驱动也给轮询修复做了**负控制**：把 `changesArgs` 改回发 `sinceState:null`，页面立刻弹「邮件同步中断，已改为重新加载完整列表」；修复版则是第一帧 `hasKey=false`、后续帧带 `"s1"/"s2"` 真 state、无提示。也就是说这两条浏览器结论不是空跑出来的。

### 二期：含子文件夹视图（2026-10-20 落地）

- 起因：`inMailbox` **只认单值**（给数组是整批 400），上游不替你做递归，所以「连同子文件夹一起看」只能一个邮箱发一条查询。
- 做法：`folders.ts` 的 `subtreeScopeIds` 给出「自己 + 后代」的范围（**上限 20 个邮箱**，超出就**不提供这个视图**，绝不悄悄只合并前几个）；打开后对范围内每个邮箱各查一页（`limit = page × 每页条数`），合并去重、客户端按 `receivedAt` 排序再切页。
- 诚实边界：分页的 `total` 是各邮箱 total 之和——同一封邮件若同时在多个被选中的邮箱里会略偏大，界面不承诺绝对精确；排序与分页都在客户端，深分页时每条查询的 limit 会随页码变大（上限受页大小与页码约束）。
- 只在当前文件夹**确有子文件夹**时显示「含子文件夹」开关；换文件夹/换账号自动关掉。
- 闸：`folders.test.ts` 的 `subtreeScopeIds`（范围/上限/旁支）；浏览器验证看的是**线上载荷**——打开开关后确实对 `mb-inbox`、`mb-projects`、新建子夹各发了一条 `Email/query`，关闭后恢复单条。

### 二期：搜索（已落地部分 + 一条自我诊断）

- 现有搜索走 `Email/query.filter.text`（白名单内），高级筛选复用同一组条件：`from` / `after` / `before` / `notKeyword:\Seen` / `hasAttachment`；摘要用服务器返回的 `preview`。
- **结果为空时不要直接说"没有匹配"**：本机实测过一台 Stalwart 对确实匹配的值回空 `ids` 且零错误（假阴性），这和"真没有邮件"长得一模一样。所以客户端在"搜索无结果且文件夹非空"时做一次**活体探针**：取本文件夹里真实存在的一封邮件，用其主题里最长的字母词再搜一次；搜不到才提示「这台服务器的搜索索引可能尚未建好」。每个 (账号, 文件夹) 只探一次，探针失败不打扰用户。
- 纯逻辑在 `web/src/pages/mail/searchprobe.ts`（`probeTokenFrom` / `searchIndexVerdict`），闸在 `searchprobe.test.ts`；浏览器负控制：把 mock 的全文搜索改成恒空，提示条立刻出现，恢复后消失。
- 命中语义已在正常模式实例上验过（`text/subject/body/from/after` 全命中）。**高亮**：协议不给命中位置，所以只在已拿到的主题/摘要里按**字面**找关键词（`highlight.ts` 的 `splitHighlight`，大小写不敏感、regex 元字符不生效、无命中不标），闸在 `highlight.test.ts`；浏览器正负控制：搜「排期」出现 1 个 `<mark>`，搜不存在的词 0 个。

### 三期前置：日历 / 联系人 / 配额 的数据面形状（2026-10-21 实测，正常模式 + 普通账号）

会话的 `capabilities` 里如实 advertise 了：`calendars`、`contacts`、`quota`、`principals`、`filenode`、`sieve`、`emailpush`、`webpush-vapid`、`websocket`（账号级还多 `mail:share` 与 `urn:stalwart:jmap`——后者由代理的 session 改写摘掉）。

| 对象 | 实测结论 |
| --- | --- |
| Calendar | 每个账号自带一个默认日历（名字形如 `Stalwart Calendar (user@domain)`，`isDefault:true`）。`Calendar/get` 回 `id/name/description/color/sortOrder/isSubscribed/isVisible/isDefault/includeInAvailability/defaultAlertsWithTime…` |
| CalendarEvent 建 | `CalendarEvent/set.create` 可用：`{"@type":"Event", calendarIds:{<id>:true}, title, start:"YYYY-MM-DDTHH:MM:SS", duration:"PT1H", timeZone:"Asia/Shanghai"}` → 回 `created.{alias}.id`；读回带 `uid`、`updated`、`calendarIds` |
| 事件字段的**名字** | `participants`（JSContact 形状）**可建可读回**；重复规则是 **`recurrenceRule`（单数，对象）**，写成 `recurrenceRules`（复数数组）会被 `notCreated.invalidProperties` 拒——这与 RFC 9553 的复数写法不同，**按这台服务器的实况写** |
| CalendarEvent 查询 | `CalendarEvent/query` 可用；`filter:{after,before}` 的时间窗命中（实测 `after:2026-11-01T00:00:00Z` + `before:2026-12-01T00:00:00Z` 返回了窗口内的事件） |
| 联系人 | 每个账号自带一个默认地址簿。`ContactCard/set.create` 用 `{addressBookIds, "@type":"Card", name:{full}, emails:[{address}], phones:[{number}]}` 能建成功，但 **`ContactCard/get` 即使显式请求也只回 `id/name/addressBookIds`——`emails`/`phones` 不见了**（疑似与 `parts` 那类"收下但丢掉"同源，未逐字段排查）；`organization` 直接被 `invalidProperties` 拒 |
| ContactCard 查询 | `filter:{}` 返回全部 id；`filter:{text}` 与 `filter:{name}` 在实测的两张卡上**都返回空**——筛选名或索引待查，做联系人界面前必须先钉死这一点 |
| Quota | `Quota/get` 回 **空列表**（社区版没有可读的配额对象），与后台"配额只是本地台账"的结论一致 |

**结论**：日历的读/建/查已经可用，字段名有几处反直觉（`recurrenceRule` 单数、`participants` 形状），做界面时照上表；**联系人的邮箱/电话字段存了读不回，不能当真**——要么先查清正确属性名，要么界面只展示能读回的字段；配额不可用。

### 三期：日历页（2026-10-21 落地，范围刻意很小）

- 路由 `/mail/calendar`（`perm: mail:use`，菜单图标 `CalendarDays`）：列出**未来 30 天**的日程，按天分组、按开始时间排序。
- 新建事件：标题 + 日期 + 开始时间 + 时长（30 分钟 / 1 / 2 小时 / 整天）；写进**默认日历**，`timeZone` 用浏览器本地时区，`start` 发墙上时间（与实测一致）。
- 能力门控：session 没有 `urn:ietf:params:jmap:calendars` 就显示"这台服务器没有提供日历能力"，不硬拼。
- **不做**（不是漏了）：编辑、删除、提醒、参与人写回、重复规则编辑——这些都没在真实服务器上验证过；界面上有一句明说。`recurrenceRule` 只做**展示**（有就显示一个重复标记）。
- 纯逻辑（时长解析、按天分组、时间标签、表单校验、日历名挑选）在 `calendarView.ts`，闸在 `calendar.test.ts`（7 条）；JMAP 调用在 `calendar.ts`，能力 URN 由 `jmap.ts` 的 `METHOD_CAP` 映射。mock 补了 `Calendar/get`、`CalendarEvent/query|get|set`，并**照演**"复数 `recurrenceRules` 被拒"这条实测行为。
- 浏览器验证（mock）：页面渲染出种子事件（周会 10:00–11:00，默认日历 · Asia/Shanghai）、新建事件后列表立刻出现、零 pageerror。
- **2026-10-21 补测后扩展**：`CalendarEvent/set` 的 **update（改 title/start/duration）与 destroy 都实测可用**（改后读回即新值、删后 get 回 notFound）；`Calendar/set.create` 能建第二个日历，`Calendar/get` 会列出全部。所以界面补了**编辑与删除**（含确认框），`scopeNote` 也改成"参与人/提醒/重复规则编辑尚未验证"。

  多日历也已落到界面：创建表单在**有多个日历时**给出目标日历下拉（只有一个时仍显示"会写进默认日历：…"这句）；列表每行显示所属日历名。浏览器验证：下拉里有「默认日历 / 工作日历」，选工作日历建事件后列表显示「工作日历 · …」。

  另加了**月视图**（列表 ↔ 月历切换）：纯前端 6×7 网格（周日起始、上下月灰显、每格最多两条事件 + “还有 N 个”），查询窗口随视图切换（列表=未来 30 天，月历=整月）。纯逻辑 `monthMatrix`/`monthRange` 在 `calendarView.ts`，闸在 `calendar.test.ts`；浏览器验证：月视图 42 个日格、事件落在 22 日显示「10:00 周会」、切上月标题变 2026年9月。

  **2026-10-23 增强**：周视图（周日起始 7 列、上一周/下一周）与导出 `.ics`（UTC 的 `DTSTART/DTEND`、VCALENDAR/VEVENT；重复规则目前只展示、不展开成 RRULE）。纯逻辑在 `calendarView.ts` 的 `weekDays/weekRange` 与 `calendarIcs.ts`，闸在 `calendar.test.ts`、`calendarIcs.test.ts`；浏览器验证：周视图 7 个日列、导出文件含合法 VCALENDAR/VEVENT。

  **事件时间按自己的 `timeZone` 换算**：`start` 是墙上时间，以前直接 `Date.parse` 会当成浏览器本地时间——别的时区创建的事件会整体偏几小时。现在 `eventStart` 用 Intl 反解目标时区的偏移再换算（`calendarView.ts`），无 `timeZone` 时按 RFC 8984 解释为本地时间；DST 切换那一小时是这套反解法的固有近似，已在代码里注明。闸：`calendar.test.ts` 的「上海 vs UTC 差 8 小时」「无时区/非法时区兜底」等。
- **联系人仍是硬阻塞**：`ContactCard/set.create` 带 `emails`/`phones` 能建成功，`ContactCard/get`（默认或显式 `properties`）**都不回这两个字段**；`update {emails}` 也回 `updated:{id:null}` 但读回依旧没有；换 `emailAddresses` 键直接被 `invalidProperties` 拒。→ **在这版服务器上，联系人的邮箱/电话存了读不回，不能做"可编辑联系人"**；要么先查清服务器认的属性（或等上游修复），要么界面只做能读回的名字。

  **2026-10-21 二轮探针（把"是不是写法不对"彻底排掉）**：`emails` 的四种写法（带/不带 `@type` 的对象、字符串数组、emails+phones 混合）**全部 `created` 成功**，但读回时：默认属性集只给 `name/@type/version/addressBookIds`，显式 `properties:["emails","phones"]` 与 `properties:["*"]` **都只回 `id`**（连 `name` 也不回了）——也就是说这台服务器的 `ContactCard/get` 对 `properties` 的处理本身就不完整，且 email/phone 根本不出现在任何读回里。`update {emails}` 照样回 `updated:{id:null}`、读回仍旧没有；`ContactCard/query` 的 `filter:{}` 正常，`filter:{text}`/`{name}` 恒空。**结论：这是服务器侧限制（此版本），客户端无法绕过——联系人不做，直到上游修复或给出可用属性名。**

## 目录同步（走管理面对象，不再走 SCIM）

**SCIM 实测是企业版专属**：本地 0.16.26 社区版上 `GET /scim/v2/Users` 就返回 403 `SCIM provisioning is only available in the Enterprise edition`（写操作根本没机会走到），域对象上还带 `allowScimProvisioning:false`。所以目录同步**不能**依赖 SCIM，现在改成直接操作管理面对象（`x:Account` 的 `credentials`）：

- **停用 = 清空 `credentials` 整 map**（实测置空后 Basic 立刻 401，邮箱与邮件保留）；**启用 = 把本地加密保管的那把口令写回**（`secret` 列，主密钥 `NEXADMIN_SECRET_KEY`）。这两步都是幂等的整 map 替换，可反复重放。
- **代价必须讲清楚**：社区版每账号只有一把口令，webmail 与第三方客户端共用它，所以**停用一个用户的邮箱会同时让他在 Outlook/手机邮件 App 上的登录失败**，启用后又要重新填回新口令。这是社区版的限制，不是 bug，也不是配置漏项。
- 账号从未开通（本地没有 `mailaccount` 行 / 没有凭据密文）时静默跳过，但**跳过要留痕**，否则排查时看不到「到底有没有轮到它」。
- **只处理已经有 `mailaccount` 行的用户**。新建 NexAdmin 用户不等于新建邮箱——否则每个机器人/只读账号都会凭空长出一个邮箱。
- 用户被删除 → 本地行与 Stalwart 账号一起**停用，不删号**。删 principal 会连带销毁邮箱里的邮件，那必须是人的决定。
- 推送失败落 `mail_sync_log`（目录同步那一类是 `kind="principal"`，早期叫 `scim`，随 SCIM 一起改名了），由 ticker 补偿器重试到成功或达到上限（`attempts` 到顶后不再被扫描）。补偿走「条件更新抢占」，多实例同时到点也只有一个会处理同一条记录——这条语义内存假件证明不了，已在真库上跑过（见「真库闸门」）。
- 事件总线队列满即丢，所以同步只是加速器；正确性靠「以本地状态为准 + 日志补偿」。
- 未配置管理面凭据时整条链路静默跳过，把它当可选能力，不要当已验证的前提。

## 权限码

`mail:view`（读 session/邮箱列表/附件）、`mail:use`（JMAP 调用与上传、收件人补全）、`maildomain:*`（域名与体检）、`mailaccount:*`（账号开通、口令与别名）。菜单由 `internal/modules/mail/seed.go` 幂等种入，其他角色到「角色管理」分配。

页面按**它实际会打的路由**要权限，不按「看起来属于邮箱」：

- `/#/mail` 每次刷新都要 `POST /mail/jmap`，所以菜单 perm 是 `mail:use`。给它 `mail:view` 的角色进来看到的是一片空白（读邮件也是走那个入口），这是当初配错权限最容易踩的坑。
- `/#/mail/setup` 只读 `GET /mail/session` → `mail:view` 够。
- `/#/mail/check` 打的是 `/maildomains` 与 `/maildomains/:id/check` → `maildomain:list`；「开始体检」按钮另用 `Can perm="maildomain:edit"` 包裹，只有 list 的人能看上次结果、不能重跑（重跑会打外部 DNS 并落库）。
- 收件人补全走 `GET /mail/recipients`（`mail:use`），**不走后台 `GET /users`**：后者要 `user:list`，而「能把邮件发给同事」不该以「能翻后台用户表」为前提。它只回 `{email, displayName}`，且只列本租户已启用、已开通的邮箱；搜索词里的 `%`、`_` 与 `\` 会被丢掉（否则输入一个 `%` 等于导出全租户地址，而 MySQL 还会把 `\` 当 LIKE 的转义符）。

菜单种子按 code 幂等、**已存在的行不改**（`core/seed` 的约定，后台改过的配置不能被启动时覆盖）。所以如果某个库是在这版权限口径之前种过菜单的，`/mail` 那行的 perm 还停在 `mail:view`：菜单看得见、点进去列表是空的（数据面要 `mail:use`）。这属于数据，去后台「菜单管理」把权限码改掉即可，别改 `seed.go` 去硬覆盖。界面这边已经不再帮着瞒：`GET /mail/accounts` 只要 `mail:view` 就能过，所以人确实进得来，随后 `Mailbox/get`/`Email/query` 全 403——现在这种情形明说「没有使用网页邮箱的权限或还没绑定邮箱，请联系管理员…然后点刷新」（`keywords.ts` 的 `dataPlaneFailureText`），不会再显示成「这里空空如也」让人以为邮箱是空的。注意要同时判 `mailboxesQ` 与 `queryQ` 两条查询的错误：403 先打在 `Mailbox/get` 上，那时还没选到邮箱、`Email/query` 根本没启用，只看后者等于没改。

**三条页面各是顶层菜单行**（`/mail`→`mail:use`、`/mail/setup`→`mail:view`、`/mail/check`→`maildomain:list`），别挂回 `/mail` 下面：前端 `buildMenuFromServer` 只渲染 dir→leaf 两层，而 `/mail` 这行是 `type=menu`，挂在它下面的子页**连超管侧边栏都不出现**（真机验过：只有 `maildomain:list` 的角色因此彻底没有体检入口，页面只能直链进）。空库跑完向导后查 `sys_menu`，这三行 `parent_id` 应当都是 0。

**客户端能自带的 `accountId` 有三个入口，三个都要过归属校验，也都要有闸**：`POST /mail/jmap`（方法调用里的**每一个** accountId，且必须落到同一把凭据）、`GET /mail/session?accountId=`、`POST|GET /mail/blob/:accountId[...]`（上传与下载都直接吃 URL 里的 id）。判定都走 `CredentialFor(ctx, userID, accountID)`，它是**按 user_id 与 account_id 一起查台账**的（不是先取凭据再比归属），拒绝文案统一、不区分「不存在/不属于你/已停用/未开通」，免得这个接口变成账号存在性探测器。闸在 `internal/mail/jmap/handlers_test.go`：`TestCallOwnershipGate`、`TestSessionRejectsForeignAccountID`、`TestBlobRoutesEnforceOwnership`，三条都做过变异复核——把 handler 里的调用者 id 换掉，属主那半会红；把归属校验绕过（用别人的属主 id 去换凭据），越权那半会红并回出 200 与**别人邮箱改写后的端点**，正是这条闸要拦的泄漏。假 resolver 要能表达「这个 accountId 存在但属于别人」（`scopedResolver`），否则 `fakeResolver` 那种「只按 userID 一刀切」的演法删掉归属校验也不会红。

**403 有两种，只有一种该说「没权限」**：`GET /mail/session` 遇到「这个账号还没绑定邮箱」回 `error.no_mailbox_bound`（说的是调用者自己，可以直接给出下一步），其余失败（越权、库出错）保持笼统 `error.forbidden`。判据是 picker 明确给的 `ErrNoMailbox`——不能写成「`picked == ""` 就算没邮箱」，越权与失败也带空 id，那样会把权限问题误报成「你没邮箱」；这条正是被自己的测试抓出来的。

**别名（`GET/POST/DELETE /mailaccounts/:id/aliases[/:aid]`）走**锁住账号行 → 算全量列表 → 先推上游成功、才改本地台账**的顺序：上游是整数组替换语义，反过来会留下一个永远收不到信的别名，台账就不可信了；两个并发新增如果不串行，后推的那份会少一项。`FOR UPDATE` 会横跨一次上游 HTTP 调用（秒级），这是刻意的取舍——宁可慢，也不要丢别名。上游成功而本地写失败时留一条 `mail_sync_log(kind="alias", target="alias:<账号ID>")`，补偿动作是**整表重推**（`ReconcileAliases`），一次就收敛两种漂移方向。别名长度上限 255，与列宽一致。


## 后端拒绝文案的口径（AGENTS.md §3）

邮箱两个模块的用户可见拒绝原因**全部走 i18n key**，文案只在 `config/locales/{zh-CN,en-US}.yaml` 的 `error:` 段存一份（24 个：`alias_*`、`password_*`、`mail_not_configured`、`upstream_failed` 带 `%s` 等）。**不要再写 `response.Xxx("error.conflict").WithMsg("中文")`**：`WithMsg` 会顶掉本地化结果（`core/response/errors.go` 的 `message()` 见 Msg 非空就直接用），英文会话的管理员会收到一句中文——这正是 2026-10-19 之前 26 处的状态。带动态细节的用位置参数（`response.Unavailable("error.upstream_failed", safeText(err, secrets...))`，框架是 `fmt.Sprintf`，不是 `{{var}}`）。

两条纪律，都有对应的红：

- **YAML 里含冒号的值必须加引号**。裸冒号会让整个语言包解析失败（`mapping values are not allowed in this context`），而 Go 编译照样过、应用启动才炸。测试进程加载真字典（`internal/modules/mailaccount/i18n_test.go` 的 TestMain），所以这种错在 `go test` 就红。
- **用例断的是渲染后的句子，不是 key**。服务层契约是 key（`*response.Error`），但「这句话有没有讲清原因和下一步」只有在渲染后才成立；`errKey()` 比 key、`renderedMsg()` 比句子，两个都要。谁改了 key 名忘了补字典，会红在那句人话上（实测：从 `zh-CN.yaml` 删一条 → `文案要说明邮箱已停用，实际 "error.password_disabled"`）。

例外，刻意保留的两种：`alias.go` 的 `pushAliases` 在上游失败时回**通用** `error.unavailable` + `Wrap(err)`（明细只进日志）——那条路上没走 `safeText`，改成回显就是在没有打码保证的前提下扩大上游文本外泄面；`NotConfiguredMsg` 常量只给启动日志用，同一句话的**用户可见**版本只在字典里，前端 parity 闸钉了两者相等。框架区的两个例外不在我们手里：`core/middleware/ratelimit.go` 的 429 仍是 `WithMsg` 硬码中文；`i18n check` 另报 4 条 `settings.security.*_one/_other`（框架自带字典的复数形式，该命令只提示）。

前端 `mailaccount/contract.ts` 的镜像表 + 两道 mock 必须跟字典同步，由一条三方 parity 闸守着：后端字典 ↔ 后端 Go 里在用的 key ↔ 前端镜像表，三份清单各自现取，不许手抄名单（手抄清单是第二份拷贝，少抄一项就变假闸，本项目已经为此红过一次）。

### 客户端路径归一化（2026-10-20 真代理点检时发现并修掉）

代理在 session 里把 `apiUrl/uploadUrl/downloadUrl` 改写成本站路径（`/api/v1/mail/jmap` 这类），客户端要把它交给**带 baseURL 的 axios**，所以必须剥掉 baseURL 那一段。旧实现拿 `VITE_API_BASE` 的**原始字符串**去 `startsWith` 比较——当它写成相对路径（`/api/v1`，生产常见）时没问题，一旦写成**绝对地址**（`VITE_API_BASE=http://127.0.0.1:18081/api/v1`，跨域部署的合法配置），比较永远失败，路径原样带着前缀交给 axios，于是请求打到 `/api/v1/api/v1/mail/jmap` → 404「资源不存在」，界面上只表现成"读不到邮箱/列表空空如也"，一路的单元测试与 mock 都照不出这个错。

修法：判据换成 **baseURL 的 pathname**（`web/src/pages/mail/paths.ts` 的 `apiBasePath`/`stripApiBase`），`jmap.ts` 与 `api.ts` 两处共用；闸在 `paths.test.ts`（相对 base / 绝对 base / 带 origin 的绝对路径 / 无前缀 / 空串边界），负控制：改回按字符串比，"绝对 base"那条立刻红。
**教训**：这条只能靠"把真前端接到真代理上点一遍"发现——mock 的 session 本来就不带 `/api/v1` 前缀，所以它天生测不到这一段。

### 侧栏未读角标：乐观更新 + 服务端真值兜底（2026-10-20）

角标来自 `Mailbox/get` 的缓存，服务端要等下一轮轮询才回新数字。现在点开一封未读邮件时本地先把对应的每个邮箱 `unreadEmails` 减一，**只对"读/未读真的翻转了"的邮件计数**（已读再标已读不该往下掉，一封在多夹里要各减一）——纯逻辑在 `keywords.ts` 的 `unreadDeltaByMailbox`，闸在 `keywords.test.ts`。失败路径**不手工回滚账目**（会和"部分成功"打架），直接 invalidate 邮箱列表拿服务端真值。浏览器验证：点开一封未读后，侧栏未读数在 3 秒内从 5 变 4（不等 45 秒轮询）。

## 写入结果的判定口径（所有界面写操作共用一套）

JMAP 的 set 方法**"调用成功"不等于"对象写成功"**：失败躺在 `notCreated` / `notUpdated` / `notDestroyed` 里，HTTP 与 methodResponses 照旧是 ok。更阴的是上游还会**静默忽略**——回 ok、成功键为空、失败键也为空，一封都没动（数据面实测过同款）。所以界面侧只认**证据**：

| 操作 | 算成功的证据 | 缺证据的说法 |
| --- | --- | --- |
| create | `created[<别名>]` 里拿得到 id（值是对象或字符串都可） | `jmap/missing-created-entry` |
| update（改关键字/已读/移动） | `updated` 里**有这个 id**（值 null 也算，判键不判真值） | `jmap/missing-updated-entry` |
| destroy（删邮件/删邮箱） | `destroyed` **包含这个 id**；同时出现在 `notDestroyed` 里按失败算 | `jmap/missing-destroyed-entry` |

- **批量写逐 id 判**。「首封成功就整批成功」是错的：部分成功是正常形态，把部分成功报成全成功不是。
- 判定只有四个出口，别在页面里另写一套：`keywords.ts` 的 `createdIdOf` / `setWriteFailed` / `failedUpdateIds` / `destroyOutcome`。闸在 `keywords.test.ts`（每条都有负控制）。
- **草稿允许没有收件人**（JMAP 草稿本来就不要求），「必须有收件人」只对**发送**成立；两条路径共用组装函数时必须显式区分，否则自动保存永远失败。
- **mock 必须照这套演**：它曾经恒回 `updated:{}`、也曾把"非空邮箱删不掉"的守卫写在错的层级。两处都不是靠读代码发现的，是靠真机闸和负控制。同理，`*/changes` 的 `sinceState` 首帧与 `created` 字段名也各有一次这样的教训（见上文实测表）。

## 双轨凭据与审计边界（必须让使用方知道）

- **webmail 路径**：受 NexAdmin 的 RBAC、限流（`mail-proxy` 按用户 240 次/分钟）与操作日志管辖。会话文档下发前会再洗一遍：三个端点钉成同源相对路径，`eventSourceUrl/webSocketUrl/authenticationUrl/refreshUrl` 摘掉，`urn:stalwart:*` 私有能力不下发，文档里任何绝对 http(s) 地址一律收敛成 path+query（实测 capabilities 与 publicUrls 里藏着 Stalwart 自己配置的主机名）。`PushSubscription/set` 显式拒绝——它会让**上游**去访问请求里给的任意 URL，代理不该提供这个跳板。
- **管理面限流**：`mailaccount-write` 60 次/分钟/用户（增改删、别名、停用），`mailaccount-secret` 10 次/分钟/用户（`/provision` 与签发口令，这两条会打上游并动凭据），`maildomain-write` 60 次/分钟，`maildomain-dns-check` 5 次/分钟（一条体检要打 7 类 DNS 查询，是放大面）。限流挂在权限之后、审计之前，所以被限掉的请求不会写进操作日志。
- **第三方邮件客户端**（Outlook、手机邮件 App）：走 IMAP/SMTP/POP 直连 Stalwart，**天然绕过 NexAdmin 的会话与审计**。这是「双轨」决策的固有代价，不是配置漏项。后台「客户端配置」页给出的主机名取自部署时的 `NEXADMIN_MAIL_URL`（代理把它作为 `imapHost/smtpHost` 附在 session 里）——各协议同机部署，所以就是那台邮件服务器的主机，不是管理后台的域名。
- **社区版没有「应用专用口令」这一层**：`x:AppPassword` 的 create 四种字段组合全部 notFound，而且每个账号只允许一把 Password 凭据。所以现实是——**webmail 与第三方客户端共用同一把邮箱口令**，做不到「为某台设备单独签发」「单独吊销某一条」；能做的只有**轮换**（写回一把新口令）与**停用**（清空凭据）。
- 由此推出一条必须写进界面与运维手册的后果：**轮换口令会让所有客户端与 webmail 的既有会话全部失效**，每台设备都要重新填新口令；停用同理（而且停用会连带把第三方客户端一起挡住）。
- **一次性明文口令的纪律不变**：明文只在签发那一刻出现在那一个响应里，不外泄、不进日志、不落 localStorage、不进 URL；关窗即不可再取。凭据落库使用 `core/secret` 加密（主密钥 `NEXADMIN_SECRET_KEY` 或 `data/secret.key`）；轮换或停用后 webmail 下一次调用即失效。
- **附件被代理拒掉时给的是具体原因**，五种各一句（缺文件类型 / 类型被策略拦截 / 分块无可信长度 / 0 字节 / 超过上限），文案在 `config/locales/{zh-CN,en-US}.yaml`，`internal/mail/jmap/locale_test.go` 会逐 key 取一遍——少一条文案用户就会看见裸 key。撰写框不再自己补一条与原因无关的「上传失败」：请求没设 `silent`，框架已经把后端那句弹出来了，再补一条等于同一件事两句话还盖掉有用的那句。
- **单附件上限由代理下发**（`GET /mail/session` 的 `maxAttachmentBytes`，值来自后台 `mail.max_attachment_mb`，默认 25MB），撰写框据此**在上传之前**就拦下超限文件，附件条旁边也写明上限。这与上游的 `maxSizeUpload` 不是一回事：真正卡住人的是这个代理，让人传完 40MB 才收到拒绝等于白跑一趟。上限没下发时前端**不许自己编一个数**，照旧交给代理拒；边界是「等于上限放行」，前端不许比代理更严（`exceedsAttachmentLimit` 两条都断言了）。
- `POST /mailaccounts/:id/passwords`（写回并回显一次性明文）**故意不挂操作日志中间件**：`modules/log` 会把响应体原样存进操作日志，而这条响应含明文。留痕改由 `mail_sync_log`（只记 id，不记口令）。
- **二因子只能落在 Stalwart 侧（TOTP）**。NexAdmin 框架当前**没有** MFA/TOTP 实现，不要假设后台这一侧能挡。
- **上游错误原文（`detail`）的出口只有一个**：业务层的 `gateway.upstreamErr` / `safeText` 负责按本轮经手的明文口令打码，打码后的文本才进响应、`mail_sync_log.detail` 与日志。`internal/mail/stalwart` 的调用失败日志**只记状态码/方法名/标题**，不记 `detail`——它会回显本轮提交的 credentials。别名推送那条 `Wrap` 走 `Service.redacted`（文本已打码、错误链保留），因为框架的 `core/middleware` 与 `modules/log` 都会把 `c.Errors.String()` 落盘。**已知残余**：`maildomain` 的 DNS 读取失败仍会把上游原文写进日志（该请求不含凭据，但排查时仍按敏感处理）；排查时不要把请求/响应 body 贴进工单或聊天，里面可能有草稿正文与凭据形态的字符串。

## 配额（只是本地台账）

`mailaccount.quota_mb`（列 `quota_mb`，界面「配额 (MB)」）**不会向上游下发**：0.16.26 的管理面里 `quota` 报 Invalid property、`quotas` 的 map 键一律 Invalid key、`x:Quota` unknownMethod，三条路都堵死。所以这个字段现在的语义是「本地登记 + 展示」，写它不改变 Stalwart 的实际容量限制。**域级也实测过了**：`x:Domain` 的 `quota`/`quotas`/`diskQuota` 一律 `Invalid property`，所以这一版无处可设，容量只能靠 Stalwart 之外的磁盘配额（`SetQuota` 已返回明确的 `ErrNoQuotaField`，不会发一次注定被拒的请求）。

### 竞品对照补的阅读 / 分诊能力（2026-10-21）

对照 Gmail、Outlook、Fastmail、Proton、Roundcube 的阅读与分诊清单，这一轮只补**不依赖新上游能力**的部分：

- 附件：图片 / PDF / 文本在线预览（文本上限 512KB）、全部下载；有名字的 `text/*` 附件不再被旧过滤条件丢掉。
- 排障：完整信头查看与复制、下载原始邮件（`Email/get` 的消息级 `blobId` + 既有 blob 路由；mock 没有该 blob，按钮会明说不可用）。
- 安全提示：外部发件人横幅；显示名写本域、实际地址在别域时单独标“不一致”，只陈述事实，不替用户判定诈骗。
- 键盘：`j/k` 移动、`x` 选择、`u` 未读、`s` 星标、`r` 回复、`/` 搜索、`Esc` 退出；输入框与打开的对话框里不接管按键，`Enter` 仍由 DataTable 的行处理。
- 撤销：移入垃圾箱 / 归档 / 其它文件夹后给“撤销”，按移动前抓到的 `mailboxIds` 原样写回；只要有一封没拿到原归属，就不提供撤销。
- 签名：`Identity/get.textSignature` 拼进发信与草稿；续写草稿时正文已含签名则默认不重复。签名可能带简单 HTML，统一转纯文本后自行转义，不把服务器里的 HTML 原样带出去。
- Shift 连选：复选框或卡片主体 Shift+点击，按**当前可见行**取闭区间；锚点不在当前页时只选目标，不跨页猜范围。框架 `DataTable` 未改，接管发生在列表容器的捕获阶段。
- 写信增强：主题/正文提到附件但没加附件时，发送前确认一次（可继续发送）；正文可切富文本/纯文本，纯文本发送前转义成 HTML，切换格式时旧内容不会从另一侧漏出去。
- 打印：新窗口打印，信头由我们转义后拼装，正文复用 `sanitizeMailHtml` + `buildMailDoc`；远程图片仍按“未授权”处理，不会因为打印泄露跟踪像素。
- 拖拽：邮件主题拖到左侧文件夹可移动；拖的是已选中邮件时整批移动，否则只移动这一封。写信框任意位置都可拖放文件（走同一条上传/限额校验）。
- 最小化写信：收起为右下角浮条，组件与状态保留、自动保存继续；展开回到原内容，关闭仍走“先存草稿再关”的原路。
- 右键菜单：打开、标已读/未读、标星/取消、移到已删除、彻底删除；右键已选中的邮件时整批执行，未选中时先只选这一封。
- 快速回复：阅读区直接回复（纯文本 + 身份签名），线程头沿用原信；需要引用或附件时仍走完整撰写框。复用现有 JMAP 发送链路，没有新增后端接口。
- 撤销发送：点发送先写草稿，5 秒倒计时内可撤销；撤销后邮件留在草稿箱，倒计时结束才提交。
- 定时发送：写信框选定时间后，草稿仍保存在 Stalwart，Go 侧 `mail_scheduled_send` 只记录草稿 id、身份、已发送邮箱、时间与主题；worker 每 15 秒抢占到期任务，经现有 JMAP 代理提交，列表可取消。任务表不存正文或凭据；提交失败写 `last_error`，重启时超过 10 分钟仍 `sending` 的任务标失败，避免重复发信。**Rust 邮件服务器未修改。**
- 稍后处理：邮件右键选时间，移到按需创建的 `Snoozed` 邮箱；Go worker 到点移回收件箱，列表可提前唤醒。任务表 `mail_snooze` 只存邮件 id、时间、收件箱/Snoozed 邮箱 id 与主题，不存正文或凭据；单次最多 50 封。**Rust 邮件服务器未修改。**
- 多账号切换：同一 NexAdmin 用户的多个已开通邮箱在页头切换；`GET /mail/session?accountId=` 选对应账号，选择记在 localStorage。邮件、日历、客户端配置共用同一选择；切号清空旧 mailbox/page/阅读器状态。后端无需新增接口。
- 企业通讯录：本地 `mail_contact` 台账（姓名/邮箱/电话/公司/备注）CRUD，支持 CSV 导入/导出；写信收件人补全合并邮箱台账与通讯录。**不接 Stalwart ContactCard**（该版本读不回 `emails`/`phones`）。联系人可按用户私有或勾选共享给本租户；共享联系人对其他同事只读，仅创建者可改/删。接口权限 `mail:use`。

**这一轮仍未做**（是取舍，不是漏了）：会话静音。联系人仍受服务器侧 `ContactCard/get` 限制（读不回 `emails`/`phones`）。

## 一期显式不做

Sieve 可视化规则编辑器、**Stalwart JMAP Contacts**（**实测这版服务器的 `ContactCard/get` 读不回 `emails`/`phones`**，见三期实测表；企业通讯录改走本地 `mail_contact` 台账，收件人补全合并邮箱台账与本地联系人）、S/MIME、PWA 离线、插件/主题、**邮件归档**、独立反病毒引擎、推送（既不下发 EventSource/WebSocket，`PushSubscription/set` 也在数据面被直接拒掉；列表靠轮询刷新）。

**日历已不在这个列表里**：三期已落地（列表/月视图、新建/编辑/删除、多日历、跨时区显示），实测形状与取舍见上文「三期」两节。

社区版 Stalwart 的 `Tenant` 对象、Dashboard、告警、投递历史（Message delivery history）属 SELv2 付费面，因此：租户=Stalwart 域；**后台看不到投递队列**，排错需读 Stalwart 自身日志。

**休假回复（`VacationResponse/get|set`）已在真机验通**（2026-10-18，同版本 0.16.26 社区版）：普通用户的 session 就 advertise `urn:ietf:params:jmap:vacationresponse`（顶层 17 个能力键里有它），它是**单对象**、`id` 固定为 `singleton`，字段只有 `isEnabled / fromDate / toDate / subject / textBody / htmlBody`——**没有 `fromName`，也没有 `days`**，别按想象加。两处形状坑：`VacationResponse/set` 成功回的是 `updated:{singleton:null}`（值是 null 不是对象，所以只能判「键在不在」，写成真值判断会把每次成功读成失败），而对象级失败放在 `notUpdated` 里、方法本身照样 ok（所以「没报错」不等于「写进去了」，见 `keywords.ts` 的 `vacationSetOutcome`）。真的会自动回复：给 A 打开休假后由 B 经 SMTP:25 发给 A，日志出现 `queue.autogenerated-queued` → `delivery.completed code=250`，B 的收件箱确有那条 `Out of Office`。界面仍按能力字段门控入口（换版本或换上游时这一点依然要紧）。

**同一类坑在草稿与发送两处也收口了**：JMAP 的 set 方法「调用成功」不等于对象写成功——失败放在 `notCreated`/`notUpdated` 里，HTTP 与 methodResponses 都正常。原来 `saveDraft`/`sendFromDraft` 只看 await 有没有抛错，于是**一封都没发出去的信会提示「已发送」**。现在两处都走 `keywords.ts` 的 `setWriteFailed`（create 要求 `created` 里有本请求那个别名、update 要求 `updated` 里有那个键，值为 null 也算成功），失败就把原因抛给界面。另外发送前的「先更新草稿」不再 `.catch(() => null)` 吞失败——吞掉的结果是发出编辑器里的旧版本而用户不知道。

## 起一个 Stalwart 供联调（示例，不是交付物）

镜像与版本按 `v0.16` 锁；端口按你的实际网络裁剪。**这些命令请你在自己的机器/服务器上执行——我不会替谁装东西或连 SSH。**

```yaml
# docker-compose.yml（示例）
services:
  stalwart:
    image: stalwartlabs/stalwart:v0.16
    restart: unless-stopped
    ports:
      - "25:25"        # SMTP 入站（直发 25 的前提）
      - "443:443"      # HTTPS/JMAP/CalDAV（ALPN 复用）
      - "465:465" "587:587"
      - "993:993" "4190:4190"
    volumes:
      - ./stalwart-data:/var/lib/stalwart
      - ./etc:/opt/stalwart/etc
```

起来后在它的 WebAdmin 里：设主机名与端口 → 建域（**DKIM 密钥由 Stalwart 自动生成**，selector 形如 `v{version}-{algorithm}-{date-%Y%m%d}`，日志有 `dkim.signature-created`；「邮箱域名」行的 `dkim_selector` **留空即可**，体检会从上游的 `dnsZoneFile` 解析出在用的那个（优先 RSA），要查历史选择器再手工填）→ 建一个测试账号（创建时直接带一把 Password 凭据）→ 记下**管理员邮箱与口令**。社区版**建不出管理员 API key**（`x:ApiKey` create 一律 notFound），所以下面按 Basic 配。然后把下面几个值配好，跑「联调闸门」：

| 变量 | 取值 |
| --- | --- |
| `NEXADMIN_MAIL_URL` | Stalwart 基址，例 `https://mail.intranet` |
| `NEXADMIN_MAIL_ADMIN_USER` / `NEXADMIN_MAIL_ADMIN_PASSWORD` | 管理员邮箱与口令（管理面 Basic，只给开通流程用） |
| `NEXADMIN_MAIL_ADMIN_KEY` | 留空即可；只有上游能给出 API key（企业版）时才用 |
| `NEXADMIN_MAIL_SPIKE_ACCOUNT` / `NEXADMIN_MAIL_SPIKE_CRED` | 测试账号的 JMAP accountId（实测 = 它的管理对象 id）与**它自己的邮箱口令**（社区版没有 App Password，数据面又只吃 Basic） |
| `NEXADMIN_MAIL_SPIKE_SEND` | 可选。给了才跑 spike 的 A10：那条会**真的投递一封邮件**（收件人用本域不存在的本地部分，只产生退信）。不给则 A10 显式 SKIP 并写明「跳过 ≠ 通过」 |

直发 25 的硬前提（缺一项就会被大量退信，且不是代码能解决的）：出口 IP 的 **PTR** 指向发信主机名、域有 **MX**、**SPF**、**DKIM**（用后台「域名体检」页看 selector 与应填值）、**DMARC**；建议再加 **MTA-STS** 与 **TLSRPT**。新 IP 需要按量爬坡，别一上来群发。

## 联调闸门（有真实 Stalwart 后必跑，不通不要批准联调）

```
NEXADMIN_MAIL_URL=... \
NEXADMIN_MAIL_ADMIN_USER=... NEXADMIN_MAIL_ADMIN_PASSWORD=... \
NEXADMIN_MAIL_SPIKE_ACCOUNT=... NEXADMIN_MAIL_SPIKE_CRED=... \
NEXADMIN_MAIL_SPIKE_SEND=1 \
go test ./internal/mail/jmap/ -run TestSpike -v
```

### 不需要上游的闸（每次改 `web/src/pages/mail` 都要跑）

```bash
cd web && node --test src/pages/mail/
```

| 文件 | 守什么 |
| --- | --- |
| `changes.test.ts` | 轮询首帧的 `sinceState` 形状（必须**整键省略**）与增量字段名 `created`；两条负控制各自只红该红的那两条 |
| `folders.test.ts` | 子树后序、一轮一层删除（同批先删子级救不了父级）、`parentId` 邻接、名称只挡纯空白（不发明没测过的规则） |
| `paging.test.ts` | 批量扫描边界：整页/短页/触顶/重复 id/中途失败必须整体 reject；两个负控制 |
| `searchprobe.test.ts` | 搜索为空时的探针词挑选与三态判定（ok / broken / inconclusive） |
| `highlight.test.ts` | 命中高亮按字面切段：大小写不敏感、regex 元字符不生效、无命中不标 |
| `paths.test.ts` | 路径归一化按 baseURL 的 **pathname** 剥前缀（相对 base / 绝对 base / 带 origin 的绝对地址 / 空串边界）——真代理点检抓到的 `/api/v1/api/v1/...` 就靠它防回归 |
| `localekeys.test.ts` | `t('key',{…})` 的字面 key 在两份词典里都存在、占位符同名、`count` 复数解析、zh/en 键集合一致 |
| `draft.test.ts` / `bodies.test.ts` / `threads.test.ts` / `keywords.test.ts` | 草稿载荷（`subParts`）、正文取法（`bodyValues` 恒空时走部件 blob）、按引用并线程、关键字判定 |
| `stalwart-shapes.test.ts` | env-gated：把客户端产出的载荷真的发给上游。**没配 `NEXEMAIL_STALWART_*` 时它是 skip，skip ≠ 通过** |

**已经在本地 0.16.26 实例上实测过**（管理面 + 数据面两侧的形状，逐条 create/get/update 回读）：管理面入口是 `/jmap/`、管理面走 Basic、账号/凭据/别名的字段形状与整 map 替换语义、账号 id == accountId、数据面只吃 Basic、session 的三个 URL 模板、SCIM 企业版专属、账号配额设不了、应用专用口令做不到、建域自动出 DKIM。**webmail 的发信链路也整条跑通**（正常模式、有真实邮箱地址的实例）：普通邮箱凭据下 `Identity/get` → `Email/set` 建草稿 → `EmailSubmission/set` 只给 `{identityId, emailId:"#别名"}` → `created.undoStatus` 直接 `final` → `EmailSubmission/get` 里能看到 `deliveryStatus`（实测 `550 5.1.2 Mailbox does not exist.`，说明 SMTP 真跑了）。**两处旧口径已推翻**：`onSuccessUpdateEmail`/`onSuccessDestroyEmail` 这类级联字段在这条路上**一律被拒**（发信后搬草稿只能客户端自己写 `Email/set`）；**EmailSubmission 没有 `thread` 属性**（传了报 `invalidProperties`）照旧。这些结论都在上面「上游实测事实」表里，**不要再当未验证前提写进代码或文档**。

**仍未在真机上证实**的只剩一条：**出站 25 端口可达性与 IP 段信誉**（要真实外发，本地单机测不出来，只有部署方能在目标网络验）。

顺带把三条原来挂着的疑问实测掉了：
- ManageSieve(4190) 只广播 `SASL "OAUTHBEARER XOAUTH2"`，**没有 PLAIN/LOGIN**，所以邮箱口令登不进去 → 「一期不做 Sieve 编辑器」有了硬理由；
- 二进制里没有 ClamAV 客户端痕迹（`clamav`/`INSTREAM`/`zINSTREAM` 全部 0 次命中，唯一的 `antivirus` 字符串在垃圾邮件词表里）→ **社区版没有反病毒集成**，要 AV 只能挂在上游 MTA 之前；
- `EmailSubmission` 用普通邮箱凭据即可创建（见上）。

## 真库闸门（迁移语法、补偿抢占、别名行锁）

sqlmock 只按正则匹配语句、**从不执行 SQL**，所以下面三条只有连真库才会暴露问题。它们默认 skip，给环境变量才跑；**多包一起跑必须带 `-p 1`**（三个包共用一个专用库、同一批表名，并行会互相删表，红的是闸而不是代码）。

```
# 库要先存在且为空（名字随你，别指到有数据的库）
NEXADMIN_VERIFY_ENGINE=mysql   NEXADMIN_VERIFY_DSN="root:123456@tcp(127.0.0.1:3306)/nexmail_verify?parseTime=true" \
  go test -p 1 ./internal/mail/migratecheck/ ./internal/mail/sync/ -run TestLive -v
NEXADMIN_VERIFY_ENGINE=postgres NEXADMIN_VERIFY_DSN="host=127.0.0.1 user=postgres password=123456 dbname=nexmail_verify port=5432 sslmode=disable" \
  go test -p 1 ./internal/mail/migratecheck/ ./internal/mail/sync/ -run TestLive -v

# mailaccount 的别名闸走生产同一个 database.Open（租户 scope 必须一起装上），所以给分段参数而不是 DSN
NEXADMIN_VERIFY_ENGINE=mysql NEXADMIN_VERIFY_HOST=127.0.0.1 NEXADMIN_VERIFY_PORT=3306 \
NEXADMIN_VERIFY_USER=root NEXADMIN_VERIFY_PASSWORD=123456 NEXADMIN_VERIFY_NAME=nexmail_verify \
  go test -p 1 ./internal/modules/mailaccount/ -run TestLive -v
```

本机实测结果（2026-10-17，MySQL 8.0.12 与 PostgreSQL 18.6 各跑一遍，全绿）：001–004 迁移在两引擎逐条执行通过、关键列都在；8 个并发抢占同一条 `mail_sync_log` 恰好成功 1 次；running 行不能被二次抢占；stale running 能回到 failed；并发新增两个别名时最后一次推送含两条（把 `FOR UPDATE` 摘掉，这条立刻变红并复现「上游少一个别名」）；重复别名归 409 而不是 500；`GET /mail/recipients` 的 `LOWER(col) LIKE ?` 在两引擎真执行过（中文显示名能命中、`%`/`_` 作通配符失效、停用与未开通的行不出现）。

**这些并发闸是「无 -race」跑的**：`go test -race` 需要 cgo，而这台 Windows 机器上没有 C 工具链（`gcc`/`clang` 都不存在，`go test -race` 直接拒绝）。所以它们证明的是「行为正确（结果唯一、锁生效）」，**没有**证明「不存在数据竞争」。有 Linux/带 gcc 的环境时值得补一遍 `go test -race ./internal/...`。

**mariadb 这一条没被真库执行过，而且原来那句解释是错的**：本项目的 mariadb 迁移文件与 mysql 的四份**逐字节相同**（001–004 的 md5 全部相等），用的 DDL 也是 `ADD COLUMN a, ADD COLUMN b` 这种一列一写的形式，不存在 `ADD COLUMN (a,b)` 括号写法；解析一致性测试因此**证明不了任何引擎差异**（两份相同 ⇒ 零覆盖）。它现在只是「同一份语法两个引擎都接受」的假设，MariaDB 10.1+ 对 `DATETIME(3)`/`TEXT`/前缀索引都支持，但**假设不等于跑过**。上 mariadb 之前必须拿一个真的 10.x 实例把上面三条闸重跑一遍（本机没有 mariadb，别假设它绿）。

DNS 侧由「域名体检」页逐项检查 MX/SPF/DKIM/DMARC/MTA-STS/TLSRPT/PTR 并给出应填值；直发 25 的前提下这是硬要求。

## 起服烟测（本机，一次性空库）

编译全绿不等于起得来。用 fresh PostgreSQL 走完向导再重启，验的都是只有真进程才会暴露的东西：

| 检查 | 结果 |
| --- | --- |
| 向导五步（writeConfig / migrate / seed / createAdmin / writeMark） | 全 done，含 001–004 业务迁移与菜单种子 |
| 模块路由注册 | 252 条，无同 method+path 冲突 panic；`GET /api/v1/mail/recipients` 在列 |
| 没配上游时的降级 | 两条 WARN（`mailaccount: 未配置邮件服务，补偿 worker 不启动`、`mail: 未配置 NEXADMIN_MAIL_URL，webmail 数据面将返回 503`），服务照常起 |
| 登录后取收件人 | `GET /mail/recipients?keyword=li` → 200 `[]`（这条 `LOWER(col) LIKE ?` 真的在库里跑过） |
| 数据面拒管理对象 | 带 `x:Domain/get`／`urn:stalwart:jmap` → 403（日志 reason=management methods…）；带 `PushSubscription/set` → 403（reason=push subscriptions are disabled） |
| DNS 体检限流 | 连打 `POST /maildomains/1/check`：第 1–5 次 404（域不存在，说明真进了 handler），第 6–7 次 429 |

安全边界：库是一次性空库，端口另配（18080，不与任何在跑的实例撞），`NEXADMIN_SECRET_KEY` 只在环境变量里；跑完删库，并删掉向导写出的 `config/config.yaml` 与 `data/` 里的初始化产物（`.gitkeep` 留着）。
