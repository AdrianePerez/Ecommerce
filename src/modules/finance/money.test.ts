import { describe, expect, it } from 'vitest'
import { moneyInput, parseMoney } from './money'
import { daysBetween, fmtDay } from './api'

describe('valores e datas do financeiro', () => {
  it('lê valor em reais', () => {
    expect(parseMoney('1.234,56')).toBe(1234.56)
    expect(parseMoney('R$ 50')).toBe(50)
    expect(parseMoney('563.17')).toBe(563.17)
    expect(parseMoney('abc')).toBeNull()
    expect(parseMoney('')).toBeNull()
    expect(moneyInput(1234.5)).toBe('1234,50')
  })
  it('datas sem fuso', () => {
    expect(fmtDay('2026-12-02')).toBe('02/12/2026')
    expect(daysBetween('2026-11-30', '2026-12-02')).toBe(2)
  })
})

import { paidOnDue } from './api'
describe('pagamento no vencimento', () => {
  it('usa o vencimento; se ainda não venceu, hoje', () => {
    expect(paidOnDue('2026-02-07', '2026-12-01')).toBe('2026-02-07')
    expect(paidOnDue('2026-12-10', '2026-12-01')).toBe('2026-12-01')
  })
})
