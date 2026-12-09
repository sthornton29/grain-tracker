import { NextRequest, NextResponse } from 'next/server'
import Anthropic from '@anthropic-ai/sdk'
import { jsonLooksTruncated, stripFences } from '@/lib/parse-response'

export const runtime = 'nodejs'
// 300s is the Fluid-compute ceiling on every Vercel plan (Hobby included);
// belt-and-braces for a single dense chunk. The real 504 fix is client-side
// page batching (lib/parse-chunked.ts) — each chunk is its own request, so
// no call should get anywhere near this. If a deploy ever rejects this value
// (Fluid compute off), drop it back to 60; chunking still keeps parses safe.
export const maxDuration = 300

const MODEL = 'claude-sonnet-4-6'
// Headroom for multi-record documents (e.g. a 156EZ packet or a multi-crop
// insurance summary) so a batch with several records doesn't truncate the JSON.
// The client may ask for more (a single dense page after a truncation) or
// less, within MIN..MAX; lib/parse-chunked sizes chunks so the expected
// answer stays under 60% of this.
const MAX_TOKENS = 8192
const MIN_MAX_TOKENS = 1024
const MAX_MAX_TOKENS = 24000
// One model call gets 240 s; the route's own ceiling (maxDuration) is 300 s,
// so a slow call surfaces as a clean 504 TIMEOUT rather than a gateway
// page. No SDK retries: the client decides what to do with a failed chunk.
const API_TIMEOUT_MS = 240_000

// Server-side cap on the decoded PDF size. The browser also enforces 20 MB on
// the raw file; this is the corresponding base64-payload check so we don't ship
// oversized blobs to Anthropic.
const MAX_PDF_BYTES = 20 * 1024 * 1024
const MAX_BASE64_LEN = Math.ceil((MAX_PDF_BYTES * 4) / 3) + 16

// Photos are compressed client-side (longest edge 2000px, JPEG q0.85), so each
// page is well under a megabyte. Cap the combined base64 across all pages and
// the page count as a backstop against a runaway payload.
const MAX_IMAGES = 20
const MAX_IMAGES_BASE64_LEN = Math.ceil((25 * 1024 * 1024 * 4) / 3) + 16
const ALLOWED_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif'])

const SETTLEMENT_PROMPT = `This is a grain settlement sheet from a grain buyer. Pages may be scanned sideways or upside down — read each page in whichever orientation its text runs. Extract every TICKET line item from this document, grouped under the CONTRACT BLOCK each one printed under (see CONTRACT BLOCKS below). For each ticket line, extract:
- ticket_number (the scale ticket or load ticket number, EXACTLY as printed including leading zeros — e.g. "0498074")
- secondary_ref (any second identifier printed for the same load — a Load Order #, BOL, or reference number — leave out if none)
- delivery_date (the date the load was delivered/weighed, format YYYY-MM-DD — leave out if not shown)
- vehicle_plate (the truck's license plate or vehicle id when the statement prints one — leave out otherwise)
- gross_weight and tare_weight (in POUNDS as printed — leave out if not shown)
- net_weight (the NET POUNDS paid on the line when the statement prints an LB / Net Wt column — leave out if not shown)
- net_bushels (the net bushels paid for on this line)
- special_discount_codes (the code(s) printed in a "Special Disc" / "Spec Disc" column for this ticket, exactly as printed, e.g. "2" or "2,4" — leave out when the column is blank or absent; the legend at the bottom explains the codes)
- gross_revenue (the gross dollar amount before any discounts or deductions for this line)
- discounts (the total dollar amount of all discounts, deductions, checkoff, fees, or adjustments subtracted from gross revenue for this line — if there are multiple discount types, sum them into one number; 0 when none)
- grade_readings: the ticket's grade / quality block as structured numbers. Many statements print TWO rows per ticket — the first with the weights and dollars, the second with the grade factors (Bunge and others print "MO 13.8  FM 1.2  SPLITS 8  TD 1.5  HD 0.2  TW 56.3  OC 0.5  OIL 18.9  PROT 34.1"; Woodall prints MST / FM / TW / DMG columns and a grade like "1 US #1"). Map them to: grade (the printed grade text, e.g. "1 US #1"), moisture (%), foreign_material (%), splits (%), total_damage (%), heat_damage (%), test_weight (lb/bu), other_color (%), oil (%), protein (%). MST = moisture, DMG = total_damage. Include ONLY the factors actually printed — leave the others out. Never invent a reading.

OUTPUT SIZE — this matters as much as accuracy, because a long statement is read in sections and a section that runs past the answer limit is lost:
- OMIT any field whose value would be null — do not write null keys. A ticket with no second reference, no plate and no gross/tare weights carries only the keys that have values.
- Facts that are the same for every ticket in a contract block (the contract number, its flat price, the crop) are stated ONCE on the block, never repeated on each line.
- Write numbers as plain numbers (1006.429, not "1,006.429"); no commentary, no prose.

WHAT COUNTS AS A TICKET LINE — read this carefully, it is the most common extraction mistake:
(a) Ticket lines come ONLY from the ticket table: rows that have a ticket/load number, a delivery date, and per-load weights or bushels. One row per truckload.
(b) Lines printed on a CHECK STUB, REMITTANCE ADVICE, or COVER PAGE are NEVER tickets, even when they show bushels and dollars (e.g. "58118.929 bu of yel corn REF 16936 — 289,432.26" on the check stub restates the whole settlement; it is not a load).
(c) A "ticket number" that is actually the settlement's own REFERENCE / SETTLEMENT / CHECK number is NOT a ticket — leave that line out of the line items.
(d) TOTAL, GRAND TOTAL, SUBTOTAL, and summary rows printed after the ticket lines are EXCLUDED from the line items.
(e) Instead, put the settlement's grand total in the document-level fields below: statement_reported_total (the net dollars the settlement pays, as printed on its total line or check stub), statement_reported_bushels (the total net bushels) and statement_reported_ticket_count (the number of tickets the statement says it covers, e.g. "No. Tickets: 94"). These are for reconciliation only — the app checks that the ticket lines add up to them.

CONTRACT BLOCKS — how each ticket was SOLD:
(f) Many statements group their ticket lines under block headers such as "Contract Number: 2002960604-10" followed by that contract's tickets, then a "Contract Total" row, then ANOTHER header such as "Contract Number: SPOT" with more tickets and its own "Contract Total". A statement may print SEVERAL such blocks. Report one contract_blocks entry per block, with contract_number copied exactly from the header, and that block's ticket lines inside it. A "Contract Total" / "Total From" row ENDS a block (and is never a line item, rule (d)); the next "Contract Number:" header starts the next block.
(g) The SAME ticket number can appear under TWO blocks — e.g. ticket 0502289 shows 58.284 bu under "Contract Number: 2002960604-10" (the truck that finished the contract) and 912.744 bu under "Contract Number: SPOT" (the rest of that same truck sold spot). These are TWO line items in TWO blocks, each with its own bushels and dollars. Keep BOTH, NEVER merge them, NEVER drop one as a duplicate, and NEVER sum them into one line.
(h) "SPOT", "Spot Sale", "Spot Purchase", "Cash", "Cash Sale", "Open" and the like are sale KINDS printed in the contract-number position, not contract numbers — still copy the text exactly as printed into the block's contract_number (the app classifies it). "DP", "Delayed Price", "Price Later" and similar mark grain stored unpriced — copy those exactly too.
(i) When the statement prints no contract blocks and no per-ticket contract column, report ONE contract_blocks entry with no contract_number key holding every ticket line. When a per-ticket CONTRACT column exists instead of blocks, make one block per distinct contract value in that column.
(k) A contract's TYPE can print apart from its number. Woodall's Contract / Ticket Summary table prints one row per contract with a Type column: "93118  Flat", "97266  Spot". 97266 is a real number printed in the contract position, but its Type says the bushels were sold SPOT. Report every such row in the document-level contract_types array: { "contract_number" (exactly as printed), "type" (the Type column's text exactly as printed: "Flat", "Spot", "Basis", "HTA", "DP"), "settled_bushels" (the bushels that row settled on this statement) }. Report every row, including the Flat ones; never report the "Totals for this settlement sheet" row. The block's contract_number stays the printed number. Leave contract_types out when the statement prints no type.
(j) Block fields: contract_number (the header exactly as printed); price_per_bushel (the block's flat / contract price when the statement prints one per block or in its header, e.g. "Flat $4.70250" → 4.7025 — leave out otherwise); crop (when printed for the block, e.g. "Yellow Corn" — leave out otherwise); line_items (the block's ticket lines, in printed order).

Also extract these document-level fields:
- buyer_name (the company name of the buyer/elevator)
- settlement_date (the date on the settlement, format YYYY-MM-DD)
- settlement_number (the settlement / statement number as printed, e.g. "0000161152" — leave out if not found)
- contract_number (the buyer's contract number printed in the header — or, when the statement prints contract blocks (rule (f)), the FIRST block's contract number, e.g. "2002960604-10"; leave out if no contract number is shown anywhere)
- payment_number, check_number, payment_date (from the CHECK / REMITTANCE page: the payment or remittance number, the check number, and the check date YYYY-MM-DD — leave out when absent. These are PAYMENT facts, never tickets and never the settlement_number unless the statement uses one number for both.)
- statement_reported_total (the settlement's grand total net dollars as printed — leave out if not shown). When a statement has several contract blocks, each block prints its own "Totals" row: those are NOT the grand total. The grand total is the row for the WHOLE sheet ("Totals for this settlement sheet", the Deduction Summary's "Total", "Net Settlement", "Payment Amount"). If you can see only a block's Totals row, leave this out.
- statement_reported_bushels (the settlement's total net bushels as printed, for the whole sheet by the same rule — leave out if not shown)
- statement_reported_gross (the settlement's total GROSS dollars before deductions, for the whole sheet by the same rule, when a Totals row or Deduction Summary prints it — leave out if not shown)
- statement_reported_ticket_count (the ticket count the statement prints, e.g. "No. Tickets: 94" → 94 — leave out when the statement prints no count; never count the lines yourself. When each block prints its own count ("No. Tickets: 7" and "No. Tickets: 1"), report their SUM, 8; leave it out when you can't see every block.)
- contract_summary: when the statement prints a CONTRACT / TICKET SUMMARY block (contract number with priced / contracted bushels, bushels settled or applied so far, and bushels remaining), extract it as { "contract_number", "priced_bushels", "settled_bushels", "remaining_bushels" } — numbers exactly as printed (e.g. 42,969.999 → 42969.999); leave out when there is no such block. When the block has several rows, use the first contract's row, never the totals row. It is a summary, never a ticket.
- Rows labelled "Total From", "Contract Total", "Settlement Total", "Grand Total", "Subtotal", "Totals", a DEDUCTION SUMMARY block, and a REMIT / PAYMENT AMOUNT / remittance restatement are NEVER line items (rule (d)); they only feed statement_reported_total / statement_reported_gross / statement_reported_bushels.

ALSO itemize the statement's discounts into document-level discount_items. IMPORTANT: every buyer formats discounts differently — some print named line items, some use footnote codes explained at the bottom, some put discounts as columns on the grade line, some bury weight adjustments inside the bushel math (gross bushels quietly reduced to pay bushels), and some print only a combined "LESS DISCOUNTS" total. Read the WHOLE statement for all of these forms. For each deduction you can attribute:
- category: exactly one of "moisture_shrink" | "drying" | "test_weight" | "damage" | "heat_damage" | "foreign_material" | "dockage" | "splits" | "sprout" | "musty_sour" | "checkoff" | "fee" | "other".
  * "checkoff" = any promotion / research assessment, under EVERY label buyers use: "checkoff", "check-off", "National Check-Off", "Checkoff\\SPARC" / "SPARC" (a state agriculture department's assessment — name the agency in description, e.g. "Checkoff\\SPARC — Alabama Dept of Agriculture"), "promotion", "assessment", a soybean/corn/wheat/cotton BOARD, COMMISSION or COUNCIL name, Bunge's legend code I02. It is NOT a quality discount and NEVER "other". A per-ticket checkoff column is summed into ONE checkoff item for the document.
  * "fee" = a non-quality service charge: "vehicle inspection", "grading fee", "unload fee", "administrative", "service charge", "handling", Bunge's legend code I11. NEVER "other".
  * NEVER force a QUALITY category — when a line doesn't clearly fit one and is not a checkoff or fee (codes you can't resolve, a combined "LESS DISCOUNTS"), use "other" and keep the statement's exact wording in description rather than guessing.
  * Legend codes: HD → heat_damage, MO → moisture_shrink, ZFM / FM → foreign_material, TW → test_weight, TD / DMG → damage, SPL → splits, I02 → checkoff, I11 → fee. Read the statement's own legend and map by its meaning.
  * A SPECIAL DISCOUNTS legend (Woodall: 1 Aflatoxin, 2 Sour, 3 Infested/Weevily, 4 Heating, 5 DLQ, 6 Product) maps the codes in the per-ticket Special Disc column: Sour → musty_sour, Heating → heat_damage, DLQ → damage; Aflatoxin, Infested/Weevily and Product → "other" with the legend text verbatim in description (never force them into a quality category). Emit one discount_items entry per code actually applied, with its dollars; a legend code that no ticket carries produces no item. When no ticket carries a special discount and the only deduction is the checkoff, the quality discounts are zero — do not invent any.
- QTY DISCOUNTS BY QUALITY FACTOR vs CASH DISCOUNTS: a statement may print two blocks — "QTY DISCOUNTS" (bushels/weight removed per factor, e.g. "ZFM 23.282 bu") and "CASH DISCOUNTS" (dollars per factor). Quantity-block lines are deduction_kind "weight" with the bushels/lbs in quantity_basis and amount 0 unless priced; cash-block lines are deduction_kind "price" with their dollars. Never merge the two blocks into one line.
- description: the statement's OWN wording for the line, verbatim (e.g. "DRYING CHG", "TW DISC 53.4#", "LESS DISCOUNTS", a footnote code with its legend text)
- deduction_kind: "price" when the line is DOLLARS subtracted from the check (charges, docks, fees, a combined less-discounts total); "weight" when the line reduces WEIGHT or BUSHELS instead (shrink lbs, FM weight removed, dockage weight). Detect volume-style discounting by comparing the stated gross weights/bushels against the pay weights/bushels: when pay bushels are below gross beyond the printed shrink math, emit a "weight" item describing it, with the implied lbs or bushels in quantity_basis.
- amount: for "price" items, the total dollars deducted across the whole statement (positive number). For "weight" items, the dollar value ONLY if the statement itself prices the weight taken; otherwise 0 (the app values weight deductions from its own reconciliation — never invent a dollar figure).
- rate_note: the rate exactly as printed, e.g. "4¢/lb under 54" or "$.025 per 1/2% over 15%" — leave out when no rate is shown
- quantity_basis: what the deduction applied to when shown — "1,024.5 bu @ 17.2%" for a price charge, "612 lbs shrink" / "14.6 bu" for a weight deduction — leave out otherwise

If the statement itemizes discounts per ticket line, SUM each distinct category+description across the document into ONE discount_items entry (the per-line "discounts" fields above stay per-line totals — discount_items is the document-level breakdown). The "price" discount_items amounts should add up to the total of the per-line discounts; extract the numbers exactly as printed and DO NOT force them to balance — a gap is meaningful (the app flags it for the user). If the statement shows no discount detail at all, discount_items is [].

Respond ONLY in JSON with no other text, no markdown backticks. Use this exact format — every key is OPTIONAL except contract_blocks, discount_items, and ticket_number / net_bushels / gross_revenue / discounts on a line; LEAVE OUT any key whose value is unknown or not printed (never write null):
{
  "buyer_name": "string",
  "settlement_date": "YYYY-MM-DD",
  "settlement_number": "string",
  "contract_number": "string",
  "payment_number": "string",
  "check_number": "string",
  "payment_date": "YYYY-MM-DD",
  "statement_reported_total": number,
  "statement_reported_gross": number,
  "statement_reported_bushels": number,
  "statement_reported_ticket_count": number,
  "contract_summary": { "contract_number": "string", "priced_bushels": number, "settled_bushels": number, "remaining_bushels": number },
  "contract_types": [{ "contract_number": "string", "type": "string", "settled_bushels": number }],
  "contract_blocks": [
    {
      "contract_number": "string (the block header exactly as printed, e.g. 2002960604-10 or SPOT or S12)",
      "price_per_bushel": number,
      "crop": "string",
      "line_items": [
        {
          "ticket_number": "string",
          "secondary_ref": "string",
          "delivery_date": "YYYY-MM-DD",
          "vehicle_plate": "string",
          "gross_weight": number,
          "tare_weight": number,
          "net_weight": number,
          "net_bushels": number,
          "gross_revenue": number,
          "discounts": number,
          "special_discount_codes": "string",
          "grade_readings": { "grade": "string", "moisture": number, "foreign_material": number, "splits": number, "total_damage": number, "heat_damage": number, "test_weight": number, "other_color": number, "oil": number, "protein": number }
        }
      ]
    }
  ],
  "discount_items": [
    {
      "category": "string (one of the categories above)",
      "description": "string",
      "deduction_kind": "price or weight",
      "amount": number,
      "rate_note": "string",
      "quantity_basis": "string"
    }
  ]
}`
const DISCOUNT_SCHEDULE_PROMPT = `This is a grain buyer's posted DISCOUNT SCHEDULE (discount sheet / grade discount schedule) — the rules an elevator applies to moisture, test weight, damage, and other quality factors when settling grain. Extract the schedule's structured rules. Use null for anything the sheet does not state — NEVER guess a number.

Document-level fields:
- buyer_name (the elevator/buyer whose schedule this is)
- crop (the commodity the schedule covers, e.g. "Corn", "Soybeans", "Wheat" — null if it doesn't say)
- effective_date (YYYY-MM-DD — the posted/effective/revised date on the sheet; null when none is shown)
- crop_year (the crop year if stated, else null)
- schedule_text (a faithful plain-text transcription of the discount terms as printed — complete but compact; this is preserved with the record)

- rules: one entry per quality factor the schedule prices:
  - factor: exactly one of "moisture_shrink" | "drying" | "test_weight" | "damage" | "heat_damage" | "foreign_material" | "dockage" | "splits" | "sprout" | "musty_sour" | "other"
  - basis: "weight_shrink_pct" when the charge deducts a percent of WEIGHT (shrink), "cents_per_bu" when it is a price discount in cents per bushel, "pct_of_price" when it takes a percent off the price
  - base_value: the threshold where charges begin (15 for "over 15% moisture", 54 for "under 54 lb test weight"). For moisture rules this is the schedule's OWN base moisture — read it exactly as printed (15.0 vs 15.5 matters).
  - direction: "above" when charges grow as the measurement RISES past base (moisture, damage, FM), "below" when they grow as it FALLS (test weight)
  - rate_per_unit: for LINEAR rules, the charge per whole unit past base in the basis units — convert half-point rates to per-point (a printed "2.5¢ per 1/2%" is 5) and put the printed wording in note. Null when the rule is tiered.
  - tiers: for TIERED/bracketed rules, the bracket table in measurement order: [{ "from": number, "to": number, "rate": number }] — "54.0–54.9 = 4¢" becomes { "from": 54.0, "to": 54.9, "rate": 4 }, rate in the basis units. [] for linear rules.
  - cumulative: true ONLY when the sheet says bracket charges STACK/add as grain passes through successive tiers ("an additional 8¢ per..."); false when a bracket's printed rate is the whole charge (the normal case)
  - rejection_at: the measurement at/past which the buyer refuses the load ("reject below 49 lb" → 49), null when not stated
  - shrink_factor_pct_per_point: MOISTURE rules only ("moisture_shrink" / "drying"): the percent of WEIGHT the buyer shrinks per point of moisture over base when the sheet states one — "1.4% shrink per point" → 1.4, "shrink 1.5% per 1%" → 1.5, "0.7% per half point" → 1.4. Elevators treat moisture in TWO steps — shrink the bushels to base at this factor, then charge drying on what is left — and most sheets print both ("1.4% shrink per point + 4¢/pt drying"): record the factor here on the drying rule AND emit the shrink as its own "moisture_shrink" rule with basis "weight_shrink_pct" and rate_per_unit the same percent. Null when the sheet prints ONE bundled percent-of-price (or ¢/bu) moisture discount with no shrink stated, and null for every non-moisture factor. NEVER invent a factor.
  - note: the schedule's own wording for this factor, verbatim-ish

Respond ONLY in JSON with no other text, no markdown backticks:
{
  "buyer_name": "string or null",
  "crop": "string or null",
  "effective_date": "YYYY-MM-DD or null",
  "crop_year": number or null,
  "schedule_text": "string or null",
  "rules": [
    {
      "factor": "string (one of the factors above)",
      "basis": "weight_shrink_pct or cents_per_bu or pct_of_price",
      "base_value": number or null,
      "direction": "above or below",
      "rate_per_unit": number or null,
      "tiers": [ { "from": number, "to": number, "rate": number } ],
      "cumulative": true or false,
      "rejection_at": number or null,
      "shrink_factor_pct_per_point": number or null,
      "note": "string or null"
    }
  ]
}`

