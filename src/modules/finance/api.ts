import { supabase } from '@/lib/supabase'
import { parseNfe, payablesFromNfe } from '@/lib/domain/nfe'
import type { BankCategory, BankRow } from './bankStatement'
import type { CompanyPayment } from './reconcile'

export type PayableStatus = 'aberto' | 'parcial' | 'vencido' | 'pago' | 'cancelado'
export const STATUS_LABEL: Record<PayableStatus, string> = { aberto: 'A vencer', parcial: 'Pago em parte', vencido: 'Vencido', pago: 'Pago', cancelado: 'Cancelado' }

export type Payable = {
  id: string
  origin: 'nfe' | 'manual'
  invoice_id: string | null
  supplier_id: string | null
  description: string
  document: string | null
  installment_no: number | null
  installment_count: number | null
  due_date: string
  amount: number
  notes: string | null
  canceled_at: string | null
  supplier_name: string | null
  supplier_trade_name: string | null
  invoice_number: string | null
  paid_amount: number
  balance: number
  last_paid_on: string | null
  partner_names: string | null
  status: PayableStatus
}
export type Payment = { id: string; payable_id: string; paid_on: string; amount: number; payer: 'empresa' | 'socio'; partner_id: string | null; method: string | null; notes: string | null; created_at: string }
export type Partner = { id: string; name: string; active: boolean; contributed: number; returned: number; balance: number; last_movement_on: string | null }
export type PartnerMovement = { id: string; partner_id: string; kind: 'aporte' | 'devolucao'; moved_on: string; amount: number; payment_id: string | null; description: string | null; created_at: string; payable_id?: string | null }

const num = <T extends Record<string, unknown>>(r: T, keys: (keyof T)[]) => { for (const k of keys) (r as Record<string, unknown>)[k as string] = Number(r[k]); return r }

/** Hoje no horário de Brasília (AAAA-MM-DD). */
export const todayBR = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' })
/** Data do pagamento "no vencimento": a do vencimento, ou hoje se o vencimento ainda não chegou. */
export const paidOnDue = (due: string, today = todayBR()) => (due > today ? today : due)
/** Data sem horário (AAAA-MM-DD) → DD/MM/AAAA, sem fuso. */
export const fmtDay = (d: string | null | undefined) => (d ? d.slice(0, 10).split('-').reverse().join('/') : '—')
export const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400_000)

export async function listPayables(): Promise<Payable[]> {
  const out: Payable[] = []
  for (let from = 0; from < 20000; from += 1000) {
    const { data, error } = await supabase.from('payables_overview').select('*').order('due_date').order('installment_no').range(from, from + 999)
    if (error) throw error
    out.push(...(data ?? []).map((r) => num(r as Payable, ['amount', 'paid_amount', 'balance'])))
    if ((data ?? []).length < 1000) break
  }
  return out
}

export async function listInvoicePayables(invoiceId: string): Promise<Payable[]> {
  const { data, error } = await supabase.from('payables_overview').select('*').eq('invoice_id', invoiceId).order('installment_no')
  if (error) throw error
  return (data ?? []).map((r) => num(r as Payable, ['amount', 'paid_amount', 'balance']))
}

export async function listPayments(payableId: string): Promise<Payment[]> {
  const { data, error } = await supabase.from('payments').select('*').eq('payable_id', payableId).order('paid_on').order('created_at')
  if (error) throw error
  return (data ?? []).map((r) => num(r as Payment, ['amount']))
}

export type PayInput = { paid_on: string; payer: 'empresa' | 'socio'; partner_id: string | null; method: string | null; notes: string | null }
/** Paga um ou vários títulos (cada um pelo valor informado). */
/** Paga um ou vários títulos; cada item pode ter a sua data (ex.: a do vencimento). */
export async function pay(items: { payable_id: string; amount: number; paid_on?: string }[], input: PayInput) {
  const rows = items.map((i) => ({ ...input, paid_on: i.paid_on ?? input.paid_on, payable_id: i.payable_id, amount: i.amount, partner_id: input.payer === 'socio' ? input.partner_id : null }))
  const { error } = await supabase.from('payments').insert(rows)
  if (error) throw error
}
export async function undoPayment(id: string) {
  const { error } = await supabase.from('payments').delete().eq('id', id)
  if (error) throw error
}

