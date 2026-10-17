import { Bell, Database, LogIn, Mail, Users } from 'lucide-react'
import { Cell, Legend, Pie, PieChart, Tooltip } from 'recharts'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { useAuth } from '@/framework/auth/useAuth'
import { usePermission } from '@/framework/auth/usePermission'
import { ChartCard } from '@/framework/components/ChartCard'
import { ChartBox } from '@/framework/components/ChartBox'
import { PageContainer } from '@/framework/components/PageHeader'
import { StatCard } from '@/framework/components/StatCard'
import { TrendChart } from '@/framework/components/TrendChart'
import { DynamicIcon } from '@/framework/layout/DynamicIcon'
import { Badge } from '@/framework/ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/framework/ui/card'
import { Skeleton } from '@/framework/ui/skeleton'
import { useDashboardStats } from './api'

interface QuickLink {
  key: string
  icon: string
  path: string
  perm?: string
}

const QUICK_LINKS: QuickLink[] = [
  { key: 'user', icon: 'Users', path: '/system/user', perm: 'user:list' },
  { key: 'role', icon: 'ShieldCheck', path: '/system/role', perm: 'role:list' },
  { key: 'dept', icon: 'Network', path: '/system/dept', perm: 'dept:list' },
  { key: 'dict', icon: 'BookA', path: '/system/dict', perm: 'dict:list' },
  { key: 'notice', icon: 'Megaphone', path: '/content/notice', perm: 'notice:list' },
  { key: 'message', icon: 'Bell', path: '/message', perm: 'message:list' },
  { key: 'file', icon: 'FolderOpen', path: '/content/file', perm: 'file:list' },
  { key: 'operLog', icon: 'ScrollText', path: '/monitor/oper-log', perm: 'operLog:list' },
]

function greetingKey(hour: number) {
  if (hour < 11) return 'morning'
  if (hour < 13) return 'noon'
  if (hour < 18) return 'afternoon'
  return 'evening'
}

