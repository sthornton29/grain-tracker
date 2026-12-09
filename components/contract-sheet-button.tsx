'use client'

import { useState } from 'react'
import type { ContractSheetData } from '@/lib/contract-sheet'

// "Delivery sheet": the contract's paper delivery form (lib/contract-sheet.ts)
// as a PDF. Print opens it in a new tab, where the browser's PDF viewer
// prints it; Save PDF downloads it under the farm's old file-name pattern so
// it can be filed beside the earlier years' sheets.

async function logoDataUrl(): Promise<string | null> {
  try {
    const res = await fetch('/brand/logo-lockup.png')
    if (!res.ok) return null
    const blob = await res.blob()
    return await new Promise<string | null>((resolve) => {
      const r = new FileReader()
      r.onload = () => resolve(typeof r.result === 'string' ? r.result : null)
      r.onerror = () => resolve(null)
      r.readAsDataURL(blob)
    })
  } catch {
    return null
  }
}

async function buildBlob(data: ContractSheetData): Promise<Blob> {
  const [{ contractSheetBytes }, logo] = await Promise.all([import('@/lib/contract-sheet'), logoDataUrl()])
  const bytes = await contractSheetBytes(data, { logoDataUrl: logo })
  return new Blob([bytes as BlobPart], { type: 'application/pdf' })
}

export default function ContractSheetButton({
  data,
  primary = false,
}: {
  data: ContractSheetData
  /** Filled brand button (the banner right after a contract is saved). */
  primary?: boolean
}) {
  const [busy, setBusy] = useState<null | 'print' | 'save'>(null)
  const [err, setErr] = useState<string | null>(null)

  async function print() {
    setErr(null)
    // Open the tab inside the click, before any await, so a popup blocker
    // lets it through; it gets the PDF once the PDF is built.
    const win = window.open('', '_blank')
    if (win) win.document.title = 'Delivery sheet…'
    if (!win) {
      // Popups blocked: hand over the file instead.
      await save()
      return
    }
    setBusy('print')
    try {
      const url = URL.createObjectURL(await buildBlob(data))
      if (!win.closed) win.location.href = url
      // The new tab keeps its own copy; free ours once it has loaded.
      setTimeout(() => URL.revokeObjectURL(url), 60_000)
    } catch (e) {
      if (!win.closed) win.close()
      setErr((e as Error)?.message || 'Could not build the delivery sheet.')
    } finally {
      setBusy(null)
    }
  }

  async function save() {
    setErr(null)
    setBusy('save')
    try {
      const { contractSheetFilename } = await import('@/lib/contract-sheet')
      const url = URL.createObjectURL(await buildBlob(data))
      const a = document.createElement('a')
      a.href = url
      a.download = contractSheetFilename(data)
      document.body.appendChild(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 10_000)
    } catch (e) {
      setErr((e as Error)?.message || 'Could not build the delivery sheet.')
    } finally {
      setBusy(null)
    }
  }

  const btn = 'rounded-lg px-3 min-h-10 text-sm font-semibold disabled:opacity-50'
  return (
    <span className="inline-flex items-center gap-2 flex-wrap print:hidden">
      <button
        type="button"
        onClick={print}
        disabled={busy !== null}
        className={`${btn} ${primary ? 'bg-brand hover:bg-brand-deep text-white' : 'border border-slate-300 bg-white'}`}
        title="The blank delivery sheet for this contract, to print and fill in by hand as trucks go out"
      >
        {busy === 'print' ? 'Building…' : 'Print delivery sheet'}
      </button>
      <button
        type="button"
        onClick={save}
        disabled={busy !== null}
        className="text-sm text-brand-deep underline disabled:opacity-50"
        title="Download the delivery sheet as a PDF to file with the contract"
      >
        {busy === 'save' ? 'Saving…' : 'Save PDF'}
      </button>
      {err && <span className="text-sm text-red-700">{err}</span>}
    </span>
  )
}