export type ManualPayable = { supplier_id: string | null; description: string; document: string | null; due_date: string; amount: number; notes: string | null }
/** Conta manual; com parcelas > 1, gera uma por mês (mesmo dia), valor dividido (centavos na última). */
export async function createManualPayables(p: ManualPayable, installments = 1) {
  const n = Math.max(1, Math.min(60, Math.floor(installments)))
  const cents = Math.round(p.amount * 100)
  const base = Math.floor(cents / n)
  const [y, m, d] = p.due_date.split('-').map(Number)
  const rows = Array.from({ length: n }, (_, i) => {
    const last = new Date(Date.UTC(y, m - 1 + i + 1, 0)).getUTCDate()
    const due = new Date(Date.UTC(y, m - 1 + i, Math.min(d, last))).toISOString().slice(0, 10)
    return {
      origin: 'manual', supplier_id: p.supplier_id, description: p.description.trim(), document: p.document?.trim() || null,
      installment_no: n > 1 ? i + 1 : null, installment_count: n > 1 ? n : null, due_date: due,
      amount: (i === n - 1 ? cents - base * (n - 1) : base) / 100, notes: p.notes?.trim() || null,
    }
  })
  const { error } = await supabase.from('payables').insert(rows)
  if (error) throw error
}

export async function updatePayable(id: string, patch: Partial<Pick<Payable, 'due_date' | 'amount' | 'description' | 'notes' | 'document'>> & { canceled_at?: string | null }) {
  const { error } = await supabase.from('payables').update(patch).eq('id', id)
  if (error) throw error
}

// ---- sócios ----
export async function listPartners(): Promise<Partner[]> {
  const { data, error } = await supabase.from('partner_balances').select('*').order('name')
  if (error) throw error
  return (data ?? []).map((r) => num(r as Partner, ['contributed', 'returned', 'balance']))
}
export async function createPartner(name: string) {
  const { error } = await supabase.from('partners').insert({ name: name.trim() })
  if (error) throw error
}
export async function setPartnerActive(id: string, active: boolean) {
  const { error } = await supabase.from('partners').update({ active }).eq('id', id)
  if (error) throw error
}
export async function listMovements(partnerId: string): Promise<PartnerMovement[]> {
  const { data, error } = await supabase.from('partner_movements').select('*, payment:payments(payable_id)')
    .eq('partner_id', partnerId).order('moved_on', { ascending: false }).order('created_at', { ascending: false }).limit(500)
  if (error) throw error
  return (data ?? []).map((r) => {
    const { payment, ...rest } = r as PartnerMovement & { payment: { payable_id: string } | null }
    return { ...num(rest, ['amount']), payable_id: payment?.payable_id ?? null }
  })
}
export async function addMovement(m: { partner_id: string; kind: 'aporte' | 'devolucao'; moved_on: string; amount: number; description: string | null }) {
  const { error } = await supabase.from('partner_movements').insert(m)
  if (error) throw error
}
export async function deleteMovement(id: string) {
  const { error } = await supabase.from('partner_movements').delete().eq('id', id)
  if (error) throw error
}

// ---- títulos das notas ----
export async function createInvoicePayables(invoiceId: string, rows: ReturnType<typeof payablesFromNfe>, paidBefore: string | null = null): Promise<number> {
  const { data, error } = await supabase.rpc('create_invoice_payables', { p_invoice_id: invoiceId, p_rows: rows, p_paid_before: paidBefore })
  if (error) throw error
  return data as number
}

/** Notas importadas que ainda não têm títulos no financeiro. */
export async function invoicesWithoutPayables(): Promise<{ id: string; number: string; xml_path: string | null; issued_at: string }[]> {
  const [inv, pay] = await Promise.all([
    supabase.from('invoices').select('id, number, xml_path, issued_at').order('issued_at'),
    supabase.from('payables').select('invoice_id').not('invoice_id', 'is', null),
  ])
  if (inv.error) throw inv.error
  if (pay.error) throw pay.error
  const has = new Set((pay.data ?? []).map((p) => p.invoice_id))
  return (inv.data ?? []).filter((i) => !has.has(i.id))
}

/** Lê o XML guardado de cada nota e lança as duplicatas. Vencidas antes de paidBefore entram como pagas pela empresa. */
export async function backfillPayables(paidBefore: string | null, onProgress?: (done: number, total: number) => void) {
  const list = await invoicesWithoutPayables()
  const r = { notas: 0, titulos: 0, semTitulo: 0, erros: [] as string[] }
  for (const [i, inv] of list.entries()) {
    onProgress?.(i, list.length)
    try {
      if (!inv.xml_path) throw new Error('sem XML guardado')
      const { data, error } = await supabase.storage.from('nfe-xml').download(inv.xml_path)
      if (error || !data) throw new Error('não foi possível baixar o XML')
      const rows = payablesFromNfe(parseNfe(await data.text()))
      if (!rows.length) { r.semTitulo++; continue }
      r.titulos += await createInvoicePayables(inv.id, rows, paidBefore)
      r.notas++
    } catch (e) { r.erros.push(`NF ${inv.number}: ${(e as Error).message}`) }
  }
  onProgress?.(list.length, list.length)
  return r
}

