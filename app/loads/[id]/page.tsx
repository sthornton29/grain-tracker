import Link from 'next/link'
import { notFound } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { computeBushels } from '@/lib/shrink'
import { CONTRACT_TYPE_LABEL } from '@/lib/contracts'
import { truckDisplay, truckExportLabel } from '@/lib/trucks'
import { fmtDate } from '@/lib/format-date'
import LoadAttachments from '@/components/load-attachments'
import LoadPdfBar from './load-pdf-bar'
import DeleteLoadButton from './delete-load-button'
import type { ExportCell, ExportPayload, ExportSection, NumFmt, SummaryCard } from '@/lib/exports'
import { describeSale, fetchLoadSales, saleAllocations, saleKind, type LoadSale, type SaleAllocation } from '@/lib/load-sales'
import { spotPriceChip } from '@/lib/spot-price'

export const dynamic = 'force-dynamic'

// Read-only load detail — everything about one load on a single, printable page:
// identity/logistics, weights/bushels, the split breakdown, the linked contract,
// and the payment (from the settlement that matched this load's ticket). Distinct
// from /loads/[id]/edit (the form). "Edit" and "Print / PDF" actions sit up top;
// the document below prints clean (nav + buttons are no-print).

type LoadShape = {
  id: string
  date: string
  time: string | null
  ticket_number: string | null
  buyer_ticket_number?: string | null
  crop_year: number | null
  gross_weight: number | null
  tare_weight: number | null
  net_weight: number | null
  moisture: number | null
  test_weight: number | null
  dry_bushels_override: number | null
  from_type: 'field' | 'bin' | null
  to_type: 'bin' | 'buyer' | null
  truck: { name_or_number: string } | null
  truck_label: string | null
  hauler_truck: string | null
  crop: { name: string; base_moisture_pct: number | null; base_lb_per_bushel: number | null } | null
  from_field: { name_or_number: string; farm: { name: string; fsa_number: string | null } | null } | null
  from_bin: { name_or_number: string } | null
  to_bin: { name_or_number: string } | null
  to_buyer: { name: string } | null
  contract: {
    id: string
    contract_number: string
    contract_type: 'forward' | 'hta' | 'basis'
    buyer: { name: string } | null
    delivery_location: { name: string } | null
  } | null
}

type SplitShape = {
  id: string
  field_id: string
  net_weight: number
  percentage: number
  wet_bushels: number | null
  dry_bushels: number | null
  field: { name_or_number: string } | null
}

type SettlementLineShape = {
  id: string
  ticket_number: string | null
  load_id: string | null
  net_bushels: number
  gross_revenue: number
  discounts: number
  net_revenue: number | null
  price_per_bushel: number | null
  settlement: {
    id: string
    settlement_number: string | null
    settlement_date: string
    buyer: { name: string } | null
  } | null
}

type PaymentState = 'paid' | 'ambiguous' | 'unpaid' | 'na'

/** A contract a sale part points at (the load's own contract or a split's). */
type SaleContractShape = {
  id: string
  contract_number: string
  contract_type: 'forward' | 'hta' | 'basis'
  delivery_location: { name: string } | null
}

const LINE_SELECT = `
  id, ticket_number, load_id, net_bushels, gross_revenue, discounts, net_revenue, price_per_bushel,
  settlement:settlements(id, settlement_number, settlement_date, buyer:buyers(name))
`

// Bushels and pounds on screen are whole numbers; pass d for prices.
const fmt = (n: number | null | undefined, d = 0) =>
  n == null || !Number.isFinite(Number(n)) ? '—' : Number(n).toLocaleString(undefined, { maximumFractionDigits: d })
const usd = (n: number | null | undefined, d = 2) =>
  n == null || !Number.isFinite(Number(n)) ? '—' : `$${Number(n).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d })}`

