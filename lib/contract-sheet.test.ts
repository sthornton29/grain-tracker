import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  FIRST_PAGE_ROWS, NEXT_PAGE_ROWS, buildContractSheetPdf, buyerLabel, contactText, contractSheetBytes,
  contractSheetFilename, contractSheetLayout, contractSheetLineCount, deliveryTermsText, type ContractSheetData,
} from '@/lib/contract-sheet'

// TN Valley #5705 as entered for 2026: 150,000 bu FOB, 8/1-9/30.
const TVC: ContractSheetData = {
  farmName: 'Turnrow Farm',
  cropName: 'Corn',
  cropYear: 2026,
  buyerName: 'Tennessee Valley Commodities',
  contractNumber: '5705',
  contractedBushels: 150000,
  dateSold: '2026-04-16',
  deliveryType: 'pickup',
  deliveryLocationName: null,
  deliveryStartDate: '2026-08-01',
  deliveryEndDate: '2026-09-30',
  contactName: 'John Bryan',
  contactPhone: '931-309-3001',
}

const logo = `data:image/png;base64,${readFileSync(join(__dirname, '..', 'public', 'brand', 'logo-lockup.png')).toString('base64')}`

describe('contract delivery sheet', () => {
  it('rules one line per 1,000 bushels, rounding a partial thousand up', () => {
    expect(contractSheetLineCount(50000)).toBe(50)
    expect(contractSheetLineCount(19842)).toBe(20)
    expect(contractSheetLineCount(1)).toBe(1)
    expect(contractSheetLineCount(0)).toBe(1)
  })

  it('fills the last page so a sheet never ends half blank', () => {
    expect(FIRST_PAGE_ROWS).toBeGreaterThanOrEqual(24)
    expect(NEXT_PAGE_ROWS).toBeGreaterThan(FIRST_PAGE_ROWS)
    const small = contractSheetLayout(5000)
    expect(small).toEqual({ lines: 5, pages: 1, printedRows: FIRST_PAGE_ROWS })
    const big = contractSheetLayout(150000)
    expect(big.lines).toBe(150)
    expect(big.printedRows).toBeGreaterThanOrEqual(150)
    expect(big.printedRows - NEXT_PAGE_ROWS).toBeLessThan(150) // no wholly spare page
    expect(big.printedRows).toBe(FIRST_PAGE_ROWS + (big.pages - 1) * NEXT_PAGE_ROWS)
  })

  it('writes the delivery terms the way the farm did (FOB / Delivered + the window)', () => {
    expect(deliveryTermsText(TVC)).toBe('FOB · 8/1/2026 – 9/30/2026')
    expect(deliveryTermsText({ ...TVC, deliveryType: 'delivered', deliveryLocationName: 'Tuscumbia', deliveryStartDate: null, deliveryEndDate: '2026-05-30' }))
      .toBe('Delivered Tuscumbia · by 5/30/2026')
    expect(deliveryTermsText({ ...TVC, deliveryType: 'delivered', deliveryLocationName: null, deliveryStartDate: null, deliveryEndDate: null }))
      .toBe('Delivered')
  })

  it('labels the buyer by crop and joins the contact', () => {
    expect(buyerLabel('Soybean')).toBe('SOYBEAN BUYER')
    expect(buyerLabel(null)).toBe('BUYER')
    expect(contactText(TVC)).toBe('John Bryan · 931-309-3001')
    expect(contactText({ contactName: '  ', contactPhone: null })).toBe('')
  })

  it('names the file in the old Crop Marketing pattern, safe for Windows', () => {
    expect(contractSheetFilename(TVC)).toBe('Corn - Tennessee Valley Commodities 150,000 (Sold Apr 16, 2026) Contract #5705.pdf')
    expect(contractSheetFilename({ ...TVC, cropName: null, dateSold: null, buyerName: 'A/B: "Grain"', contractNumber: '2002879129-000010' }))
      .toBe('A-B- -Grain- 150,000 Contract #2002879129-000010.pdf')
  })

  it('builds one page per block of lines', async () => {
    const doc = await buildContractSheetPdf(TVC, { logoDataUrl: logo, printedOn: new Date(2026, 11, 9) })
    expect(doc.getNumberOfPages()).toBe(contractSheetLayout(150000).pages)
    const one = await buildContractSheetPdf({ ...TVC, contractedBushels: 20000 }, { logoDataUrl: null })
    expect(one.getNumberOfPages()).toBe(1)
  })

  it('writes sample sheets when EXPORT_DUMP_DIR is set', async () => {
    const samples: Array<[string, ContractSheetData]> = [
      ['contract-sheet-tvc-150k', TVC],
      ['contract-sheet-pilgrims-50k-no-contact', {
        ...TVC, buyerName: 'Pilgrim’s Pride', contractNumber: '4630016898', contractedBushels: 50000, dateSold: '2026-05-04',
        deliveryType: 'delivered', deliveryLocationName: 'Tuscumbia', deliveryStartDate: '2026-05-04', deliveryEndDate: '2026-05-30',
        contactName: null, contactPhone: null,
      }],
      ['contract-sheet-bunge-soy-30k', {
        ...TVC, cropName: 'Soybean', cropYear: 2025, buyerName: 'Bunge', contractNumber: '2002879129-000010', contractedBushels: 30000,
        dateSold: '2025-11-18', deliveryType: 'delivered', deliveryLocationName: 'Decatur', deliveryStartDate: '2026-01-01', deliveryEndDate: '2026-02-27',
        contactName: 'Cody', contactPhone: '256-301-4022',
      }],
    ]
    for (const [name, d] of samples) {
      const bytes = await contractSheetBytes(d, { logoDataUrl: logo, printedOn: new Date(2026, 11, 9) })
      expect(bytes.byteLength).toBeGreaterThan(1000)
      const dir = process.env.EXPORT_DUMP_DIR
      if (dir) {
        const { mkdirSync, writeFileSync } = await import('node:fs')
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, `${name}.pdf`), Buffer.from(bytes))
      }
    }
  })
})
