// Grain shrink formulas per FSA1078 (U. of Arkansas Extension).
// Given a net weight (lb) and the crop's base moisture + test weight, return
// the load's bushels wet (at measured moisture) and shrunk to base moisture.
// If actual_MC <= base_MC, dry = wet (buyers don't pay for expansion).
//
// If `dryBushelsOverride` is provided (non-null), it replaces the computed
// dry value — the user has manually entered a dry bushel figure on the load.

export type ShrinkInput = {
  netWeightLb: number | null | undefined
  moisturePct: number | null | undefined
  baseMoisturePct: number | null | undefined
  baseLbPerBushel: number | null | undefined
  dryBushelsOverride?: number | null | undefined
}

export type ShrinkResult = {
  wetBushels: number | null
  dryBushels: number | null
  computedDryBushels: number | null
  overridden: boolean
}

export function computeBushels(input: ShrinkInput): ShrinkResult {
  const net = toNum(input.netWeightLb)
  const baseLb = toNum(input.baseLbPerBushel)
  const override = toNum(input.dryBushelsOverride)
  if (net == null || baseLb == null || baseLb <= 0) {
    return {
      wetBushels: null,
      dryBushels: override,
      computedDryBushels: null,
      overridden: override != null,
    }
  }
  const wet = net / baseLb
  const mc = toNum(input.moisturePct)
  const baseMc = toNum(input.baseMoisturePct)
  // Without a measured moisture we can't shrink — fall back to wet bushels so
  // loads that came back from the buyer with no moisture reading still count
  // toward delivered totals. Same when the crop has no base moisture set.
  let computedDry: number
  if (mc == null || baseMc == null) computedDry = wet
  else if (mc <= baseMc) computedDry = wet
  else computedDry = (wet * (100 - mc)) / (100 - baseMc)
  return {
    wetBushels: wet,
    dryBushels: override != null ? override : computedDry,
    computedDryBushels: computedDry,
    overridden: override != null,
  }
}

/**
 * The bushels a scanned ticket's own NET bushels line should set on the load
 * (its dry_bushels_override), or null to leave the load on the weight math.
 *
 * Elevators credit NET units, which can sit below net lb ÷ test weight:
 * Bunge docks foreign material (0506435: 441.33 bu by weight, 439.57 paid)
 * and prices soybean moisture instead of shrinking it (2-44-0502204 at
 * 13.6%: 1,020.33 paid, 1,013.3 by our shrink). The printed figure wins when
 * it differs from the computed dry bushels by more than a ticket's whole-
 * bushel rounding; within that, the exact weight math stands.
 */
export function ticketNetBushelsOverride(ticketNetBushels: number | string | null | undefined, computedDryBushels: number | null | undefined): number | null {
  const printed = toNum(ticketNetBushels)
  if (printed == null || printed <= 0) return null
  const computed = toNum(computedDryBushels)
  if (computed == null) return printed
  return Math.abs(printed - computed) > 0.5 ? printed : null
}

function toNum(v: number | string | null | undefined): number | null {
  if (v == null || v === '') return null
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) ? n : null
}