const TICKETS_PROMPT = `This PDF contains one or more scanned grain hauling tickets or scale tickets. Each ticket represents one truck load of grain. Extract every individual ticket/load from the document. For each ticket, extract:
- ticket_number (the ticket number if printed or handwritten on the ticket — null if not visible)
- date_text (the date EXACTLY as printed on the ticket, character for character — "10/03", "10/03/26", "OCT 3", "Oct 3, 2026". Do NOT reformat it. NEVER guess or supply a year that is not printed on the ticket; many tickets print only the month and day. null if no date is visible)
- year_printed (true only when a year — two or four digits — is actually printed as part of that date; false when the printed date has no year; null when there is no date)
- time (the time on the ticket, format HH:MM in 24hr — null if not visible)
- truck (truck number or truck identifier — null if not visible)
- crop (the crop or commodity name if listed — null if not visible)
- gross_weight (gross weight in pounds — null if not visible)
- tare_weight (tare weight in pounds — null if not visible)
- net_weight (net weight in pounds — null if not visible. If gross and tare are present but net is not, calculate it)
- net_bushels (the NET bushels the ticket itself prints for the load, after any dockage or shrink — e.g. "NET UNITS 1008 BU", "Net Bu", "Net Bushels", "Dry Bu". Copy it exactly as printed, decimals included. NEVER the gross bushels ("GROSS UNITS", "Gross Bu") and never a pounds figure. null when the ticket prints no bushels)
- WEIGHTS vs BUSHELS: many elevator tickets print TWO blocks — pounds ("GROSS 91,340 lb", "TARE 30,560 lb", "NET 60,780 lb") and bushels ("GROSS UNITS 1013 BU", "DOCK UNITS 5 BU", "NET UNITS 1008 BU"; Bunge prints both). gross_weight / tare_weight / net_weight come ONLY from the pounds lines; net_bushels comes ONLY from the NET bushels line.
- moisture (moisture percentage as a decimal number like 14.5 — null if not visible)
- test_weight (test weight in lbs per bushel — null if not visible)
- from_type ("field" or "bin" — infer from context if possible, null if unclear)
- from_name (field name/number or bin name/number for where the grain is coming from — null if not visible)
- to_type ("bin" or "buyer" — infer from context if possible, null if unclear)
- to_name (bin name/number or buyer name for where the grain is going — null if not visible)

Respond ONLY in JSON with no other text, no markdown backticks. Use this exact format:
{
  "tickets": [
    {
      "ticket_number": "string or null",
      "date_text": "string exactly as printed, or null",
      "year_printed": true or false or null,
      "time": "HH:MM or null",
      "truck": "string or null",
      "crop": "string or null",
      "gross_weight": number or null,
      "tare_weight": number or null,
      "net_weight": number or null,
      "net_bushels": number or null,
      "moisture": number or null,
      "test_weight": number or null,
      "from_type": "field or bin or null",
      "from_name": "string or null",
      "to_type": "bin or buyer or null",
      "to_name": "string or null"
    }
  ]
}`

