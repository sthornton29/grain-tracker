import Link from 'next/link'
import { notFound } from 'next/navigation'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/server'
import { fetchAllRows } from '@/lib/fetch-all-rows'
import { computeBushels } from '@/lib/shrink'
import { truckDisplay, truckExportLabel } from '@/lib/trucks'
import { CONTRACT_TYPE_LABEL, PRICING_STATUS_LABEL, effectiveContractType, type ContractType, type PricingStatus } from '@/lib/contracts'
import ContractActions from './contract-actions'
import ContractAttachments from '@/components/contract-attachments'
import SeedContractDetail from '@/components/seed-contract-detail'
import type { SeedContractDetails, SeedContractPayment, SeedContractPremium, SeedPricingElection } from '@/lib/seed-contracts'
import StaticExportBar from '@/components/static-export-bar'
import ContractSheetButton from '@/components/contract-sheet-button'
import type { ContractSheetData } from '@/lib/contract-sheet'
import { fetchOrgBranding } from '@/lib/branding'
import { formatNumber, type ExportCell, type ExportPayload, type NumFmt } from '@/lib/exports'
import { fmtDate } from '@/lib/format-date'
import { fmtInt, fmtUsd, fmtNum, theadCls } from '@/components/reports/report-format'
import {
  LOAD_SALES_SELECT, describeSale, fetchLoadSales, isContractComplete, isMissingRelation, saleAllocations,
  type LoadSale, type SaleAllocation,
} from '@/lib/load-sales'
import { allocationPaid, fetchSettlementLinesForSales, settlementLinesByLoad } from '@/lib/contracts-sales-fetch'

export const dynamic = 'force-dynamic'

type ContractDetail = {
  id: string
  contract_number: string
  contracted_bushels: number
  price_per_bushel: number | null
  notes: string | null
  crop_year: number | null
  contract_month: string | null
  contract_type: ContractType
  pricing_status: PricingStatus
  futures_price: number | null
  basis: number | null
  cash_price: number | null
  service_fee: number
  delivery_type: 'pickup' | 'delivered'
  delivery_start_date: string | null
  delivery_end_date: string | null
  date_sold: string | null
  completed_at: string | null
  /** 0105: what was signed, kept when the contract was closed short. */
  original_contracted_bushels?: number | string | null
  created_at: string
  contract_kind: 'grain' | 'seed_production' | null
  buyer_id: string | null
  crop_id: string | null
  entity_id: string | null
  delivery_location_id: string | null
  buyer: { name: string } | null
  crop: { name: string; base_moisture_pct: number | null; base_lb_per_bushel: number | null } | null
  entity: { name: string } | null
  delivery_location: { name: string; address: string | null } | null
}

type LoadRow = {
  id: string
  date: string
  ticket_number: string | null
  buyer_ticket_number?: string | null
  net_weight: number | null
  moisture: number | null
  dry_bushels_override: number | null
  crop_id: string | null
  from_type: string | null
  truck: { name_or_number: string } | null
  hauler_truck: string | null
  truck_label: string | null
  from_field: { name_or_number: string } | null
  from_bin: { name_or_number: string } | null
}

const LOAD_SELECT = `
  id, date, ticket_number, buyer_ticket_number, net_weight, moisture, dry_bushels_override, crop_id, from_type, hauler_truck, truck_label,
  truck:trucks(name_or_number),
  from_field:fields!loads_from_field_id_fkey(name_or_number),
  from_bin:bins!loads_from_bin_id_fkey(name_or_number)
`

/**
 * The loads applied to this contract (094 seam): the contract's load_sales
 * rows → their loads (a split load's contract part counts here), plus any
 * load whose contract_id mirror still names it (a database before 094 has
 * only that). Returns every sale row of those loads too, so a split can be
 * described ("split: 58 bu contract … · 913 bu spot").
 */
