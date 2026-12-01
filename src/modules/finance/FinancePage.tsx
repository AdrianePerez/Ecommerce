import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { clsx } from 'clsx'
import { CheckCircle2, FileDown, HandCoins, Plus, Search, Undo2, UserPlus, Wallet } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { Badge, Button, Card, EmptyState, ErrorState, Field, Input, Modal, PageHeader, Select, Spinner, Textarea, cn } from '@/components/ui'
import { useToast } from '@/components/ui/toast'
import { formatBRL } from '@/lib/format'
import { RestoreFilters, saveFilters } from '@/lib/savedFilters'
import { friendlyDbError } from '@/lib/supabase'
import { listSuppliers } from '@/modules/settings/api'
import {
  STATUS_LABEL, addMovement, backfillPayables, createManualPayables, createPartner, daysBetween, deleteMovement, fmtDay, invoicesWithoutPayables,
  listMovements, listPartners, listPayables, listPayments, paidOnDue, pay, setPartnerActive, todayBR, undoPayment, updatePayable,
  type Partner, type Payable, type PayableStatus,
} from './api'
import { moneyInput, parseMoney } from './money'
import { ReconciliationTab } from './ReconciliationTab'

export function FinancePage() {
  return <RestoreFilters storageKey="financeiro"><Finance /></RestoreFilters>
}

const TABS = [['contas', 'Contas a pagar'], ['conciliacao', 'Conciliação'], ['socios', 'Sócios']] as const
const STATUS_TONE: Record<PayableStatus, 'neutral' | 'good' | 'warn' | 'bad' | 'accent'> = { aberto: 'neutral', parcial: 'warn', vencido: 'bad', pago: 'good', cancelado: 'neutral' }

function Finance() {
  const [params, setParams] = useSearchParams()
  useEffect(() => { saveFilters('financeiro', params) }, [params])
  const tab = (['socios', 'conciliacao'] as const).find((t) => t === params.get('aba')) ?? 'contas'
  const set = (patch: Record<string, string>) => setParams((p) => {
    const n = new URLSearchParams(p)
    for (const [k, v] of Object.entries(patch)) { if (v) n.set(k, v); else n.delete(k) }
    return n
  }, { replace: true })

  return (
    <div>
      <PageHeader title="Financeiro" description="Contas a pagar (títulos das notas e lançamentos manuais), quem pagou cada uma e o que a empresa deve devolver aos sócios." />
      <div className="mb-4 flex gap-1 border-b border-line" role="tablist">
        {TABS.map(([k, l]) => (
          <button key={k} role="tab" aria-selected={tab === k} onClick={() => set({ aba: k === 'contas' ? '' : k })}
            className={clsx('-mb-px border-b-2 px-3 py-2 text-sm', tab === k ? 'border-accent font-medium text-ink' : 'border-transparent text-muted hover:text-ink')}>{l}</button>
        ))}
      </div>
      {tab === 'contas' ? <PayablesTab params={params} set={set} />
        : tab === 'conciliacao' ? <ReconciliationTab month={params.get('mes') ?? ''} setMonth={(m) => set({ mes: m })} view={params.get('conc') ?? ''} setView={(v) => set({ conc: v })} />
          : <PartnersTab />}
    </div>
  )
}

// =====================================================================
// Contas a pagar
// =====================================================================
const VIEWS = [['apagar', 'A pagar'], ['vencidos', 'Vencidos'], ['semana', 'Vencem em 7 dias'], ['pagos', 'Pagos'], ['todos', 'Todos'], ['cancelados', 'Cancelados']] as const
type View = (typeof VIEWS)[number][0]

