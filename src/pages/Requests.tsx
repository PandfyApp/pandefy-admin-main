import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { getSupportRequestAnalytics, listSupportRequests, SupportRequest, SupportRequestAnalytics } from '../api/supportRequests'
import DateRangeFilter from '../components/DateRangeFilter'
import Badge from '../components/ui/badge'
import Button from '../components/ui/button'
import { Card, CardContent, CardHeader } from '../components/ui/card'
import { Select, SelectContent, SelectItem, SelectTrigger } from '../components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/ui/table'
import { DateRangePreset, DateRangeValue, resolveDateRange } from '../lib/dateRanges'
import { hasPermission } from '../lib/auth'

const displayStatus = (s: string) => {
  if (s === 'PENDING') return 'WAITING'
  if (s === 'FUNDED') return 'Awarded'
  return s
}

const money = (value?: string | number) => `TZS ${Number(value || 0).toLocaleString()}`

type ReconciliationProgress = {
  similar: number
  required: number
  percent: number
}

const reconciliationStatuses = ['FUNDED', 'COMPLETED'] as const

const requestTime = (row: SupportRequest) => {
  const time = row.createdAt ? new Date(row.createdAt).getTime() : 0
  return Number.isFinite(time) ? time : 0
}

const isBefore = (row: SupportRequest, anchor: SupportRequest) => {
  const rowTime = requestTime(row)
  const anchorTime = requestTime(anchor)
  return rowTime < anchorTime || (rowTime === anchorTime && row.id < anchor.id)
}

const isAfter = (row: SupportRequest, anchor: SupportRequest) => {
  const rowTime = requestTime(row)
  const anchorTime = requestTime(anchor)
  return rowTime > anchorTime || (rowTime === anchorTime && row.id > anchor.id)
}

const withinFivePercent = (anchor: SupportRequest, row: SupportRequest) => {
  const anchorAmount = Math.round(Number(anchor.requestedAmount || 0) * 100)
  const rowAmount = Math.round(Number(row.requestedAmount || 0) * 100)
  return rowAmount * 100 >= anchorAmount * 95 && rowAmount * 100 <= anchorAmount * 105
}

const requesterKey = (row: SupportRequest) => `phone:${row.initiatorPhoneNumber || ''}`

// Mirrors withdraw-rules: anchor = requester's latest FUNDED/COMPLETED request;
// required = earlier similar supported requests + 1; similar = later supported requests
// from other users within +/-5% of the anchor's requested amount.
const buildReconciliationProgress = (rows: SupportRequest[]) => {
  const supported = rows.filter((row) => row.status === 'FUNDED' || row.status === 'COMPLETED')
  const byRequester = new Map<string, SupportRequest[]>()
  for (const row of supported) {
    const key = requesterKey(row)
    const own = byRequester.get(key)
    if (own) own.push(row)
    else byRequester.set(key, [row])
  }

  const progress = new Map<string, ReconciliationProgress>()
  for (const [key, own] of byRequester) {
    let anchor = own[0]
    for (const row of own) {
      if (isAfter(row, anchor)) anchor = row
    }

    let earlier = 0
    let similar = 0
    for (const row of supported) {
      if (!withinFivePercent(anchor, row)) continue
      if (isBefore(row, anchor)) earlier += 1
      else if (requesterKey(row) !== key && isAfter(row, anchor)) similar += 1
    }

    const required = earlier + 1
    const percent = required <= 0 ? 0 : Math.max(0, Math.min(99, Math.round((similar * 100) / required)))
    progress.set(key, { similar, required, percent })
  }
  return progress
}

const loadSupportedRequestsForReconciliation = async () => {
  const byId = new Map<number, SupportRequest>()
  for (const status of reconciliationStatuses) {
    let page = 0
    while (page < 500) {
      const data = await listSupportRequests({ status, page, size: 100 })
      const content = data.content || []
      for (const row of content) byId.set(row.id, row)
      if (content.length === 0 || page + 1 >= (data.totalPages || 0)) break
      page += 1
    }
  }
  return Array.from(byId.values())
}

const statusTone = (status: string) => {
  if (status === 'PENDING') return 'border-amber-500/30 bg-amber-500/10 text-amber-200'
  if (status === 'ACTIVE') return 'border-sky-500/30 bg-sky-500/10 text-sky-200'
  if (status === 'FUNDED') return 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
  if (status === 'COMPLETED') return 'border-green-500/30 bg-green-500/10 text-green-200'
  return 'border-border bg-muted text-muted-foreground'
}

const initialRange: DateRangeValue = { preset: 'THIS_MONTH' }
const allowedPresets: DateRangePreset[] = ['ALL_TIME', 'TODAY', 'YESTERDAY', 'THIS_WEEK', 'THIS_MONTH', 'LAST_MONTH', 'CUSTOM']

const rangeFromSearch = (searchParams: URLSearchParams): DateRangeValue => {
  const presetParam = searchParams.get('preset')
  const preset = allowedPresets.includes(presetParam as DateRangePreset) ? (presetParam as DateRangePreset) : initialRange.preset
  return {
    preset,
    from: searchParams.get('from') || undefined,
    to: searchParams.get('to') || undefined,
  }
}