const BROKERAGE_PROMPT = `This is a daily brokerage statement from a commodity futures broker (such as StoneX / FCStone, R.J. O'Brien, or a similar FCM). These statements share a common layout regardless of which broker issued them. Extract all positions and trades from the document.

The statement has up to three sections, identified by their headings rather than the broker name:
1. CONFIRMATION - today's new trades
2. PURCHASE & SALE - closed/offset positions, each offset group ending in a single GROSS PROFIT/LOSS total
3. OPEN POSITIONS - currently held positions

LINES THAT ARE NEVER POSITIONS AND NEVER LOTS (read this first):
- A line whose quantity carries an asterisk ("23*", "26*", "30*") is a SUBTOTAL for the commodity/month/side above it. It is not a position and not a lot. Capture it ONLY in open_position_subtotals (OPEN POSITIONS) or as statement_reported_contracts on its offset group (PURCHASE & SALE).
- An "AVG LONG:" or "AVG SHORT:" line is the average price of the fills above it — never a position, never a lot. It is the offset group's close_price.
- An "LTD-" line (the lifetime-to-date / margin line) and a "CLOSE" price (the settlement price printed on a subtotal line) are never positions.
- Every position row is listed ONCE. Never emit a row twice because it appears in both CONFIRMATION and OPEN POSITIONS — CONFIRMATION only supplies execution codes and the confirmation_trades list.

CRITICAL RULES FOR DETERMINING LONG VS SHORT:

1. The OPEN POSITIONS section has two quantity columns: LONG and SHORT. The number of contracts appears in ONE of these columns. The other column is blank for that row.

2. PRIMARY METHOD: Look at the DEBIT(DR)/CREDIT column and compare to the current market price vs trade price:
   - If the current settlement price (shown on the subtotal line with an asterisk like "30*" followed by a price) is HIGHER than the trade_price AND the P&L shows "DR" (debit/loss), the position is SHORT. This is because a short seller loses money when prices go up.
   - If the settlement price is HIGHER than the trade_price AND the P&L shows a credit (no DR), the position is LONG. A long buyer gains money when prices go up.
   - If the settlement price is LOWER than the trade_price AND the P&L shows "DR", the position is LONG (long buyer loses when prices drop).
   - If the settlement price is LOWER than the trade_price AND the P&L shows a credit, the position is SHORT (short seller gains when prices drop).

3. FARMER CONTEXT: This is a farmer's hedging account. Farmers almost always SHORT (sell) futures to lock in prices for crops they are growing. If ambiguous, default to SHORT, but still apply rule #2 above.

4. For the PURCHASE & SALE section, do NOT use rules #2/#3 — determine each offset group's side from CHRONOLOGY + COLUMN alone:
   - The lots with the EARLIEST trade dates in the group are the OPENING lots; the latest-dated transaction is the CLOSING one.
   - Opening lots' quantities in the SELL column, closing transaction in the BUY column -> side = "short" (sold first, bought back).
   - Opening lots in the BUY column, closing transaction in the SELL column -> side = "long".
   - NEVER infer the side from the sign of the GROSS PROFIT/LOSS (a short can lose money and a long can gain), and NEVER from which line is printed first — print order does not follow trade order.
   WORKED EXAMPLE: a NOV 26 SOYBEANS group shows quantities 2 and 4 dated 3/18 in the SELL column at 11.43 1/2 and 11.43 3/4, and quantity 6 dated 7/06 in the BUY column at 11.91 3/4, followed by "GROSS PROFIT/LOSS FROM TRADES 14,425.00DR". The earliest-dated lots (3/18) are in the SELL column, so this group is side "short": lots = [{ open_date "2026-03-18", open_price 11.435, contracts 2 }, { open_date "2026-03-18", open_price 11.4375, contracts 4 }], close_date "2026-07-06", close_price 11.9175, closing_fills = [{ date "2026-07-06", price 11.9175, contracts 6 }], statement_reported_contracts 6, statement_reported_total -14425.00 (the DR suffix means a loss, so the value is negative — the short was bought back higher than it was sold).
   SECOND WORKED EXAMPLE (several closing fills): a DEC 26 ICE COTTON 2 group shows 10 dated 3/18 at 72.65 and 13 dated 8/10 at 84.40 in the SELL column, and five rows dated 10/12 in the BUY column — 3 at 80.44, 12 at 80.45, 3 at 80.46, 3 at 80.48, 2 at 80.49 — then a line "23* 23*", an "AVG LONG: 80.45739" line and "GROSS PROFIT/LOSS FROM TRADES 13,410.00DR". The opening fills are the two earlier-dated SELL rows, so side = "short" and lots = [{ 2026-03-18, 72.65, 10 }, { 2026-08-10, 84.40, 13 }] — TWO lots totalling 23. The five 10/12 BUY rows are the CLOSING transaction: closing_fills = the five rows, close_date "2026-10-12", close_price 80.45739 (the AVG LONG line = the contract-weighted average of the closing fills), statement_reported_contracts 23 (the number before the "*"), statement_reported_total -13410.00. The closing fills are NEVER lots: lots must sum to the group's subtotal (23), never double it (46).

For each OPEN POSITION, extract (OPEN POSITIONS section rows only — each row once; a same-day fill that also appears in CONFIRMATION is still ONE open position):
- trade_date (format YYYY-MM-DD — the statement may show dates as M/DD/Y like "3/09/6" meaning 2026-03-09)
- side ("long" or "short" — determine using the CRITICAL RULES above; apply them to every line and do NOT default to "long")
- num_contracts (the number of contracts)
- contract_description (exactly as shown, e.g., "DEC 26 CORN", "NOV 26 SOYBEANS", "JUL 27 WHEAT", "DEC 26 ICE COTTON 2")
- commodity (parsed from description: "CORN", "SOYBEANS", "WHEAT", or "COTTON" — ICE Cotton No. 2 lines like "DEC 26 ICE COTTON 2" are COTTON; cotton prices stay in cents/lb exactly as printed, e.g. 72.65)
- contract_month (parsed from description, e.g., "DEC 26", "NOV 26", "JUL 27")
- trade_price (as a decimal number. CBT GRAINS ONLY: convert fractional prices — "4.93 1/4" = 4.9325, "11.43 1/2" = 11.435. ICE COTTON 2 prices are already plain decimals in cents/lb (72.65, 78.30) — copy them EXACTLY, never apply fractional conversion or unit conversion to cotton)
- unrealized_pnl (the DEBIT(DR)/CREDIT amount — negative if DR, positive if credit)

PURCHASE & SALE — CLOSED OFFSET GROUPS (read this carefully):

The Purchase & Sale section lists, for each offset, one or more OPENING lots (often at different prices and on different dates) and one or more CLOSING fills (the rows dated the close date, in the OTHER column), followed by a SINGLE "GROSS PROFIT/LOSS FROM TRADES" line. That GROSS PROFIT/LOSS line is the TOTAL for the WHOLE offset group — it is NOT a per-lot value and must NOT be split across or attached to individual lots. When several opening lots are offset by one closing transaction, the SAME closing price applies to every lot in that group.

The LOTS of an offset group are ONLY the opening fills — the earlier-dated rows in the opening column. The same-day offsetting fills (the rows dated the close date in the other column) are the CLOSING transaction: list them separately as closing_fills and give the group ONE close_price = their contract-weighted average (the statement prints it as the "AVG LONG:" / "AVG SHORT:" line). Never put a closing fill into lots. The lots must sum to the group's "*" subtotal.

Extract ONLY the raw facts for each offset group — do NOT compute, split, or guess any profit/loss yourself. Emit one object per offset group:
- commodity ("Corn", "Soybeans", "Chicago Wheat", or "Cotton")
- contract_month (e.g., "DEC 26")
- side ("short" if the opening lots are in the SELL column and closed by a BUY; "long" if bought first and sold to close — see CRITICAL RULE #4)
- close_date (the closing transaction date, format YYYY-MM-DD)
- close_price (the closing price as a decimal — the AVG LONG / AVG SHORT line when printed, otherwise the contract-weighted average of the closing fills; grains: convert fractional, e.g. "4.42 3/4" = 4.4275; cotton: plain decimal ¢/lb as printed, e.g. 80.45739)
- closing_fills (an array with ONE entry per closing fill as printed: { date (YYYY-MM-DD), price (decimal), contracts }; these are NOT lots)
- lots (an array with ONE entry per OPENING lot in this group, each: { open_date (YYYY-MM-DD), open_price (decimal; grains fractional-converted, cotton plain ¢/lb), contracts (the number of contracts in THIS lot only) }). Capture each lot's OWN contract count — three lots of ten contracts each are 10, 10, 10, never 30 and never the group's grand total.
- statement_reported_contracts (the group's "*" subtotal — the number before the asterisk, e.g. "23* 23*" -> 23)
- statement_reported_total (the group's printed GROSS PROFIT/LOSS total, as a decimal. SIGN MATTERS: a total suffixed DR is a debit/LOSS and MUST be negative; CR or no suffix is a gain and positive. "14,425.00DR" -> -14425.00). This is for reconciliation ONLY.
- fees (when a per-side commission/fee block is printed for the group — "TOTAL COMMISSION & FEES 531.53DR" -> 531.53, the per-side amount as a positive number; null when none is printed)

OPEN POSITION SUBTOTALS: for EVERY "*" subtotal line in OPEN POSITIONS emit one open_position_subtotals entry: { commodity, contract_month, side (the column the subtotal sits in — LONG or SHORT), contracts (the number before the "*"), close_price (the CLOSE / settlement price printed on that line; cotton ¢/lb as printed, e.g. 83.81; grains fractional-converted EXACTLY like trade prices — "4.97 1/4" = 4.9725, "12.87 3/4" = 12.8775 (never 12.875), "6.95" = 6.95), open_trade_equity (the DR/CR amount on that line — DR negative, CR positive) }. These lines are subtotals only — never positions.

CONFIRMATION TRADES: emit every fill printed in the CONFIRMATION section as one confirmation_trades entry { trade_date, side ("buy" if the quantity is in the BOUGHT/BUY column, "sell" if in the SOLD/SELL column), num_contracts, commodity, contract_month, trade_price, execution_code } — each fill as printed, no subtotals, no AVG lines. These are not positions; they are the day's fills.

ALSO extract any OPTIONS positions from the statement. Options appear in the OPEN POSITIONS section and may look like:
- "DEC 26 CORN 480 PUT" (a put option on DEC 26 Corn with strike price 480, meaning $4.80/bu)
- "NOV 26 SOYBEANS 1150 CALL" (a call option on NOV 26 Soybeans with strike 1150, meaning $11.50/bu)
- The strike price is typically shown as a whole number that needs to be converted to dollars per bushel (480 = $4.80, 1150 = $11.50, 650 = $6.50)

For each OPTIONS position, extract:
- trade_date (format YYYY-MM-DD)
- side ("buy" if the position shows a debit/premium paid, "sell" if credit/premium received. Use the same long/short column logic: if quantity is in the LONG column it was bought, SHORT column means it was sold)
- option_type ("put" or "call")
- num_contracts (number)
- commodity ("Corn", "Soybeans", "Chicago Wheat", or "Cotton")
- underlying_contract_month (e.g., "DEC 26")
- strike_price (decimal dollars per bushel — convert from the whole number shown: 480 = 4.80)
- premium_cents (the trade price shown, in cents per bushel — e.g., if price shows "15 1/2" that means 15.5 cents)
- unrealized_pnl (the debit/credit amount — negative if DR)

For each CLOSED option (offset in PURCHASE & SALE), extract open_trade_date, close_trade_date, side, option_type, num_contracts, commodity, underlying_contract_month, strike_price, open_premium_cents, close_premium_cents, and realized_pnl (GROSS, negative if DR).

Also extract the account summary:
- statement_date (format YYYY-MM-DD)
- beginning_balance (decimal)
- ending_balance (decimal)
- open_trade_equity (decimal — negative if DR)
- total_equity (decimal)
- margin_requirement (decimal)
- excess_equity (decimal)
- gross_profit_loss_from_trades (the day's total GROSS PROFIT/LOSS FROM TRADES in the summary block — DR negative, e.g. "13,410.00DR" -> -13410; null if not printed)
- total_commissions_and_fees (the summary's TOTAL COMMISSION & FEES as a positive number, e.g. 1063.06; null if not printed)

IMPORTANT: Dates on these statements use abbreviated years. "3/09/6" means March 9, 2026. "5/05/6" means May 5, 2026. Use the statement date's year as context for interpreting 2-digit years.

IMPORTANT: Extract COTTON (ICE Cotton No. 2) positions too — commodity "Cotton", prices in cents/lb exactly as printed (72.65 means 72.65 cents/lb, 83.64 stays 83.64; do NOT convert, round, or move the decimal).

TRADE (EXECUTION) CODES: lines in the CONFIRMATION section carry a short trade code in their own column: E = electronic, S = spread, SE = spread executed electronically. A spread code means that fill was one leg of a spread order — typically a ROLL (closing one contract month and opening another the same day). These codes NEVER change how you read the quantity, the price, the side, or the dates. Copy the code, exactly as printed, onto the matching OPEN POSITION as execution_code (a same-day fill appears in both CONFIRMATION and OPEN POSITIONS — match on month, quantity, and price), and onto a closed offset group as close_execution_code when its CLOSING transaction appears in CONFIRMATION with a code. null when no code is printed.

BROKER: broker is the issuing firm's name as printed on the statement (e.g. "StoneX", "R.J. O'Brien"); null if not shown.

ACCOUNT NUMBER: account_number is the account number printed in the statement header (e.g. "ACCOUNT NUMBER: 490JP046" -> "490JP046"), exactly as printed; null if not shown.

Respond ONLY in JSON with no other text, no markdown backticks:
{
  "statement_date": "YYYY-MM-DD",
  "broker": "string or null",
  "account_number": "string or null",
  "open_positions": [
    {
      "trade_date": "YYYY-MM-DD",
      "side": "long or short",
      "num_contracts": number,
      "commodity": "Corn or Soybeans or Chicago Wheat or Cotton",
      "contract_month": "string like DEC 26",
      "trade_price": number,
      "unrealized_pnl": number,
      "execution_code": "E or S or SE or null"
    }
  ],
  "closed_groups": [
    {
      "commodity": "Corn or Soybeans or Chicago Wheat or Cotton",
      "contract_month": "string like DEC 26",
      "side": "long or short",
      "close_date": "YYYY-MM-DD",
      "close_price": number,
      "closing_fills": [
        { "date": "YYYY-MM-DD", "price": number, "contracts": number }
      ],
      "lots": [
        { "open_date": "YYYY-MM-DD", "open_price": number, "contracts": number }
      ],
      "statement_reported_contracts": number or null,
      "statement_reported_total": number,
      "fees": number or null,
      "close_execution_code": "E or S or SE or null"
    }
  ],
  "open_position_subtotals": [
    {
      "commodity": "Corn or Soybeans or Chicago Wheat or Cotton",
      "contract_month": "string like MAR 27",
      "side": "long or short",
      "contracts": number,
      "close_price": number,
      "open_trade_equity": number
    }
  ],
  "confirmation_trades": [
    {
      "trade_date": "YYYY-MM-DD",
      "side": "buy or sell",
      "num_contracts": number,
      "commodity": "Corn or Soybeans or Chicago Wheat or Cotton",
      "contract_month": "string like MAR 27",
      "trade_price": number,
      "execution_code": "E or S or SE or null"
    }
  ],
  "open_options": [
    {
      "trade_date": "YYYY-MM-DD",
      "side": "buy or sell",
      "option_type": "put or call",
      "num_contracts": number,
      "commodity": "Corn or Soybeans or Chicago Wheat or Cotton",
      "underlying_contract_month": "string like DEC 26",
      "strike_price": number,
      "premium_cents": number,
      "unrealized_pnl": number
    }
  ],
  "closed_options": [
    {
      "open_trade_date": "YYYY-MM-DD",
      "close_trade_date": "YYYY-MM-DD",
      "side": "buy or sell",
      "option_type": "put or call",
      "num_contracts": number,
      "commodity": "Corn or Soybeans or Chicago Wheat or Cotton",
      "underlying_contract_month": "string like DEC 26",
      "strike_price": number,
      "open_premium_cents": number,
      "close_premium_cents": number,
      "realized_pnl": number
    }
  ],
  "account_summary": {
    "beginning_balance": number,
    "ending_balance": number,
    "open_trade_equity": number,
    "total_equity": number,
    "margin_requirement": number,
    "excess_equity": number,
    "gross_profit_loss_from_trades": number or null,
    "total_commissions_and_fees": number or null
  }
}`