async function fetchLoadsForContract(
  supabase: SupabaseClient,
  contractId: string,
): Promise<{ loads: LoadRow[]; sales: LoadSale[] }> {
  const rowsQ = await fetchAllRows<LoadSale>((f, t) => supabase
    .from('load_sales').select(LOAD_SALES_SELECT).eq('contract_id', contractId).order('id').range(f, t))
  let contractRows: LoadSale[] = []
  if (rowsQ.error) { if (!isMissingRelation(rowsQ.error.message)) throw new Error(rowsQ.error.message) } else contractRows = rowsQ.data
  const byId = new Map<string, LoadRow>()
  const ids = [...new Set(contractRows.map((r) => r.load_id))]
  for (let i = 0; i < ids.length; i += 500) {
    const { data, error } = await supabase.from('loads').select(LOAD_SELECT).in('id', ids.slice(i, i + 500))
    if (error) throw new Error(error.message)
    for (const l of (data ?? []) as unknown as LoadRow[]) byId.set(l.id, l)
  }
  const mirrorQ = await fetchAllRows<LoadRow>((f, t) => supabase
    .from('loads').select(LOAD_SELECT).eq('contract_id', contractId).order('date', { ascending: true }).order('id').range(f, t))
  if (mirrorQ.error) throw new Error(mirrorQ.error.message)
  for (const l of mirrorQ.data) if (!byId.has(l.id)) byId.set(l.id, l)
  const loads = [...byId.values()].sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id))
  const sales = await fetchLoadSales(supabase, { loadIds: loads.map((l) => l.id) })
  return { loads, sales }
}