export default function Requests() {
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const requesterPhone = searchParams.get('initiatorPhoneNumber') || ''
  const canReadAnalytics = hasPermission('SUPPORT_ANALYTICS_READ') && !requesterPhone
  const [items, setItems] = useState<SupportRequest[]>([])
  const [analytics, setAnalytics] = useState<SupportRequestAnalytics | null>(null)
  const [status, setStatus] = useState<string>(searchParams.get('status') || 'ALL')
  const [range, setRange] = useState<DateRangeValue>(() => rangeFromSearch(searchParams))
  const [loading, setLoading] = useState(true)
  const [analyticsLoading, setAnalyticsLoading] = useState(true)
  const [pageNumber, setPageNumber] = useState(0)
  const [totalPages, setTotalPages] = useState(0)
  const [totalElements, setTotalElements] = useState(0)
  const [error, setError] = useState('')
  const [reconciliation, setReconciliation] = useState<Map<string, ReconciliationProgress>>(() => new Map())
  const loadVersion = useRef(0)
  const reconciliationLoaded = useRef(false)

  const rangeParams = useMemo(() => resolveDateRange(range), [range])

  const load = useCallback(async (pageNumber = 0, append = false) => {
    const version = ++loadVersion.current
    setLoading(true); setError('')
    try {
      const page = await listSupportRequests({
        status: status === 'ALL' ? undefined : status,
        initiatorPhoneNumber: requesterPhone || undefined,
        createdFrom: rangeParams.createdFrom,
        createdTo: rangeParams.createdTo,
        page: pageNumber,
        size: 100,
      })
      if (version !== loadVersion.current) return
      setItems(old => append ? [...old, ...page.content] : page.content)
      setPageNumber(pageNumber); setTotalPages(page.totalPages); setTotalElements(page.totalElements)
    } catch {
      if (version === loadVersion.current) setError('Unable to load requests. Please try again.')
    } finally {
      if (version === loadVersion.current) setLoading(false)
    }
  }, [status, requesterPhone, rangeParams.createdFrom, rangeParams.createdTo])
  useEffect(() => { load(); return () => { loadVersion.current++ } }, [load])

  useEffect(() => {
    if (reconciliationLoaded.current || items.length === 0) return
    reconciliationLoaded.current = true
    let cancelled = false
    const loadReconciliation = async () => {
      try {
        const rows = await loadSupportedRequestsForReconciliation()
        if (!cancelled) setReconciliation(buildReconciliationProgress(rows))
      } catch {
        // Reconciliation progress is supplementary; keep the request queue usable if it fails.
      }
    }
    loadReconciliation()
    return () => { cancelled = true }
  }, [items.length])

  useEffect(() => {
    if (!canReadAnalytics) {
      setAnalytics(null)
      setAnalyticsLoading(false)
      return
    }
    const loadAnalytics = async () => {
      setAnalyticsLoading(true)
      try {
        const data = await getSupportRequestAnalytics({
          status: status === 'ALL' ? undefined : status,
          createdFrom: rangeParams.createdFrom,
          createdTo: rangeParams.createdTo,
        })
        setAnalytics(data)
      } finally {
        setAnalyticsLoading(false)
      }
    }
    loadAnalytics()
  }, [canReadAnalytics, status, rangeParams.createdFrom, rangeParams.createdTo])

  return (
    <div className="space-y-6">
      <Card className="overflow-hidden">
        <CardHeader className="border-b border-border/70 bg-gradient-to-r from-emerald-500/10 via-transparent to-sky-500/10">
          <div className="flex flex-col gap-4 xl:flex-row xl:items-end xl:justify-between">
            <div className="space-y-2">
              <p className="text-xs uppercase tracking-[0.25em] text-muted-foreground">Support Desk</p>
              <div>
                <h1 className="text-2xl font-semibold">Support Requests</h1>
                <p className="text-sm text-muted-foreground">Filter by time and status, then review the entire queue in the same window.</p>
              </div>
            </div>
            <div className="grid gap-3 lg:grid-cols-[minmax(180px,220px)_auto]">
              <div className="space-y-1">
                <label className="text-xs uppercase tracking-[0.18em] text-muted-foreground">Status</label>
                <Select value={status} onValueChange={setStatus}>
                  <SelectTrigger className="min-w-[180px]" placeholder="All statuses" />
                  <SelectContent>
                    <SelectItem value="ALL">All Statuses</SelectItem>
                    <SelectItem value="PENDING">WAITING</SelectItem>
                    <SelectItem value="ACTIVE">Active</SelectItem>
                    <SelectItem value="FUNDED">Awarded</SelectItem>
                    <SelectItem value="COMPLETED">Completed</SelectItem>
                    <SelectItem value="CANCELLED">Cancelled</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <DateRangeFilter value={range} onChange={setRange} />
            </div>
          </div>
        </CardHeader>
      </Card>

      {requesterPhone && <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border p-4">
        <p>Requests by <strong>{requesterPhone}</strong></p>
        <Link className="text-primary underline" to="/requests">View all users’ requests</Link>
      </div>}
      {error && <div role="alert" className="rounded border border-red-500 p-3">{error} <Button variant="outline" onClick={() => load()}>Retry</Button></div>}
      {canReadAnalytics && (
        <div className="space-y-4">
          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
            <Card className="border-emerald-500/20">
              <CardContent className="space-y-2 pt-5">
                <div className="text-xs uppercase tracking-[0.18em] text-muted-foreground">Total Requests</div>
                <div className="text-3xl font-semibold">{analyticsLoading ? '...' : analytics?.totalRequests ?? 0}</div>
              </CardContent>
            </Card>
            <Card className="border-sky-500/20">
              <CardContent className="space-y-2 pt-5">
                <div className="text-xs uppercase tracking-[0.18em] text-muted-foreground">Requested Total</div>
                <div className="text-3xl font-semibold">{analyticsLoading ? '...' : money(analytics?.totalRequestedAmount)}</div>
              </CardContent>
            </Card>
            <Card className="border-amber-500/20">
              <CardContent className="space-y-2 pt-5">
                <div className="text-xs uppercase tracking-[0.18em] text-muted-foreground">Base Total</div>
                <div className="text-3xl font-semibold">{analyticsLoading ? '...' : money(analytics?.totalBaseAmount)}</div>
              </CardContent>
            </Card>
            <Card className="border-violet-500/20">
              <CardContent className="space-y-2 pt-5">
                <div className="text-xs uppercase tracking-[0.18em] text-muted-foreground">Sponsored Total</div>
                <div className="text-3xl font-semibold">{analyticsLoading ? '...' : money(analytics?.totalSponsoredAmount)}</div>
              </CardContent>
            </Card>
          </div>

          <Card>
            <CardHeader>
              <div className="text-lg font-medium">Status Breakdown</div>
             </CardHeader>
            <CardContent>
              <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-5">
                {(analytics?.statusTotals || []).map((entry) => (
                  <div key={entry.status} className={`rounded-xl border p-4 ${statusTone(entry.status)}`}>
                    <div className="text-xs uppercase tracking-[0.15em]">{displayStatus(entry.status)}</div>
                    <div className="mt-3 text-2xl font-semibold">{entry.count}</div>
                    <div className="mt-1 text-sm opacity-80">{money(entry.amount)}</div>
                  </div>
                ))}
              </div>
            </CardContent>
          </Card>
        </div>
      )}

      <Card>
        <CardHeader>
          <div className="flex items-center justify-between">
            <div>
              <div className="text-lg font-medium">Request Queue</div>
              <div className="text-sm text-muted-foreground">Every row below reflects the selected time range.</div>
            </div>
            <Badge>{items.length} of {totalElements} requests</Badge>
          </div>
        </CardHeader>
        <CardContent className="p-0">
          <div className="bg-card overflow-hidden rounded-b-lg">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>#</TableHead>
                  <TableHead>Title</TableHead>
                  <TableHead>Initiator Phone</TableHead>
                  <TableHead>Created</TableHead>
                  <TableHead>Base Amount</TableHead>
                  <TableHead>Requested</TableHead>
                  <TableHead>Sponsored</TableHead>
                  <TableHead>Status</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {loading ? (
                  <TableRow><TableCell colSpan={8}>Loading…</TableCell></TableRow>
                ) : items.length === 0 ? (
                  <TableRow><TableCell colSpan={8}>No requests found for this range</TableCell></TableRow>
                ) : (
                  items.map((it, idx) => {
                    const progress = reconciliation.get(requesterKey(it))
                    return (
                      <TableRow key={it.id} className="cursor-pointer hover:bg-muted/40" onClick={() => navigate(`/requests/${it.id}`)}>
                        <TableCell>{idx + 1}</TableCell>
                        <TableCell>
                          <div>{it.name}</div>
                          {progress && (
                            <div className="text-xs text-muted-foreground">({progress.percent}%)</div>
                          )}
                        </TableCell>
                        <TableCell>{it.initiatorPhoneNumber}</TableCell>
                        <TableCell>{it.createdAt ? new Date(it.createdAt).toLocaleString() : '—'}</TableCell>
                        <TableCell>{money(it.baseAmount)}</TableCell>
                        <TableCell>{money(it.requestedAmount)}</TableCell>
                        <TableCell>{money(it.sponsoredAmount)}</TableCell>
                        <TableCell>
                          <Badge variant={it.status === 'REJECTED' ? 'destructive' : 'default'}>{displayStatus(it.status)}</Badge>
                        </TableCell>
                      </TableRow>
                    )
                  })
                )}
              </TableBody>
            </Table>
          </div>
          {pageNumber + 1 < totalPages && <div className="p-4"><Button variant="outline" disabled={loading} onClick={() => load(pageNumber + 1, true)}>{loading ? 'Loading…' : 'Load more requests'}</Button></div>}
        </CardContent>
      </Card>
    </div>
  )
}
