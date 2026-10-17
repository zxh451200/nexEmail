# 邮箱模块（mail）交付说明

V1 = 企业内部自用邮箱 webmail。邮件协议、存储、MIME、DKIM/SPF/DMARC、反垃圾、MTA 重投**全部由外部 Stalwart Mail Server 承担**，本项目一行不改它的源码，只通过 HTTP 调它的 JMAP 接口。本模块只做三件事：JMAP 信封代理、账号开通与凭据、webmail 页面。

## 进程边界

```
浏览器（只有 NexAdmin 会话）
  → /api/v1/mail/jmap        代理：校验 accountId 归属 → 注入服务端保管的凭据 → 转发
  → /api/v1/mail/blob/...    附件流式中转（不经 JSON）
    Stalwart v0.16.x         JMAP / IMAP / SMTP / CalDAV / CardDAV / 存储
```

- 浏览器**不持有任何 Stalwart 凭据**。`GET /mail/session` 返回的是代理改写过的 session：`apiUrl/uploadUrl/downloadUrl` 指向本系统路径，`eventSourceUrl`/`webSocketUrl`/`authenticationUrl` 一律摘除。
- Stalwart 私有管理对象（方法名 `x:` 前缀、能力 `urn:stalwart:jmap`）**不能从数据面到达**，代理直接 403；管理面调用集中在 `internal/mail/stalwart/`（Stalwart 0.x schema 的唯一接触点，升级只改这里）。
- 转发目标主机必须等于配置的 base，跨主机重定向一律拒绝。

## 环境变量

| 变量 | 必需 | 说明 |
|---|---|---|
| `NEXADMIN_MAIL_URL` | 是 | Stalwart 基址，例如 `https://mail.intranet`。没配时代理返回 503，不会静默连到别处 |
| `NEXADMIN_MAIL_ADMIN_KEY` | 开通流程需要 | Stalwart 管理用 API key。**只用于域/账号/App Password 的开通**，绝不进入 webmail 请求路径，不会被任何接口返回，也不会写进日志 |

运行期可调项走「参数管理」（表 `sys_config`，改完即生效，无需重启）：

| key | 默认 | 作用 |
|---|---|---|
| `mail.max_attachment_mb` | 25 | 单个附件上限，超限在转发前拒绝 |
| `mail.blocked_extensions` | `exe,scr,js,vbs,jar,bat,cmd,com,lnk,iso,img,msi` | 危险扩展名黑名单，命中即拒，不外送 |
| `mail.request_timeout_sec` | 30 | 代理到 Stalwart 的超时 |

## 目录同步（SCIM v2）

NexAdmin 的用户状态变化会通过 Stalwart 的 SCIM v2 端点（`/scim/v2/Users`）同步到邮件服务器。
**这一条按 Stalwart 0.16 文档实现，端点是否默认开启、`userName eq` 过滤与 PATCH `active` 的确切语义尚未在真实实例上证实**（见文末联调闸门）；未配置管理密钥时整条链路静默跳过，所以把它当可选能力，不要当已验证的前提。规则是：

- **只处理已经有 `mailaccount` 行的用户**。新建 NexAdmin 用户不等于新建邮箱——否则每个机器人/只读账号都会凭空长出一个邮箱。
- 用户被更新 → 以**本地 `status` 为准**推送 `active`，幂等，可反复重放。
- 用户被删除 → 本地行与 Stalwart 账号一起**停用，不删号**。删 principal 会连带销毁邮箱里的邮件，那必须是人的决定。
- 推送失败落 `mail_sync_log(kind="scim")`，由 ticker 补偿器重试到成功或达到上限（`attempts` 到顶后不再被扫描）。补偿走「条件更新抢占」，多实例同时到点也只有一个会处理同一条记录——这条语义内存假件证明不了，已在真库上跑过（见「真库闸门」）。
- 事件总线队列满即丢，所以同步只是加速器；正确性靠「以本地状态为准 + 日志补偿」。

## 权限码

`mail:view`（读 session/邮箱列表/附件）、`mail:use`（JMAP 调用与上传）、`maildomain:*`（域名与体检）、`mailaccount:*`（账号开通、口令与别名）。菜单由 `internal/modules/mail/seed.go` 幂等种入，其他角色到「角色管理」分配。

别名（`GET/POST/DELETE /mailaccounts/:id/aliases[/:aid]`）走**锁住账号行 → 算全量列表 → 先推上游成功、才改本地台账**的顺序：上游是整数组替换语义，反过来会留下一个永远收不到信的别名，台账就不可信了；两个并发新增如果不串行，后推的那份会少一项。`FOR UPDATE` 会横跨一次上游 HTTP 调用（秒级），这是刻意的取舍——宁可慢，也不要丢别名。上游成功而本地写失败时留一条 `mail_sync_log(kind="alias", target="alias:<账号ID>")`，补偿动作是**整表重推**（`ReconcileAliases`），一次就收敛两种漂移方向。别名长度上限 255，与列宽一致。


