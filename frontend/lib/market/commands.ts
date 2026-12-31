import { isSymbol } from './data'
export const VIEWS = ['Monitor', 'Chart', 'Scenarios', 'Alerts', 'Portfolio', 'Brief', 'Data', 'Widgets'] as const
export type View = (typeof VIEWS)[number]
const verbs: Record<string, View> = {
  WIDGETS: 'Widgets',
  TOOLS: 'Data',
  SCAN: 'Monitor',
  MONITOR: 'Monitor',
  CHART: 'Chart',
  SCEN: 'Scenarios',
  VOL: 'Scenarios',
  SCENARIOS: 'Scenarios',
  ALERT: 'Alerts',
  ALERTS: 'Alerts',
  PORTFOLIO: 'Portfolio',
  EXPORT: 'Brief',
  BRIEF: 'Brief',
  DATA: 'Data',
  HELP: 'Data',
}
export const DIRECTORY: Record<string, string> = {
  SPY: 'S&P 500 ETF',
  QQQ: 'Nasdaq 100 ETF',
  ES: 'E-mini S&P 500',
  NQ: 'E-mini Nasdaq 100',
  GC: 'Gold futures',
  SI: 'Silver futures',
  AAPL: 'Apple',
  MSFT: 'Microsoft',
  NVDA: 'Nvidia',
  PLTR: 'Palantir',
  TSLA: 'Tesla',
  AMZN: 'Amazon',
  GOOGL: 'Alphabet',
  META: 'Meta Platforms',
  AMD: 'Advanced Micro Devices',
  AVGO: 'Broadcom',
  IWM: 'Russell 2000 ETF',
  DIA: 'Dow Jones ETF',
  TLT: 'Treasury Bond ETF',
  GLD: 'Gold ETF',
  SLV: 'Silver ETF',
}
export function marketCommand(input: string, local = false) {
  const raw = input.trim().toUpperCase()
  if (!raw) return null
  const parts = raw.split(/\s+/)
  const action = verbs[parts.at(-1)!]
  if (action) parts.pop()
  const query = parts.join(' ')
  const name = Object.keys(DIRECTORY).find((k) => DIRECTORY[k].toUpperCase() === query)
  const symbol = name || query
  if (symbol && (!isSymbol(symbol) || (!local && !action && !DIRECTORY[symbol]))) return null
  const view = action ?? 'Chart'
  const scan = raw === 'SCAN' || raw.endsWith(' SCAN')
  const href = '/markets/?view=' + view.toLowerCase() + (symbol ? '&symbol=' + encodeURIComponent(symbol) : '')
  return {
    symbol,
    view,
    scan,
    label: [symbol, 'Market Lab', view].filter(Boolean).join(' · '),
    href: href + (scan ? '&scan=1' : ''),
    icon: '◩',
  }
}