export default function DashboardPage() {
  const { t, i18n } = useTranslation()
  const { has } = usePermission()
  const user = useAuth((s) => s.user)
  const { data, isLoading, isError } = useDashboardStats()

  const now = new Date()
  const name = user?.nickname || user?.username || ''
  const dateText = now.toLocaleDateString(i18n.language, { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' })
  const fmtTime = (s: string) => new Date(s).toLocaleString(i18n.language, { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })

  const links = QUICK_LINKS.filter((l) => !l.perm || has(l.perm))

  return (
    <PageContainer>
      <section className="relative overflow-hidden rounded-2xl bg-brand-gradient p-5 text-primary-foreground shadow-lg md:p-8">
        {/* 装饰：浅色点阵 + 两团柔光，不影响文字阅读 */}
        <div aria-hidden="true" className="dot-grid-light pointer-events-none absolute inset-0 opacity-60 [mask-image:linear-gradient(to_bottom_left,black,transparent_70%)]" />
        <div aria-hidden="true" className="pointer-events-none absolute -end-16 -top-20 size-72 rounded-full bg-primary-foreground/20 blur-3xl" />
        <div aria-hidden="true" className="pointer-events-none absolute -bottom-24 start-1/3 size-64 rounded-full bg-primary-foreground/10 blur-3xl" />
        <div className="relative flex flex-col gap-4 md:flex-row md:items-end md:justify-between">
          <div className="min-w-0">
            <h1 className="text-xl font-semibold tracking-tight md:text-3xl">
              {t('dashboard.welcome', { greeting: t(`dashboard.greeting.${greetingKey(now.getHours())}`), name })}
            </h1>
            <p className="mt-2 text-sm text-primary-foreground/80 md:text-base">{t('dashboard.welcomeSub', { date: dateText })}</p>
          </div>
          {data ? (
            <div className="flex flex-wrap gap-2">
              <div className="rounded-xl bg-primary-foreground/15 px-4 py-2 backdrop-blur">
                <p className="text-xs text-primary-foreground/80">{t('dashboard.stat.todayLogin')}</p>
                <p className="num text-xl font-semibold">{data.todayLogin.value}</p>
              </div>
              <div className="rounded-xl bg-primary-foreground/15 px-4 py-2 backdrop-blur">
                <p className="text-xs text-primary-foreground/80">{t('dashboard.stat.unreadMessages')}</p>
                <p className="num text-xl font-semibold">{data.unreadMessages.value}</p>
              </div>
            </div>
          ) : null}
        </div>
      </section>

      {isError ? (
        <p role="alert" className="text-sm text-destructive">
          {t('dashboard.loadFailed')}
        </p>
      ) : null}

      <div className="grid grid-cols-2 gap-3 md:gap-4 xl:grid-cols-4">
        {isLoading || !data ? (
          Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="h-28 w-full" />)
        ) : (
          <>
            <StatCard title={t('dashboard.stat.users')} value={data.users.value} delta={data.users.delta} icon={<Users aria-hidden="true" />} />
            <StatCard
              title={t('dashboard.stat.todayLogin')}
              value={data.todayLogin.value}
              delta={data.todayLogin.delta}
              icon={<LogIn aria-hidden="true" />}
              spark={data.loginTrend.map((d) => Number(d.logins) || 0)}
            />
            <StatCard title={t('dashboard.stat.unreadMessages')} value={data.unreadMessages.value} delta={data.unreadMessages.delta} icon={<Mail aria-hidden="true" />} />
            <StatCard
              title={t('dashboard.stat.storage')}
              value={data.storage.usedGb}
              hint={`/ ${data.storage.totalGb} GB`}
              progress={(data.storage.usedGb / data.storage.totalGb) * 100}
              delta={data.storage.delta}
              icon={<Database aria-hidden="true" />}
            />
          </>
        )}
      </div>

      <div className="grid grid-cols-1 gap-3 md:gap-4 lg:grid-cols-2">
        <ChartCard title={t('dashboard.loginTrend')}>
          {data ? (
            <TrendChart
              data={data.loginTrend}
              xKey="date"
              type="line"
              series={[
                { key: 'logins', label: t('dashboard.series.logins') },
                { key: 'failures', label: t('dashboard.series.failures') },
              ]}
            />
          ) : (
            <Skeleton className="h-72 w-full" />
          )}
        </ChartCard>
        <ChartCard title={t('dashboard.requestTrend')}>
          {data ? (
            <TrendChart
              data={data.requestTrend}
              xKey="date"
              type="area"
              series={[
                { key: 'requests', label: t('dashboard.series.requests') },
                { key: 'errors', label: t('dashboard.series.errors') },
              ]}
            />
          ) : (
            <Skeleton className="h-72 w-full" />
          )}
        </ChartCard>
      </div>

      <div className="grid grid-cols-1 gap-3 md:gap-4 lg:grid-cols-2 xl:grid-cols-3">
        <ChartCard title={t('dashboard.operRatio')}>
          {data ? (
            <ChartBox height={260}>
              {({ width, height }) => (
                <PieChart width={width} height={height}>
                  <Pie
                    data={data.operTypes.map((o) => ({ name: t(`dashboard.oper.${o.type}`), value: o.value }))}
                    dataKey="value"
                    nameKey="name"
                    innerRadius="55%"
                    outerRadius="80%"
                    paddingAngle={2}
                    stroke="hsl(var(--card))"
                  >
                    {data.operTypes.map((o, i) => (
                      <Cell key={o.type} fill={`hsl(var(--chart-${(i % 5) + 1}))`} />
                    ))}
                  </Pie>
                  <Tooltip
                    contentStyle={{ background: 'hsl(var(--card))', border: '1px solid hsl(var(--border))', borderRadius: 8, color: 'hsl(var(--foreground))', fontSize: 12 }}
                    itemStyle={{ color: 'hsl(var(--foreground))' }}
                  />
                  <Legend wrapperStyle={{ fontSize: 12 }} />
                </PieChart>
              )}
            </ChartBox>
          ) : (
            <Skeleton className="h-64 w-full" />
          )}
        </ChartCard>

        <Card className="transition-shadow hover:glow motion-reduce:transition-none">
          <CardHeader className="pb-2">
            <CardTitle className="flex items-center gap-2 text-base font-medium">
              <Bell className="size-4 text-primary" aria-hidden="true" />
              {t('dashboard.todos')}
            </CardTitle>
          </CardHeader>
          <CardContent>
            {!data ? (
              <Skeleton className="h-48 w-full" />
            ) : data.todos.length === 0 ? (
              <p className="py-8 text-center text-sm text-muted-foreground">{t('dashboard.noTodos')}</p>
            ) : (
              <ul className="divide-y divide-border">
                {data.todos.map((todo) => (
                  <li key={todo.id}>
                    <Link
                      to={todo.kind === 'message' ? '/message' : '/content/notice'}
                      className="flex min-h-11 items-center gap-2 rounded-md py-2 text-sm hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <Badge variant={todo.kind === 'message' ? 'info' : 'warning'} className="shrink-0">
                        {t(todo.kind === 'message' ? 'dashboard.todoMessage' : 'dashboard.todoNotice')}
                      </Badge>
                      <span className="min-w-0 flex-1 truncate">{todo.title}</span>
                      <span className="num shrink-0 text-xs text-muted-foreground">{fmtTime(todo.time)}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>

        <Card className="transition-shadow hover:glow motion-reduce:transition-none">
          <CardHeader className="pb-2">
            <CardTitle className="text-base font-medium">{t('dashboard.quickLinks')}</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-2 2xl:grid-cols-4">
              {links.map((l) => (
                <li key={l.key}>
                  <Link
                    to={l.path}
                    className="flex min-h-20 flex-col items-center justify-center gap-2 rounded-lg border border-border p-3 text-center text-sm transition-colors hover:border-primary hover:bg-primary/5 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
                  >
                    <DynamicIcon name={l.icon} className="size-6 text-primary" />
                    <span className="truncate">{t(`dashboard.link.${l.key}`)}</span>
                  </Link>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      </div>

      <Card className="transition-shadow hover:glow motion-reduce:transition-none">
        <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
          <CardTitle className="text-base font-medium">{t('dashboard.recentNotices')}</CardTitle>
          {has('notice:list') && (
            <Link to="/content/notice" className="inline-flex min-h-11 items-center text-sm text-primary hover:underline md:min-h-0">
              {t('dashboard.viewMore')}
            </Link>
          )}
        </CardHeader>
        <CardContent>
          {!data ? (
            <Skeleton className="h-32 w-full" />
          ) : data.recentNotices.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground">{t('dashboard.noNotices')}</p>
          ) : (
            <ul className="divide-y divide-border">
              {data.recentNotices.map((n) => (
                <li key={n.id} className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 py-2 text-sm sm:flex-nowrap">
                  <span className="min-w-0 flex-1 basis-full truncate sm:basis-0">{n.title}</span>
                  {/* 「重要」固定占一列（sm 以上），没有标签的行也留位；手机上标题独占一行，标签与时间在第二行 */}
                  <span className="flex w-auto shrink-0 justify-end sm:w-12">
                    {n.level === 'important' && <Badge variant="destructive">{t('dashboard.important')}</Badge>}
                  </span>
                  <span className="num ms-auto w-auto shrink-0 text-end text-xs text-muted-foreground sm:ms-0 sm:w-28">{fmtTime(n.publishAt)}</span>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </PageContainer>
  )
}