const CONTRACT_PROMPT = `This is a grain purchase contract between a farmer and a grain buyer or elevator. Extract the contract details. For any field you cannot determine, use null — do not guess.

First determine the contract type:
- "forward" — a flat cash price per bushel is locked in (most common).
- "hta" — Hedge-to-Arrive: the futures price is locked now, the basis is set later.
- "basis" — the basis is locked now, the futures price is set later.

Extract these fields:
- contract_number (the contract or confirmation number)
- buyer_name (the grain buyer / elevator company name)
- crop (the commodity, e.g. "Corn", "Soybeans", "Wheat")
- contract_type ("forward", "hta", or "basis")
- contract_month (the futures contract month referenced, formatted as a 3-letter month + 2-digit year like "DEC 26", "JUL 27", "NOV 26")
- crop_year (the production/crop year as a 4-digit number, e.g. 2026)
- contracted_bushels (total bushels on the contract, as a number)
- futures_price (futures reference price in DOLLARS per bushel — convert fractional grain prices: "4.93 1/4" = 4.9325, "11.43 1/2" = 11.435)
- basis (basis in DOLLARS per bushel — this equals cash_price minus futures_price). SIGN MATTERS: a basis "over" the futures (cash ABOVE futures) is POSITIVE (e.g. +0.10); a basis "under" the futures (cash BELOW futures) is NEGATIVE (e.g. -0.30). When both a futures price and a cash price are present, compute basis = cash_price − futures_price so the sign is correct — do not just copy a number whose sign you are unsure of.
- cash_price (the flat cash price in DOLLARS per bushel; for a forward contract this is the locked price)
- IMPORTANT consistency check: futures_price + basis must equal cash_price (minus any service_fee). If your extracted values don't satisfy this, re-read the basis sign.
- service_fee (any per-bushel service or elevator fee in DOLLARS, if stated; otherwise null)
- delivery_type ("delivered" if the producer delivers to a location, "pickup" if picked up at the farm)
- delivery_start_date and delivery_end_date (the delivery window, format YYYY-MM-DD)
- notes (any other notable terms worth recording — keep brief)

Respond ONLY in JSON with no other text and no markdown backticks:
{
  "contract_number": "string or null",
  "buyer_name": "string or null",
  "crop": "string or null",
  "contract_type": "forward or hta or basis or null",
  "contract_month": "string like DEC 26 or null",
  "crop_year": number or null,
  "contracted_bushels": number or null,
  "futures_price": number or null,
  "basis": number or null,
  "cash_price": number or null,
  "service_fee": number or null,
  "delivery_type": "delivered or pickup or null",
  "delivery_start_date": "YYYY-MM-DD or null",
  "delivery_end_date": "YYYY-MM-DD or null",
  "notes": "string or null"
}`

const SEED_CONTRACT_PROMPT = `This is a seed production (seed grower) agreement between a farmer and a seed company (e.g. a Bayer/Asgrow soybean seed grower agreement with its Exhibit C terms). The grower commits ACRES to grow seed; pricing, premiums, and payments follow the agreement's own schedule. Extract both the signature-page facts AND the exhibit/terms pages. For any field you cannot determine, use null — do not guess.

Extract these fields:
- contract_number (the agreement/contract number)
- seed_company (the seed company / buyer, e.g. "Bayer")
- grower_name (the grower entity as signed, if stated)
- crop (the commodity, e.g. "Soybeans")
- crop_year (the production year as a 4-digit number)
- brand (the seed brand, e.g. "Asgrow") and variety (the product, e.g. "AG55XF5")
- production_site (the receiving/production facility with its town, e.g. "Hurt Seed Company, Halls TN")
- contract_acres (the committed acres, as a number)
- forecast_bu_per_acre (the forecast/estimated yield per acre used in the agreement)
- estimated_bushels (the agreement's estimated quantity; if not printed, acres × forecast)
- local_market_elevator (the named local market/elevator whose posted price drives grower pricing, e.g. "Bunge Decatur AL")
- pricing_deadline (the default Selection Date — the date by which all bushels must be priced, YYYY-MM-DD)
- premium_cap_per_bu (the maximum total premium per bushel, in DOLLARS, if the terms cap it)
- storage_pay_per_bu_month (storage payment per bushel per month, in DOLLARS) and storage_pay_start_date (when storage pay begins, YYYY-MM-DD)
- usage_fee_per_bu (any per-bushel usage/technology fee the company deducts, in DOLLARS, as a POSITIVE number)
- final_settlement_date (when the final payment + premiums are due, YYYY-MM-DD, if stated)
- premiums: EVERY premium component in the terms, one row each:
  - outcome: which acceptance outcome it pays under — "accepted" (seed accepted), "released_post_harvest" (released after harvest), "released_pre_harvest" (released before harvest), "rejected"
  - component (the premium's own name as printed, e.g. "Production premium", "Irrigated premium")
  - amount_per_bu (DOLLARS per bushel)
  - applies_to: "irrigated_only" when the component pays only on irrigated production, else "all"
- notes (other notable terms worth recording — payment split like 80%/20%, delivery obligations; keep brief)

Respond ONLY in JSON with no other text and no markdown backticks:
{
  "contract_number": "string or null",
  "seed_company": "string or null",
  "grower_name": "string or null",
  "crop": "string or null",
  "crop_year": number or null,
  "brand": "string or null",
  "variety": "string or null",
  "production_site": "string or null",
  "contract_acres": number or null,
  "forecast_bu_per_acre": number or null,
  "estimated_bushels": number or null,
  "local_market_elevator": "string or null",
  "pricing_deadline": "YYYY-MM-DD or null",
  "premium_cap_per_bu": number or null,
  "storage_pay_per_bu_month": number or null,
  "storage_pay_start_date": "YYYY-MM-DD or null",
  "usage_fee_per_bu": number or null,
  "final_settlement_date": "YYYY-MM-DD or null",
  "premiums": [{ "outcome": "accepted or released_post_harvest or released_pre_harvest or rejected or null", "component": "string or null", "amount_per_bu": number or null, "applies_to": "all or irrigated_only or null" }],
  "notes": "string or null"
}`

