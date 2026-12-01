import { describe, expect, it } from 'vitest'
import { brDate, brNumber, categorize, parseStatementRows, splitCsv } from './bankStatement'
import { nameMatches, suggest, supplierMatches } from './reconcile'
import type { Partner, Payable } from './api'

const CSV = `INITIAL_BALANCE;CREDITS;DEBITS;FINAL_BALANCE
400,57;300,00;-2.126,07;-1.425,50

RELEASE_DATE;TRANSACTION_TYPE;REFERENCE_ID;TRANSACTION_NET_AMOUNT;PARTIAL_BALANCE
01-01-2026;Liberação de dinheiro ;137987524326;73,50;474,07
05-01-2026;Débito por dívida Reclamações no Mercado Livre;140063621717;-147,00;327,07
05-01-2026;Entrada de dinheiro ;140063621717;50,69;377,76
14-01-2026;Bônus por envio Mercado Envios;140848518048;0,89;378,65
14-01-2026;Pagamento com Código QR Pix FULANA DE TAL;138976644977;174,92;553,57
23-01-2026;Transferência Pix enviada Adriane Aparecida Perez;143222245160;-200,00;353,57
24-01-2026;Transferência Pix enviada Jose Carlos Nunes;142709432697;-1.926,07;-1.572,50
26-01-2026;Pagamento com QR Pix EMPRESA BRASILEIRA DE CORREIOS E TELEGRAFOS;143553267770;-33,80;-1.606,30
`

describe('extrato do Mercado Pago', () => {
  it('números e datas brasileiros', () => {
    expect(brNumber('1.926,07')).toBe(1926.07)
    expect(brNumber('-5.957,39')).toBe(-5957.39)
    expect(brDate('24-01-2026')).toBe('2026-01-24')
  })

  it('lê, categoriza, tira nome de cliente e gera chave única por linha', async () => {
    const r = await parseStatementRows(splitCsv(CSV))
    expect(r.rows).toHaveLength(8)
    expect(r.initial).toBe(400.57)
    expect(r.rows.map((x) => x.category)).toEqual(['repasse_ml', 'reclamacao_ml', 'reclamacao_ml', 'bonus_ml', 'recebimento', 'transferencia', 'transferencia', 'pagamento'])
    const rec = r.rows[4]
    expect(rec.description).toBe('Pagamento com Código QR Pix (cliente)')
    expect(JSON.stringify(r.rows)).not.toContain('FULANA')
    expect(r.rows[5].description).toContain('Adriane')
    expect(new Set(r.rows.map((x) => x.fingerprint)).size).toBe(8)
    // mesmo arquivo → mesmas chaves (reimportar não duplica)
    const again = await parseStatementRows(splitCsv(CSV))
    expect(again.rows.map((x) => x.fingerprint)).toEqual(r.rows.map((x) => x.fingerprint))
  })

  it('avisa quando o saldo não fecha', async () => {
    const r = await parseStatementRows(splitCsv(CSV))
    expect(r.warnings.join()).toMatch(/não fecha/)
  })

  it('"Entrada de dinheiro" sem reclamação no mesmo código fica para conferir', () => {
    expect(categorize('Entrada de dinheiro', 50, new Set(), '1')).toBe('outro')
  })

  it('recusa arquivo que não é o extrato', async () => {
    await expect(parseStatementRows([['a', 'b']])).rejects.toThrow(/RELEASE_DATE/)
  })
})

