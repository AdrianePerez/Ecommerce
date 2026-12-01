// Leitura do extrato do Mercado Pago ("Relatório de dinheiro em conta"), em CSV (;) ou XLSX.
// Colunas: RELEASE_DATE; TRANSACTION_TYPE; REFERENCE_ID; TRANSACTION_NET_AMOUNT; PARTIAL_BALANCE
import type { Cell } from '@/lib/xlsx'

export type BankCategory = 'repasse_ml' | 'reclamacao_ml' | 'bonus_ml' | 'recebimento' | 'reserva_mp' | 'pagamento' | 'transferencia' | 'tarifa' | 'outro'
export const CATEGORY_LABEL: Record<BankCategory, string> = {
  repasse_ml: 'Vendas ML (liberação)', reclamacao_ml: 'Reclamações/devoluções ML', bonus_ml: 'Bônus de envio ML',
  recebimento: 'Recebimentos PIX (clientes)', reserva_mp: 'Reservas no Mercado Pago', pagamento: 'Pagamentos', transferencia: 'Transferências PIX', tarifa: 'Tarifas', outro: 'Outros',
}
/** Categorias que entram conciliadas sozinhas (movimentação do ML e recebimentos de clientes). */
export const AUTO_CATEGORIES: BankCategory[] = ['repasse_ml', 'reclamacao_ml', 'bonus_ml', 'recebimento', 'reserva_mp']

export type BankRow = {
  fingerprint: string
  seq: number
  posted_on: string
  description: string
  reference: string | null
  amount: number
  balance_after: number | null
  category: BankCategory
}
export type StatementResult = { rows: BankRow[]; initial: number | null; final: number | null; warnings: string[] }

/** "1.926,07" / "-5.957,39" / número → number */
export function brNumber(v: Cell): number | null {
  if (typeof v === 'number') return v
  const s = String(v ?? '').trim()
  if (!s) return null
  const n = Number(s.replace(/\./g, '').replace(',', '.'))
  return Number.isFinite(n) ? n : null
}
/** "24-01-2026" ou "24/01/2026" → "2026-01-24" */
export function brDate(v: Cell): string | null {
  const m = String(v ?? '').trim().match(/^(\d{2})[-/](\d{2})[-/](\d{4})/)
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null
}

const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()

export function categorize(desc: string, amount: number, refsWithClaim: Set<string>, ref: string | null): BankCategory {
  const d = norm(desc)
  if (d.startsWith('liberacao de dinheiro') || d.startsWith('cancelamento de liberacao')) return 'repasse_ml'
  if (/^(reserva por vendas|dinheiro reservado|dinheiro retirado)/.test(d)) return 'reserva_mp'
  if (/reclamac|dinheiro retido|devolucoes|programa de protecao/.test(d) || d.startsWith('reembolso')) return 'reclamacao_ml'
  if (d.startsWith('entrada de dinheiro') && ref && refsWithClaim.has(ref)) return 'reclamacao_ml'
  if (d.startsWith('bonus por envio')) return 'bonus_ml'
  if (/tarifa|taxa de/.test(d)) return 'tarifa'
  if (d.startsWith('pagamento com codigo qr pix') && amount > 0) return 'recebimento'
  if (d.startsWith('transferencia pix')) return 'transferencia'
  if (d.startsWith('pagamento')) return amount < 0 ? 'pagamento' : 'recebimento'
  return 'outro'
}

/** Recebimento de cliente: tira o nome (não guardamos dados de clientes). */
export function safeDescription(desc: string, category: BankCategory): string {
  const d = desc.replace(/\s+/g, ' ').trim()
  if (category === 'recebimento') return d.replace(/^(Pagamento com Código QR Pix|Pagamento com QR Pix|Pagamento)\b.*$/i, '$1 (cliente)')
  // "Reembolso Envio cancelado a <nome do cliente>"
  if (/^Reembolso.*Env[ií]o cancelado\s+(a|para)\s+/i.test(d)) return d.replace(/^(Reembolso.*?Env[ií]o cancelado)\s+(a|para)\s+.*$/i, '$1 (cliente)')
  return d.slice(0, 300)
}

