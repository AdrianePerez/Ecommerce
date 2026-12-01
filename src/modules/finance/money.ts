/** "1.234,56" / "1234,56" / "1234.56" / "R$ 50" → número (2 casas). Inválido → null. */
export function parseMoney(v: string): number | null {
  let s = v.replace(/R\$|\s/g, '')
  if (!s) return null
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.')
  if (!/^-?\d+(\.\d+)?$/.test(s)) return null
  return Math.round(Number(s) * 100) / 100
}
/** Número → texto editável "1234,56" (sem separador de milhar, para não atrapalhar a digitação). */
export const moneyInput = (n: number) => n.toFixed(2).replace('.', ',')