function PayablesTab({ params, set }: { params: URLSearchParams; set: (p: Record<string, string>) => void }) {
  const qc = useQueryClient()
  const payables = useQuery({ queryKey: ['payables'], queryFn: listPayables })
  const partners = useQuery({ queryKey: ['partners'], queryFn: listPartners })
  const suppliers = useQuery({ queryKey: ['suppliers'], queryFn: () => listSuppliers() })
  const pending = useQuery({ queryKey: ['payables-pending-invoices'], queryFn: invoicesWithoutPayables })
  const view = (params.get('ver') ?? 'apagar') as View
  const supplier = params.get('fornecedor') ?? ''
  const q = params.get('q') ?? ''
  const [searchText, setSearchText] = useState(q)
  useEffect(() => { const t = setTimeout(() => { if (searchText.trim() !== q) set({ q: searchText.trim() }) }, 300); return () => clearTimeout(t) }, [searchText]) // eslint-disable-line react-hooks/exhaustive-deps

  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [paying, setPaying] = useState<Payable[] | null>(null)
  const [detail, setDetail] = useState<Payable | null>(null)
  const [creating, setCreating] = useState(false)
  const [backfill, setBackfill] = useState(false)

  const today = todayBR()
  const all = payables.data ?? []
  const live = all.filter((p) => p.status !== 'cancelado')
  const open = live.filter((p) => p.balance > 0)
  const kpi = {
    overdue: open.filter((p) => p.status === 'vencido'),
    week: open.filter((p) => p.status !== 'vencido' && daysBetween(today, p.due_date) <= 7),
    paidMonth: 0,
  }
  const sum = (l: Payable[]) => l.reduce((a, p) => a + p.balance, 0)
  const owedToPartners = (partners.data ?? []).reduce((a, p) => a + Math.max(0, p.balance), 0)

  const rows = useMemo(() => {
    const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    const words = norm(q).split(/\s+/).filter(Boolean)
    return all.filter((p) => {
      if (view === 'cancelados') { if (p.status !== 'cancelado') return false }
      else if (p.status === 'cancelado') return false
      if (view === 'apagar' && p.balance <= 0) return false
      if (view === 'vencidos' && p.status !== 'vencido') return false
      if (view === 'semana' && !(p.balance > 0 && p.status !== 'vencido' && daysBetween(today, p.due_date) <= 7)) return false
      if (view === 'pagos' && p.status !== 'pago') return false
      if (supplier && p.supplier_id !== supplier) return false
      if (words.length) {
        const hay = norm([p.description, p.document, p.invoice_number, p.supplier_trade_name, p.supplier_name, p.notes, p.partner_names].filter(Boolean).join(' '))
        if (!words.every((w) => hay.includes(w))) return false
      }
      return true
    }).sort((a, b) => (view === 'pagos' ? (b.last_paid_on ?? '').localeCompare(a.last_paid_on ?? '') : a.due_date.localeCompare(b.due_date)))
  }, [all, view, supplier, q, today])
  const shownTotal = rows.reduce((a, p) => a + (view === 'pagos' ? p.paid_amount : p.balance), 0)
  const payable = rows.filter((p) => p.balance > 0 && p.status !== 'cancelado')
  const selectedRows = payable.filter((p) => selected.has(p.id))
  useEffect(() => { setSelected(new Set()) }, [view, supplier, q])

  const invalidate = () => { qc.invalidateQueries({ queryKey: ['payables'] }); qc.invalidateQueries({ queryKey: ['partners'] }); qc.invalidateQueries({ queryKey: ['partner-movements'] }); qc.invalidateQueries({ queryKey: ['payables-pending-invoices'] }) }

  if (payables.isPending) return <Spinner />
  if (payables.isError) return <ErrorState message={friendlyDbError(payables.error)} onRetry={() => payables.refetch()} />

  return (
    <>
      {!!pending.data?.length && (
        <div className="mb-4 flex flex-wrap items-center gap-3 rounded-lg border border-accent/30 bg-accent-soft px-4 py-2.5 text-sm">
          <FileDown className="size-4 text-accent" aria-hidden />
          <span><strong>{pending.data.length} {pending.data.length === 1 ? 'nota importada ainda não tem' : 'notas importadas ainda não têm'}</strong> os títulos no financeiro.</span>
          <Button size="sm" variant="primary" className="ml-auto" onClick={() => setBackfill(true)}>Buscar títulos das notas</Button>
        </div>
      )}

      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Kpi label="Vencidos" value={formatBRL(sum(kpi.overdue))} hint={`${kpi.overdue.length} ${kpi.overdue.length === 1 ? 'título' : 'títulos'}`} tone={kpi.overdue.length ? 'bad' : undefined} onClick={() => set({ ver: 'vencidos' })} />
        <Kpi label="Vencem em 7 dias" value={formatBRL(sum(kpi.week))} hint={`${kpi.week.length} ${kpi.week.length === 1 ? 'título' : 'títulos'}`} tone={kpi.week.length ? 'warn' : undefined} onClick={() => set({ ver: 'semana' })} />
        <Kpi label="Total a pagar" value={formatBRL(sum(open))} hint={`${open.length} em aberto`} onClick={() => set({ ver: '' })} />
        <Kpi label="A devolver aos sócios" value={formatBRL(owedToPartners)} hint="dinheiro que os sócios colocaram" onClick={() => set({ aba: 'socios' })} />
      </div>

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="flex flex-wrap gap-1">
          {VIEWS.map(([k, l]) => (
            <button key={k} onClick={() => set({ ver: k === 'apagar' ? '' : k })}
              className={cn('rounded-full border px-3 py-1 text-xs', view === k ? 'border-accent bg-accent-soft font-medium text-ink' : 'border-line bg-surface text-muted hover:text-ink')}>{l}</button>
          ))}
        </div>
        <div className="relative ml-auto w-64">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted" aria-hidden />
          <Input aria-label="Buscar" className="pl-9" placeholder="Buscar NF, descrição, documento…" value={searchText} onChange={(e) => setSearchText(e.target.value)} />
        </div>
        <Select aria-label="Fornecedor" className="w-56" value={supplier} onChange={(e) => set({ fornecedor: e.target.value })}>
          <option value="">Todos os fornecedores</option>
          {(suppliers.data ?? []).map((s) => <option key={s.id} value={s.id}>{s.trade_name || s.name}</option>)}
        </Select>
        <Button onClick={() => setCreating(true)}><Plus className="size-4" aria-hidden /> Nova conta</Button>
      </div>

      {selectedRows.length > 0 && (
        <div className="mb-3 flex flex-wrap items-center gap-3 rounded-lg border border-line bg-surface px-4 py-2 text-sm">
          <span><strong>{selectedRows.length}</strong> selecionado(s) · saldo {formatBRL(sum(selectedRows))}</span>
          <Button size="sm" variant="primary" onClick={() => setPaying(selectedRows)}><CheckCircle2 className="size-4" aria-hidden /> Pagar selecionados</Button>
          <button className="text-xs text-muted hover:text-ink" onClick={() => setSelected(new Set())}>Limpar seleção</button>
        </div>
      )}

      {!all.length ? (
        <EmptyState title="Nenhuma conta lançada" description="Os títulos entram sozinhos ao importar uma nota (duplicatas do XML). Contas sem nota — aluguel, frete avulso — use Nova conta."
          action={<Button variant="primary" onClick={() => setCreating(true)}><Plus className="size-4" aria-hidden /> Nova conta</Button>} />
      ) : !rows.length ? (
        <EmptyState title="Nada por aqui" description="Nenhum título nesta visão. Troque o filtro acima." />
      ) : (
        <div className="overflow-x-auto rounded-lg border border-line bg-surface">
          <table className="w-full text-sm [&_td.tabular]:whitespace-nowrap">
            <thead className="bg-sunk text-left text-xs text-muted">
              <tr>
                <th className="w-10 px-3 py-2">
                  <input type="checkbox" className="size-4 accent-accent" aria-label="Selecionar todos"
                    checked={payable.length > 0 && payable.every((p) => selected.has(p.id))}
                    onChange={(e) => setSelected(e.target.checked ? new Set(payable.map((p) => p.id)) : new Set())} disabled={!payable.length} />
                </th>
                <th className="px-3 py-2 font-medium">Vencimento</th>
                <th className="px-3 py-2 font-medium">Fornecedor · descrição</th>
                <th className="px-3 py-2 font-medium">Documento</th>
                <th className="px-3 py-2 text-right font-medium">Valor</th>
                <th className="px-3 py-2 text-right font-medium">Pago</th>
                <th className="px-3 py-2 text-right font-medium">Saldo</th>
                <th className="px-3 py-2 font-medium">Situação</th>
                <th className="px-3 py-2" />
              </tr>
            </thead>
            <tbody>
              {rows.map((p) => {
                const days = daysBetween(today, p.due_date)
                const canPay = p.balance > 0 && p.status !== 'cancelado'
                return (
                  <tr key={p.id} className={cn('border-t border-line hover:bg-sunk/60', p.status === 'cancelado' && 'text-muted line-through')}>
                    <td className="px-3 py-2">{canPay && <input type="checkbox" className="size-4 accent-accent" aria-label="Selecionar"
                      checked={selected.has(p.id)} onChange={(e) => setSelected((s) => { const n = new Set(s); if (e.target.checked) n.add(p.id); else n.delete(p.id); return n })} />}</td>
                    <td className="tabular px-3 py-2">
                      <div className="font-medium">{fmtDay(p.due_date)}</div>
                      {canPay && <div className={cn('text-xs', days < 0 ? 'text-bad' : days <= 7 ? 'text-warn' : 'text-muted')}>
                        {days < 0 ? `vencido há ${-days} ${days === -1 ? 'dia' : 'dias'}` : days === 0 ? 'vence hoje' : `em ${days} ${days === 1 ? 'dia' : 'dias'}`}</div>}
                    </td>
                    <td className="max-w-80 px-3 py-2">
                      <div className="truncate font-medium">{p.supplier_trade_name || p.supplier_name || p.description}</div>
                      {(p.supplier_trade_name || p.supplier_name) && <div className="truncate text-xs text-muted">{p.description}</div>}
                    </td>
                    <td className="px-3 py-2 text-xs">
                      {p.invoice_id ? <Link to={`/entradas/${p.invoice_id}`} className="text-accent hover:underline">NF {p.invoice_number}</Link> : <span className="text-muted">manual</span>}
                      {p.installment_count && p.installment_count > 1 && <span className="text-muted"> · parcela {p.installment_no}/{p.installment_count}</span>}
                      {p.document && <div className="font-mono text-muted">{p.document}</div>}
                    </td>
                    <td className="tabular px-3 py-2 text-right">{formatBRL(p.amount)}</td>
                    <td className="tabular px-3 py-2 text-right text-muted">{p.paid_amount ? formatBRL(p.paid_amount) : '—'}</td>
                    <td className="tabular px-3 py-2 text-right font-semibold">{p.balance > 0 && p.status !== 'cancelado' ? formatBRL(p.balance) : '—'}</td>
                    <td className="px-3 py-2">
                      <Badge tone={STATUS_TONE[p.status]}>{STATUS_LABEL[p.status]}</Badge>
                      {p.paid_amount > 0 && <div className="mt-0.5 text-xs text-muted">{p.partner_names ? `pago por ${p.partner_names}` : 'pago pela empresa'}{p.last_paid_on ? ` · ${fmtDay(p.last_paid_on)}` : ''}</div>}
                    </td>
                    <td className="px-3 py-2 text-right whitespace-nowrap">
                      {canPay && <Button size="sm" variant="primary" onClick={() => setPaying([p])}>Pagar</Button>}
                      <Button size="sm" variant="ghost" onClick={() => setDetail(p)}>Detalhes</Button>
                    </td>
                  </tr>
                )
              })}
            </tbody>
            <tfoot>
              <tr className="border-t border-line bg-sunk text-xs">
                <td colSpan={6} className="px-3 py-2 text-muted">{rows.length} {rows.length === 1 ? 'título' : 'títulos'}</td>
                <td className="tabular px-3 py-2 text-right font-semibold">{formatBRL(shownTotal)}</td>
                <td colSpan={2} className="px-3 py-2 text-muted">{view === 'pagos' ? 'total pago' : 'saldo a pagar'}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}

      <PayModal items={paying} partners={(partners.data ?? []).filter((p) => p.active)} onClose={() => setPaying(null)}
        onDone={() => { setPaying(null); setSelected(new Set()); invalidate() }} />
      <PayableDetail payable={detail} onClose={() => setDetail(null)} onChanged={invalidate} onPay={(p) => { setDetail(null); setPaying([p]) }} />
      <NewPayableModal open={creating} suppliers={suppliers.data ?? []} onClose={() => setCreating(false)} onDone={() => { setCreating(false); invalidate() }} />
      <BackfillModal open={backfill} count={pending.data?.length ?? 0} onClose={() => setBackfill(false)} onDone={invalidate} />
    </>
  )
}

function Kpi({ label, value, hint, tone, onClick }: { label: string; value: string; hint?: string; tone?: 'bad' | 'warn'; onClick?: () => void }) {
  return (
    <button onClick={onClick} className={cn('rounded-lg border bg-surface px-4 py-3 text-left hover:border-accent/50',
      tone === 'bad' ? 'border-bad/40' : tone === 'warn' ? 'border-warn/40' : 'border-line')}>
      <div className="text-xs text-muted">{label}</div>
      <div className={cn('tabular mt-0.5 text-xl font-semibold', tone === 'bad' && 'text-bad', tone === 'warn' && 'text-warn')}>{value}</div>
      {hint && <div className="mt-0.5 text-xs text-muted">{hint}</div>}
    </button>
  )
}

// ---- pagar ----
function PayModal({ items, partners, onClose, onDone }: { items: Payable[] | null; partners: Partner[]; onClose: () => void; onDone: () => void }) {
  const toast = useToast()
  const single = items?.length === 1 ? items[0] : null
  const [date, setDate] = useState(todayBR())
  const [dateMode, setDateMode] = useState<'vencimento' | 'mesma'>('vencimento')
  const [amount, setAmount] = useState('')
  const [payer, setPayer] = useState('empresa')
  const [method, setMethod] = useState('Boleto')
  const [notes, setNotes] = useState('')
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (items) { setDate(items.length === 1 ? paidOnDue(items[0].due_date) : todayBR()); setDateMode('vencimento'); setAmount(single ? moneyInput(single.balance) : ''); setPayer('empresa'); setMethod('Boleto'); setNotes(''); setError(null) }
  }, [items]) // eslint-disable-line react-hooks/exhaustive-deps
  const total = (items ?? []).reduce((a, p) => a + p.balance, 0)
  const run = useMutation({
    mutationFn: async () => {
      const value = single ? parseMoney(amount) : null
      if (single && (value === null || value <= 0)) throw new Error('Informe o valor pago.')
      if (single && value! > single.balance) throw new Error(`O saldo deste título é ${formatBRL(single.balance)}.`)
      const perDue = !single && dateMode === 'vencimento'
      if (!perDue && date > todayBR()) throw new Error('A data do pagamento não pode ser no futuro.')
      const isPartner = payer !== 'empresa'
      await pay((items ?? []).map((p) => ({ payable_id: p.id, amount: single ? value! : p.balance, paid_on: perDue ? paidOnDue(p.due_date) : undefined })),
        { paid_on: date, payer: isPartner ? 'socio' : 'empresa', partner_id: isPartner ? payer : null, method: method || null, notes: notes.trim() || null })
      return isPartner ? partners.find((p) => p.id === payer)?.name : null
    },
    onSuccess: (partnerName) => {
      toast(partnerName ? `Pagamento registrado. ${partnerName} pagou — o valor entrou como "a devolver" na aba Sócios.` : 'Pagamento registrado.')
      onDone()
    },
    onError: (e: Error) => setError(friendlyDbError(e)),
  })
  return (
    <Modal open={!!items} onClose={onClose} title={single ? 'Registrar pagamento' : `Pagar ${items?.length ?? 0} títulos`}
      footer={<><Button variant="ghost" onClick={onClose}>Cancelar</Button><Button variant="primary" loading={run.isPending} onClick={() => { setError(null); run.mutate() }}>Confirmar pagamento</Button></>}>
      <div className="flex flex-col gap-3 text-sm">
        {single ? (
          <p className="rounded-md bg-sunk px-3 py-2">{single.supplier_trade_name || single.supplier_name || single.description}
            {single.document && <span className="text-muted"> · {single.document}</span>} · vence {fmtDay(single.due_date)} · saldo <strong>{formatBRL(single.balance)}</strong></p>
        ) : (
          <p className="rounded-md bg-sunk px-3 py-2">Cada título será quitado pelo saldo. Total: <strong>{formatBRL(total)}</strong></p>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
          {single ? (
            <Field label="Data do pagamento" htmlFor="pay_date" hint={date === single.due_date ? 'Data do vencimento — troque se pagou em outro dia' : undefined}>
              <Input id="pay_date" type="date" max={todayBR()} value={date} onChange={(e) => setDate(e.target.value)} /></Field>
          ) : (
            <fieldset className="flex flex-col gap-1.5">
              <legend className="mb-1 text-sm font-medium">Data do pagamento</legend>
              <label className="flex items-center gap-2"><input type="radio" name="pay_date_mode" className="accent-accent" checked={dateMode === 'vencimento'} onChange={() => setDateMode('vencimento')} />
                No vencimento de cada título</label>
              <label className="flex items-center gap-2"><input type="radio" name="pay_date_mode" className="accent-accent" checked={dateMode === 'mesma'} onChange={() => setDateMode('mesma')} />
                Mesma data para todos
                {dateMode === 'mesma' && <Input aria-label="Data do pagamento" type="date" className="h-8 w-40" max={todayBR()} value={date} onChange={(e) => setDate(e.target.value)} />}</label>
              {dateMode === 'vencimento' && (items ?? []).some((p) => p.due_date > todayBR()) && (
                <span className="text-xs text-muted">Títulos que ainda vão vencer ficam com a data de hoje.</span>
              )}
            </fieldset>
          )}
          {single && <Field label="Valor pago (R$)" htmlFor="pay_amount" hint="Menor que o saldo = pagamento parcial">
            <Input id="pay_amount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} /></Field>}
          <Field label="Quem pagou" htmlFor="pay_payer" hint={payer !== 'empresa' ? 'Fica registrado como dinheiro a devolver para o sócio.' : undefined}>
            <Select id="pay_payer" value={payer} onChange={(e) => setPayer(e.target.value)}>
              <option value="empresa">A empresa (conta da empresa)</option>
              {partners.map((p) => <option key={p.id} value={p.id}>Sócio: {p.name}</option>)}
            </Select>
          </Field>
          <Field label="Forma" htmlFor="pay_method">
            <Select id="pay_method" value={method} onChange={(e) => setMethod(e.target.value)}>
              {['Boleto', 'PIX', 'Transferência', 'Cartão', 'Dinheiro', 'Outro'].map((m) => <option key={m}>{m}</option>)}
            </Select>
          </Field>
        </div>
        {!partners.length && <p className="text-xs text-muted">Para registrar que um sócio pagou, cadastre-o na aba Sócios.</p>}
        <Field label="Observação" htmlFor="pay_notes"><Input id="pay_notes" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="opcional" /></Field>
        {error && <p className="rounded-md bg-bad-soft px-3 py-2 text-bad">{error}</p>}
      </div>
    </Modal>
  )
}

// ---- detalhes / editar / estornar ----
function PayableDetail({ payable, onClose, onChanged, onPay }: { payable: Payable | null; onClose: () => void; onChanged: () => void; onPay: (p: Payable) => void }) {
  const toast = useToast()
  const qc = useQueryClient()
  const payments = useQuery({ queryKey: ['payments', payable?.id], queryFn: () => listPayments(payable!.id), enabled: !!payable })
  const partners = useQuery({ queryKey: ['partners'], queryFn: listPartners })
  const [due, setDue] = useState('')
  const [amount, setAmount] = useState('')
  const [notes, setNotes] = useState('')
  useEffect(() => { if (payable) { setDue(payable.due_date); setAmount(moneyInput(payable.amount)); setNotes(payable.notes ?? '') } }, [payable])
  const done = (msg: string) => { toast(msg); onChanged(); qc.invalidateQueries({ queryKey: ['payments', payable?.id] }); onClose() }
  const save = useMutation({
    mutationFn: () => {
      const v = parseMoney(amount)
      if (v === null || v <= 0) throw new Error('Valor inválido.')
      return updatePayable(payable!.id, { due_date: due, amount: v, notes: notes.trim() || null })
    },
    onSuccess: () => done('Título atualizado.'),
    onError: (e: Error) => toast(friendlyDbError(e), 'bad'),
  })
  const cancel = useMutation({ mutationFn: () => updatePayable(payable!.id, { canceled_at: new Date().toISOString() }), onSuccess: () => done('Título cancelado.'), onError: (e: Error) => toast(friendlyDbError(e), 'bad') })
  const reopen = useMutation({ mutationFn: () => updatePayable(payable!.id, { canceled_at: null }), onSuccess: () => done('Título reaberto.'), onError: (e: Error) => toast(friendlyDbError(e), 'bad') })
  const undo = useMutation({ mutationFn: undoPayment, onSuccess: () => done('Pagamento estornado.'), onError: (e: Error) => toast(friendlyDbError(e), 'bad') })
  const pname = (id: string | null) => partners.data?.find((p) => p.id === id)?.name ?? 'sócio'
  const canceled = payable?.status === 'cancelado'
  const changed = payable && (due !== payable.due_date || parseMoney(amount) !== payable.amount || (notes.trim() || null) !== (payable.notes ?? null))

  return (
    <Modal open={!!payable} onClose={onClose} title="Título" wide
      footer={payable && <>
        {!canceled && payable.paid_amount === 0 && <Button variant="ghost" className="mr-auto text-bad" onClick={() => confirm('Cancelar este título? Ele sai das contas a pagar (dá para reabrir depois).') && cancel.mutate()}>Cancelar título</Button>}
        {canceled && <Button variant="ghost" className="mr-auto" onClick={() => reopen.mutate()}>Reabrir título</Button>}
        <Button variant="ghost" onClick={onClose}>Fechar</Button>
        {!canceled && <Button disabled={!changed} loading={save.isPending} onClick={() => save.mutate()}>Salvar alterações</Button>}
        {!canceled && payable.balance > 0 && <Button variant="primary" onClick={() => onPay(payable)}>Pagar</Button>}
      </>}>
      {payable && (
        <div className="flex flex-col gap-4 text-sm">
          <div>
            <div className="font-medium">{payable.supplier_trade_name || payable.supplier_name || payable.description}</div>
            <div className="text-muted">{payable.description}{payable.document ? ` · ${payable.document}` : ''}
              {payable.installment_count && payable.installment_count > 1 ? ` · parcela ${payable.installment_no}/${payable.installment_count}` : ''}
              {payable.invoice_id && <> · <Link to={`/entradas/${payable.invoice_id}`} className="text-accent hover:underline">ver NF {payable.invoice_number}</Link></>}</div>
          </div>
          {!canceled && (
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="Vencimento" htmlFor="pd_due"><Input id="pd_due" type="date" value={due} onChange={(e) => setDue(e.target.value)} /></Field>
              <Field label="Valor (R$)" htmlFor="pd_amount" hint={payable.paid_amount ? `mínimo ${formatBRL(payable.paid_amount)} (já pago)` : undefined}>
                <Input id="pd_amount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} /></Field>
              <Field label="Observação" htmlFor="pd_notes"><Input id="pd_notes" value={notes} onChange={(e) => setNotes(e.target.value)} /></Field>
            </div>
          )}
          <div>
            <h3 className="mb-2 font-semibold">Pagamentos</h3>
            {payments.isPending ? <Spinner /> : !payments.data?.length ? <p className="text-muted">Nenhum pagamento.</p> : (
              <ul className="flex flex-col divide-y divide-line rounded-md border border-line">
                {payments.data.map((p) => (
                  <li key={p.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
                    <span className="tabular w-24">{fmtDay(p.paid_on)}</span>
                    <span className="tabular w-28 font-medium">{formatBRL(p.amount)}</span>
                    <span>{p.payer === 'socio' ? <Badge tone="accent">pago por {pname(p.partner_id)}</Badge> : 'empresa'}</span>
                    <span className="text-xs text-muted">{[p.method, p.notes].filter(Boolean).join(' · ')}</span>
                    <Button size="sm" variant="ghost" className="ml-auto" loading={undo.isPending && undo.variables === p.id}
                      onClick={() => confirm(`Estornar este pagamento de ${formatBRL(p.amount)}?${p.payer === 'socio' ? ' O valor sai também do saldo a devolver ao sócio.' : ''}`) && undo.mutate(p.id)}>
                      <Undo2 className="size-3.5" aria-hidden /> Estornar</Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </Modal>
  )
}

// ---- nova conta ----
function NewPayableModal({ open, suppliers, onClose, onDone }: { open: boolean; suppliers: { id: string; name: string; trade_name: string | null }[]; onClose: () => void; onDone: () => void }) {
  const toast = useToast()
  const [f, setF] = useState({ supplier_id: '', description: '', document: '', due_date: todayBR(), amount: '', installments: '1', notes: '' })
  const [error, setError] = useState<string | null>(null)
  useEffect(() => { if (open) { setF({ supplier_id: '', description: '', document: '', due_date: todayBR(), amount: '', installments: '1', notes: '' }); setError(null) } }, [open])
  const n = Math.max(1, Math.min(60, Math.floor(Number(f.installments) || 1)))
  const total = parseMoney(f.amount)
  const run = useMutation({
    mutationFn: () => {
      if (!f.description.trim()) throw new Error('Informe a descrição.')
      if (total === null || total <= 0) throw new Error('Informe o valor.')
      return createManualPayables({ supplier_id: f.supplier_id || null, description: f.description, document: f.document || null, due_date: f.due_date, amount: total, notes: f.notes || null }, n)
    },
    onSuccess: () => { toast(n > 1 ? `${n} parcelas lançadas.` : 'Conta lançada.'); onDone() },
    onError: (e: Error) => setError(friendlyDbError(e)),
  })
  const up = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((s) => ({ ...s, [k]: e.target.value }))
  return (
    <Modal open={open} onClose={onClose} title="Nova conta a pagar"
      footer={<><Button variant="ghost" onClick={onClose}>Cancelar</Button><Button variant="primary" loading={run.isPending} onClick={() => { setError(null); run.mutate() }}>Lançar</Button></>}>
      <div className="grid gap-3 text-sm sm:grid-cols-2">
        <Field label="Descrição" htmlFor="np_desc" className="sm:col-span-2"><Input id="np_desc" value={f.description} onChange={up('description')} placeholder="ex.: Aluguel, frete avulso, embalagens" /></Field>
        <Field label="Fornecedor (opcional)" htmlFor="np_sup">
          <Select id="np_sup" value={f.supplier_id} onChange={up('supplier_id')}>
            <option value="">—</option>
            {suppliers.map((s) => <option key={s.id} value={s.id}>{s.trade_name || s.name}</option>)}
          </Select>
        </Field>
        <Field label="Documento (opcional)" htmlFor="np_doc"><Input id="np_doc" value={f.document} onChange={up('document')} placeholder="nº do boleto, fatura…" /></Field>
        <Field label="Valor total (R$)" htmlFor="np_amount"><Input id="np_amount" inputMode="decimal" value={f.amount} onChange={up('amount')} /></Field>
        <Field label="Vencimento (1ª parcela)" htmlFor="np_due"><Input id="np_due" type="date" value={f.due_date} onChange={up('due_date')} /></Field>
        <Field label="Parcelas" htmlFor="np_inst" hint={n > 1 && total ? `${n}× de ${formatBRL(Math.floor((total * 100) / n) / 100)}, uma por mês` : undefined}>
          <Input id="np_inst" type="number" min={1} max={60} value={f.installments} onChange={up('installments')} /></Field>
        <Field label="Observação" htmlFor="np_notes"><Input id="np_notes" value={f.notes} onChange={up('notes')} /></Field>
        {error && <p className="rounded-md bg-bad-soft px-3 py-2 text-bad sm:col-span-2">{error}</p>}
      </div>
    </Modal>
  )
}

// ---- implantação: títulos das notas já importadas ----
function BackfillModal({ open, count, onClose, onDone }: { open: boolean; count: number; onClose: () => void; onDone: () => void }) {
  const [markPaid, setMarkPaid] = useState(true)
  const [cutoff, setCutoff] = useState(todayBR())
  const [progress, setProgress] = useState<[number, number] | null>(null)
  const [result, setResult] = useState<Awaited<ReturnType<typeof backfillPayables>> | null>(null)
  useEffect(() => { if (open) { setResult(null); setProgress(null); setCutoff(todayBR()) } }, [open])
  const run = useMutation({
    mutationFn: () => backfillPayables(markPaid ? cutoff : null, (d, t) => setProgress([d, t])),
    onSuccess: (r) => { setResult(r); onDone() },
  })
  return (
    <Modal open={open} onClose={onClose} title="Buscar títulos das notas já importadas"
      footer={result ? <Button variant="primary" onClick={onClose}>Fechar</Button> : <>
        <Button variant="ghost" onClick={onClose}>Cancelar</Button>
        <Button variant="primary" loading={run.isPending} onClick={() => run.mutate()}>Buscar títulos de {count} {count === 1 ? 'nota' : 'notas'}</Button></>}>
      <div className="flex flex-col gap-3 text-sm">
        {!result ? <>
          <p>O sistema lê o XML guardado de cada nota e lança as duplicatas (parcelas e vencimentos). Notas sem duplicatas entram com um título do valor da nota, vencendo na emissão, para você conferir.</p>
          <label className="flex items-start gap-2">
            <input type="checkbox" className="mt-0.5 size-4 accent-accent" checked={markPaid} onChange={(e) => setMarkPaid(e.target.checked)} />
            <span>Já entrar como <strong>pagos pela empresa</strong> os títulos que venceram antes de
              <Input type="date" className="mx-2 inline-block h-8 w-40" value={cutoff} max={todayBR()} onChange={(e) => setCutoff(e.target.value)} disabled={!markPaid} />
              <span className="block text-xs text-muted">Útil na implantação: notas antigas normalmente já foram pagas. Se algum foi pago por um sócio, estorne e registre de novo como pago por ele.</span></span>
          </label>
          {progress && <p className="text-muted">Lendo notas… {progress[0]} de {progress[1]}</p>}
          {run.isError && <p className="rounded-md bg-bad-soft px-3 py-2 text-bad">{friendlyDbError(run.error)}</p>}
        </> : <>
          <p className="rounded-md bg-accent-soft px-3 py-2"><strong>{result.titulos}</strong> {result.titulos === 1 ? 'título lançado' : 'títulos lançados'} de {result.notas} {result.notas === 1 ? 'nota' : 'notas'}.
            {result.semTitulo ? ` ${result.semTitulo} sem cobrança (remessa/bonificação).` : ''}</p>
          {!!result.erros.length && <div className="rounded-md bg-warn-soft px-3 py-2 text-xs text-warn">{result.erros.map((e) => <div key={e}>{e}</div>)}</div>}
        </>}
      </div>
    </Modal>
  )
}

// =====================================================================
// Sócios
// =====================================================================
function PartnersTab() {
  const qc = useQueryClient()
  const toast = useToast()
  const partners = useQuery({ queryKey: ['partners'], queryFn: listPartners })
  const [name, setName] = useState('')
  const [moving, setMoving] = useState<{ partner: Partner; kind: 'aporte' | 'devolucao' } | null>(null)
  const add = useMutation({
    mutationFn: () => createPartner(name),
    onSuccess: () => { setName(''); qc.invalidateQueries({ queryKey: ['partners'] }); toast('Sócio cadastrado.') },
    onError: (e: Error) => toast(/duplicate|23505/.test(e.message) ? 'Já existe um sócio com esse nome.' : friendlyDbError(e), 'bad'),
  })
  const toggle = useMutation({ mutationFn: (p: Partner) => setPartnerActive(p.id, !p.active), onSuccess: () => qc.invalidateQueries({ queryKey: ['partners'] }) })

  if (partners.isPending) return <Spinner />
  if (partners.isError) return <ErrorState message={friendlyDbError(partners.error)} />
  const total = partners.data.reduce((a, p) => a + Math.max(0, p.balance), 0)

  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-muted">
        Quando um sócio paga um boleto da empresa (botão <strong className="text-ink">Pagar → Quem pagou</strong>) ou coloca dinheiro na conta, o valor entra aqui como <strong className="text-ink">aporte</strong>.
        Quando a empresa devolve, registre a <strong className="text-ink">devolução</strong>. O saldo mostra quanto ainda falta devolver.
      </p>
      {partners.data.length > 0 && (
        <div className="rounded-lg border border-line bg-surface px-4 py-3">
          <div className="text-xs text-muted">Total a devolver aos sócios</div>
          <div className="tabular text-2xl font-semibold">{formatBRL(total)}</div>
        </div>
      )}
      <div className="grid gap-4 lg:grid-cols-2">
        {partners.data.map((p) => <PartnerCard key={p.id} partner={p} onMove={(kind) => setMoving({ partner: p, kind })} onToggle={() => toggle.mutate(p)} />)}
        <Card title="Cadastrar sócio">
          <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); if (name.trim()) add.mutate() }}>
            <Field label="Nome" htmlFor="partner_name" className="min-w-52 flex-1"><Input id="partner_name" value={name} onChange={(e) => setName(e.target.value)} /></Field>
            <Button type="submit" loading={add.isPending} disabled={!name.trim()}><UserPlus className="size-4" aria-hidden /> Cadastrar</Button>
          </form>
        </Card>
      </div>
      <MovementModal state={moving} onClose={() => setMoving(null)} />
    </div>
  )
}

function PartnerCard({ partner: p, onMove, onToggle }: { partner: Partner; onMove: (k: 'aporte' | 'devolucao') => void; onToggle: () => void }) {
  const qc = useQueryClient()
  const toast = useToast()
  const moves = useQuery({ queryKey: ['partner-movements', p.id], queryFn: () => listMovements(p.id) })
  const del = useMutation({
    mutationFn: deleteMovement,
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['partner-movements', p.id] }); qc.invalidateQueries({ queryKey: ['partners'] }); toast('Lançamento excluído.') },
    onError: (e: Error) => toast(friendlyDbError(e), 'bad'),
  })
  return (
    <Card title={<span className="flex items-center gap-2">{p.name}{!p.active && <Badge>inativo</Badge>}</span>}
      actions={<button className="text-xs text-muted hover:text-ink" onClick={onToggle}>{p.active ? 'Desativar' : 'Reativar'}</button>}>
      <div className="mb-3 grid grid-cols-3 gap-2 text-sm">
        <div><div className="text-xs text-muted">Colocou</div><div className="tabular font-medium">{formatBRL(p.contributed)}</div></div>
        <div><div className="text-xs text-muted">Já devolvido</div><div className="tabular font-medium">{formatBRL(p.returned)}</div></div>
        <div><div className="text-xs text-muted">A devolver</div><div className={cn('tabular text-lg font-semibold', p.balance > 0 && 'text-warn')}>{formatBRL(p.balance)}</div></div>
      </div>
      <div className="mb-3 flex flex-wrap gap-2">
        <Button size="sm" variant="primary" disabled={p.balance <= 0} onClick={() => onMove('devolucao')}><HandCoins className="size-4" aria-hidden /> Registrar devolução</Button>
        <Button size="sm" disabled={!p.active} onClick={() => onMove('aporte')}><Wallet className="size-4" aria-hidden /> Aporte em dinheiro</Button>
      </div>
      {moves.isPending ? <Spinner /> : !moves.data?.length ? <p className="text-sm text-muted">Sem lançamentos.</p> : (
        <ul className="max-h-72 divide-y divide-line overflow-y-auto rounded-md border border-line text-sm">
          {moves.data.map((m) => (
            <li key={m.id} className="flex items-center gap-3 px-3 py-1.5">
              <span className="tabular w-20 text-xs text-muted">{fmtDay(m.moved_on)}</span>
              <span className={cn('tabular w-28 font-medium', m.kind === 'devolucao' ? 'text-good' : '')}>{m.kind === 'devolucao' ? '−' : '+'} {formatBRL(m.amount)}</span>
              <span className="min-w-0 flex-1 truncate text-xs text-muted" title={m.description ?? ''}>
                {m.payment_id ? m.description ?? 'Pagou título' : `${m.kind === 'devolucao' ? 'Devolução' : 'Aporte'}${m.description ? ` · ${m.description}` : ''}`}</span>
              {!m.payment_id ? (
                <button className="text-xs text-muted hover:text-bad" onClick={() => confirm('Excluir este lançamento?') && del.mutate(m.id)}>excluir</button>
              ) : <span className="text-xs text-muted" title="Para desfazer, estorne o pagamento no título">via título</span>}
            </li>
          ))}
        </ul>
      )}
    </Card>
  )
}

function MovementModal({ state, onClose }: { state: { partner: Partner; kind: 'aporte' | 'devolucao' } | null; onClose: () => void }) {
  const qc = useQueryClient()
  const toast = useToast()
  const [date, setDate] = useState(todayBR())
  const [amount, setAmount] = useState('')
  const [desc, setDesc] = useState('')
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (state) { setDate(todayBR()); setAmount(state.kind === 'devolucao' ? moneyInput(state.partner.balance) : ''); setDesc(''); setError(null) }
  }, [state])
  const run = useMutation({
    mutationFn: () => {
      const v = parseMoney(amount)
      if (v === null || v <= 0) throw new Error('Informe o valor.')
      if (state!.kind === 'devolucao' && v > state!.partner.balance) throw new Error(`A empresa deve ${formatBRL(state!.partner.balance)} a ${state!.partner.name}.`)
      return addMovement({ partner_id: state!.partner.id, kind: state!.kind, moved_on: date, amount: v, description: desc.trim() || null })
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['partners'] }); qc.invalidateQueries({ queryKey: ['partner-movements', state!.partner.id] })
      toast(state!.kind === 'devolucao' ? 'Devolução registrada.' : 'Aporte registrado.'); onClose()
    },
    onError: (e: Error) => setError(friendlyDbError(e)),
  })
  const isDev = state?.kind === 'devolucao'
  return (
    <Modal open={!!state} onClose={onClose} title={state ? `${isDev ? 'Devolução para' : 'Aporte de'} ${state.partner.name}` : ''}
      footer={<><Button variant="ghost" onClick={onClose}>Cancelar</Button><Button variant="primary" loading={run.isPending} onClick={() => { setError(null); run.mutate() }}>Registrar</Button></>}>
      {state && (
        <div className="flex flex-col gap-3 text-sm">
          <p className="text-muted">{isDev ? `A empresa deve ${formatBRL(state.partner.balance)} a ${state.partner.name}. Pode devolver em partes.`
            : 'Dinheiro que o sócio colocou na conta da empresa (sem ser pagando um título). Boleto pago pelo sócio: use Pagar no título.'}</p>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Data" htmlFor="mv_date"><Input id="mv_date" type="date" max={todayBR()} value={date} onChange={(e) => setDate(e.target.value)} /></Field>
            <Field label="Valor (R$)" htmlFor="mv_amount"><Input id="mv_amount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} /></Field>
          </div>
          <Field label="Descrição" htmlFor="mv_desc"><Textarea id="mv_desc" rows={2} value={desc} onChange={(e) => setDesc(e.target.value)} placeholder={isDev ? 'ex.: PIX de devolução' : 'ex.: depósito para pagar fornecedor'} /></Field>
          {error && <p className="rounded-md bg-bad-soft px-3 py-2 text-bad">{error}</p>}
        </div>
      )}
    </Modal>
  )
}