## 双轨凭据与审计边界（必须让使用方知道）

- **webmail 路径**：受 NexAdmin 的 RBAC、限流（`mail-proxy` 按用户 240 次/分钟）与操作日志管辖。
- **第三方邮件客户端**（Outlook、手机邮件 App）：走 IMAP/SMTP + App Password **直连 Stalwart，天然绕过 NexAdmin 的会话与审计**。这是「双轨」决策的固有代价，不是配置漏项。补偿手段：口令只授予邮箱协议、与后台登录口令不同；每条可单独吊销；列表记录创建时间与最近使用时间。
- **二因子只能落在 Stalwart 侧（TOTP）**。NexAdmin 框架当前**没有** MFA/TOTP 实现，不要假设后台这一侧能挡。
- `POST /mailaccounts/:id/passwords`（签发口令）**故意不挂操作日志中间件**：`modules/log` 会把响应体原样存进操作日志，而这条响应含一次性明文口令。签发轨迹改由 `mail_sync_log`（kind=`app_password`，只记 id）留痕。
- 凭据落库使用 `core/secret` 加密（主密钥 `NEXADMIN_SECRET_KEY` 或 `data/secret.key`）；轮换或吊销后 webmail 下一次调用即失效。

## 一期显式不做

Sieve 可视化规则编辑器、日历、JMAP Contacts（收件人补全直接查后台用户）、S/MIME、多账号切换、PWA 离线、插件/主题、**邮件归档**、独立反病毒引擎、推送（无 WebSocket/EventSource 透传，列表靠轮询刷新）。

社区版 Stalwart 的 `Tenant` 对象、Dashboard、告警、投递历史（Message delivery history）属 SELv2 付费面，因此：租户=Stalwart 域；**后台看不到投递队列**，排错需读 Stalwart 自身日志。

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

起来后在它的 WebAdmin 里：设主机名与端口 → 建域 → 建一个管理员 API key → 建一个测试账号并签发 App Password。然后把下面三个值配好，跑「联调闸门」：

| 变量 | 取值 |
| --- | --- |
| `NEXADMIN_MAIL_URL` | Stalwart 基址，例 `https://mail.intranet` |
| `NEXADMIN_MAIL_ADMIN_KEY` | 上一步的管理 API key（只给开通流程用） |
| `NEXADMIN_MAIL_SPIKE_ACCOUNT` / `NEXADMIN_MAIL_SPIKE_CRED` | 测试账号的 JMAP accountId 与其 App Password（只用于 spike） |

直发 25 的硬前提（缺一项就会被大量退信，且不是代码能解决的）：出口 IP 的 **PTR** 指向发信主机名、域有 **MX**、**SPF**、**DKIM**（用后台「域名体检」页看 selector 与应填值）、**DMARC**；建议再加 **MTA-STS** 与 **TLSRPT**。新 IP 需要按量爬坡，别一上来群发。

## 联调闸门（有真实 Stalwart 后必跑，不通不要批准联调）

```
NEXADMIN_MAIL_URL=... \
NEXADMIN_MAIL_SPIKE_ACCOUNT=... \
NEXADMIN_MAIL_SPIKE_CRED=... \
go test ./internal/mail/jmap/ -run TestSpike -v
```

仍未经真机证实（spike 会把它们打印出来）：`EmailSubmission` 所需权限级别；App Password 能否用于 ManageSieve(4190)；Stalwart 有无反病毒钩子；出站 25 端口可达性与 IP 段信誉；`x:` 管理对象在 0.16.26 的确切字段形状；SCIM 端点是否默认开启及其 `filter`/PATCH 语义。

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

本机实测结果（2026-10-17，MySQL 8.0.12 与 PostgreSQL 18.6 各跑一遍，全绿）：001–004 迁移在两引擎逐条执行通过、关键列都在；8 个并发抢占同一条 `mail_sync_log` 恰好成功 1 次；running 行不能被二次抢占；stale running 能回到 failed；并发新增两个别名时最后一次推送含两条（把 `FOR UPDATE` 摘掉，这条立刻变红并复现「上游少一个别名」）；重复别名归 409 而不是 500。

**这两条闸覆盖不了 mariadb**（它的 `ADD COLUMN (a,b)` 括号写法与 MySQL 不同，只有解析一致性测试见过），上线到 mariadb 前要重跑一遍。

DNS 侧由「域名体检」页逐项检查 MX/SPF/DKIM/DMARC/MTA-STS/TLSRPT/PTR 并给出应填值；直发 25 的前提下这是硬要求。
