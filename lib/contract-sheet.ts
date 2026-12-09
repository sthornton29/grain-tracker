// Contract delivery sheet: the paper form the farm prints when a contract is
// made and fills in by hand as each truck goes out (date, time, truck, where
// it came from, moisture, bushels). It replaces the Excel sheets the farm kept
// in each year's Crop Marketing folder since 2018: the same header (crop
// year, buyer, total bushels, date sold, contract #, delivery terms, contact
// & phone) and one numbered line per 1,000 bushels, in Turnrow's look.
//
// Pure layout over plain data: the contract page gathers the figures, this
// module draws them with jsPDF. The logo is passed in as a data URL so the
// browser (fetch) and the tests (node:fs) can each supply it their own way.

import { fmtDate } from '@/lib/format-date'
import { pdfSafe } from '@/lib/exports'

export type ContractSheetData = {
  /** Farm (organization) name, printed under the title. */
  farmName: string | null
  cropName: string | null
  cropYear: number | null
  buyerName: string | null
  contractNumber: string
  contractedBushels: number
  /** 'YYYY-MM-DD'. */
  dateSold: string | null
  deliveryType: 'pickup' | 'delivered'
  deliveryLocationName: string | null
  deliveryStartDate: string | null
  deliveryEndDate: string | null
  contactName: string | null
  contactPhone: string | null
}

export type ContractSheetOptions = {
  /** PNG data URL of the Turnrow lockup (null = the wordmark in type). */
  logoDataUrl?: string | null
  /** The day the sheet is printed (footer). Defaults to today. */
  printedOn?: Date
}

/** One line per 1,000 bushels, as the farm's sheets always ran. */
export const BUSHELS_PER_LINE = 1000

export function contractSheetLineCount(contractedBushels: number): number {
  const bu = Number(contractedBushels)
  if (!Number.isFinite(bu) || bu <= 0) return 1
  return Math.max(1, Math.ceil(bu / BUSHELS_PER_LINE))
}

// ---------------------------------------------------------------- geometry
// US Letter portrait, in points.
const PAGE_W = 612
const PAGE_H = 792
const MARGIN_X = 36
const CONTENT_W = PAGE_W - 2 * MARGIN_X // 540
const ROW_H = 20 // college-ruled: room for a pencil
const HEAD_H = 18 // the column-title band
const ROWS_BOTTOM = PAGE_H - 44 // last ruled line sits above the footer
const FIRST_TABLE_TOP = 222 // under the logo, rule and the contract box
const NEXT_TABLE_TOP = 76 // continuation pages: a one-line running head

/** Rows that fit on the first page and on each page after it. */
export const FIRST_PAGE_ROWS = Math.floor((ROWS_BOTTOM - FIRST_TABLE_TOP - HEAD_H) / ROW_H)
export const NEXT_PAGE_ROWS = Math.floor((ROWS_BOTTOM - NEXT_TABLE_TOP - HEAD_H) / ROW_H)

/**
 * Pages and printed lines for a contract: at least one line per 1,000 bu,
 * and the last page is ruled to the bottom so a sheet never ends half blank
 * (a load short of 1,000 bu still gets its own line).
 */
export function contractSheetLayout(contractedBushels: number): { lines: number; pages: number; printedRows: number } {
  const lines = contractSheetLineCount(contractedBushels)
  const pages = lines <= FIRST_PAGE_ROWS ? 1 : 1 + Math.ceil((lines - FIRST_PAGE_ROWS) / NEXT_PAGE_ROWS)
  const printedRows = FIRST_PAGE_ROWS + (pages - 1) * NEXT_PAGE_ROWS
  return { lines, pages, printedRows }
}

// The handwritten columns, left to right (widths sum to CONTENT_W).
const COLUMNS: Array<{ label: string; width: number }> = [
  { label: '', width: 24 }, // line number
  { label: 'DATE', width: 70 },
  { label: 'TIME', width: 56 },
  { label: 'TRUCK DESCRIPTION', width: 152 },
  { label: 'FROM', width: 88 },
  { label: 'MOISTURE', width: 70 },
  { label: 'BUSHELS', width: 80 },
]