describe('sugestões de conciliação', () => {
  const partner = (o: Partial<Partner>): Partner => ({ id: 'p1', name: 'Adriane', active: true, contributed: 500, returned: 0, balance: 500, last_movement_on: null, ...o })
  const payable = (o: Partial<Payable>): Payable => ({ id: 't1', origin: 'nfe', invoice_id: 'i', supplier_id: 's', description: 'NF 1', document: null, installment_no: 1, installment_count: 1,
    due_date: '2026-01-22', amount: 1926.07, notes: null, canceled_at: null, supplier_name: 'JOSE CARLOS NUNES ME', supplier_trade_name: null, invoice_number: '1',
    paid_amount: 0, balance: 1926.07, last_paid_on: null, partner_names: null, status: 'aberto', ...o })

  it('nomes', () => {
    expect(nameMatches('Adriane', 'Transferência Pix enviada Adriane Aparecida Perez')).toBe(true)
    expect(nameMatches('Adriane Souza', 'Transferência Pix enviada Adriane Aparecida Perez')).toBe(false)
    expect(supplierMatches('SESTINI MERCANTIL LTDA', 'Pix enviada Sestini')).toBe(true)
    expect(supplierMatches('COMERCIAL LTDA', 'Pix enviada Comercial Pibi')).toBe(false)
  })

  it('PIX para o sócio sugere devolução; valor igual de título sugere pagamento', () => {
    const ctx = { openPayables: [payable({})], freePayments: [], partners: [partner({})] }
    expect(suggest({ posted_on: '2026-01-23', amount: -200, description: 'Transferência Pix enviada Adriane Aparecida Perez' }, ctx)[0])
      .toMatchObject({ kind: 'devolucao_socio' })
    const s = suggest({ posted_on: '2026-01-24', amount: -1926.07, description: 'Transferência Pix enviada Jose Carlos Nunes' }, ctx)
    expect(s[0]).toMatchObject({ kind: 'pagamento_titulo' })
    expect(s[0].score).toBeGreaterThan(80) // fornecedor bate com o nome do PIX
    expect(suggest({ posted_on: '2026-01-24', amount: -10, description: 'x' }, ctx)).toEqual([])
  })

  it('baixa já lançada com mesmo valor tem prioridade sobre título', () => {
    const ctx = { openPayables: [payable({ balance: 300, amount: 300 })], freePayments: [{ id: 'pay', payable_id: 't9', paid_on: '2026-01-20', amount: 300, description: 'Boleto', supplier: null }], partners: [] }
    expect(suggest({ posted_on: '2026-01-21', amount: -300, description: 'Pagamento de boleto' }, ctx)[0]).toMatchObject({ kind: 'baixa_existente' })
  })
})

describe('regras novas do Mercado Pago', () => {
  it('reservas, reembolsos e cancelamento de liberação são automáticos; nome do cliente sai', async () => {
    expect(categorize('Reserva por vendas Dualshop', -4.37, new Set(), null)).toBe('reserva_mp')
    expect(categorize('Dinheiro reservado Dualshop', -500, new Set(), null)).toBe('reserva_mp')
    expect(categorize('Dinheiro retirado Dualshop', 878.47, new Set(), null)).toBe('reserva_mp')
    expect(categorize('Reembolso', 86.87, new Set(), null)).toBe('reclamacao_ml')
    expect(categorize('Cancelamento de liberação de dinheiro Venda no Mercado Livre', -35.24, new Set(), null)).toBe('repasse_ml')
    expect(categorize('Dinheiro recebido Pagamento pelo Programa de Proteção do Mercado Envios Full', 100, new Set(), null)).toBe('reclamacao_ml')
    expect(categorize('Pagamento DLOCAL', -28.49, new Set(), null)).toBe('pagamento')
    const r = await parseStatementRows(splitCsv('RELEASE_DATE;TRANSACTION_TYPE;REFERENCE_ID;TRANSACTION_NET_AMOUNT;PARTIAL_BALANCE\n03-07-2026;Reembolso Envío cancelado a Maria da Silva;1;48,30;100,00\n'))
    expect(r.rows[0].description).toBe('Reembolso Envío cancelado (cliente)')
    const r2 = await parseStatementRows(splitCsv('RELEASE_DATE;TRANSACTION_TYPE;REFERENCE_ID;TRANSACTION_NET_AMOUNT;PARTIAL_BALANCE\n03-07-2026;Reembolso de dinheiro Envío cancelado a João Souza;1;48,30;100,00\n'))
    expect(r2.rows[0].description).toBe('Reembolso de dinheiro Envío cancelado (cliente)')
  })
})