export default async function LoadDetailPage({ params }: { params: { id: string } }) {
  const supabase = createClient()

  const { data, error } = await supabase
    .from('loads')
    .select(`
      id, date, time, ticket_number, buyer_ticket_number, crop_year,
      gross_weight, tare_weight, net_weight, moisture, test_weight, dry_bushels_override,
      from_type, to_type, hauler_truck, truck_label,
      truck:trucks(name_or_number),
      crop:crops(name, base_moisture_pct, base_lb_per_bushel),
      from_field:fields!loads_from_field_id_fkey(name_or_number, farm:farms(name, fsa_number)),
      from_bin:bins!loads_from_bin_id_fkey(name_or_number),
      to_bin:bins!loads_to_bin_id_fkey(name_or_number),
      to_buyer:buyers(name),
      contract:contracts(id, contract_number, contract_type, buyer:buyers(name), delivery_location:delivery_locations(name))
    `)
    .eq('id', params.id)
    .single()
  if (error || !data) notFound()
  const load = data as unknown as LoadShape

  const ticket = load.ticket_number?.trim() || null
  // The buyer's ticket stored on the load after an earlier match (091) is an
  // exact key too: a re-issued statement prints that number.
  const buyerTicket = load.buyer_ticket_number?.trim() || null

  // Splits, the matching settlement line(s), and the attachment count — fetched
  // in parallel. Payment matches by the persisted load_id FK first (authoritative
  // after the settlement screen's relink), then by ticket number.
  const [splitsRes, fkLinesRes, ticketLinesRes, ticketLoadCountRes, attachmentRes] = await Promise.all([
    supabase.from('load_splits').select('id, field_id, net_weight, percentage, wet_bushels, dry_bushels, field:fields(name_or_number)').eq('load_id', params.id),
    supabase.from('settlement_lines').select(LINE_SELECT).eq('load_id', params.id),
    ticket || buyerTicket
      ? supabase.from('settlement_lines').select(LINE_SELECT).or([ticket ? `ticket_number.ilike.${ticket}` : null, buyerTicket ? `ticket_number.ilike.${buyerTicket}` : null].filter(Boolean).join(','))
      : Promise.resolve({ data: [] }),
    ticket ? supabase.from('loads').select('id', { count: 'exact', head: true }).ilike('ticket_number', ticket) : Promise.resolve({ count: 1 }),
    supabase.from('load_attachments').select('id', { count: 'exact', head: true }).eq('load_id', params.id),
  ])

  const splits = ((splitsRes.data as unknown as SplitShape[]) ?? []).sort((a, b) => b.net_weight - a.net_weight)
  const fkLine = ((fkLinesRes.data as unknown as SettlementLineShape[]) ?? [])[0] ?? null
  const ticketLines = (ticketLinesRes.data as unknown as SettlementLineShape[]) ?? []
  const sameTicketLoadCount = (ticketLoadCountRes as { count: number | null }).count ?? 1
  const attachmentCount = (attachmentRes as { count: number | null }).count ?? 0

  // Resolve the payment state. Only buyer-delivered loads can be settled.
  let paymentLine: SettlementLineShape | null = null
  let paymentState: PaymentState
  if (load.to_type !== 'buyer') {
    paymentState = 'na'
  } else if (fkLine) {
    paymentLine = fkLine
    paymentState = 'paid'
  } else if (ticket && ticketLines.length > 0) {
    paymentLine = ticketLines[0]
    paymentState = sameTicketLoadCount > 1 ? 'ambiguous' : 'paid'
  } else {
    paymentState = 'unpaid'
  }

  const { wetBushels, dryBushels } = computeBushels({
    netWeightLb: load.net_weight,
    moisturePct: load.moisture,
    baseMoisturePct: load.crop?.base_moisture_pct ?? null,
    baseLbPerBushel: load.crop?.base_lb_per_bushel ?? null,
    dryBushelsOverride: load.dry_bushels_override,
  })

  // HOW IT WAS SOLD (094): the sale rows (one per part), through the seam —
  // a load with only the contract mirror (pre-094) reads as one full
  // contract part. The contracts any part points at are fetched for their
  // numbers and links.
  let saleRows: LoadSale[] = []
  try { saleRows = await fetchLoadSales(supabase, { loadIds: [params.id] }) } catch { saleRows = [] }
  const allocs: SaleAllocation[] = saleAllocations(
    [{ id: load.id, contract_id: load.contract?.id ?? null, to_type: load.to_type, dryBu: dryBushels ?? 0 }],
    saleRows,
  ).get(load.id) ?? []
  const saleContractIds = Array.from(new Set(allocs.filter((a) => a.saleType === 'contract' && a.contractId).map((a) => a.contractId as string)))
  const saleContracts = new Map<string, SaleContractShape>()
  if (saleContractIds.length > 0) {
    const { data: cs } = await supabase
      .from('contracts')
      .select('id, contract_number, contract_type, delivery_location:delivery_locations(name)')
      .in('id', saleContractIds)
    for (const c of ((cs as unknown as SaleContractShape[]) ?? [])) saleContracts.set(c.id, c)
  }
  const contractNumberOf = (id: string) => saleContracts.get(id)?.contract_number ?? (load.contract?.id === id ? load.contract.contract_number : null)
  const saleKindOf = saleKind(allocs, load)
  const saleDescription = describeSale(allocs, contractNumberOf, load)
  const buyerNameText = load.to_buyer?.name ?? null
  /** How one part was sold, for the export's Sale parts table (its bushels sit
   *  beside it as a number): "Contract #2002960604-10" / "Spot · est. $13.39 (…)". */
  const partLabel = (a: SaleAllocation): string => {
    if (a.saleType === 'contract') return `Contract #${contractNumberOf(a.contractId ?? '') ?? '?'}`
    if (a.saleType === 'spot') return `Spot · ${a.sale ? spotPriceChip(a.sale, buyerNameText) : 'no price yet'}`
    return 'Price later'
  }

  // Discrepancy (paid only): our dry bu vs their settled net bu, flagged > 1%
  // — the same rule the settlement reconciliation screen uses.
  const ourBu = dryBushels ?? 0
  const theirBu = paymentState === 'paid' && paymentLine ? Number(paymentLine.net_bushels ?? 0) : null
  const diffPct = theirBu != null && ourBu > 0 ? ((theirBu - ourBu) / ourBu) * 100 : null
  const diffFlag = diffPct != null && Math.abs(diffPct) > 1

  const fromText = load.from_type === 'field'
    ? (splits.length > 0
        ? `Split — ${splits.length} fields`
        : `${load.from_field?.name_or_number ?? '—'}${load.from_field?.farm?.name ? ` · ${load.from_field.farm.name}` : ''}`)
    : load.from_type === 'bin'
      ? `Bin — ${load.from_bin?.name_or_number ?? '—'}`
      : '—'
  const toText = load.to_type === 'bin'
    ? `Bin — ${load.to_bin?.name_or_number ?? '—'}`
    : load.to_type === 'buyer'
      ? `${load.to_buyer?.name ?? '—'}${load.contract?.delivery_location?.name ? ` · ${load.contract.delivery_location.name}` : ''}`
      : '—'
  const dateTime = `${fmtDate(load.date)}${load.time ? ` · ${load.time.slice(0, 5)}` : ''}`

  // ---- Export payload (jsPDF / Excel), mirroring the on-screen document ----
  // Item / Value tables. A number stays a number (each cell carries its own
  // format, the unit is in the label), a date is the raw ISO day, and a
  // missing value is a blank — never a dash standing in for one.
  const KV: ExportSection['columns'] = [{ label: 'Item' }, { label: 'Value', align: 'right' }]
  const num = (n: number | null | undefined, format: NumFmt): ExportCell =>
    n == null || !Number.isFinite(Number(n)) ? '' : { v: Number(n), format }
  const noDash = (s: string): string => (s === '—' ? '' : s)
  const saleCell: ExportCell = saleKindOf === 'unassigned' ? { v: saleDescription, tone: 'warning' } : saleDescription
  const sections: ExportSection[] = []
  sections.push({
    title: 'Load & Logistics',
    columns: KV,
    rows: [
      ['Date', { v: load.date, format: 'date' }],
      ...(load.time ? [['Time', load.time.slice(0, 5)] as ExportCell[]] : []),
      ['Ticket #', ticket ?? ''],
      ...(buyerTicket && buyerTicket !== ticket ? [["Buyer's ticket #", buyerTicket] as ExportCell[]] : []),
      ['Truck', truckExportLabel(load)],
      ['Crop', load.crop?.name ?? ''],
      ['Crop year', load.crop_year != null ? String(load.crop_year) : ''],
      ['From', noDash(fromText)],
      ['To', noDash(toText)],
      ['Contract', load.contract ? `#${load.contract.contract_number}` : ''],
      ...(load.to_type === 'buyer' ? [['Sale', saleCell] as ExportCell[]] : []),
    ],
  })
  sections.push({
    title: 'Weights & Bushels',
    columns: KV,
    rows: [
      ['Gross (lb)', num(load.gross_weight, 'lbs')],
      ['Tare (lb)', num(load.tare_weight, 'lbs')],
      ['Net (lb)', num(load.net_weight, 'lbs')],
      ['Moisture (%)', num(load.moisture, 'dec1')],
      ['Test weight (lb/bu)', num(load.test_weight, 'dec1')],
      ['Wet bushels', num(wetBushels, 'bu')],
      [load.dry_bushels_override != null ? 'Dry bushels (set on the load: ticket net or by hand)' : 'Dry bushels', num(dryBushels, 'bu')],
    ],
  })
  if (splits.length > 0) {
    sections.push({
      title: `Split across ${splits.length} fields`,
      columns: [
        { label: 'Field' }, { label: 'Net (lb)', align: 'right', format: 'lbs' }, { label: '% of load', align: 'right', format: 'pct1' },
        { label: 'Wet bu', align: 'right', format: 'bu' }, { label: 'Dry bu', align: 'right', format: 'bu' },
      ],
      rows: splits.map((s) => [s.field?.name_or_number ?? '', num(s.net_weight, 'lbs'), num(s.percentage, 'pct1'), num(s.wet_bushels, 'bu'), num(s.dry_bushels, 'bu')]),
    })
  }
  if (load.to_type === 'buyer') {
    sections.push({
      title: 'Sale',
      columns: KV,
      rows: [
        ['Sold as', saleCell],
        ['Buyer', load.to_buyer?.name ?? ''],
        ...(load.contract?.delivery_location?.name ? [['Delivery location', load.contract.delivery_location.name] as ExportCell[]] : []),
      ],
    })
    // One line per part, as on screen: how it was sold, and its bushels as a number.
    if (allocs.length > 0) {
      sections.push({
        title: 'Sale parts',
        columns: [{ label: 'Sold as' }, { label: 'Bushels', align: 'right', format: 'bu' }],
        rows: allocs.map((a) => [partLabel(a), a.bushels]),
      })
    }
  }
  sections.push({
    title: 'Payment',
    columns: KV,
    rows:
      paymentState === 'na'
        ? [['Status', 'Stored in bin — not a buyer sale']]
        : paymentState === 'unpaid'
          ? [['Status', { v: 'Unpaid — no settlement matched to this ticket', tone: 'warning' }]]
          : paymentState === 'ambiguous'
            ? [
                ['Status', { v: 'Ambiguous — multiple loads share this ticket', tone: 'warning' }],
                ['Settlement #', paymentLine?.settlement?.settlement_number ?? ''],
              ]
            : [
                ['Status', { v: 'Paid', tone: 'favorable' }],
                ['Settlement #', paymentLine?.settlement?.settlement_number ?? ''],
                ['Settlement date', paymentLine?.settlement?.settlement_date ? { v: paymentLine.settlement.settlement_date, format: 'date' } : ''],
                ['Buyer', paymentLine?.settlement?.buyer?.name ?? ''],
                ['Their net bu', num(paymentLine?.net_bushels, 'bu')],
                ['Our dry bu', num(ourBu, 'bu')],
                // Their bushels against ours, red past 1% as on screen.
                [
                  diffFlag ? 'Difference, theirs vs ours (over 1%)' : 'Difference, theirs vs ours',
                  diffPct != null ? { v: diffPct, format: 'pct1', ...(diffFlag ? { tone: 'unfavorable' as const } : {}) } : '',
                ],
                ['Gross revenue', num(paymentLine?.gross_revenue, 'usd2')],
                ['Discounts', num(paymentLine?.discounts, 'usd2')],
                ['Net revenue', num(paymentLine?.net_revenue, 'usd2')],
                ['Price ($/bu)', num(paymentLine?.price_per_bushel, 'price4')],
              ],
  })
  sections.push({
    title: 'Attachments',
    columns: KV,
    rows: [['Files on file', { v: attachmentCount, format: 'int' }]],
  })

  const paymentCard: SummaryCard =
    paymentState === 'paid' ? { label: 'Payment', value: 'Paid', tone: 'favorable' }
    : paymentState === 'unpaid' ? { label: 'Payment', value: 'Unpaid', tone: 'warning' }
    : paymentState === 'ambiguous' ? { label: 'Payment', value: 'Ambiguous', tone: 'warning' }
    : { label: 'Payment', value: 'Stored' }
  const payload: ExportPayload = {
    title: ticket ? `Load — Ticket #${ticket}` : `Load — ${fmtDate(load.date)}`,
    filters: [load.crop?.name, dateTime, load.crop_year != null ? `${load.crop_year} crop` : null].filter(Boolean).join(' · '),
    filename: `load-${ticket ?? load.date}`,
    // The four cards at the top of the page.
    summary: [
      { label: 'Dry bushels', value: fmt(dryBushels) },
      { label: 'Net weight', value: `${fmt(load.net_weight, 0)} lb` },
      { label: 'Crop', value: load.crop?.name ?? '—' },
      paymentCard,
    ],
    singleSheet: true,
    sections,
  }

  return (
    <div className="space-y-4">
      {/* Header + actions. Buttons are no-print; the document below prints clean. */}
      <div className="flex items-end gap-3 flex-wrap">
        <div className="flex-1 min-w-0">
          <h1 className="text-2xl font-bold">{ticket ? `Load · Ticket #${ticket}` : `Load · ${fmtDate(load.date)}`}</h1>
          <p className="text-sm text-slate-500">
            {[load.crop?.name, dateTime, load.crop_year != null ? `${load.crop_year} crop` : null].filter(Boolean).join(' · ')}
          </p>
        </div>
        <div className="flex gap-2 flex-wrap no-print">
          <Link href="/loads" className="inline-flex items-center rounded-lg bg-white border border-slate-300 px-3 min-h-11 text-sm">Back</Link>
          <Link href={`/loads/${load.id}/edit`} className="inline-flex items-center rounded-lg bg-white border border-slate-300 px-3 min-h-11 text-sm font-semibold text-brand-deep">Edit</Link>
          <DeleteLoadButton loadId={load.id} />
          <LoadPdfBar payload={payload} />
        </div>
      </div>

      {/* Summary cards */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <StatCard label="Dry bushels" value={fmt(dryBushels)} />
        <StatCard label="Net weight" value={`${fmt(load.net_weight, 0)} lb`} />
        <StatCard label="Crop" value={load.crop?.name ?? '—'} />
        <StatCard label="Payment"><PaymentBadge state={paymentState} /></StatCard>
      </div>

      <Section title="Load & Logistics">
        <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-8 gap-y-2 px-4 py-3">
          <Def label="Date / time" value={dateTime} />
          <Def label="Ticket #" value={ticket ?? '—'} sub={buyerTicket && buyerTicket !== ticket ? `buyer's ticket ${buyerTicket}` : undefined} />
          <Def label="Truck" value={truckDisplay(load).name || '—'} sub={truckDisplay(load).hauler ? 'hauler' : undefined} />
          <Def label="Crop" value={`${load.crop?.name ?? '—'}${load.crop_year != null ? ` · ${load.crop_year} crop` : ''}`} />
          <Def label="From" value={fromText} />
          <Def label="To" value={toText} />
        </dl>
      </Section>

      <Section title="Weights & Bushels">
        <dl className="grid grid-cols-2 sm:grid-cols-4 gap-x-8 gap-y-2 px-4 py-3">
          <Def label="Gross (lb)" value={fmt(load.gross_weight, 0)} />
          <Def label="Tare (lb)" value={fmt(load.tare_weight, 0)} />
          <Def label="Net (lb)" value={fmt(load.net_weight, 0)} />
          <Def label="Moisture" value={load.moisture != null ? `${load.moisture}%` : '—'} />
          <Def label="Test weight" value={load.test_weight != null ? `${load.test_weight} lb/bu` : '—'} />
          <Def label="Wet bushels" value={fmt(wetBushels)} />
          <Def label="Dry bushels" value={fmt(dryBushels)} sub={load.dry_bushels_override != null ? 'set on the load (ticket net or by hand)' : undefined} />
        </dl>
      </Section>

      {splits.length > 0 && (
        <Section title={`Split across ${splits.length} fields`}>
          <Table headers={['Field', 'Net lb', '%', 'Wet bu', 'Dry bu']}>
            {splits.map((s) => (
              <tr key={s.id} className="border-t border-slate-100">
                <td className="px-3 py-2">{s.field?.name_or_number ?? '—'}</td>
                <td className="px-3 py-2 text-right tabular-nums">{fmt(s.net_weight)}</td>
                <td className="px-3 py-2 text-right tabular-nums">{s.percentage.toFixed(1)}%</td>
                <td className="px-3 py-2 text-right tabular-nums">{fmt(s.wet_bushels)}</td>
                <td className="px-3 py-2 text-right tabular-nums">{fmt(s.dry_bushels)}</td>
              </tr>
            ))}
          </Table>
        </Section>
      )}

      {load.to_type === 'buyer' && (
        <Section title="Sale">
          {saleKindOf === 'unassigned' ? (
            <div className="px-4 py-3 flex items-center gap-3 flex-wrap">
              <span className="inline-block rounded-full px-3 py-1 text-sm font-semibold bg-amber-100 text-amber-800">No sale type yet</span>
              <span className="text-sm text-slate-600">Was this load on a contract, sold spot, or priced later?</span>
              <Link href={`/loads/${load.id}/edit`} className="text-brand-deep text-sm font-semibold no-print min-h-11 inline-flex items-center">Set it →</Link>
            </div>
          ) : (
            <div className="px-4 py-3 space-y-3">
              <div className="text-sm font-semibold text-slate-800">{saleDescription}</div>
              <ul className="space-y-2">
                {allocs.map((a, i) => {
                  const c = a.saleType === 'contract' && a.contractId ? saleContracts.get(a.contractId) ?? null : null
                  return (
                    <li key={i} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm border-t border-slate-100 pt-2 first:border-t-0 first:pt-0">
                      <span className="tabular-nums font-semibold text-slate-900 w-24">{fmt(a.bushels)} bu</span>
                      {a.saleType === 'contract' ? (
                        <>
                          <span className="text-slate-700">
                            Contract #{contractNumberOf(a.contractId ?? '') ?? '?'}
                            {c ? <span className="text-slate-500"> · {CONTRACT_TYPE_LABEL[c.contract_type] ?? c.contract_type}</span> : null}
                            {c?.delivery_location?.name ? <span className="text-slate-500"> · {c.delivery_location.name}</span> : null}
                          </span>
                          {a.contractId && (
                            <Link href={`/contracts/${a.contractId}`} className="text-brand-deep font-semibold no-print min-h-11 inline-flex items-center">View contract →</Link>
                          )}
                        </>
                      ) : a.saleType === 'spot' ? (
                        <>
                          <span className="text-xs rounded px-2 py-0.5 bg-sky-100 text-sky-800">Spot</span>
                          <span className="text-slate-600">{a.sale ? spotPriceChip(a.sale, buyerNameText) : 'no price yet'}</span>
                        </>
                      ) : (
                        <>
                          <span className="text-xs rounded px-2 py-0.5 bg-indigo-100 text-indigo-800">Price later</span>
                          <span className="text-slate-600">unpriced until you price it</span>
                        </>
                      )}
                    </li>
                  )
                })}
              </ul>
            </div>
          )}
        </Section>
      )}

      <Section title="Payment">
        {paymentState === 'na' ? (
          <p className="px-4 py-3 text-sm text-slate-500">Delivered to a bin (storage), not sold to a buyer — no settlement applies.</p>
        ) : paymentState === 'unpaid' ? (
          <div className="px-4 py-3 flex items-center gap-2 flex-wrap">
            <PaymentBadge state="unpaid" />
            <span className="text-sm text-slate-600">No settlement record matched to this ticket yet.</span>
          </div>
        ) : paymentState === 'ambiguous' ? (
          <div className="px-4 py-3 space-y-2">
            <div className="flex items-center gap-2 flex-wrap">
              <PaymentBadge state="ambiguous" />
              <span className="text-sm text-slate-600">More than one load shares this ticket number, so we can&apos;t be sure which load this settlement paid. Open the settlement to confirm the match.</span>
            </div>
            {paymentLine?.settlement && (
              <Link href={`/settlements/${paymentLine.settlement.id}`} className="text-brand-deep text-sm font-semibold no-print">
                View settlement {paymentLine.settlement.settlement_number ? `#${paymentLine.settlement.settlement_number}` : ''} →
              </Link>
            )}
          </div>
        ) : (
          <div className="px-4 py-3 space-y-3">
            <dl className="grid grid-cols-2 sm:grid-cols-4 gap-x-8 gap-y-2">
              <Def label="Settlement #" value={paymentLine?.settlement?.settlement_number ?? '—'} />
              <Def label="Settlement date" value={paymentLine?.settlement?.settlement_date ? fmtDate(paymentLine.settlement.settlement_date) : '—'} />
              <Def label="Buyer" value={paymentLine?.settlement?.buyer?.name ?? '—'} />
              <Def label="$ / bu" value={fmt(paymentLine?.price_per_bushel, 4)} />
              <Def label="Their net bu" value={fmt(paymentLine?.net_bushels)} />
              <Def label="Gross revenue" value={usd(paymentLine?.gross_revenue)} />
              <Def label="Discounts" value={usd(paymentLine?.discounts)} />
              <Def label="Net revenue" value={usd(paymentLine?.net_revenue)} />
            </dl>
            <div className="text-sm flex items-center gap-2 flex-wrap">
              <span className="text-slate-500">Our dry {fmt(ourBu)} bu vs their {fmt(theirBu)} bu:</span>
              <span className={diffFlag ? 'text-red-700 font-semibold' : 'text-slate-600'}>
                {diffPct != null ? `${diffPct >= 0 ? '+' : ''}${diffPct.toFixed(2)}%` : '—'}{diffFlag ? ' — over 1% discrepancy' : ''}
              </span>
            </div>
            {paymentLine?.settlement && (
              <Link href={`/settlements/${paymentLine.settlement.id}`} className="text-brand-deep text-sm font-semibold no-print">View settlement →</Link>
            )}
          </div>
        )}
      </Section>

      {/* Attachments — managed on screen; the PDF/print just notes the count. */}
      <p className="hidden print:block text-sm text-slate-500">{attachmentCount} attachment{attachmentCount === 1 ? '' : 's'} on file.</p>
      <div className="no-print">
        <LoadAttachments loadId={load.id} />
      </div>
    </div>
  )
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="bg-white rounded-xl shadow overflow-hidden avoid-break">
      <div className="px-4 pt-3 pb-2 border-b border-slate-100">
        <h2 className="font-semibold">{title}</h2>
      </div>
      {children}
    </div>
  )
}