// Turnrow brand (tailwind.config.ts): forest for type, kelly for rules.
type RGB = [number, number, number]
const FOREST: RGB = [11, 74, 36]
const KELLY: RGB = [54, 180, 73]
const INK: RGB = [15, 23, 42] // slate-900
const MUTED: RGB = [100, 116, 139] // slate-500
const RULE: RGB = [148, 163, 184] // slate-400: the line you write on
const DIVIDER: RGB = [215, 222, 230] // column dividers, quieter than the rules
const PANEL: RGB = [243, 248, 244] // the contract box: a whisper of kelly
const BAND: RGB = [248, 251, 249] // every other line

// ---------------------------------------------------------------- text

function fmtBushels(n: number): string {
  return Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 })
}

/** "FOB · 8/1/2026 – 9/30/2026", "Delivered Tuscumbia · by 5/30/2026". */
export function deliveryTermsText(d: Pick<ContractSheetData, 'deliveryType' | 'deliveryLocationName' | 'deliveryStartDate' | 'deliveryEndDate'>): string {
  const how = d.deliveryType === 'delivered'
    ? (d.deliveryLocationName?.trim() ? `Delivered ${d.deliveryLocationName.trim()}` : 'Delivered')
    : 'FOB'
  const start = fmtDate(d.deliveryStartDate)
  const end = fmtDate(d.deliveryEndDate)
  const window = start && end ? `${start} – ${end}` : start ? `from ${start}` : end ? `by ${end}` : ''
  return window ? `${how} · ${window}` : how
}

export function contactText(d: Pick<ContractSheetData, 'contactName' | 'contactPhone'>): string {
  return [d.contactName?.trim(), d.contactPhone?.trim()].filter(Boolean).join(' · ')
}

