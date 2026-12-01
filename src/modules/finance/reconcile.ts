// Sugestões de conciliação: para cada lançamento pendente do extrato, o que ele provavelmente é.
import { daysBetween, type Partner, type Payable } from './api'

export type CompanyPayment = { id: string; payable_id: string; paid_on: string; amount: number; description: string; supplier: string | null }
export type Suggestion =
  | { kind: 'pagamento_titulo'; payable: Payable; score: number }
  | { kind: 'baixa_existente'; payment: CompanyPayment; score: number }
  | { kind: 'devolucao_socio' | 'aporte_socio'; partner: Partner; score: number }

const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
const STOP = new Set(['ltda', 'eireli', 'comercio', 'comercial', 'industria', 'importadora', 'distribuidora', 'brasil', 'servicos', 'mercantil'])
const words = (s: string) => norm(s).split(/[^a-z0-9]+/).filter((w) => w.length >= 3)

/** Todas as palavras do nome do sócio aparecem na descrição (ex.: sócio "Adriane" ↔ "Pix enviada Adriane Aparecida Perez"). */
export function nameMatches(name: string, description: string) {
  const d = new Set(words(description))
  const n = words(name)
  return n.length > 0 && n.every((w) => d.has(w))
}
/** Alguma palavra forte do fornecedor (≥4 letras, sem LTDA/COMERCIO…) aparece na descrição. */
export function supplierMatches(supplier: string | null | undefined, description: string) {
  if (!supplier) return false
  const d = new Set(words(description))
  return words(supplier).some((w) => w.length >= 4 && !STOP.has(w) && d.has(w))
}

export function suggest(
  tx: { posted_on: string; amount: number; description: string },
  ctx: { openPayables: Payable[]; freePayments: CompanyPayment[]; partners: Partner[] },
): Suggestion[] {
  const out: Suggestion[] = []
  const amt = Math.abs(tx.amount)
  const same = (v: number) => Math.abs(v - amt) < 0.005
  for (const p of ctx.partners.filter((x) => x.active)) {
    if (!nameMatches(p.name, tx.description)) continue
    if (tx.amount < 0 && p.balance >= amt - 0.005) out.push({ kind: 'devolucao_socio', partner: p, score: 90 })
    if (tx.amount > 0) out.push({ kind: 'aporte_socio', partner: p, score: 90 })
  }
  if (tx.amount < 0) {
    for (const pm of ctx.freePayments) {
      const d = Math.abs(daysBetween(pm.paid_on, tx.posted_on))
      if (same(pm.amount) && d <= 10) out.push({ kind: 'baixa_existente', payment: pm, score: 85 - d })
    }
    for (const p of ctx.openPayables) {
      const d = Math.abs(daysBetween(p.due_date, tx.posted_on))
      const sup = supplierMatches(p.supplier_trade_name || p.supplier_name, tx.description)
      if (same(p.balance) && d <= 20) out.push({ kind: 'pagamento_titulo', payable: p, score: 70 - d + (sup ? 20 : 0) })
    }
  }
  return out.sort((a, b) => b.score - a.score).slice(0, 3)
}