// ---- conciliação bancária ----

export type BankAccount = { id: string; name: string }
export type LinkKind = 'pagamento_titulo' | 'baixa_existente' | 'despesa' | 'devolucao_socio' | 'aporte_socio' | 'automatico' | 'ignorado'
export type BankTx = {
  id: string; account_id: string; posted_on: string; seq: number; description: string; reference: string | null
  amount: number; balance_after: number | null; category: BankCategory; status: 'pendente' | 'conciliado' | 'ignorado'
  link_kind: LinkKind | null; payment_id: string | null; partner_movement_id: string | null; payable_id: string | null; notes: string | null
}

export async function listBankAccounts(): Promise<BankAccount[]> {
  const { data, error } = await supabase.from('bank_accounts').select('id, name').order('name')
  if (error) throw error
  return data ?? []
}
export async function listBankTransactions(accountId: string): Promise<BankTx[]> {
  const out: BankTx[] = []
  for (let from = 0; from < 50000; from += 1000) {
    const { data, error } = await supabase.from('bank_transactions')
      .select('id, account_id, posted_on, seq, description, reference, amount, balance_after, category, status, link_kind, payment_id, partner_movement_id, payable_id, notes')
      .eq('account_id', accountId).order('posted_on').order('seq').range(from, from + 999)
    if (error) throw error
    out.push(...(data ?? []).map((r) => ({ ...r, amount: Number(r.amount), balance_after: r.balance_after === null ? null : Number(r.balance_after) }) as BankTx))
    if ((data ?? []).length < 1000) break
  }
  return out
}
export async function importBankStatement(accountId: string, rows: BankRow[]): Promise<{ novos: number; repetidos: number; pendentes: number }> {
  const { data, error } = await supabase.rpc('import_bank_statement', { p_account_id: accountId, p_rows: rows })
  if (error) throw error
  return data as { novos: number; repetidos: number; pendentes: number }
}
export async function reconcile(txId: string, kind: LinkKind, o: { payableId?: string; paymentId?: string; partnerId?: string; description?: string; supplierId?: string | null; notes?: string } = {}) {
  const { error } = await supabase.rpc('reconcile_bank_transaction', {
    p_tx: txId, p_kind: kind, p_payable_id: o.payableId ?? null, p_payment_id: o.paymentId ?? null, p_partner_id: o.partnerId ?? null,
    p_description: o.description ?? null, p_supplier_id: o.supplierId ?? null, p_notes: o.notes ?? null,
  })
  if (error) throw error
}
export async function reconcileMany(ids: string[], kind: 'automatico' | 'ignorado' | 'despesa', o: { description?: string; supplierId?: string | null; notes?: string } = {}): Promise<number> {
  let total = 0
  for (let i = 0; i < ids.length; i += 500) {
    const { data, error } = await supabase.rpc('reconcile_bank_transactions', {
      p_ids: ids.slice(i, i + 500), p_kind: kind, p_description: o.description ?? null, p_supplier_id: o.supplierId ?? null, p_notes: o.notes ?? null,
    })
    if (error) throw error
    total += data as number
  }
  return total
}
export async function unreconcile(txId: string) {
  const { error } = await supabase.rpc('unreconcile_bank_transaction', { p_tx: txId })
  if (error) throw error
}
/** Baixas feitas pela empresa (para ligar ao extrato e achar baixas sem saída). */
export async function listCompanyPayments(): Promise<CompanyPayment[]> {
  const { data, error } = await supabase.from('payments')
    .select('id, payable_id, paid_on, amount, payable:payables(description, document, supplier:suppliers(name, trade_name))')
    .eq('payer', 'empresa').order('paid_on', { ascending: false }).limit(5000)
  if (error) throw error
  type Row = { id: string; payable_id: string; paid_on: string; amount: number; payable: { description: string; document: string | null; supplier: { name: string; trade_name: string | null } | null } | null }
  return ((data ?? []) as unknown as Row[]).map((r) => ({
    id: r.id, payable_id: r.payable_id, paid_on: r.paid_on, amount: Number(r.amount),
    description: [r.payable?.description, r.payable?.document].filter(Boolean).join(' · '),
    supplier: r.payable?.supplier?.trade_name || r.payable?.supplier?.name || null,
  }))
}