/** "CORN BUYER" — the label the farm's sheets always used. */
export function buyerLabel(cropName: string | null): string {
  const crop = cropName?.trim()
  return crop ? `${crop.toUpperCase()} BUYER` : 'BUYER'
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/**
 * The file name, in the farm's old pattern so it files beside the Excel
 * sheets: "Corn - TN Valley Commodities 150,000 (Sold Apr 16, 2026) Contract #5705.pdf".
 */
export function contractSheetFilename(d: Pick<ContractSheetData, 'cropName' | 'buyerName' | 'contractedBushels' | 'dateSold' | 'contractNumber'>): string {
  const m = d.dateSold ? /^(\d{4})-(\d{2})-(\d{2})/.exec(d.dateSold) : null
  const sold = m ? ` (Sold ${MONTHS[Number(m[2]) - 1]} ${Number(m[3])}, ${m[1]})` : ''
  const parts = [
    d.cropName?.trim() ? `${d.cropName.trim()} - ` : '',
    d.buyerName?.trim() || 'Contract',
    ` ${fmtBushels(d.contractedBushels)}`,
    sold,
    ` Contract #${d.contractNumber.trim()}`,
  ]
  const name = parts.join('')
    .replace(/[\\/:*?"<>|]+/g, '-') // characters Windows won't take in a file name
    .replace(/\s+/g, ' ')
    .trim()
  return `${name}.pdf`
}

// ---------------------------------------------------------------- drawing

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Doc = any

function setText(doc: Doc, size: number, style: 'normal' | 'bold', color: RGB): void {
  doc.setFont('helvetica', style)
  doc.setFontSize(size)
  doc.setTextColor(...color)
}

/** The largest size from `size` down to `min` at which `text` fits `width`;
 *  past that, the text is cut with an ellipsis. */
function fitText(doc: Doc, text: string, width: number, size: number, min: number): { text: string; size: number } {
  let s = size
  for (; s > min; s -= 0.5) {
    doc.setFontSize(s)
    if (doc.getTextWidth(text) <= width) return { text, size: s }
  }
  doc.setFontSize(min)
  if (doc.getTextWidth(text) <= width) return { text, size: min }
  let cut = text
  while (cut.length > 1 && doc.getTextWidth(`${cut}…`) > width) cut = cut.slice(0, -1)
  return { text: `${cut.trimEnd()}…`, size: min }
}

function drawBrand(doc: Doc, logo: string | null, x: number, y: number, height: number): void {
  if (logo) {
    try {
      // The lockup PNG is 287 × 57.
      doc.addImage(logo, 'PNG', x, y, height * (287 / 57), height)
      return
    } catch { /* fall through to the wordmark */ }
  }
  setText(doc, height * 0.62, 'bold', KELLY)
  doc.text('TURNROW', x, y + height * 0.78, { charSpace: 2 })
}

/** A label over its value; a blank value gets a line to write on. */
function drawField(doc: Doc, label: string, value: string, x: number, y: number, width: number): void {
  setText(doc, 7, 'bold', FOREST)
  doc.text(pdfSafe(label), x, y, { charSpace: 0.6 })
  if (value) {
    doc.setFont('helvetica', 'bold')
    const fit = fitText(doc, pdfSafe(value), width, 12, 8)
    setText(doc, fit.size, 'bold', INK)
    doc.text(fit.text, x, y + 15)
  } else {
    doc.setDrawColor(...RULE)
    doc.setLineWidth(0.6)
    doc.line(x, y + 16, x + width, y + 16)
  }
}

function drawColumnHead(doc: Doc, top: number): void {
  doc.setFillColor(...FOREST)
  doc.rect(MARGIN_X, top, CONTENT_W, HEAD_H, 'F')
  setText(doc, 7.5, 'bold', [255, 255, 255])
  let x = MARGIN_X
  for (const c of COLUMNS) {
    if (c.label) doc.text(c.label, x + c.width / 2, top + 12, { align: 'center', charSpace: 0.5 })
    x += c.width
  }
}

/** Ruled, numbered lines `from`..`from + count - 1` starting at `top`. */
function drawRows(doc: Doc, top: number, from: number, count: number): void {
  for (let i = 0; i < count; i++) {
    const y = top + i * ROW_H
    if (i % 2 === 1) {
      doc.setFillColor(...BAND)
      doc.rect(MARGIN_X, y, CONTENT_W, ROW_H, 'F')
    }
  }
  // Column dividers first, so the writing lines run over them.
  doc.setDrawColor(...DIVIDER)
  doc.setLineWidth(0.5)
  let x = MARGIN_X
  for (const c of COLUMNS.slice(0, -1)) {
    x += c.width
    doc.line(x, top, x, top + count * ROW_H)
  }
  doc.setDrawColor(...RULE)
  doc.setLineWidth(0.6)
  for (let i = 0; i < count; i++) {
    const base = top + (i + 1) * ROW_H
    doc.line(MARGIN_X, base, MARGIN_X + CONTENT_W, base)
    setText(doc, 8, 'normal', MUTED)
    doc.text(String(from + i), MARGIN_X + COLUMNS[0].width - 5, base - 6, { align: 'right' })
  }
}

function drawFooter(doc: Doc, d: ContractSheetData, page: number, pages: number, printedOn: Date): void {
  const y = PAGE_H - 24
  setText(doc, 7.5, 'normal', MUTED)
  const printed = `${printedOn.getMonth() + 1}/${printedOn.getDate()}/${printedOn.getFullYear()}`
  doc.text(pdfSafe(`Printed ${printed} from Turnrow Grain`), MARGIN_X, y)
  doc.text(pdfSafe(`Contract #${d.contractNumber} · Page ${page} of ${pages}`), PAGE_W - MARGIN_X, y, { align: 'right' })
}

/** Build the delivery sheet (jsPDF document). */
export async function buildContractSheetPdf(d: ContractSheetData, opts: ContractSheetOptions = {}): Promise<Doc> {
  const { default: JsPDF } = await import('jspdf')
  const doc = new JsPDF({ orientation: 'portrait', unit: 'pt', format: 'letter' })
  const logo = opts.logoDataUrl ?? null
  const printedOn = opts.printedOn ?? new Date()
  const { pages } = contractSheetLayout(d.contractedBushels)
  const title = 'CONTRACT DELIVERY SHEET'

  doc.setProperties({
    title: contractSheetFilename(d).replace(/\.pdf$/, ''),
    subject: 'Contract delivery sheet',
    creator: 'Turnrow Grain',
  })

  // ---- page 1: brand, title, the contract box
  drawBrand(doc, logo, MARGIN_X, 30, 26)
  setText(doc, 14, 'bold', FOREST)
  doc.text(title, PAGE_W - MARGIN_X, 46, { align: 'right', charSpace: 0.8 })
  if (d.farmName?.trim()) {
    setText(doc, 9, 'normal', MUTED)
    doc.text(pdfSafe(d.farmName.trim()), PAGE_W - MARGIN_X, 59, { align: 'right' })
  }
  doc.setDrawColor(...KELLY)
  doc.setLineWidth(1.5)
  doc.line(MARGIN_X, 70, PAGE_W - MARGIN_X, 70)

  const boxTop = 82
  const boxH = 126
  doc.setFillColor(...PANEL)
  doc.roundedRect(MARGIN_X, boxTop, CONTENT_W, boxH, 4, 4, 'F')
  // A 4-column grid inside the box; some fields take two columns.
  const pad = 14
  const colW = (CONTENT_W - 2 * pad) / 4
  const cx = (i: number) => MARGIN_X + pad + i * colW
  const gap = 10
  const r1 = boxTop + 22
  const r2 = r1 + 38
  const r3 = r2 + 38
  // Columns line up row to row: the short figures on the left, the buyer
  // and the terms (the long ones) across the right half.
  drawField(doc, 'CROP YEAR', d.cropYear != null ? String(d.cropYear) : '', cx(0), r1, colW - gap)
  drawField(doc, 'CONTRACT #', d.contractNumber.trim(), cx(1), r1, colW - gap)
  drawField(doc, buyerLabel(d.cropName), d.buyerName?.trim() ?? '', cx(2), r1, 2 * colW - gap)
  drawField(doc, 'DATE SOLD', fmtDate(d.dateSold), cx(0), r2, colW - gap)
  drawField(doc, 'TOTAL BU. ON CONTRACT', `${fmtBushels(d.contractedBushels)} bu`, cx(1), r2, colW - gap)
  drawField(doc, 'DELIVERY TERMS', deliveryTermsText(d), cx(2), r2, 2 * colW - gap)
  drawField(doc, 'CONTACT & PHONE #', contactText(d), cx(0), r3, 4 * colW - gap)

  // ---- the lines, page by page
  let line = 1
  for (let page = 1; page <= pages; page++) {
    let top = FIRST_TABLE_TOP
    if (page > 1) {
      doc.addPage('letter', 'portrait')
      drawBrand(doc, logo, MARGIN_X, 28, 16)
      setText(doc, 9, 'bold', FOREST)
      const head = [
        `Contract #${d.contractNumber.trim()}`,
        d.buyerName?.trim(),
        [d.cropYear, d.cropName?.trim()].filter((v) => v != null && v !== '').join(' '),
      ].filter(Boolean).join(' · ')
      doc.text(pdfSafe(`${head} (continued)`), PAGE_W - MARGIN_X, 40, { align: 'right' })
      doc.setDrawColor(...KELLY)
      doc.setLineWidth(1)
      doc.line(MARGIN_X, 54, PAGE_W - MARGIN_X, 54)
      top = NEXT_TABLE_TOP
    }
    const rows = page === 1 ? FIRST_PAGE_ROWS : NEXT_PAGE_ROWS
    drawColumnHead(doc, top)
    drawRows(doc, top + HEAD_H, line, rows)
    line += rows
    drawFooter(doc, d, page, pages, printedOn)
  }
  return doc
}

export async function contractSheetBytes(d: ContractSheetData, opts: ContractSheetOptions = {}): Promise<Uint8Array> {
  const doc = await buildContractSheetPdf(d, opts)
  return new Uint8Array(doc.output('arraybuffer') as ArrayBuffer)
}
