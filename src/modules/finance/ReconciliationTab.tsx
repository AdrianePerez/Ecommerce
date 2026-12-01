import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, Check, FileUp, Search, Undo2 } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Badge, Button, Card, EmptyState, ErrorState, Field, Input, Modal, Select, Spinner, cn } from '@/components/ui'
import { useToast } from '@/components/ui/toast'
import { formatBRL } from '@/lib/format'
import { friendlyDbError } from '@/lib/supabase'
import { readFirstSheet } from '@/lib/xlsx'
import { listSuppliers } from '@/modules/settings/api'
import {
  daysBetween, fmtDay, importBankStatement, listBankAccounts, listBankTransactions, listCompanyPayments, listPartners, listPayables,
  reconcile, reconcileMany, unreconcile, type BankTx, type LinkKind, type Partner, type Payable,
} from './api'
import { AUTO_CATEGORIES, CATEGORY_LABEL, parseStatementRows, splitCsv, type StatementResult } from './bankStatement'
import { suggest, type CompanyPayment, type Suggestion } from './reconcile'

const normText = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
const MONTH = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro']
const monthLabel = (k: string) => `${MONTH[Number(k.slice(5, 7)) - 1]} de ${k.slice(0, 4)}`
const LINK_LABEL: Record<LinkKind, string> = {
  pagamento_titulo: 'Pagou título', baixa_existente: 'Baixa já lançada', despesa: 'Despesa lançada', devolucao_socio: 'Devolução ao sócio',
  aporte_socio: 'Aporte do sócio', automatico: 'Automático', ignorado: 'Ignorado',
}

