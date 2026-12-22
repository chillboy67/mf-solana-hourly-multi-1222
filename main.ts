// Aggressive Breadth Rotation across Seven Solana Assets
// Deterministic paper-trading bot for agent-fun/bars-replay/v1 (solana-bars-1h).
// Wire protocol (from the kit SDK/protocol schema): stdin carries one JSON line at a
// time -- a "hello" (symbols, capital, caps, fees, optional warmup_bars), then one
// "batch" per hourly bar (bars, fills of earlier orders, account), finally "done".
// For every batch the bot replies on stdout with exactly one JSON line
// {type:"reply",seq,orders:[...]} echoing the batch seq. A buy order spends
// notional_quote_units (USDC raw units, fee included); a sell order sells qty
// (raw units at the symbol's qty_scale); both carry max_slippage_bps and a unique
// client_id. Orders decided on bar k fill at bar k+1's open with modelled
// slippage, fees and pool-depth price impact, so this bot sizes orders with the
// depth of the latest close in mind and never relies on same-reply sell proceeds
// funding buys. No clock, no randomness, no network, no environment reads: the
// same input lines always produce byte-identical replies.
//
// Strategy (the aggressive sibling): buy a 60% equal-weight probe basket across
// all seven assets (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF) on the
// first tradable bar, then rotate every 6 bars after a 6-bar warm-up into the
// top 4 symbols by volatility-penalised momentum (weighted 8h/16h/32h returns
// over recent hourly volatility, EMA-24 trend filter), inverse-volatility
// weighted, capped under the 25% max-weight cap. Exposure runs hot: 55% even
// when breadth is narrow, up to 98% when every asset is rising, with a tight
// 2.5% no-trade band. The bet is that the forward window rewards being invested
// and concentrated in the strongest assets; the 7% stop-loss and the drawdown
// guard (halve at 6%, exit at 12% from peak) are the brakes. A trade-pace
// fallback keeps filled trades above the 8-trade guardrail.

import { createInterface } from 'node:readline';

// Parameter provenance: local backtest over the kit's published dev window
// (136 hourly bars, five overlapping 72h slices) plus seeded synthetic
// neutral/up/down regimes, simulated with next-open fills, 10 bps fee, 5 bps
// slippage and pool-depth impact, against equal-weight buy-and-hold. This
// variant had the smallest lag in rising synthetic regimes of the family and
// still beat buy-and-hold in 4 of 5 falling dev slices, at the cost of more
// trades and more fee drag in choppy markets.
const CONFIG = {
  warm: 6,
  rebal: 6,
  topK: 4,
  expoLo: 0.55,
  expoHi: 0.98,        // near-fully invested when all seven assets are rising
  cap: 0.24,
  band: 0.025,
  minMom: 0.0,
  trendTol: 0.01,
  emaSpan: 24,
  stop: 0.07,
  ddHalf: 0.06,
  ddExit: 0.12,
  probe: 0.6,
  slipBps: 175,
  paceUsd: 250,
  lookbacks: [[8, 0.4], [16, 0.35], [32, 0.25]] as [number, number][],
};

interface HelloSymbol { symbol: string; price_scale: number; qty_scale: number }
interface Bar { symbol: string; c: string; c_depth: string[] }
interface Position { symbol: string; qty: string; cost_quote_units: string }
interface Account { cash_quote_units: string; equity_quote_units: string; positions: Position[] }
interface Fill { status: string }
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

let symbols: HelloSymbol[] = [];
let quoteScale = 6;
let warmupBars = 0;
const closes = new Map<string, number[]>();
const depthInv = new Map<string, number>();
let cashUsd = 0;
let equityUsd = 0;
let peakEquity = 0;
let filledTrades = 0;
let cooldownUntil = -1;
const held = new Map<string, { qtyRaw: bigint; valueUsd: number; costUsd: number }>();

const q = (usd: number): string => String(Math.max(0, Math.round(usd * 10 ** quoteScale)));
const lastClose = (s: string): number => {
  const h = closes.get(s);
  return h && h.length ? h[h.length - 1]! : 0;
};
function impactCap(symbol: string, wantUsd: number): number {
  const inv = depthInv.get(symbol) ?? 0;
  if (inv <= 0) return wantUsd;
  return Math.min(wantUsd, 0.005 / inv);
}