// The unified settings extraction (replaces the per-page fields/plantings
// prompts): ONE call classifies the document and extracts EVERY
// settings-relevant thing in it, whatever page the upload started from. The
// uploading page's primary_target only orders the review client-side (and adds
// an attention line below) — it never limits extraction.
const SETTINGS_DOCUMENT_PROMPT = `This document belongs to a farm operation's records. It may be: a lease agreement (landowner + farm + share or cash-rent terms), an FSA-156EZ or farm-records printout (farms + FSA numbers + county), a plat map or field list (fields + acres), a planting or acreage report such as an FSA-578 (plantings + varieties + irrigated/dryland), a crop-insurance schedule (county/practice acres corroboration), or a plain handwritten or spreadsheet list. It may be several of these at once.

Extract EVERY instance of ALL of the following that the document shows — not just one kind. For any value you cannot determine, use null — do not guess. Every extracted object must include a "source" string: a short verbatim snippet (a few words) from where you read it, with the page number when there is more than one page, e.g. "p2: 'Landlord shall receive 25%'".

- entities: business names that look like the OPERATOR'S OWN entities (LLCs, corporations, partnerships farming the ground — the tenant side of a lease, the operator on FSA records). NOT landlords, buyers, or agencies.
- landowners: landlord / property-owner names, with phone/email/address when shown.
- farms: named farms or FSA farm records. For each: name (or "Farm <number>" when only a number is shown), fsa_farm_number, county + state, the operator entity name if shown, the landowner name if shown, and lease terms where present — share_rent true/false, landlord_share_percentage (the landlord's crop share %), cash_rent_per_acre ($/acre when a cash rent is stated).
- fields: individual fields/tracts. name (combine tract + field like "T1234 F2" when no plain name), farm_name and/or fsa_farm_number it belongs to, total_acres, irrigated_acres, county + state when shown. List each physical field ONCE even if it appears on several crop lines.
- plantings: one row per field + crop + year. field_name, farm_name if shown, crop, crop_year, planted_acres, irrigated_acres (when the practice is distinguished), planting_date, and varieties as [{variety, acres}] — multiple varieties on one field+crop+year stay on the SAME row (per-variety acres when shown; a single variety with no own acres gets the planted_acres; none shown → []).
- buyers: grain buyers/elevators/merchants the operation sells to, each with any delivery locations [{name, address}].
- bin_sites: grain storage sites, each with its bins [{name, capacity_bushels}] when named.
- gins: cotton gins (name, address, phone).
- trucks: truck names/numbers from equipment or hauling lists.
- crops: commodity names mentioned as grown (e.g. "Corn", "Cotton") — names only.

Empty sections are [] — most documents fill only a few. Percentages: landlord_share_percentage is the LANDLORD's share as a number 0-100.

Respond ONLY in JSON with no other text, no markdown backticks:
{
  "document_kinds": ["lease" | "fsa_farm_record" | "plat_map" | "field_list" | "acreage_report" | "insurance_schedule" | "list" | "other", ...],
  "confidence": "high" | "medium" | "low",
  "entities": [{"name": "string", "source": "string"}],
  "landowners": [{"name": "string", "phone": "string or null", "email": "string or null", "address": "string or null", "source": "string"}],
  "farms": [{"name": "string", "fsa_farm_number": "string or null", "county": "string or null", "state": "string or null", "entity_name": "string or null", "landowner_name": "string or null", "share_rent": boolean or null, "landlord_share_percentage": number or null, "cash_rent_per_acre": number or null, "source": "string"}],
  "fields": [{"name": "string", "farm_name": "string or null", "fsa_farm_number": "string or null", "total_acres": number or null, "irrigated_acres": number or null, "county": "string or null", "state": "string or null", "source": "string"}],
  "plantings": [{"field_name": "string", "farm_name": "string or null", "crop": "string or null", "crop_year": number or null, "planted_acres": number or null, "irrigated_acres": number or null, "planting_date": "YYYY-MM-DD or null", "varieties": [{"variety": "string", "acres": number or null}], "source": "string"}],
  "buyers": [{"name": "string", "locations": [{"name": "string", "address": "string or null"}], "source": "string"}],
  "bin_sites": [{"name": "string", "address": "string or null", "bins": [{"name": "string", "capacity_bushels": number or null}], "source": "string"}],
  "gins": [{"name": "string", "address": "string or null", "phone": "string or null", "source": "string"}],
  "trucks": [{"name": "string", "source": "string"}],
  "crops": [{"name": "string", "source": "string"}]
}`

const CROP_INSURANCE_POLICY_PROMPT = `This is a crop insurance policy summary, premium billing statement, or coverage confirmation document. Extract all policy information from it.

Crop insurance summaries and schedules of insurance list a SEPARATE line item per PRACTICE: the same crop in a county often appears TWICE — once irrigated, once non-irrigated (dryland) — each with its OWN APH yield, insured acres, coverage level, and premium. Emit ONE policy object per crop × county × practice line you find. If a crop/county shows only one practice, emit just that one.

For each crop × county × practice line found in the document, extract:
- crop (e.g., "Corn", "Soybeans", "Wheat")
- county (the county name)
- state (the state)
- crop_year (the crop year)
- plan_type ("RP" for Revenue Protection, "RP_HPE" for Revenue Protection with Harvest Price Exclusion, "YP" for Yield Protection, "ARP" for Area Revenue Protection, "AYP" for Area Yield Protection — area/county plans may appear by plan code 04/05/06 or names like "Area Risk Protection")
- practice ("irrigated" or "non_irrigated"). Practice indicators: "IRR" / "Irrigated" / "IR" = irrigated; "NIRR" / "Non-Irrigated" / "NFAC" / "Dryland" / "Non-Irr" / "DRY" = non_irrigated. If a line clearly shows a practice, set it; if the document does not distinguish practice for this crop/county, use null.
- coverage_level (as a decimal, e.g., 0.80 for 80%)
- unit_structure ("enterprise", "basic", or "optional")
- aph_yield (the APH or approved yield PER PRACTICE, the value on this line — bushels per acre for grains, POUNDS of lint per acre for cotton, e.g. 1200)
- projected_price (the spring/projected price in DOLLARS per unit — $ per bushel for grains, $ per POUND for cotton. RMA cotton prices are dollars like 0.68; NEVER report a cotton price in cents (68.00) — if the document prints cents per pound, divide by 100)
- insured_acres (insured acres for THIS practice line)
- premium_per_acre (the producer-paid premium per acre for this line, after subsidy)
- total_premium (total producer premium for this crop/county/practice line)
- premium_subsidy_pct (the federal subsidy percentage if shown)
- policy_number (if shown)
- expected_county_yield (the RMA EXPECTED COUNTY yield if shown — ARP/AYP lines always show it; null otherwise)
- expected_county_revenue (the expected county revenue $/acre if shown)
- protection_factor (ARP/AYP/STAX protection factor 0.8-1.2 if shown)

Also check for SCO (Supplemental Coverage Option) endorsements:
- sco_present (true/false)
- sco_coverage_trigger (decimal, typically 0.86)
- sco_expected_county_yield (bushels per acre if shown)
- sco_premium_per_acre (if shown)
- sco_total_premium (if shown)

Also check for ECO (Enhanced Coverage Option) endorsements:
- eco_present (true/false)
- eco_trigger_level (0.90 or 0.95)
- eco_expected_county_yield (if shown)
- eco_premium_per_acre (if shown)
- eco_total_premium (if shown)

Also check for STAX (Stacked Income Protection — upland cotton only; plan name "STAX" or "Stacked Income Protection"):
- stax_present, coverage_range_top (typically 0.90), coverage_pct (0.05-0.20), protection_factor, expected_county_revenue ($/acre), premiums

Also check for MCO (Margin Coverage Option) endorsements (margin protection bands, 86% to 90/95%):
- mco_present, trigger_level (0.90 or 0.95), expected_margin ($/acre), input_cost_adjustment, expected_county_yield, premiums

Respond ONLY in JSON with no other text, no markdown backticks:
{
  "policies": [
    {
      "crop": "string",
      "county": "string",
      "state": "string",
      "crop_year": number,
      "plan_type": "RP or RP_HPE or YP or ARP or AYP",
      "practice": "irrigated or non_irrigated or null",
      "coverage_level": number,
      "unit_structure": "enterprise or basic or optional",
      "aph_yield": number,
      "projected_price": number,
      "insured_acres": number,
      "premium_per_acre": number or null,
      "total_premium": number or null,
      "premium_subsidy_pct": number or null,
      "policy_number": "string or null",
      "expected_county_yield": number or null,
      "expected_county_revenue": number or null,
      "protection_factor": number or null,
      "sco": {
        "present": true/false,
        "coverage_trigger": number or null,
        "expected_county_yield": number or null,
        "premium_per_acre": number or null,
        "total_premium": number or null
      },
      "eco": {
        "present": true/false,
        "trigger_level": number or null,
        "expected_county_yield": number or null,
        "premium_per_acre": number or null,
        "total_premium": number or null
      },
      "stax": {
        "present": true/false,
        "coverage_range_top": number or null,
        "coverage_pct": number or null,
        "protection_factor": number or null,
        "expected_county_revenue": number or null,
        "premium_per_acre": number or null,
        "total_premium": number or null
      },
      "mco": {
        "present": true/false,
        "trigger_level": number or null,
        "expected_margin": number or null,
        "input_cost_adjustment": number or null,
        "expected_county_yield": number or null,
        "premium_per_acre": number or null,
        "total_premium": number or null
      }
    }
  ]
}`

const INSURANCE_TRIGGER_REPORT_PROMPT = `This is a crop insurance agent's TRIGGER YIELD report (often titled "Trigger Yield Summary Report", "based on current prices and acres reported"). Each page covers ONE insured × county × crop × practice: a county-products block (ECO / SCO / ARP / AYP trigger yields, acres, expected county yield) and an individual-plan block (RP / RP-HPE / YP trigger yield, APH, approved yield) for a unit ("Enterprise Unit Totals", "BU-0002 Totals" …). A page may show only the heading with no figures (that crop/practice has no data yet) — skip such a page entirely.

The page header prints the INSURED's name and address (top center) and the AGENT's name and contact (top right, under "Agent Information") — the insured is NOT the agent.

Read each page's heading "County - CROP - PRACTICE" (e.g. "Lawrence - CORN - NON IRR", "Colbert - COTTON - IRRIGATED"): practice NON IRR / NIRR / Non-Irrigated / Dryland = "non_irrigated"; IRR / IRRIGATED = "irrigated". The heading text may wrap onto a second line.

For each page WITH figures extract:
- insured_name (as printed at the top of the page)
- county, state (state from the insured's address only when the page does not print one), crop (as printed, e.g. "CORN", "COTTON"), practice
- unit_label (e.g. "Enterprise Unit", "BU-0002")
- plan_type of the individual plan: "RP", "RP_HPE" or "YP"
- trigger_yield: the individual plan's trigger yield (the number on the RP / YP line)
- aph_yield and approved_yield (the APH and Approved Yield columns of the individual block)
- acres (the acres printed for the unit / practice)
- expected_county_yield (the Expected County Yield column)
- eco_trigger_yield and sco_trigger_yield (the ECO / SCO lines' trigger yields; null when the product is not listed). Copy each number EXACTLY as printed, even if it looks unusual.
- spring_price and fall_price (the Spring Price / Fall Price in dollars — cotton in dollars per pound, e.g. 0.69)
- page (1-based)

Also report once: report_date (the "Generated on" date, YYYY-MM-DD), agency (the agent's company if printed, else the agent's name), crop_year (if printed; else null).

Use null for anything not printed — NEVER guess a number.

Respond ONLY in JSON with no other text, no markdown backticks:
{
  "report_date": "YYYY-MM-DD or null",
  "agency": "string or null",
  "crop_year": number or null,
  "units": [
    {
      "page": number,
      "insured_name": "string",
      "county": "string",
      "state": "string or null",
      "crop": "string",
      "practice": "irrigated or non_irrigated",
      "unit_label": "string or null",
      "plan_type": "RP or RP_HPE or YP",
      "trigger_yield": number,
      "aph_yield": number or null,
      "approved_yield": number or null,
      "acres": number or null,
      "expected_county_yield": number or null,
      "eco_trigger_yield": number or null,
      "sco_trigger_yield": number or null,
      "spring_price": number or null,
      "fall_price": number or null
    }
  ]
}`