export function ReconciliationTab({ month, setMonth, view, setView }: { month: string; setMonth: (m: string) => void; view: string; setView: (v: string) => void }) {
  const qc = useQueryClient()
  const toast = useToast()
  const accounts = useQuery({ queryKey: ['bank-accounts'], queryFn: listBankAccounts })
  const account = accounts.data?.[0]
  const txs = useQuery({ queryKey: ['bank-tx', account?.id], queryFn: () => listBankTransactions(account!.id), enabled: !!account })
  const payables = useQuery({ queryKey: ['payables'], queryFn: listPayables })
  const payments = useQuery({ queryKey: ['company-payments'], queryFn: listCompanyPayments })
  const partners = useQuery({ queryKey: ['partners'], queryFn: listPartners })
  const [preview, setPreview] = useState<{ name: string; result: StatementResult } | null>(null)
  const [acting, setActing] = useState<BankTx | null>(null)
  const [q, setQ] = useState('')
  const [tipo, setTipo] = useState('')
  const [sinal, setSinal] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [bulk, setBulk] = useState<'despesa' | 'ignorado' | null>(null)
  useEffect(() => { setSelected(new Set()) }, [q, tipo, sinal, view, month])
  const fileRef = useRef<HTMLInputElement>(null)

  const all = txs.data ?? []
  const months = useMemo(() => [...new Set(all.map((t) => t.posted_on.slice(0, 7)))].sort().reverse(), [all])
  const m = month === 'todos' || (month && months.includes(month)) ? month : months[0] ?? ''
  const inMonth = m === 'todos' ? all : all.filter((t) => t.posted_on.startsWith(m))
  const linkedPayments = new Set(all.map((t) => t.payment_id).filter(Boolean))
  const freePayments = (payments.data ?? []).filter((p) => !linkedPayments.has(p.id))
  const openPayables = (payables.data ?? []).filter((p) => p.balance > 0 && p.status !== 'cancelado')
  const ctx = { openPayables, freePayments, partners: partners.data ?? [] }

  const invalidate = () => {
    for (const k of ['bank-tx', 'payables', 'company-payments', 'partners', 'partner-movements', 'payments']) qc.invalidateQueries({ queryKey: [k] })
  }
  async function onFile(f: File | undefined) {
    if (!f) return
    try {
      const rows = /\.xlsx$/i.test(f.name) ? await readFirstSheet(await f.arrayBuffer()) : splitCsv(await f.text())
      const result = await parseStatementRows(rows)
      if (!result.rows.length) throw new Error('Nenhum lançamento no arquivo.')
      setPreview({ name: f.name, result })
    } catch (e) { toast((e as Error).message, 'bad') } finally { if (fileRef.current) fileRef.current.value = '' }
  }
  const doImport = useMutation({
    mutationFn: () => importBankStatement(account!.id, preview!.result.rows),
    onSuccess: (r) => {
      setPreview(null); invalidate()
      setMonth(preview!.result.rows[preview!.result.rows.length - 1].posted_on.slice(0, 7))
      toast(`Extrato importado: ${r.novos} ${r.novos === 1 ? 'lançamento novo' : 'lançamentos novos'}${r.repetidos ? `, ${r.repetidos} já existiam` : ''}. ${r.pendentes} para conferir.`)
    },
    onError: (e: Error) => toast(friendlyDbError(e), 'bad'),
  })
  const quick = useMutation({
    mutationFn: ({ tx, s }: { tx: BankTx; s: Suggestion }) =>
      s.kind === 'pagamento_titulo' ? reconcile(tx.id, s.kind, { payableId: s.payable.id })
        : s.kind === 'baixa_existente' ? reconcile(tx.id, s.kind, { paymentId: s.payment.id })
          : reconcile(tx.id, s.kind, { partnerId: s.partner.id }),
    onSuccess: () => { invalidate(); toast('Conciliado.') },
    onError: (e: Error) => toast(friendlyDbError(e), 'bad'),
  })
  const bulkRun = useMutation({
    mutationFn: ({ kind, description, supplierId, notes }: { kind: 'automatico' | 'ignorado' | 'despesa'; description?: string; supplierId?: string | null; notes?: string }) =>
      reconcileMany(chosen.map((t) => t.id), kind, { description, supplierId, notes }),
    onSuccess: (n) => { setSelected(new Set()); setBulk(null); invalidate(); toast(`${n} ${n === 1 ? 'lançamento conciliado' : 'lançamentos conciliados'}.`) },
    onError: (e: Error) => toast(friendlyDbError(e), 'bad'),
  })
  const undo = useMutation({ mutationFn: unreconcile, onSuccess: () => { invalidate(); toast('Conciliação desfeita.') }, onError: (e: Error) => toast(friendlyDbError(e), 'bad') })

  if (accounts.isPending || (account && txs.isPending)) return <Spinner />
  if (accounts.isError || txs.isError) return <ErrorState message={friendlyDbError((accounts.error ?? txs.error) as Error)} />

  const header = (
    <div className="mb-4 flex flex-wrap items-center gap-2">
      <input ref={fileRef} type="file" accept=".csv,.xlsx" className="hidden" onChange={(e) => onFile(e.target.files?.[0])} />
      {months.length > 0 && (
        <Select aria-label="Mês" className="w-56" value={m} onChange={(e) => setMonth(e.target.value)}>
          {months.map((k) => <option key={k} value={k}>{monthLabel(k)}</option>)}
          <option value="todos">Todos os meses</option>
        </Select>
      )}
      <span className="text-sm text-muted">Conta: {account?.name}</span>
      <Button variant="primary" className="ml-auto" onClick={() => fileRef.current?.click()}><FileUp className="size-4" aria-hidden /> Importar extrato do Mercado Pago</Button>
    </div>
  )
  const importModal = <ImportPreview preview={preview} loading={doImport.isPending} onCancel={() => setPreview(null)} onConfirm={() => doImport.mutate()} />

  if (!all.length) return (
    <>{header}
      <EmptyState title="Nenhum extrato importado" description={<>No Mercado Pago: <strong>Sua conta → Relatórios → Dinheiro em conta</strong>, escolha o período e baixe em <strong>CSV</strong> (ou Excel .xlsx). Depois clique em Importar extrato.
        Nomes de clientes que pagaram por PIX não são guardados.</>} />
      {importModal}</>
  )

  const first = inMonth[0]
  const last = inMonth[inMonth.length - 1]
  const opening = first && first.balance_after !== null ? first.balance_after - first.amount : null
  const credits = inMonth.filter((t) => t.amount > 0).reduce((a, t) => a + t.amount, 0)
  const debits = inMonth.filter((t) => t.amount < 0).reduce((a, t) => a + t.amount, 0)
  const pending = inMonth.filter((t) => t.status === 'pendente')
  const byCat = Object.entries(inMonth.reduce<Record<string, { in: number; out: number; n: number }>>((acc, t) => {
    const c = acc[t.category] ?? { in: 0, out: 0, n: 0 }
    if (t.amount > 0) c.in += t.amount; else c.out += t.amount
    c.n++; acc[t.category] = c; return acc
  }, {})).sort((a, b) => Math.abs(b[1].in + b[1].out) - Math.abs(a[1].in + a[1].out))
  // baixas da empresa no mês sem saída no extrato
  const orphan = (payments.data ?? []).filter((p) => p.paid_on.startsWith(m) && !linkedPayments.has(p.id))
  const byView = inMonth.filter((t) => view === 'todos' ? true : view === 'conciliados' ? t.status !== 'pendente' : t.status === 'pendente')
  const types = [...byView.reduce((acc, t) => acc.set(t.description, (acc.get(t.description) ?? 0) + 1), new Map<string, number>())].sort((a, b) => b[1] - a[1])
  const qWords = normText(q).split(/\s+/).filter(Boolean)
  const list = byView.filter((t) => (!tipo || t.description === tipo) && (!sinal || (sinal === 'saida' ? t.amount < 0 : t.amount > 0))
    && (!qWords.length || qWords.every((w) => normText(`${t.description} ${t.reference ?? ''} ${t.amount.toFixed(2).replace('.', ',')}`).includes(w))))
  const selectable = list.filter((t) => t.status === 'pendente')
  const chosen = selectable.filter((t) => selected.has(t.id))

  return (
    <>
      {header}
      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-5">
        <Stat label="Saldo inicial" value={opening === null ? '—' : formatBRL(opening)} />
        <Stat label="Entradas" value={formatBRL(credits)} tone="good" />
        <Stat label="Saídas" value={formatBRL(debits)} tone="bad" />
        <Stat label="Saldo final" value={last?.balance_after === null || !last ? '—' : formatBRL(last.balance_after)} />
        <Stat label="Para conferir" value={String(pending.length)} tone={pending.length ? 'warn' : 'good'} hint={pending.length ? formatBRL(pending.reduce((a, t) => a + t.amount, 0)) : 'tudo conciliado'} />
      </div>

      <div className="mb-4 grid gap-4 xl:grid-cols-[minmax(0,1fr)_360px]">
        <div>
          <div className="mb-2 flex gap-1">
            {[['', `Para conferir (${pending.length})`], ['conciliados', 'Conciliados'], ['todos', 'Todos do mês']].map(([k, l]) => (
              <button key={k} onClick={() => setView(k)}
                className={cn('rounded-full border px-3 py-1 text-xs', (view || '') === k ? 'border-accent bg-accent-soft font-medium text-ink' : 'border-line bg-surface text-muted hover:text-ink')}>{l}</button>
            ))}
          </div>
          <div className="mb-2 flex flex-wrap items-center gap-2">
            <div className="relative w-64">
              <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted" aria-hidden />
              <Input aria-label="Buscar lançamento" className="pl-9" placeholder="Buscar descrição, valor, código…" value={q} onChange={(e) => setQ(e.target.value)} />
            </div>
            <Select aria-label="Tipo de lançamento" className="w-72" value={tipo} onChange={(e) => setTipo(e.target.value)}>
              <option value="">Todos os tipos de lançamento</option>
              {types.map(([d, n]) => <option key={d} value={d}>{d.length > 60 ? `${d.slice(0, 60)}…` : d} ({n})</option>)}
            </Select>
            <Select aria-label="Entradas ou saídas" className="w-40" value={sinal} onChange={(e) => setSinal(e.target.value)}>
              <option value="">Entradas e saídas</option>
              <option value="saida">Só saídas</option>
              <option value="entrada">Só entradas</option>
            </Select>
            {(q || tipo || sinal) && <button className="text-xs text-muted hover:text-ink" onClick={() => { setQ(''); setTipo(''); setSinal('') }}>Limpar filtros</button>}
            {list.length > 0 && <span className="ml-auto text-xs text-muted">{list.length} lançamentos · {formatBRL(list.reduce((a, t) => a + t.amount, 0))}</span>}
          </div>
          {chosen.length > 0 && (
            <div className="mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-accent/40 bg-accent-soft/60 px-3 py-2 text-sm">
              <span><strong>{chosen.length}</strong> selecionado(s) · {formatBRL(chosen.reduce((a, t) => a + t.amount, 0))}</span>
              <span className="text-xs text-muted">Conciliar como:</span>
              <Button size="sm" variant="primary" loading={bulkRun.isPending && bulkRun.variables?.kind === 'automatico'}
                onClick={() => confirm(`Marcar ${chosen.length} lançamento(s) como movimentação do Mercado Livre / Mercado Pago (automático)?`) && bulkRun.mutate({ kind: 'automatico' })}>
                Movimentação ML / Mercado Pago</Button>
              <Button size="sm" disabled={chosen.some((t) => t.amount > 0)} title={chosen.some((t) => t.amount > 0) ? 'Despesa só para saídas' : undefined} onClick={() => setBulk('despesa')}>Despesa</Button>
              <Button size="sm" onClick={() => setBulk('ignorado')}>Ignorar</Button>
              <button className="ml-auto text-xs text-muted hover:text-ink" onClick={() => setSelected(new Set())}>Limpar seleção</button>
            </div>
          )}
          {!list.length ? (
            <EmptyState title={view || q || tipo || sinal ? 'Nada aqui' : 'Tudo conferido neste mês'} description={view ? 'Nenhum lançamento nesta visão.' : 'Todas as saídas e entradas do extrato estão ligadas a títulos, sócios ou despesas.'} />
          ) : (
            <div className="overflow-x-auto rounded-lg border border-line bg-surface">
              <table className="w-full text-sm [&_td.tabular]:whitespace-nowrap">
                <thead className="bg-sunk text-left text-xs text-muted">
                  <tr><th className="w-10 px-3 py-2">
                    <input type="checkbox" className="size-4 accent-accent" aria-label="Selecionar todos os filtrados" disabled={!selectable.length}
                      checked={selectable.length > 0 && selectable.every((t) => selected.has(t.id))}
                      onChange={(e) => setSelected(e.target.checked ? new Set(selectable.map((t) => t.id)) : new Set())} />
                  </th><th className="px-3 py-2 font-medium">Data</th><th className="px-3 py-2 font-medium">Lançamento</th><th className="px-3 py-2 text-right font-medium">Valor</th><th className="px-3 py-2 font-medium">O que é</th></tr>
                </thead>
                <tbody>
                  {list.map((t) => {
                    const sug = t.status === 'pendente' ? suggest(t, ctx) : []
                    return (
                      <tr key={t.id} className="border-t border-line align-top">
                        <td className="px-3 py-2">{t.status === 'pendente' && <input type="checkbox" className="size-4 accent-accent" aria-label="Selecionar"
                          checked={selected.has(t.id)} onChange={(e) => setSelected((s) => { const n = new Set(s); if (e.target.checked) n.add(t.id); else n.delete(t.id); return n })} />}</td>
                        <td className="tabular px-3 py-2">{fmtDay(t.posted_on)}</td>
                        <td className="max-w-96 px-3 py-2">
                          <div className="font-medium">{t.description}</div>
                          <div className="text-xs text-muted">{CATEGORY_LABEL[t.category]}{t.reference ? ` · ${t.reference}` : ''}</div>
                        </td>
                        <td className={cn('tabular px-3 py-2 text-right font-semibold', t.amount < 0 ? 'text-bad' : 'text-good')}>{formatBRL(t.amount)}</td>
                        <td className="min-w-72 px-3 py-2">
                          {t.status === 'pendente' ? (
                            <div className="flex flex-col gap-1.5">
                              {sug[0] && (
                                <div className="flex items-center gap-2 rounded-md border border-accent/30 bg-accent-soft/50 px-2 py-1 text-xs">
                                  <span className="min-w-0 flex-1"><span className="block text-[11px] text-muted">Mais provável:</span>{describeSuggestion(sug[0])}</span>
                                  <Button size="sm" variant="primary" loading={quick.isPending && quick.variables?.tx.id === t.id && quick.variables.s === sug[0]}
                                    onClick={() => quick.mutate({ tx: t, s: sug[0] })}><Check className="size-3.5" aria-hidden /> Confirmar</Button>
                                </div>
                              )}
                              {sug.length > 1 && (
                                <div className="text-xs text-muted">Ou é:{' '}
                                  {sug.slice(1).map((s, i) => (
                                    <button key={i} className="mr-2 text-accent hover:underline" onClick={() => confirm('Conciliar com esta opção?') && quick.mutate({ tx: t, s })}>
                                      {shortSuggestion(s)}</button>
                                  ))}
                                </div>
                              )}
                              <div><Button size="sm" variant="ghost" onClick={() => setActing(t)}>{sug.length ? 'Outra opção…' : 'Conciliar…'}</Button></div>
                            </div>
                          ) : (
                            <div className="flex items-center gap-2 text-xs">
                              <Badge tone={t.status === 'ignorado' ? 'neutral' : 'good'}>{LINK_LABEL[t.link_kind!]}</Badge>
                              <span className="text-muted">{t.notes}</span>
                              {(
                                <Button size="sm" variant="ghost" className="ml-auto" loading={undo.isPending && undo.variables === t.id}
                                  onClick={() => confirm('Desfazer esta conciliação? O que ela criou (baixa, despesa ou lançamento do sócio) será apagado.') && undo.mutate(t.id)}>
                                  <Undo2 className="size-3.5" aria-hidden /> Desfazer</Button>
                              )}
                            </div>
                          )}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="flex flex-col gap-4">
          <Card title="Resumo do mês por tipo">
            <table className="w-full text-sm">
              <tbody>
                {byCat.map(([c, v]) => (
                  <tr key={c} className="border-b border-line last:border-0">
                    <td className="py-1.5 pr-2">{CATEGORY_LABEL[c as keyof typeof CATEGORY_LABEL]} <span className="text-xs text-muted">({v.n})</span></td>
                    <td className={cn('tabular py-1.5 text-right whitespace-nowrap', v.in + v.out < 0 ? 'text-bad' : 'text-good')}>{formatBRL(v.in + v.out)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="mt-2 text-xs text-muted">Vendas, reclamações e bônus do Mercado Livre e recebimentos de clientes entram conciliados automaticamente.</p>
          </Card>
          {orphan.length > 0 && (
            <Card title={<span className="flex items-center gap-2"><AlertTriangle className="size-4 text-warn" aria-hidden /> Baixas sem saída no extrato</span>}>
              <p className="mb-2 text-xs text-muted">Pagamentos marcados como "pela empresa" neste mês que não aparecem neste extrato. Se quem pagou foi um sócio, estorne no título e pague de novo escolhendo o sócio. Se saiu de outra conta, pode ignorar.</p>
              <ul className="flex flex-col gap-1 text-sm">
                {orphan.slice(0, 15).map((p) => (
                  <li key={p.id} className="flex justify-between gap-2"><span className="truncate">{fmtDay(p.paid_on)} · {p.supplier ?? p.description}</span><span className="tabular whitespace-nowrap">{formatBRL(p.amount)}</span></li>
                ))}
              </ul>
            </Card>
          )}
        </div>
      </div>

      <BulkModal kind={bulk} count={chosen.length} total={chosen.reduce((a, t) => a + t.amount, 0)} loading={bulkRun.isPending}
        onClose={() => setBulk(null)} onConfirm={(o) => bulkRun.mutate({ kind: bulk!, ...o })} />
      <ActionModal tx={acting} ctx={ctx} onClose={() => setActing(null)} onDone={() => { setActing(null); invalidate() }} />
      {importModal}
    </>
  )
}

function describeSuggestion(s: Suggestion) {
  if (s.kind === 'pagamento_titulo') {
    const p = s.payable
    return <>Pagou <strong>{p.supplier_trade_name || p.supplier_name || p.description}</strong>{p.invoice_number ? ` · NF ${p.invoice_number}` : ''}
      {p.installment_count && p.installment_count > 1 ? ` parc. ${p.installment_no}/${p.installment_count}` : ''} · <strong>{formatBRL(p.balance)}</strong> · vence {fmtDay(p.due_date)}</>
  }
  if (s.kind === 'baixa_existente') return <>É a baixa já lançada de <strong>{s.payment.supplier ?? s.payment.description}</strong> · <strong>{formatBRL(s.payment.amount)}</strong> em {fmtDay(s.payment.paid_on)}</>
  return <>{s.kind === 'devolucao_socio' ? 'Devolução para' : 'Aporte de'} <strong>{s.partner.name}</strong>{s.kind === 'devolucao_socio' ? ` (deve ${formatBRL(s.partner.balance)})` : ''}</>
}

/** Versão curta para as alternativas (ex.: parcela 1/5, vence 26/10). */
function shortSuggestion(s: Suggestion) {
  if (s.kind === 'pagamento_titulo') {
    const p = s.payable
    return `${p.installment_count && p.installment_count > 1 ? `parc. ${p.installment_no}/${p.installment_count}` : p.supplier_trade_name || p.supplier_name || p.description}, ${formatBRL(p.balance)}, vence ${fmtDay(p.due_date).slice(0, 5)}`
  }
  if (s.kind === 'baixa_existente') return `baixa de ${formatBRL(s.payment.amount)} em ${fmtDay(s.payment.paid_on).slice(0, 5)}`
  return `${s.kind === 'devolucao_socio' ? 'devolução' : 'aporte'} ${s.partner.name}`
}

function Stat({ label, value, hint, tone }: { label: string; value: string; hint?: string; tone?: 'good' | 'bad' | 'warn' }) {
  return (
    <div className="rounded-lg border border-line bg-surface px-4 py-3">
      <div className="text-xs text-muted">{label}</div>
      <div className={cn('tabular mt-0.5 text-xl font-semibold', tone === 'good' && 'text-good', tone === 'bad' && 'text-bad', tone === 'warn' && 'text-warn')}>{value}</div>
      {hint && <div className="text-xs text-muted">{hint}</div>}
    </div>
  )
}

function ImportPreview({ preview, loading, onCancel, onConfirm }: { preview: { name: string; result: StatementResult } | null; loading: boolean; onCancel: () => void; onConfirm: () => void }) {
  const rows = preview?.result.rows ?? []
  const auto = rows.filter((r) => AUTO_CATEGORIES.includes(r.category)).length
  return (
    <Modal open={!!preview} onClose={onCancel} title="Conferir extrato"
      footer={<><Button variant="ghost" onClick={onCancel}>Cancelar</Button><Button variant="primary" loading={loading} onClick={onConfirm}>Importar {rows.length} lançamentos</Button></>}>
      {preview && (
        <div className="flex flex-col gap-3 text-sm">
          <p className="font-medium">{preview.name}</p>
          <dl className="grid grid-cols-2 gap-x-6 gap-y-1.5">
            <dt className="text-muted">Período</dt><dd>{fmtDay(rows[0]?.posted_on)} a {fmtDay(rows[rows.length - 1]?.posted_on)}</dd>
            <dt className="text-muted">Saldo inicial → final</dt><dd className="tabular">{preview.result.initial === null ? '—' : formatBRL(preview.result.initial)} → {preview.result.final === null ? '—' : formatBRL(preview.result.final)}</dd>
            <dt className="text-muted">Lançamentos</dt><dd>{rows.length}</dd>
            <dt className="text-muted">Automáticos (ML/clientes)</dt><dd>{auto}</dd>
            <dt className="text-muted">Para conferir</dt><dd className="font-medium">{rows.length - auto}</dd>
          </dl>
          {preview.result.warnings.map((w) => <p key={w} className="rounded-md bg-warn-soft px-3 py-2 text-xs text-warn">{w}</p>)}
          <p className="text-xs text-muted">Lançamentos que já foram importados antes são ignorados (não duplicam). Nome de cliente que pagou por PIX não é guardado.</p>
        </div>
      )}
    </Modal>
  )
}

type Ctx = { openPayables: Payable[]; freePayments: CompanyPayment[]; partners: Partner[] }
function ActionModal({ tx, ctx, onClose, onDone }: { tx: BankTx | null; ctx: Ctx; onClose: () => void; onDone: () => void }) {
  const toast = useToast()
  const suppliers = useQuery({ queryKey: ['suppliers'], queryFn: () => listSuppliers() })
  const out = (tx?.amount ?? 0) < 0
  const [kind, setKind] = useState<LinkKind | ''>('')
  const [payableId, setPayableId] = useState('')
  const [paymentId, setPaymentId] = useState('')
  const [partnerId, setPartnerId] = useState('')
  const [desc, setDesc] = useState('')
  const [supplierId, setSupplierId] = useState('')
  const [notes, setNotes] = useState('')
  const [lastTx, setLastTx] = useState<string | null>(null)
  if (tx && tx.id !== lastTx) { setLastTx(tx.id); setKind(out ? 'pagamento_titulo' : 'aporte_socio'); setPayableId(''); setPaymentId(''); setPartnerId(''); setDesc(tx.description); setSupplierId(''); setNotes('') }
  const amt = Math.abs(tx?.amount ?? 0)
  // títulos: primeiro os de valor igual, depois os mais próximos do vencimento
  const payables = [...ctx.openPayables].sort((a, b) => (Math.abs(a.balance - amt) < 0.005 ? 0 : 1) - (Math.abs(b.balance - amt) < 0.005 ? 0 : 1)
    || Math.abs(daysBetween(a.due_date, tx?.posted_on ?? a.due_date)) - Math.abs(daysBetween(b.due_date, tx?.posted_on ?? b.due_date)))
  const pickedPayable = ctx.openPayables.find((p) => p.id === payableId)
  const run = useMutation({
    mutationFn: () => {
      if (!tx || !kind) throw new Error('Escolha o que é este lançamento.')
      if (kind === 'pagamento_titulo') {
        if (!pickedPayable) throw new Error('Escolha o título.')
        if (amt > pickedPayable.balance + 0.005) throw new Error(`O saldo do título é ${formatBRL(pickedPayable.balance)} — menor que a saída do extrato.`)
        return reconcile(tx.id, kind, { payableId })
      }
      if (kind === 'baixa_existente') { if (!paymentId) throw new Error('Escolha a baixa.'); return reconcile(tx.id, kind, { paymentId }) }
      if (kind === 'despesa') { if (!desc.trim()) throw new Error('Informe a descrição.'); return reconcile(tx.id, kind, { description: desc, supplierId: supplierId || null }) }
      if (kind === 'devolucao_socio' || kind === 'aporte_socio') { if (!partnerId) throw new Error('Escolha o sócio.'); return reconcile(tx.id, kind, { partnerId, description: desc }) }
      return reconcile(tx.id, kind, { notes })
    },
    onSuccess: () => { toast('Conciliado.'); onDone() },
    onError: (e: Error) => toast(friendlyDbError(e), 'bad'),
  })
  const sameAmountPayments = ctx.freePayments.filter((p) => Math.abs(p.amount - amt) < 0.005)
  const OPTIONS: [LinkKind, string, boolean][] = [
    ['pagamento_titulo', 'Pagou um título (conta a pagar)', out],
    ['baixa_existente', `Baixa que já lancei (${sameAmountPayments.length} com este valor)`, out && sameAmountPayments.length > 0],
    ['despesa', 'Despesa sem título (correio, compra, serviço…)', out],
    ['devolucao_socio', 'Devolução de dinheiro a um sócio', out],
    ['aporte_socio', 'Dinheiro colocado por um sócio', !out],
    ['ignorado', 'Ignorar (transferência entre contas, outro)', true],
  ]
  return (
    <Modal open={!!tx} onClose={onClose} title="O que é este lançamento?" wide
      footer={<><Button variant="ghost" onClick={onClose}>Cancelar</Button><Button variant="primary" loading={run.isPending} onClick={() => run.mutate()}>Conciliar</Button></>}>
      {tx && (
        <div className="flex flex-col gap-4 text-sm">
          <p className="rounded-md bg-sunk px-3 py-2">{fmtDay(tx.posted_on)} · {tx.description} · <strong className={tx.amount < 0 ? 'text-bad' : 'text-good'}>{formatBRL(tx.amount)}</strong></p>
          <div className="flex flex-col gap-1.5">
            {OPTIONS.filter(([, , ok]) => ok).map(([k, l]) => (
              <label key={k} className="flex items-center gap-2"><input type="radio" name="kind" className="accent-accent" checked={kind === k} onChange={() => setKind(k)} />{l}</label>
            ))}
          </div>
          {kind === 'pagamento_titulo' && (
            <Field label="Título" htmlFor="ac_payable" hint={pickedPayable && Math.abs(pickedPayable.balance - amt) >= 0.005 ? `Saldo do título ${formatBRL(pickedPayable.balance)} — vai ficar pago em parte.` : undefined}>
              <Select id="ac_payable" value={payableId} onChange={(e) => setPayableId(e.target.value)}>
                <option value="">Escolha…</option>
                {payables.map((p) => <option key={p.id} value={p.id}>{fmtDay(p.due_date)} · {p.supplier_trade_name || p.supplier_name || p.description}{p.document ? ` · ${p.document}` : ''} · saldo {formatBRL(p.balance)}</option>)}
              </Select>
            </Field>
          )}
          {kind === 'baixa_existente' && (
            <Field label="Baixa lançada pela empresa (mesmo valor)" htmlFor="ac_payment">
              <Select id="ac_payment" value={paymentId} onChange={(e) => setPaymentId(e.target.value)}>
                <option value="">Escolha…</option>
                {sameAmountPayments.map((p) => <option key={p.id} value={p.id}>{fmtDay(p.paid_on)} · {p.supplier ?? p.description} · {formatBRL(p.amount)}</option>)}
              </Select>
            </Field>
          )}
          {kind === 'despesa' && (
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Descrição da despesa" htmlFor="ac_desc"><Input id="ac_desc" value={desc} onChange={(e) => setDesc(e.target.value)} /></Field>
              <Field label="Fornecedor (opcional)" htmlFor="ac_sup">
                <Select id="ac_sup" value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
                  <option value="">—</option>
                  {(suppliers.data ?? []).map((s) => <option key={s.id} value={s.id}>{s.trade_name || s.name}</option>)}
                </Select>
              </Field>
            </div>
          )}
          {(kind === 'devolucao_socio' || kind === 'aporte_socio') && (
            <Field label="Sócio" htmlFor="ac_partner" hint={!ctx.partners.length ? 'Cadastre o sócio na aba Sócios.' : undefined}>
              <Select id="ac_partner" value={partnerId} onChange={(e) => setPartnerId(e.target.value)}>
                <option value="">Escolha…</option>
                {ctx.partners.filter((p) => p.active).map((p) => <option key={p.id} value={p.id}>{p.name}{kind === 'devolucao_socio' ? ` — a empresa deve ${formatBRL(p.balance)}` : ''}</option>)}
              </Select>
            </Field>
          )}
          {kind === 'ignorado' && <Field label="Motivo (opcional)" htmlFor="ac_notes"><Input id="ac_notes" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="ex.: transferência para a conta do banco" /></Field>}
        </div>
      )}
    </Modal>
  )
}

function BulkModal({ kind, count, total, loading, onClose, onConfirm }: {
  kind: 'despesa' | 'ignorado' | null; count: number; total: number; loading: boolean; onClose: () => void
  onConfirm: (o: { description?: string; supplierId?: string | null; notes?: string }) => void
}) {
  const suppliers = useQuery({ queryKey: ['suppliers'], queryFn: () => listSuppliers(), enabled: kind === 'despesa' })
  const [desc, setDesc] = useState('')
  const [supplierId, setSupplierId] = useState('')
  const [notes, setNotes] = useState('')
  const [open, setOpen] = useState<string | null>(null)
  if (kind && open !== kind) { setOpen(kind); setDesc(''); setSupplierId(''); setNotes('') }
  if (!kind && open) setOpen(null)
  return (
    <Modal open={!!kind} onClose={onClose} title={kind === 'despesa' ? `Lançar ${count} despesas` : `Ignorar ${count} lançamentos`}
      footer={<><Button variant="ghost" onClick={onClose}>Cancelar</Button>
        <Button variant="primary" loading={loading} onClick={() => onConfirm(kind === 'despesa' ? { description: desc.trim() || undefined, supplierId: supplierId || null } : { notes: notes.trim() || undefined })}>Confirmar</Button></>}>
      <div className="flex flex-col gap-3 text-sm">
        <p className="rounded-md bg-sunk px-3 py-2">{count} lançamento(s) · total {formatBRL(total)}</p>
        {kind === 'despesa' ? (
          <>
            <p className="text-muted">Cada lançamento vira uma despesa já paga pela empresa, na data do extrato.</p>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Descrição (opcional)" htmlFor="bk_desc" hint="Em branco: usa a descrição de cada lançamento"><Input id="bk_desc" value={desc} onChange={(e) => setDesc(e.target.value)} placeholder="ex.: Correios, Assinatura" /></Field>
              <Field label="Fornecedor (opcional)" htmlFor="bk_sup">
                <Select id="bk_sup" value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
                  <option value="">—</option>
                  {(suppliers.data ?? []).map((s) => <option key={s.id} value={s.id}>{s.trade_name || s.name}</option>)}
                </Select>
              </Field>
            </div>
          </>
        ) : (
          <Field label="Motivo (opcional)" htmlFor="bk_notes"><Input id="bk_notes" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="ex.: transferência entre contas" /></Field>
        )}
      </div>
    </Modal>
  )
}