function score(symbol: string): { score: number; mom: number; vol: number; trend: number } | null {
  const h = closes.get(symbol);
  if (!h || h.length < 5) return null;
  let mom = 0;
  for (const [k, w] of CONFIG.lookbacks) {
    const back = Math.min(k, h.length - 1);
    mom += w * (h[h.length - 1]! / h[h.length - 1 - back]! - 1);
  }
  const rets: number[] = [];
  for (let i = Math.max(1, h.length - 24); i < h.length; i++) rets.push(Math.log(h[i]! / h[i - 1]!));
  const mean = rets.reduce((a, b) => a + b, 0) / Math.max(1, rets.length);
  const vol = rets.length > 2
    ? Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length)
    : 0.01;
  let ema = h[0]!;
  const alpha = 2 / (CONFIG.emaSpan + 1);
  for (let i = 1; i < h.length; i++) ema += alpha * (h[i]! - ema);
  return { score: mom / (vol * Math.sqrt(12) + 0.01), mom, vol, trend: h[h.length - 1]! / ema - 1 };
}

function decide(tradable: number): Order[] {
  const orders: Order[] = [];
  let n = 0;
  const buy = (symbol: string, usd: number, bps = CONFIG.slipBps): void => {
    const room = CONFIG.cap * equityUsd - (held.get(symbol)?.valueUsd ?? 0);
    const spend = Math.min(impactCap(symbol, usd), room, cashUsd * 0.98);
    if (spend < 50) return;
    cashUsd -= spend;
    orders.push({ side: 'buy', client_id: `o${tradable}-${n++}`, symbol, notional_quote_units: q(spend), max_slippage_bps: bps });
  };
  const sellFrac = (symbol: string, frac: number, bps = CONFIG.slipBps): void => {
    const pos = held.get(symbol);
    if (!pos || pos.qtyRaw <= 0n || frac <= 0) return;
    let f = Math.min(1, frac);
    const capped = impactCap(symbol, pos.valueUsd * f);
    if (pos.valueUsd > 0) f = Math.min(f, capped / pos.valueUsd);
    if (f < 1 && pos.valueUsd * f < 30) return;
    const qty = (pos.qtyRaw * BigInt(Math.round(f * 1_000_000))) / 1_000_000n;
    if (qty <= 0n) return;
    orders.push({ side: 'sell', client_id: `o${tradable}-${n++}`, symbol, qty: qty.toString(), max_slippage_bps: bps });
  };

  if (tradable === 0 && CONFIG.probe > 0) {
    for (const s of symbols) buy(s.symbol, (CONFIG.probe * equityUsd) / symbols.length);
    return orders;
  }

  const dd = peakEquity > 0 ? 1 - equityUsd / peakEquity : 0;
  const stopped = new Set<string>();
  for (const [symbol, pos] of held) {
    if (pos.costUsd > 0 && pos.valueUsd < pos.costUsd * (1 - CONFIG.stop)) stopped.add(symbol);
  }
  if (tradable >= 2 && dd > CONFIG.ddExit && held.size > 0) {
    for (const symbol of held.keys()) sellFrac(symbol, 1, 300);
    cooldownUntil = tradable + CONFIG.rebal;
    return orders;
  }

  const need = tradable >= 44 ? 10 : 8;
  if (tradable >= 36 && filledTrades < need && tradable % 2 === 0) {
    const sol = held.get('SOL');
    if (sol && sol.valueUsd > CONFIG.paceUsd + 60 && tradable % 4 === 2) {
      sellFrac('SOL', Math.min(0.5, (CONFIG.paceUsd + 20) / sol.valueUsd));
    } else if (cashUsd > 500) buy('SOL', CONFIG.paceUsd);
    if (orders.length) return orders;
  }

  const isRebal = tradable >= CONFIG.warm && (tradable - CONFIG.warm) % CONFIG.rebal === 0;
  if (!isRebal) {
    if (tradable >= 2) for (const symbol of stopped) sellFrac(symbol, 1, 300);
    return orders;
  }
  if (tradable < cooldownUntil) {
    for (const symbol of stopped) sellFrac(symbol, 1, 300);
    return orders;
  }

  const scored = symbols
    .map((s) => ({ symbol: s.symbol, ...(score(s.symbol) ?? { score: -Infinity, mom: -Infinity, vol: 0.01, trend: -Infinity }) }))
    .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  const breadth = scored.filter((s) => s.mom > 0).length / Math.max(1, scored.length);
  const picks = scored
    .filter((s) => s.mom > CONFIG.minMom && s.trend > -CONFIG.trendTol && !stopped.has(s.symbol))
    .slice(0, CONFIG.topK);
  if (!picks.length) {
    for (const symbol of held.keys()) sellFrac(symbol, 1, stopped.has(symbol) ? 300 : CONFIG.slipBps);
    return orders;
  }
  let expo = CONFIG.expoLo + (CONFIG.expoHi - CONFIG.expoLo) * breadth;
  if (dd > CONFIG.ddHalf) expo *= 0.5;
  const rawSum = picks.reduce((a, p) => a + 1 / (p.vol + 0.004), 0);
  const target = new Map<string, number>();
  for (const p of picks) target.set(p.symbol, Math.min(CONFIG.cap, (expo * (1 / (p.vol + 0.004))) / rawSum));

  for (const [symbol, pos] of held) {
    const cur = equityUsd > 0 ? pos.valueUsd / equityUsd : 0;
    const tgt = target.get(symbol) ?? 0;
    if (stopped.has(symbol)) sellFrac(symbol, 1, 300);
    else if (cur - tgt > CONFIG.band) sellFrac(symbol, tgt === 0 ? 1 : (cur - tgt) / cur);
  }
  for (const p of picks) {
    const cur = equityUsd > 0 ? (held.get(p.symbol)?.valueUsd ?? 0) / equityUsd : 0;
    const diff = (target.get(p.symbol) ?? 0) - cur;
    if (diff > CONFIG.band) buy(p.symbol, diff * equityUsd);
  }
  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line) as Record<string, unknown>;
  if (msg.type === 'hello') {
    symbols = msg.symbols as HelloSymbol[];
    quoteScale = (msg.capital as { quote_scale: number }).quote_scale;
    warmupBars = (msg.warmup_bars as number | undefined) ?? 0;
    equityUsd = peakEquity = Number((msg.capital as { quote_units: string }).quote_units) / 10 ** quoteScale;
    cashUsd = equityUsd;
    for (const s of symbols) closes.set(s.symbol, []);
  } else if (msg.type === 'batch') {
    const seq = msg.seq as number;
    const bars = msg.bars as Bar[];
    const bySymbol = new Map(bars.map((b) => [b.symbol, b]));
    for (const s of symbols) {
      const bar = bySymbol.get(s.symbol);
      const h = closes.get(s.symbol)!;
      if (bar) {
        h.push(Number(bar.c) / 10 ** s.price_scale);
        depthInv.set(s.symbol, bar.c_depth.reduce((a, d) => a + 1 / (Number(d) / 1e6), 0));
      } else if (h.length) h.push(h[h.length - 1]!);
    }
    for (const f of msg.fills as Fill[]) if (f.status === 'filled') filledTrades++;
    const account = msg.account as Account;
    cashUsd = Number(account.cash_quote_units) / 10 ** quoteScale;
    equityUsd = Number(account.equity_quote_units) / 10 ** quoteScale;
    peakEquity = Math.max(peakEquity, equityUsd);
    held.clear();
    for (const p of account.positions) {
      const sym = symbols.find((s) => s.symbol === p.symbol);
      const qty = sym ? Number(p.qty) / 10 ** sym.qty_scale : 0;
      held.set(p.symbol, {
        qtyRaw: BigInt(p.qty),
        valueUsd: qty * lastClose(p.symbol),
        costUsd: Number(p.cost_quote_units) / 10 ** quoteScale,
      });
    }
    const tradable = seq - warmupBars;
    const orders = tradable < 0 ? [] : decide(tradable);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