function Def({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div>
      <dt className="text-xs text-slate-500 uppercase tracking-wide">{label}</dt>
      <dd className="text-sm text-slate-900 tabular-nums">{value}{sub && <span className="ml-1 text-xs text-amber-700">({sub})</span>}</dd>
    </div>
  )
}

function Table({ headers, children }: { headers: string[]; children: React.ReactNode }) {
  return (
    <div className="overflow-x-auto">
      <table className="min-w-full text-sm">
        <thead className="bg-slate-50 text-slate-600">
          <tr>{headers.map((h, i) => <th key={h} className={`px-3 py-2 whitespace-nowrap ${i === 0 ? 'text-left' : 'text-right'}`}>{h}</th>)}</tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  )
}

function StatCard({ label, value, children }: { label: string; value?: string; children?: React.ReactNode }) {
  return (
    <div className="bg-white rounded-xl shadow p-4">
      <div className="text-xs text-slate-500 uppercase tracking-wide">{label}</div>
      <div className="text-2xl font-bold mt-1 tabular-nums text-slate-900">{children ?? value}</div>
    </div>
  )
}

function PaymentBadge({ state }: { state: PaymentState }) {
  const map: Record<PaymentState, { text: string; cls: string }> = {
    paid: { text: 'Paid', cls: 'bg-green-100 text-green-800' },
    unpaid: { text: 'Unpaid', cls: 'bg-amber-100 text-amber-800' },
    ambiguous: { text: 'Ambiguous', cls: 'bg-orange-100 text-orange-800' },
    na: { text: 'Stored', cls: 'bg-slate-100 text-slate-600' },
  }
  const { text, cls } = map[state]
  return <span className={`inline-block rounded-full px-3 py-1 text-sm font-semibold ${cls}`}>{text}</span>
}