async function sha256(text: string) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** Linhas da planilha (CSV já separado ou XLSX) → lançamentos. */
export async function parseStatementRows(rows: Cell[][]): Promise<StatementResult> {
  const up = (c: Cell) => String(c ?? '').trim().toUpperCase()
  const h = rows.findIndex((r) => up(r[0]) === 'RELEASE_DATE')
  if (h < 0) throw new Error('Não parece ser o extrato do Mercado Pago (não achei a coluna RELEASE_DATE). Baixe em Sua conta → Relatórios → Dinheiro em conta.')
  const head = rows[h].map(up)
  const col = (n: string) => head.indexOf(n)
  const [cDate, cType, cRef, cAmt, cBal] = ['RELEASE_DATE', 'TRANSACTION_TYPE', 'REFERENCE_ID', 'TRANSACTION_NET_AMOUNT', 'PARTIAL_BALANCE'].map(col)
  if ([cDate, cType, cAmt].some((i) => i < 0)) throw new Error('O extrato não tem as colunas esperadas (data, tipo e valor).')

  const s = rows.findIndex((r) => up(r[0]) === 'INITIAL_BALANCE')
  const initial = s >= 0 ? brNumber(rows[s + 1]?.[0] ?? null) : null
  const final = s >= 0 ? brNumber(rows[s + 1]?.[rows[s].map(up).indexOf('FINAL_BALANCE')] ?? null) : null

  const raw = rows.slice(h + 1).filter((r) => brDate(r[cDate]))
  const refsWithClaim = new Set(raw.filter((r) => /reclamac/i.test(norm(String(r[cType] ?? '')))).map((r) => String(r[cRef] ?? '').trim()))
  const seen = new Map<string, number>()
  const out: BankRow[] = []
  for (const [i, r] of raw.entries()) {
    const amount = brNumber(r[cAmt])
    if (amount === null || amount === 0) continue
    const desc = String(r[cType] ?? '').trim()
    const ref = cRef >= 0 ? String(r[cRef] ?? '').trim() || null : null
    const bal = cBal >= 0 ? brNumber(r[cBal]) : null
    const posted = brDate(r[cDate])!
    const key = [posted, desc, ref, amount.toFixed(2), bal?.toFixed(2) ?? ''].join('|')
    const n = (seen.get(key) ?? 0) + 1
    seen.set(key, n)
    const category = categorize(desc, amount, refsWithClaim, ref)
    out.push({ fingerprint: await sha256(`${key}|${n}`), seq: i, posted_on: posted, description: safeDescription(desc, category), reference: ref, amount, balance_after: bal, category })
  }
  const warnings: string[] = []
  if (initial !== null && final !== null) {
    const sum = out.reduce((a, r) => a + r.amount, 0)
    if (Math.abs(initial + sum - final) > 0.009) warnings.push(`O saldo inicial (${initial.toFixed(2)}) + lançamentos (${sum.toFixed(2)}) não fecha com o saldo final (${final.toFixed(2)}). Confira se o arquivo está completo.`)
  }
  return { rows: out, initial, final, warnings }
}

/** CSV do Mercado Pago (separado por ;). As colunas do meio podem ter ";" na descrição — junta de volta. */
export function splitCsv(text: string): Cell[][] {
  return text.replace(/^﻿/, '').split(/\r?\n/).map((line) => {
    const parts = line.split(';')
    if (parts.length > 5 && /^\d{2}-\d{2}-\d{4}$/.test(parts[0])) {
      return [parts[0], parts.slice(1, parts.length - 3).join(';'), ...parts.slice(-3)]
    }
    return parts
  })
}