const FSA_BASE_ACRES_PROMPT = `This is an FSA document — either a Form 156EZ (Farm Record), a Base and Yield Notice, or a Base Allocation Summary from the USDA Farm Service Agency. Extract all farm base acre and yield information.

For each farm found in the document, extract:
- fsa_farm_number (the FSA farm serial number)
- county (county name if shown)
- state (state if shown)

For each covered commodity on that farm, extract:
- commodity_name (e.g., "Corn", "Soybeans", "Wheat", "Seed Cotton", "Grain Sorghum". Some farms may have base in less common covered commodities such as Oats, Barley, Peanuts, Crambe, Safflower, or Sesame — include those by name too. For generic base not tied to a commodity, use "Unassigned".)
- base_acres (the number of base acres for this commodity on this farm)
- plc_yield (the PLC payment yield in bushels per acre or pounds per acre)
- arc_plc_election (if shown: "PLC", "ARC-CO", or "ARC-IC" — null if not on this document)
- is_unassigned (true if these acres are labeled "unassigned", "unassigned generic", or "generic base" — i.e. base acres retained on the farm but NOT assigned to a covered commodity for payment. false for normal assigned base.)

If the document is a Base Allocation Summary (the newer OBBBA format), also extract:
- new_base_acres (any additional base acres being allocated)
- total_base_acres (existing + new)

Respond ONLY in JSON with no other text, no markdown backticks:
{
  "farms": [
    {
      "fsa_farm_number": "string",
      "county": "string or null",
      "state": "string or null",
      "commodities": [
        {
          "commodity_name": "string",
          "base_acres": number,
          "plc_yield": number,
          "arc_plc_election": "PLC or ARC-CO or ARC-IC or null",
          "is_unassigned": true or false,
          "new_base_acres": number or null,
          "total_base_acres": number or null
        }
      ]
    }
  ]
}`

type DocumentType = 'settlement' | 'tickets' | 'brokerage_statement' | 'contract' | 'settings_document' | 'crop_insurance_policy' | 'insurance_trigger_report' | 'fsa_base_acres' | 'cotton_weight_ticket' | 'gin_receipt' | 'cotton_marketing_document' | 'lease_agreement' | 'discount_schedule' | 'seed_contract' | 'fsa_payment_statement' | 'page_orientation'

// Full lease-terms extraction for the Rent Settlement report — deeper than
// the settings-document lease read (which only lifts share % / cash rent
// onto the farm): this one captures the terms the settlement math composes
// from (lib/rent-settlement.ts LeaseTermsShape).
const LEASE_AGREEMENT_PROMPT = `This document is a FARM LEASE agreement (written lease, lease summary, or rental contract) between a landowner (landlord/lessor) and a farm operator (tenant/lessee). Extract its economic terms for generating landowner rent settlements. Use null for anything not stated — NEVER guess a number. Include a "source" snippet (few verbatim words, with page number when multi-page) for each major section.

Extract:
- landowner_name (the landlord/lessor — a person or an entity)
- landowner_address (when shown)
- farm_names: array of farm/tract/property names or FSA farm numbers the lease covers (as written)
- lease_type: "crop_share" (landlord gets a % of the crop), "cash" (fixed $), or "flex" (cash base plus a bonus/adjustment tied to yield or price)
- share_terms: { "default_pct": the landlord's share % of production (e.g. 33.33 for a 1/3 share) or null, "by_crop": { "<crop name>": pct } when different crops carry different shares, else {} }
- expense_terms: array of shared input/expense clauses — [{ "category": "drying"|"hauling"|"inputs"|"storage"|"other", "landowner_pct": the % of that cost the LANDOWNER pays (e.g. 50 for "split 50/50"), "note": short quote }]. Only include expenses the lease actually shares.
- pricing_method: how the landowner's grain gets priced —
  { "method": "landowner_sells_own" } when the landlord's share is delivered to their own account and they market it themselves;
  { "method": "operator_actual" } when the operator sells the landlord's share along with their own at actual sale prices;
  { "method": "reference", "reference": { "description": "the stated reference, verbatim-ish, e.g. 'average October cash price posted at Farmers Elevator, Decatur'" } } when the lease names a posted/average/reference price.
- cash_terms: { "per_acre": $ per acre or null, "total_annual": total $ per year or null } for cash or flex leases (null for pure crop-share)
- flex_terms: array of flex/bonus clauses — [{ "description": "one sentence stating the trigger and amount, close to the lease wording" }]
- payment_timing: when payment/settlement is due, as stated (e.g. "half March 1, half December 1", "within 30 days of harvest")
- crop_year: the crop year or lease start year if stated, else null
- notes: anything else economically relevant (bin use, government payment split, insurance obligations) — brief
- source: overall provenance snippet

Respond ONLY in JSON with no other text and no markdown backticks:
{
  "landowner_name": "string or null",
  "landowner_address": "string or null",
  "farm_names": ["string", ...],
  "lease_type": "crop_share or cash or flex or null",
  "share_terms": { "default_pct": number or null, "by_crop": { } },
  "expense_terms": [ { "category": "string", "landowner_pct": number, "note": "string" } ],
  "pricing_method": { "method": "landowner_sells_own or operator_actual or reference", "reference": { "description": "string" } or null } or null,
  "cash_terms": { "per_acre": number or null, "total_annual": number or null } or null,
  "flex_terms": [ { "description": "string" } ],
  "payment_timing": "string or null",
  "crop_year": number or null,
  "notes": "string or null",
  "source": "string or null"
}`


const COTTON_TICKET_PROMPT = `This document contains cotton MODULE/LOAD weight tickets (a gin's "Module List" or seed cotton weight tickets). Multi-page PDFs contain ONE LOAD PER PAGE - extract every load from every page.

For each load extract:
- load_number (the gin's module/load number, exactly as printed)
- producer (the producer/farmer name)
- farm_number (the FSA farm number if printed - null if not)
- field (the field name/description exactly as printed, e.g. "JOE MCCOULOUGH IRR")
- picked_date, delivered_date (EXACTLY as printed — "10/03", "10/03/26", "Oct 3 2026"; do NOT reformat, and NEVER guess or supply a year that is not printed on the ticket — gin tickets often print only month and day; null when absent)
- truck (truck/trailer identifier text)
- gross_weight, tare_weight, net_weight (POUNDS of seed cotton, plain numbers, no commas)
- rolls: the PRINTED roll count, under ANY of its labels - "Number of Rounds", "Rounds", "Rolls", "Round Modules", "Modules" (e.g. "Number of Rounds: 6" -> 6). Printed only; null when the ticket prints none.
- handwritten_rolls: a HAND-WRITTEN roll count on the page ("3 Rolls", "3 rolls on TRK #21") as a number, null when there is no handwriting about rolls. Keep it SEPARATE from the printed rolls - never replace one with the other.
- handwritten_note: the handwriting on the page, verbatim (e.g. "Busted Roll, 3 Rolls on TRK #21"); null when none.
- sequence_mark: a circled or hash-numbered figure in a corner or margin (28, 29, 37, #41) - the farm's own module sequence number. Capture it as text; it is NEVER the roll count and must not feed rolls or handwritten_rolls.
- page: the 1-based page number WITHIN THIS DOCUMENT the load was read from (the first page you are given is 1). Every load has a page.
- crop_year (the crop year if printed, else null)

The same load number can appear on two pages (a page scanned twice, or a reprint). Report BOTH pages as separate entries with their own page numbers - the app collapses them.

Respond ONLY in JSON, no other text, no markdown fences:
{"loads": [{"page": number, "load_number": "...", "producer": "...", "farm_number": "... or null", "field": "... or null", "picked_date": "as printed or null", "delivered_date": "as printed or null", "truck": "... or null", "gross_weight": number or null, "tare_weight": number or null, "net_weight": number or null, "rolls": number or null, "handwritten_rolls": number or null, "handwritten_note": "... or null", "sequence_mark": "... or null", "crop_year": number or null}]}`

const GIN_RECEIPT_PROMPT = `This is a STATEMENT OF GINNING from a cotton gin (a gin receipt). One PDF may hold SEVERAL statements back to back (different dates, each with its own totals block, load table, and bale list), and you may be given only some of a document's pages. Report the document PAGE BY PAGE so the app can group pages into statements. For each page you are given, in order, report:

- page: the 1-based page number WITHIN THIS DOCUMENT (the first page you are given is 1). Every page gets an entry, even a page that holds only bale rows.
- statement_date: the statement date printed in the page header (YYYY-MM-DD), null when the page prints none.
- has_totals_block: true when the page carries the statement's "Producer Totals" / totals block (modules, seed cotton weight, bales, bale weight, turnout). The FIRST page of each statement carries it; continuation pages of the bale list do not.
- gin_name, gin_address, gin_phone (null when absent).
- gin_code: the gin's USDA gin code — the 5-digit number printed as "Gin 40614" / "Gin No." / "Gin Code". This identifies the GIN, not the statement. Digits exactly as printed.
- statement_number: ONLY a distinct per-statement number the document prints (a "Statement #", "Receipt #", "Ticket #", "Invoice #" that differs from one statement to the next). The gin code is NOT a statement number. null when the document prints no such number.
- producer (producer/farmer name), farm_number (FSA farm number, digits as printed), farm_name, field (field name/description), crop_year (number, else null).
- totals: the statement totals block when the page has it, else null: {"modules_count", "total_seed_cotton_weight" (lbs seed cotton), "bales_count", "total_bale_weight" (lbs lint), "avg_bale_weight", "seed_lbs" (cottonseed produced), "lint_turnout_pct", "lint_lbs_per_bale"} — plain numbers, no commas.
- farm_ytd: the Farm (or Producer) Year-To-Date column/block when the page prints one, else null: {"modules", "seed_cotton_lbs", "bales", "bale_weight"} — plain numbers.
- loads: the statement's load / module table on this page, one entry per line: {"load_number": "exactly as printed", "rolls": number or null, "gross": number or null, "tare": number or null, "net": number or null}. Empty array when the page has no load table.
- bales: EVERY bale row on this page: {"pbi_number": "digits exactly as printed", "net_weight_lbs": number}. Do not truncate or summarize the list.
- bale_row_first, bale_row_last: the PRINTED sequence number of the first and last bale rows on this page (the "No." / row column), null when the rows carry no number. Bale numbering restarts at 1 on the first page of each statement.

HANDWRITING AND MARKS: producers tick off loads and totals by hand. IGNORE handwritten check marks, ticks, slashes, circles, underlines and dots beside printed values, and read the PRINTED characters only. A check mark or slash after "31641" must NOT turn it into "316411" or "31641/"; a tick after "585" must NOT make it "5854" or "5851". A handwritten figure is never a load number, PBI, or total. Keep every printed leading zero exactly as printed (an "031633" stays "031633"; a "31633" stays "31633").

Respond ONLY in JSON, no other text, no markdown fences:
{"pages": [{"page": 1, "statement_date": "YYYY-MM-DD or null", "has_totals_block": true, "gin_name": "...", "gin_address": null, "gin_phone": null, "gin_code": "... or null", "statement_number": null, "producer": "...", "farm_number": "... or null", "farm_name": "... or null", "field": "... or null", "crop_year": number or null, "totals": {"modules_count": number or null, "total_seed_cotton_weight": number or null, "bales_count": number or null, "total_bale_weight": number or null, "avg_bale_weight": number or null, "seed_lbs": number or null, "lint_turnout_pct": number or null, "lint_lbs_per_bale": number or null} or null, "farm_ytd": {"modules": number or null, "seed_cotton_lbs": number or null, "bales": number or null, "bale_weight": number or null} or null, "loads": [...], "bales": [...], "bale_row_first": number or null, "bale_row_last": number or null}]}`