export default async function ContractDetailPage({ params, searchParams }: { params: { id: string }; searchParams?: { created?: string } }) {
  const supabase = createClient()

  const { data: contractData, error: contractErr } = await supabase
    .from('contracts')
    .select(`
      id, contract_number, contracted_bushels, price_per_bushel, notes,
      crop_year, contract_month, contract_type, contract_kind, pricing_status, futures_price, basis, cash_price, service_fee,
      delivery_type, delivery_start_date, delivery_end_date, date_sold, completed_at, created_at, original_contracted_bushels,
      buyer_id, crop_id, entity_id, delivery_location_id,
      buyer:buyers(name),
      crop:crops(name, base_moisture_pct, base_lb_per_bushel),
      entity:entities(name),
      delivery_location:delivery_locations(name, address)
    `)
    .eq('id', params.id)
    .single()

  if (contractErr || !contractData) notFound()
  const contract = contractData as unknown as ContractDetail

  const { loads, sales } = await fetchLoadsForContract(supabase, contract.id)

  // Settlement lines that reference any of these loads (by id OR ticket #),
  // and the numbers of the OTHER contracts a split load is partly on.
  const loadIds = loads.map((l) => l.id)
  const ticketNumbers = loads.map((l) => l.ticket_number).filter(Boolean) as string[]
  const otherContractIds = [...new Set(sales.map((s) => s.contract_id).filter((id): id is string => !!id && id !== contract.id))]
  const [lines, otherContractsQ] = await Promise.all([
    fetchSettlementLinesForSales(supabase, { loadIds, ticketNumbers }),
    otherContractIds.length > 0
      ? supabase.from('contracts').select('id, contract_number').in('id', otherContractIds)
      : Promise.resolve({ data: [] as Array<{ id: string; contract_number: string }> }),
  ])
  const contractNumberById = new Map<string, string>([[contract.id, contract.contract_number]])
  for (const c of (otherContractsQ.data ?? []) as Array<{ id: string; contract_number: string }>) contractNumberById.set(c.id, c.contract_number)
  const linesFor = settlementLinesByLoad(lines)

  function dryBu(load: LoadRow): number {
    const { dryBushels } = computeBushels({
      netWeightLb: load.net_weight,
      moisturePct: load.moisture,
      baseMoisturePct: contract.crop?.base_moisture_pct ?? null,
      baseLbPerBushel: contract.crop?.base_lb_per_bushel ?? null,
      dryBushelsOverride: load.dry_bushels_override,
    })
    return dryBushels ?? 0
  }

  // Each load's part on THIS contract (094 seam): a whole load, or the
  // contract share of a split one. Paid figures follow the settlement line
  // that names this contract, or the load's single line scaled by the share.
  const allocations = saleAllocations(loads.map((l) => ({ id: l.id, contract_id: null, to_type: 'buyer' as const, dryBu: dryBu(l) })), sales)
  type LoadPart = { load: LoadRow; part: SaleAllocation; allocs: SaleAllocation[]; splitNote: string | null; paid: { bushels: number; revenue: number } | null }
  const parts: LoadPart[] = []
  for (const load of loads) {
    const allocs = allocations.get(load.id) ?? []
    const part = allocs.find((a) => a.saleType === 'contract' && a.contractId === contract.id)
      // The mirror column named this contract but no sale row exists yet (pre-094): the whole load.
      ?? (allocs.length === 0 ? { loadId: load.id, saleType: 'contract' as const, contractId: contract.id, share: 1, bushels: dryBu(load), sale: null } : null)
    if (!part) continue
    const splitNote = allocs.length > 1 ? describeSale(allocs, (id) => contractNumberById.get(id), load as { to_type?: 'buyer' }) : null
    parts.push({ load, part, allocs, splitNote, paid: allocationPaid(part, linesFor(load)) })
  }

  let delivered = 0
  let paidBu = 0
  let paidRev = 0
  for (const p of parts) {
    delivered += p.part.bushels
    if (p.paid) {
      paidBu += p.paid.bushels
      paidRev += p.paid.revenue
    }
  }
  const remaining = Math.max(0, Number(contract.contracted_bushels) - delivered)
  const pct = Number(contract.contracted_bushels) > 0
    ? Math.min(100, (delivered / Number(contract.contracted_bushels)) * 100)
    : 0
  const contractPrice = contract.price_per_bushel != null ? Number(contract.price_per_bushel) : null
  const contractRevenue = contractPrice != null
    ? contractPrice * Number(contract.contracted_bushels)
    : null
  const autoComplete = isContractComplete(null, Number(contract.contracted_bushels), delivered)
  const isComplete = isContractComplete(contract.completed_at, Number(contract.contracted_bushels), delivered)

  // Seed production contract (077): its own detail page — elections + payments
  // ledgers, expected-outcome selector, linked fields, effective price walk.
  if (contract.contract_kind === 'seed_production') {
    const [detailsQ, premiumsQ, electionsQ, paymentsQ, junctionQ, assumptionQ] = await Promise.all([
      supabase.from('seed_contract_details').select('*').eq('contract_id', contract.id).maybeSingle(),
      supabase.from('seed_contract_premiums').select('*').eq('contract_id', contract.id).order('sort_order'),
      supabase.from('seed_pricing_elections').select('*').eq('contract_id', contract.id).order('election_date'),
      supabase.from('seed_contract_payments').select('*').eq('contract_id', contract.id).order('payment_date'),
      supabase.from('seed_contract_plantings').select('planting_id').eq('contract_id', contract.id),
      contract.crop_id != null && contract.crop_year != null
        ? supabase.from('crop_assumptions').select('assumed_basis, assumed_futures, expected_yield, expected_yield_irr, expected_yield_dry, harvest_complete').eq('crop_id', contract.crop_id).eq('crop_year', contract.crop_year).maybeSingle()
        : Promise.resolve({ data: null }),
    ])
    const plantingIds = ((junctionQ.data ?? []) as Array<{ planting_id: string }>).map((j) => j.planting_id)
    let linkedPlantings: Array<{
      id: string; planted_acres: number; irrigated_acres: number; dryland_acres: number
      field: { name_or_number: string; farm: { name: string } | null } | null
    }> = []
    if (plantingIds.length > 0) {
      const { data } = await supabase
        .from('field_plantings')
        .select('id, planted_acres, irrigated_acres, dryland_acres, field:fields(name_or_number, farm:farms(name))')
        .in('id', plantingIds)
      linkedPlantings = (data ?? []) as unknown as typeof linkedPlantings
    }
    const a = (assumptionQ.data ?? null) as { assumed_basis: number | null; assumed_futures: number | null } | null
    return (
      <SeedContractDetail
        contract={{
          id: contract.id,
          contract_number: contract.contract_number,
          buyerName: contract.buyer?.name ?? null,
          cropName: contract.crop?.name ?? null,
          entityName: contract.entity?.name ?? null,
          crop_year: contract.crop_year,
          completed_at: contract.completed_at,
          notes: contract.notes,
        }}
        details={(detailsQ.data ?? null) as SeedContractDetails | null}
        premiums={((premiumsQ.data ?? []) as SeedContractPremium[])}
        elections={((electionsQ.data ?? []) as SeedPricingElection[])}
        payments={((paymentsQ.data ?? []) as SeedContractPayment[])}
        linkedPlantings={linkedPlantings.map((p) => ({
          id: p.id,
          fieldName: p.field?.name_or_number ?? '—',
          farmName: p.field?.farm?.name ?? null,
          plantedAcres: Number(p.planted_acres ?? 0),
          irrigatedAcres: Number(p.irrigated_acres ?? 0),
        }))}
        referencePlusBasis={
          a?.assumed_futures != null ? Number(a.assumed_futures) + Number(a.assumed_basis ?? 0) : null
        }
        deliveredBu={delivered}
        loadCount={parts.length}
      />
    )
  }

  // The paper delivery sheet (lib/contract-sheet.ts). The buyer's contact
  // (0106) is read on its own and never blocks the page: before the column
  // exists, or with no buyer, the sheet prints a line to write it in.
  const [buyerContactQ, branding] = await Promise.all([
    contract.buyer_id
      ? supabase.from('buyers').select('contact_name, contact_phone').eq('id', contract.buyer_id).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    fetchOrgBranding(supabase),
  ])
  const buyerContact = (buyerContactQ.error ? null : buyerContactQ.data) as { contact_name: string | null; contact_phone: string | null } | null
  const sheetData: ContractSheetData = {
    farmName: branding.displayName,
    cropName: contract.crop?.name ?? null,
    cropYear: contract.crop_year,
    buyerName: contract.buyer?.name ?? null,
    contractNumber: contract.contract_number,
    // What was signed, even after a close short.
    contractedBushels: Number(contract.original_contracted_bushels ?? contract.contracted_bushels),
    dateSold: contract.date_sold,
    deliveryType: contract.delivery_type,
    deliveryLocationName: contract.delivery_location?.name ?? null,
    deliveryStartDate: contract.delivery_start_date,
    deliveryEndDate: contract.delivery_end_date,
    contactName: buyerContact?.contact_name ?? null,
    contactPhone: buyerContact?.contact_phone ?? null,
  }
  const justCreated = searchParams?.created === '1'

  const detailRows: Array<[string, React.ReactNode]> = [
    ['Buyer', contract.buyer?.name ?? '—'],
    ['Crop', contract.crop?.name ?? '—'],
    ['Crop year', contract.crop_year ?? '—'],
    ['Contract month', contract.contract_month ?? '—'],
    ['Contract type', CONTRACT_TYPE_LABEL[effectiveContractType(contract)]],
    ['Pricing status', PRICING_STATUS_LABEL[contract.pricing_status]],
    ['Entity', contract.entity?.name ?? '—'],
    ['Contracted bushels', fmtInt(Number(contract.contracted_bushels))],
    ['Futures price', contract.futures_price != null ? fmtUsd(Number(contract.futures_price), 4) : '—'],
    ['Basis', contract.basis != null ? fmtNum(Number(contract.basis), 4) : '—'],
    ['Service fee', contract.service_fee ? fmtUsd(Number(contract.service_fee), 4) : '—'],
    ['Cash price', contract.cash_price != null ? fmtUsd(Number(contract.cash_price), 4) : (contract.pricing_status === 'awaiting_basis' ? 'Pending — basis still open' : contract.pricing_status === 'awaiting_futures' ? 'Pending — futures still open' : '—')],
    ['Contract value (cash price × bushels)', contractRevenue != null ? fmtUsd(contractRevenue) : '—'],
    ['Delivery type', contract.delivery_type === 'delivered' ? 'Delivered' : 'Pickup'],
    [
      'Delivery location',
      contract.delivery_type === 'delivered'
        ? <>
            {contract.delivery_location?.name ?? '—'}
            {contract.delivery_location?.address && (
              <div className="text-xs text-slate-500">{contract.delivery_location.address}</div>
            )}
          </>
        : '—',
    ],
    [
      'Delivery window',
      (contract.delivery_start_date || contract.delivery_end_date)
        ? `${contract.delivery_start_date ? fmtDate(contract.delivery_start_date) : 'open'} → ${contract.delivery_end_date ? fmtDate(contract.delivery_end_date) : 'open'}`
        : '—',
    ],
    ['Date sold', contract.date_sold ? fmtDate(contract.date_sold) : '—'],
    ['Notes', contract.notes ?? '—'],
  ]

  // Formatted PDF/Excel of the contract document (plain data → StaticExportBar).
  // A figure is a real number carrying its own format; nothing on file is a
  // blank cell, never a dash.
  const fig = (v: number | string | null | undefined, format: NumFmt): ExportCell =>
    v == null || v === '' || !Number.isFinite(Number(v)) ? null : { v: Number(v), format }
  const contractExportPayload: ExportPayload = {
    title: `Contract #${contract.contract_number}`,
    filters: [contract.buyer?.name, contract.crop?.name, contract.crop_year != null ? `${contract.crop_year} crop` : null].filter(Boolean).join(' · '),
    // Contracted, then the screen's Progress block, then the value.
    summary: [
      { label: 'Contracted', value: `${formatNumber(Number(contract.contracted_bushels), 'bu')} bu` },
      { label: 'Delivered', value: `${formatNumber(delivered, 'bu')} bu`, sub: `${formatNumber(pct, 'pct0')} delivered · ${parts.length} load${parts.length === 1 ? '' : 's'}` },
      { label: 'Remaining', value: `${formatNumber(remaining, 'bu')} bu` },
      { label: 'Paid bu', value: `${formatNumber(paidBu, 'bu')} bu`, sub: 'buyer’s settled bushels' },
      { label: 'Paid so far', value: formatNumber(paidRev, 'usd0') },
      { label: 'Contract value', value: contractRevenue != null ? formatNumber(contractRevenue, 'usd0') : '—' },
    ],
    sections: [
      {
        title: 'Contract',
        columns: [{ label: 'Item' }, { label: 'Value', align: 'right' }],
        rows: [
          ['Contract #', contract.contract_number ?? ''],
          ['Buyer', contract.buyer?.name ?? ''],
          ['Crop', contract.crop?.name ?? ''],
          ['Crop year', contract.crop_year != null ? String(contract.crop_year) : ''],
          ['Contract month', contract.contract_month ?? ''],
          ['Contract type', CONTRACT_TYPE_LABEL[effectiveContractType(contract)]],
          ['Pricing status', PRICING_STATUS_LABEL[contract.pricing_status]],
          ['Entity', contract.entity?.name ?? ''],
          ['Contracted bushels', fig(contract.contracted_bushels, 'bu')],
          ['Futures price ($/bu)', fig(contract.futures_price, 'price4')],
          ['Basis ($/bu)', fig(contract.basis, 'price4')],
          ['Service fee ($/bu)', contract.service_fee ? fig(contract.service_fee, 'price4') : null],
          ['Cash price ($/bu)', fig(contract.cash_price, 'price4')],
          ['Contract value (cash price × bushels)', fig(contractRevenue, 'usd0')],
          ['Delivery', contract.delivery_type === 'delivered' ? (contract.delivery_location?.name ? `Delivered to ${contract.delivery_location.name}` : 'Delivered') : 'Pickup'],
          [
            'Delivery window',
            contract.delivery_start_date || contract.delivery_end_date
              ? `${contract.delivery_start_date ? fmtDate(contract.delivery_start_date) : 'open'} → ${contract.delivery_end_date ? fmtDate(contract.delivery_end_date) : 'open'}`
              : '',
          ],
          ['Date sold', contract.date_sold ? { v: contract.date_sold, format: 'date' } : null],
          ['Notes', contract.notes ?? ''],
        ],
      },
      {
        title: 'Loads delivered',
        columns: [
          { label: 'Date', format: 'date' }, { label: 'Ticket' }, { label: 'Truck' }, { label: 'From' },
          { label: 'Net weight (lb)', align: 'right', format: 'lbs' }, { label: 'Moisture (%)', align: 'right', format: 'dec1' },
          { label: 'Dry bu (on this contract)', align: 'right', format: 'bu' }, { label: 'Paid bu', align: 'right', format: 'bu' }, { label: 'Paid $', align: 'right', format: 'usd0' },
          // The split note the screen prints under the ticket — free text, so last.
          { label: 'Sale' },
        ],
        rows: [
          ...parts.map(({ load: l, part, splitNote, paid }): ExportCell[] => {
            const fromName = l.from_type === 'bin' ? l.from_bin?.name_or_number : l.from_field?.name_or_number
            return [
              l.date, l.ticket_number ?? '', truckExportLabel(l), fromName ?? '',
              l.net_weight != null ? Number(l.net_weight) : '', l.moisture != null ? Number(l.moisture) : '', part.bushels, paid ? paid.bushels : '', paid ? paid.revenue : '',
              splitNote ?? `Contract ${contract.contract_number}`,
            ]
          }),
          ['Total', '', '', '', '', '', delivered, paidBu, paidRev, ''],
        ],
        rowMeta: [...parts.map(() => 'data' as const), 'total'],
      },
    ],
  }

  return (
    <div className="space-y-4 print:space-y-2">
      <div className="flex items-center gap-3 flex-wrap print:hidden">
        <Link href="/contracts" className="text-sm text-brand-deep">← Back to contracts</Link>
        <div className="flex-1" />
        <ContractSheetButton data={sheetData} />
        <StaticExportBar payload={contractExportPayload} />
        <ContractActions
          contractId={contract.id}
          contractNumber={contract.contract_number}
          isManuallyComplete={contract.completed_at != null}
          isAutoComplete={autoComplete}
          contractedBu={Number(contract.contracted_bushels)}
          deliveredBu={delivered}
          originalContractedBu={contract.original_contracted_bushels == null ? null : Number(contract.original_contracted_bushels)}
        />
      </div>

      {justCreated && (
        <div className="rounded-xl border border-brand/40 bg-green-50 px-4 py-3 flex items-center gap-3 flex-wrap print:hidden">
          <div className="flex-1 min-w-0 text-sm">
            <span className="font-semibold">Contract saved.</span>{' '}
            Print its delivery sheet to keep the handwritten record of each load.
            {!sheetData.contactName && !sheetData.contactPhone && (
              <span className="text-slate-600"> No contact is saved for this buyer, so the sheet leaves a line to write one in (add it under <Link href="/settings/buyers" className="underline">Settings → Buyers</Link>).</span>
            )}
          </div>
          <ContractSheetButton data={sheetData} primary />
        </div>
      )}

      <div className="bg-white rounded-xl shadow p-6 print:shadow-none print:rounded-none print:p-0 space-y-6">
        <header className="flex items-start justify-between gap-4 border-b border-slate-200 pb-4">
          <div>
            <div className="text-xs uppercase tracking-wide text-slate-500">Contract</div>
            <h1 className="text-3xl font-bold">#{contract.contract_number}</h1>
            <div className="text-sm text-slate-600 mt-1">
              {contract.buyer?.name ?? ''}
              {contract.crop?.name ? ` · ${contract.crop.name}` : ''}
              {contract.crop_year != null ? ` · ${contract.crop_year} crop` : ''}
            </div>
          </div>
          <div className="text-right text-xs text-slate-500 space-y-1">
            <div>Entered {fmtDate(contract.created_at)}</div>
            {isComplete && (
              <div className="inline-flex items-center gap-1 rounded-full bg-slate-900 text-white px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide">
                {contract.completed_at ? `Complete · ${fmtDate(contract.completed_at)}` : 'Fully delivered'}
              </div>
            )}
            {contract.original_contracted_bushels != null && (
              <div className="text-[11px] text-slate-600">Closed short: signed for {fmtInt(Number(contract.original_contracted_bushels))} bu</div>
            )}
          </div>
        </header>

        <section>
          <h2 className="text-sm font-semibold text-slate-700 mb-2">Contract details</h2>
          <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-8 gap-y-2">
            {detailRows.map(([label, val]) => (
              <div key={label} className="flex justify-between gap-4 border-b border-slate-100 py-1.5">
                <dt className="text-sm text-slate-500">{label}</dt>
                <dd className="text-sm font-medium text-right">{val}</dd>
              </div>
            ))}
          </dl>
        </section>

        <section>
          <h2 className="text-sm font-semibold text-slate-700 mb-2">Progress</h2>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
            <div>
              <div className="text-xs text-slate-500">Delivered</div>
              <div className="text-lg font-semibold tabular-nums">{fmtInt(delivered)} bu</div>
            </div>
            <div>
              <div className="text-xs text-slate-500">Remaining</div>
              <div className="text-lg font-semibold tabular-nums">{fmtInt(remaining)} bu</div>
            </div>
            <div>
              <div className="text-xs text-slate-500">Paid bu <span className="text-slate-400">(buyer&rsquo;s settled bushels)</span></div>
              <div className="text-lg font-semibold tabular-nums">{fmtInt(paidBu)} bu</div>
            </div>
            <div>
              <div className="text-xs text-slate-500">Paid so far</div>
              <div className="text-lg font-semibold tabular-nums">{fmtUsd(paidRev)}</div>
            </div>
          </div>
          <div className="mt-3 h-2 bg-slate-200 rounded-full overflow-hidden">
            <div className="h-2 bg-green-600" style={{ width: `${pct}%` }} />
          </div>
          <div className="text-xs text-slate-500 mt-1">{pct.toFixed(0)}% delivered</div>
        </section>

        <section>
          <h2 className="text-sm font-semibold text-slate-700 mb-2">
            Loads ({parts.length})
          </h2>
          {parts.length === 0 ? (
            <p className="text-sm text-slate-400">No loads delivered against this contract yet.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="min-w-full text-sm">
                <thead className={theadCls}>
                  <tr>
                    <th className="text-left px-3 py-2 whitespace-nowrap">Date</th>
                    <th className="text-left px-3 py-2 whitespace-nowrap">Ticket</th>
                    <th className="text-left px-3 py-2 whitespace-nowrap">Truck</th>
                    <th className="text-left px-3 py-2 whitespace-nowrap">From</th>
                    <th className="text-right px-3 py-2 whitespace-nowrap">Net weight (lb)</th>
                    <th className="text-right px-3 py-2 whitespace-nowrap">Moisture %</th>
                    <th className="text-right px-3 py-2 whitespace-nowrap">Dry bu <span className="font-normal text-slate-400">(on this contract)</span></th>
                    <th className="text-right px-3 py-2 whitespace-nowrap">Paid bu</th>
                    <th className="text-right px-3 py-2 whitespace-nowrap">Paid $</th>
                  </tr>
                </thead>
                <tbody>
                  {parts.map(({ load: l, part, splitNote, paid }) => {
                    const fromName = l.from_type === 'bin'
                      ? l.from_bin?.name_or_number
                      : l.from_field?.name_or_number
                    return (
                      <tr key={l.id} className="border-t border-slate-100">
                        <td className="px-3 py-2 whitespace-nowrap"><Link href={`/loads/${l.id}`} className="text-brand-deep hover:underline">{fmtDate(l.date)}</Link></td>
                        <td className="px-3 py-2 whitespace-nowrap">
                          {l.ticket_number ?? ''}
                          {splitNote && <span className="block text-xs text-slate-500">{splitNote}</span>}
                        </td>
                        <td className="px-3 py-2 whitespace-nowrap">
                          {truckDisplay(l).name}
                          {truckDisplay(l).hauler && <span className="ml-1.5 text-[10px] uppercase tracking-wide bg-slate-100 text-slate-500 rounded px-1.5 py-0.5">hauler</span>}
                        </td>
                        <td className="px-3 py-2 whitespace-nowrap">{fromName ?? ''}</td>
                        <td className="px-3 py-2 text-right tabular-nums">{l.net_weight != null ? fmtInt(Number(l.net_weight)) : ''}</td>
                        <td className="px-3 py-2 text-right tabular-nums">{l.moisture != null ? fmtNum(Number(l.moisture), 1) : ''}</td>
                        <td className="px-3 py-2 text-right tabular-nums">{fmtInt(part.bushels)}</td>
                        <td className="px-3 py-2 text-right tabular-nums">{paid ? fmtInt(paid.bushels) : ''}</td>
                        <td className="px-3 py-2 text-right tabular-nums">{paid ? fmtUsd(paid.revenue) : ''}</td>
                      </tr>
                    )
                  })}
                </tbody>
                <tfoot>
                  <tr className="border-t-2 border-slate-300 font-semibold">
                    <td className="px-3 py-2" colSpan={6}>Totals</td>
                    <td className="px-3 py-2 text-right tabular-nums">{fmtInt(delivered)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{fmtInt(paidBu)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{fmtUsd(paidRev)}</td>
                  </tr>
                </tfoot>
              </table>
            </div>
          )}
        </section>
      </div>

      <ContractAttachments contractId={contract.id} />
    </div>
  )
}