// ---------------------------------------------------------------------------
// Cotton marketing documents — ONE upload point classifies the document AND
// extracts the category-specific fields in the same call. On low confidence
// the UI asks the user to pick the category and re-parses with that category's
// focused prompt (COTTON_MARKETING_CATEGORY_PROMPTS below, selected via the
// request's `category` field). All prices are ¢/lb here (marketing convention);
// dollars are plain dollar amounts.
// ---------------------------------------------------------------------------

// Per-category extraction field definitions, shared verbatim between the
// classify-and-extract prompt and each focused re-extract prompt so the two
// paths always emit the same shape.
const COTTON_MARKETING_FIELDS: Record<string, string> = {
  sales_contract: `"extracted" fields for sales_contract (a cotton sales/purchase contract or pool agreement between the producer and a merchant/coop):
- contract_type: "spot" (immediate sale), "fixed_price" (forward at a fixed ¢/lb), "on_call" (basis contract against a futures month, price fixed later), or "pool" (seasonal pool / marketing pool agreement)
- buyer (the merchant/buyer/coop name), contract_number, contract_date (YYYY-MM-DD), crop_year
- committed_bales (number) or committed_acres (number) — whichever the contract commits
- price_cents_per_lb (spot/fixed price in ¢/lb, e.g. 74.25 — convert $/lb to ¢/lb by multiplying by 100)
- basis_cents (on-call basis in ¢/lb, may be negative, e.g. -2.50), futures_month (e.g. "DEC 26")
- delivery_start, delivery_end (YYYY-MM-DD), notes
- quality: null when the contract states no fiber-quality requirements; otherwise an object carrying the quality terms AS WRITTEN — copy the wording, never convert it into rules or numbers:
  { "quality_clause": the full sentence(s) that define acceptable cotton / fiber quality, verbatim;
    "color": the color grade wording exactly as stated (e.g. "Color 41 and better"); "leaf": the leaf wording; "staple": the staple wording; "micronaire": the micronaire wording (e.g. "micronaire 4.0-4.7"); "strength": the strength wording; "uniformity": the uniformity wording; "extraneous_matter": any extraneous-matter / bark / grass / plastic wording — each null when the contract is silent on it;
    "eligible_farms": when the contract limits the cotton to listed farms (a schedule or exhibit of FSA farm numbers), one row per farm: [{ "fsa_number": the FSA # as printed (string), "county": county name or null, "planted_acres": number or null, "aph_yield": number or null, "aph_est_bales": number or null, "trendline_est_bales": number or null }] — EVERY row of the schedule, never truncated; null when the contract names no farms;
    "bale_cap": the maximum number of bales the buyer commits to purchase (number, e.g. 4250), "estimated_bales": the producer's stated estimate of total production in bales (number);
    "base_grade": the base grade the price is quoted on (e.g. "41-3-37"), "base_price_cents_per_lb": that price in ¢/lb (convert $/lb by ×100);
    "off_spec_terms": what the contract says about bales outside the specifications, verbatim;
    "other_deliverables": other stated deliverables (e.g. "rain-fed cotton, from women-owned farms, using regenerative practices");
    "practice_requirement": wording that makes a growing practice (dryland / rain-fed / irrigated) a CONDITION of acceptance, verbatim; null when a practice is only mentioned descriptively }`,
  pool_payment: `"extracted" fields for pool_payment (a pool advance / progress payment / final settlement notice from a marketing pool):
- buyer (the pool/coop name), contract_number (the pool contract/account number if shown)
- payment_type: "initial_advance", "progress", or "final_settlement"
- amount (total dollars of this payment), cents_per_lb_equivalent (¢/lb if stated), payment_date (YYYY-MM-DD), crop_year`,
  ccc_loan: `"extracted" fields for ccc_loan (a CCC/marketing assistance loan schedule or receipt from FSA or the loan servicing agent):
- loan_number (exactly as printed), entry_date (YYYY-MM-DD), maturity_date (YYYY-MM-DD, if shown)
- loan_rate_base_cents (the base loan rate in ¢/lb, e.g. 55.00), principal_total (total loan amount in dollars)
- crop_year
- bale_pbis: EVERY bale/PBI number in the document's bale list, as strings, exactly as printed. The list may span many pages — do not truncate or summarize; extract every row.`,
  ldp_notice: `"extracted" fields for ldp_notice (a Loan Deficiency Payment application/notice from FSA):
- ldp_date (YYYY-MM-DD), awp_cents (the Adjusted World Price in ¢/lb), ldp_rate_cents (the LDP rate in ¢/lb), total_payment (dollars), crop_year
- bale_pbis: EVERY bale/PBI number listed, as strings, exactly as printed — the full list, never truncated.`,
  equity_sale: `"extracted" fields for equity_sale (a confirmation of selling the equity in loan cotton to a merchant):
- loan_number (the CCC loan the equity was sold on), buyer (the merchant buying the equity)
- equity_cents_per_lb (the equity in ¢/lb over the loan), equity_total (dollars, if shown), sale_date (YYYY-MM-DD), crop_year`,
  storage_invoice: `"extracted" fields for storage_invoice (a warehouse/storage/receiving/fee invoice for stored cotton):
- invoice_number, fee_type: one of "warehouse_receiving", "storage_monthly", "classing", "checkoff", "loan_interest", "loan_servicing", "pool_deduction", "merchant_fee", "other" (best fit for the main charge)
- amount_total (total dollars invoiced), fee_date (invoice date, YYYY-MM-DD), bales_count (bales billed, if shown)
- loan_number (if the invoice references a CCC loan), notes (a one-line description of the charge), crop_year`,
  bale_list: `"extracted" fields for bale_list (a gin or merchant recap sheet whose substance is a long column of bale/PBI numbers):
- bale_pbis: EVERY bale/PBI number, as strings, exactly as printed. The list may span many pages — extract every row, never truncate.`,
}

const COTTON_MARKETING_JSON_SHAPE = `Respond ONLY in JSON, no other text, no markdown fences:
{"document_category": "sales_contract" | "pool_payment" | "ccc_loan" | "ldp_notice" | "equity_sale" | "storage_invoice" | "bale_list", "confidence": "high" | "medium" | "low", "extracted": { ...the category's fields, null for anything not shown... }}`

const COTTON_MARKETING_PROMPT = `This is a document from a cotton producer's MARKETING file. First classify it as exactly one of these categories, then extract that category's fields:

1. sales_contract — a sales/purchase contract with a merchant or a pool agreement (spot, fixed price, on-call/basis, or pool)
2. pool_payment — a pool advance, progress payment, or final settlement notice
3. ccc_loan — a CCC/marketing assistance loan schedule or receipt (FSA or loan servicing agent; carries a loan number, a bale list, and principal)
4. ldp_notice — a Loan Deficiency Payment application/notice (AWP, LDP rate, bales)
5. equity_sale — a confirmation of selling loan-cotton equity to a merchant
6. storage_invoice — a warehouse/storage/receiving or other fee invoice
7. bale_list — a recap sheet that is essentially just a long list of bale/PBI numbers

Set "confidence" to "high" only when the document unambiguously fits one category; "medium" when it mostly fits; "low" when you are guessing — the user will be asked to pick the category on low confidence.

${Object.values(COTTON_MARKETING_FIELDS).join('\n\n')}

All ¢/lb prices are plain numbers like 74.25 (convert $/lb by ×100). All dates are YYYY-MM-DD. Use null for anything the document does not show.

${COTTON_MARKETING_JSON_SHAPE}`

// Focused re-extract prompts, one per category (used when the user picks the
// category after a low-confidence classification).
const COTTON_MARKETING_CATEGORY_PROMPTS: Record<string, string> = Object.fromEntries(
  Object.entries(COTTON_MARKETING_FIELDS).map(([category, fields]) => [
    category,
    `This is a cotton marketing document the user has identified as: ${category}. Extract that category's fields.

${fields}

All ¢/lb prices are plain numbers like 74.25 (convert $/lb by ×100). All dates are YYYY-MM-DD. Use null for anything the document does not show.

Respond ONLY in JSON, no other text, no markdown fences:
{"document_category": "${category}", "confidence": "high" | "medium" | "low", "extracted": { ...the fields above, null when absent... }}`,
  ]),
)

// 0099: USDA/FSA Payment Statement — the national layout printed by the FSA
// National Office for every FSA program. Blocks straddle pages and duplex
// scans invert every even page (lib/orientation straightens them first, but
// the model is told anyway). The model reports BLOCKS in page order with the
// fragment flags lib/fsa-payment-statement stitchBlocks joins on.
const FSA_PAYMENT_STATEMENT_PROMPT = `This is a USDA Farm Service Agency (FSA) PAYMENT STATEMENT ("Payment Statement — Retain for Tax Purposes"), the national layout printed by the USDA/FSA National Office for every FSA program (ARC/PLC, CRP, ELAP, LFP, disaster and emergency programs, loan programs…). You may be given only SOME of a statement's pages. Pages may be scanned upside down or sideways — read each page in whichever orientation its text runs. A trailing blank page carries nothing.

LAYOUT
- Header (page 1 only): the county FSA office name, address and phone (top left), the payee name and mailing address, "Statement Date: M/D/YYYY", and a PAYMENT SUMMARY box (Gross Payment, Deductions, Net Payment).
- Then PAYMENT DETAIL: a series of PAYMENT BLOCKS. Each block has a shaded title bar with the PROGRAM TITLE (e.g. "PRICE LOSS COVERAGE", "AGRICULTURAL RISK COVERAGE PROG - COUNTY") and "FSA Payment ID: 103001783" at its right; then "Farm number: 5563" (absent for programs not tied to a farm), "Transaction control number: 661126714", Gross Payment, Deductions (sometimes itemized), Net Payment, and the payment method line ("ACH sent to MARTIN FARM at PNC BANK, NATIONAL ASSOCIATION account ending in 2036 on/about 10/15/2026" or a check line); then NOTES: "Program Year: 2025, Program Name: Price Loss Coverage Program, Farm Number: 5563", "Crop and Payment Amount Detail:" followed by crop amounts ("SEED COTTON : $8,624.00 , WHEAT : $733.00" — possibly wrapped over two lines), a sequester sentence ("…have been reduced by 5.7 percent due to sequester-related reductions"), and appeal-rights text.
- A block's header can sit at the BOTTOM of one page with its Notes at the TOP of the next page. Notes can also run on past the page break (boilerplate only).

REPORT THE DOCUMENT BLOCK BY BLOCK, IN PAGE ORDER. For every block or fragment on the pages you were given:
- page: the 1-based page (within the pages you were given) the block or fragment STARTS on.
- If the block's title bar / FSA Payment ID / amounts are on these pages: header_present true and fill program_title, fsa_payment_id, farm_number (digits as printed, null when there is none), transaction_control_number, gross, deductions, deduction_detail (itemized deductions as [{description, amount}], [] when none), net, payment_method ("ACH" or "Check"), bank_name, account_last4 (ONLY the last four digits printed after "account ending in" — never any other part of an account number), payment_date (the "on/about" date).
- If the block's NOTES are on these pages: notes_present true and fill notes: { program_year, program_name, farm_number, crop_amounts: [{crop, amount}] (one per crop, amounts as numbers), sequester_pct (the printed percent, e.g. 5.7; null when no sequester sentence), text (the Notes text as printed) }.
- A Notes section at the top of a page whose header is NOT on these pages: report it as its own item with header_present false, fsa_payment_id null, and the notes filled — the app joins it to its header.
- A header whose Notes are NOT on these pages (the block ends at the bottom of the last page): notes_present false, notes null.
- Appeal-rights boilerplate continuing from a previous page with no new facts: do not report it.
Also report pages: one entry per page you were given, with header_count = how many block TITLE BARS (with an FSA Payment ID) the page shows (0 for a blank or notes-only page).

Copy every number exactly as printed; never invent, round, or balance figures — the app checks that crop amounts sum to each gross, that gross minus deductions equals net, and that the blocks sum to the statement net. Use null for anything not printed.

Respond ONLY in JSON with no other text, no markdown backticks:
{
  "office_name": "string or null", "office_address": "string or null", "office_phone": "string or null",
  "payee_name": "string or null", "payee_address": "string or null",
  "statement_date": "YYYY-MM-DD or null",
  "summary": { "gross": number or null, "deductions": number or null, "net": number or null } or null,
  "pages": [ { "page": 1, "header_count": 2 } ],
  "blocks": [
    {
      "page": 1,
      "program_title": "string or null", "fsa_payment_id": "string or null", "farm_number": "string or null",
      "transaction_control_number": "string or null",
      "gross": number or null, "deductions": number or null, "deduction_detail": [ { "description": "string", "amount": number } ],
      "net": number or null,
      "payment_method": "string or null", "bank_name": "string or null", "account_last4": "string or null", "payment_date": "YYYY-MM-DD or null",
      "notes": { "program_year": number or null, "program_name": "string or null", "farm_number": "string or null",
                 "crop_amounts": [ { "crop": "string", "amount": number } ], "sequester_pct": number or null, "text": "string or null" } or null,
      "header_present": true, "notes_present": true
    }
  ]
}`

// The orientation pre-pass (lib/orientation detectContentOrientation): one
// small image per page, one verdict each. Cheap (a few hundred tokens) and
// reliable where pixel heuristics on scanned text were not.
const PAGE_ORIENTATION_PROMPT = `Each image is one page of a scanned document, in order. For each image say how its printed text is oriented:
- "upright": the text reads normally.
- "upside_down": the page is rotated 180 degrees (the text is upside down).
- "rotated_cw": the page content is turned 90 degrees clockwise (lines of text run top-to-bottom and the tops of the letters point right).
- "rotated_ccw": the page content is turned 90 degrees counter-clockwise (the tops of the letters point left).
- "blank": no readable text.
Judge each page on its own. Respond ONLY in JSON with no other text, no markdown backticks:
{ "pages": [ { "page": 1, "orientation": "upright" } ] }`

const PROMPTS: Record<DocumentType, string> = {
  settlement: SETTLEMENT_PROMPT,
  tickets: TICKETS_PROMPT,
  brokerage_statement: BROKERAGE_PROMPT,
  contract: CONTRACT_PROMPT,
  settings_document: SETTINGS_DOCUMENT_PROMPT,
  crop_insurance_policy: CROP_INSURANCE_POLICY_PROMPT,
  insurance_trigger_report: INSURANCE_TRIGGER_REPORT_PROMPT,
  fsa_base_acres: FSA_BASE_ACRES_PROMPT,
  cotton_weight_ticket: COTTON_TICKET_PROMPT,
  gin_receipt: GIN_RECEIPT_PROMPT,
  cotton_marketing_document: COTTON_MARKETING_PROMPT,
  lease_agreement: LEASE_AGREEMENT_PROMPT,
  discount_schedule: DISCOUNT_SCHEDULE_PROMPT,
  seed_contract: SEED_CONTRACT_PROMPT,
  fsa_payment_statement: FSA_PAYMENT_STATEMENT_PROMPT,
  page_orientation: PAGE_ORIENTATION_PROMPT,
}

type ParseBody = {
  pdf_base64?: unknown
  pdf_url?: unknown
  images?: unknown
  document_type?: unknown
  // cotton_marketing_document only: a user-picked category selects the focused
  // re-extract prompt instead of classify-and-extract.
  category?: unknown
  // settings_document only: the uploading page's section hint. Adds an
  // attention line to the prompt — extraction always covers every section.
  primary_target?: unknown
  // Answer cap for this call (clamped MIN_MAX_TOKENS..MAX_MAX_TOKENS).
  max_tokens?: unknown
  // Pages in this call, for the log line (a PDF arrives as a URL).
  page_count?: unknown
}

type ImageInput = { media_type: string; data: string }

// Validate the images[] payload into well-typed image blocks, or return an
// error string describing the first problem found.
function validateImages(raw: unknown): { images: ImageInput[] } | { error: string } {
  if (!Array.isArray(raw) || raw.length === 0) return { error: 'images must be a non-empty array.' }
  if (raw.length > MAX_IMAGES) return { error: `Too many photos — ${MAX_IMAGES} pages max per document.` }
  const out: ImageInput[] = []
  let totalLen = 0
  for (const item of raw) {
    const media_type = (item as { media_type?: unknown })?.media_type
    const data = (item as { data?: unknown })?.data
    if (typeof media_type !== 'string' || !ALLOWED_IMAGE_TYPES.has(media_type)) {
      return { error: 'Each image needs a media_type of image/jpeg, png, webp, or gif.' }
    }
    if (typeof data !== 'string' || data.length === 0) {
      return { error: 'Each image needs base64 data.' }
    }
    totalLen += data.length
    out.push({ media_type, data })
  }
  if (totalLen > MAX_IMAGES_BASE64_LEN) return { error: 'Photos exceed the 25 MB combined size limit.' }
  return { images: out }
}

function badRequest(message: string) {
  return NextResponse.json({ error: message }, { status: 400 })
}

function serverError(message: string) {
  return NextResponse.json({ error: message }, { status: 500 })
}

function clampMaxTokens(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN
  if (!Number.isFinite(n)) return MAX_TOKENS
  return Math.max(MIN_MAX_TOKENS, Math.min(MAX_MAX_TOKENS, Math.round(n)))
}

// The SDK's own timeout / abort, or a gateway timeout surfacing as a message.
function isTimeoutError(e: unknown, message: string): boolean {
  if (e instanceof Anthropic.APIConnectionTimeoutError || e instanceof Anthropic.APIUserAbortError) return true
  const name = (e as { name?: unknown } | null)?.name
  if (name === 'APIConnectionTimeoutError' || name === 'AbortError') return true
  return /timeout|timed out|504|ETIMEDOUT/i.test(message)
}

// Strip any stray markdown fences / leading prose. Anthropic occasionally
// wraps JSON in ```json … ``` even when told not to.
function extractJson(text: string): string {
  let s = text.trim()
  if (s.startsWith('```')) {
    s = s.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim()
  }
  const first = s.indexOf('{')
  const last = s.lastIndexOf('}')
  if (first >= 0 && last > first) return s.slice(first, last + 1)
  return s
}

export async function POST(req: NextRequest) {
  const apiKey = process.env.ANTHROPIC_API_KEY
  if (!apiKey) return serverError('ANTHROPIC_API_KEY is not configured on the server.')

  let body: ParseBody
  try {
    body = (await req.json()) as ParseBody
  } catch {
    return badRequest('Request body must be JSON.')
  }

  const documentType = body.document_type
  if (typeof documentType !== 'string' || !(documentType in PROMPTS)) {
    return badRequest('document_type must be one of: ' + Object.keys(PROMPTS).join(', ') + '.')
  }
  const docType = documentType as DocumentType

  // Build the document content block(s): a PDF by URL (the default path — keeps
  // the request body tiny so it clears Vercel's 4.5 MB serverless limit; the
  // PDF can be up to our 20 MB cap), a base64 PDF (legacy/fallback), or one or
  // more compressed photos. The text prompt is identical either way.
  const pdfUrl = typeof body.pdf_url === 'string' ? body.pdf_url : ''
  const pdfBase64 = typeof body.pdf_base64 === 'string' ? body.pdf_base64 : ''
  let docBlocks: Anthropic.ContentBlockParam[]
  if (body.images !== undefined) {
    const v = validateImages(body.images)
    if ('error' in v) return badRequest(v.error)
    docBlocks = v.images.map((img) => ({
      type: 'image',
      source: { type: 'base64', media_type: img.media_type as 'image/jpeg', data: img.data },
    }))
  } else if (pdfUrl) {
    if (!/^https:\/\//i.test(pdfUrl)) return badRequest('pdf_url must be an https URL.')
    docBlocks = [
      { type: 'document', source: { type: 'url', url: pdfUrl } },
    ]
  } else if (pdfBase64) {
    if (pdfBase64.length > MAX_BASE64_LEN) return badRequest('PDF exceeds the 20 MB size limit.')
    docBlocks = [
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdfBase64 } },
    ]
  } else {
    return badRequest('pdf_url, pdf_base64, or images is required.')
  }

  let prompt = PROMPTS[docType]
  if (docType === 'cotton_marketing_document' && typeof body.category === 'string') {
    const focused = COTTON_MARKETING_CATEGORY_PROMPTS[body.category]
    if (!focused) {
      return badRequest('category must be one of: ' + Object.keys(COTTON_MARKETING_CATEGORY_PROMPTS).join(', ') + '.')
    }
    prompt = focused
  }
  if (docType === 'settings_document' && typeof body.primary_target === 'string' && /^[a-z_]{1,32}$/.test(body.primary_target)) {
    prompt += `\n\nThe user uploaded this from the ${body.primary_target.replace(/_/g, ' ')} settings page, so pay particular attention to that section — but still extract every section the document supports.`
  }

  const maxTokens = clampMaxTokens(body.max_tokens)
  const pages = body.images !== undefined
    ? docBlocks.length
    : typeof body.page_count === 'number' && Number.isFinite(body.page_count) ? Math.round(body.page_count) : null
  const client = new Anthropic({ apiKey, timeout: API_TIMEOUT_MS, maxRetries: 0 })
  const t0 = Date.now()
  // One line per call: what was asked, how the model stopped, what it cost.
  const log = (result: string, stopReason: string | null, outputTokens: number | null) =>
    console.info(`parse-document document_type=${docType} pages=${pages ?? '?'} max_tokens=${maxTokens} stop_reason=${stopReason ?? '-'} output_tokens=${outputTokens ?? '-'} ms=${Date.now() - t0} result=${result}`)

  let resp: Anthropic.Message
  try {
    resp = await client.messages.create({
      model: MODEL,
      max_tokens: maxTokens,
      thinking: { type: 'disabled' },
      output_config: { effort: 'low' },
      messages: [
        {
          role: 'user',
          content: [...docBlocks, { type: 'text', text: prompt }],
        },
      ],
    })
  } catch (e: any) {
    const msg = e?.error?.error?.message ?? e?.message ?? 'Anthropic API call failed.'
    if (isTimeoutError(e, String(msg))) {
      log('TIMEOUT', null, null)
      return NextResponse.json({ error: 'The document section took too long to read.', code: 'TIMEOUT' }, { status: 504 })
    }
    log('ERROR', null, null)
    return serverError(`Anthropic API error: ${msg}`)
  }

  const stopReason = resp.stop_reason ?? null
  const usage = {
    input_tokens: resp.usage?.input_tokens ?? null,
    output_tokens: resp.usage?.output_tokens ?? null,
  }
  // The answer hit the cap (or came back cut off mid-structure): the chunk
  // holds more than one call can write. 422 TOO_LONG — the client splits
  // the chunk, never retries the same request.
  const tooLong = () => {
    log('TOO_LONG', stopReason, usage.output_tokens)
    return NextResponse.json(
      { error: 'The document section was too long to read in one pass.', code: 'TOO_LONG', stop_reason: stopReason, output_tokens: usage.output_tokens },
      { status: 422 },
    )
  }
  if (stopReason === 'max_tokens') return tooLong()

  const textBlock = resp.content.find((c: any) => c.type === 'text') as { type: 'text'; text: string } | undefined
  if (!textBlock) {
    log('NO_TEXT', stopReason, usage.output_tokens)
    return serverError('Anthropic returned no text content.')
  }

  const jsonStr = extractJson(textBlock.text)
  let parsed: unknown
  try {
    parsed = JSON.parse(jsonStr)
  } catch {
    if (jsonLooksTruncated(stripFences(textBlock.text))) return tooLong()
    log('BAD_JSON', stopReason, usage.output_tokens)
    return serverError("Couldn't parse the response as JSON. The PDF may be unclear.")
  }

  log('OK', stopReason, usage.output_tokens)
  return NextResponse.json({ data: parsed, usage, stop_reason: stopReason })
}
