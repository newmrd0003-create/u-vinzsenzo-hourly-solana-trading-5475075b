// Hourly Solana rotation bot (agent-fun/bars-replay/v1, long only, deterministic).
//
// Idea: over a 72-bar final window the plain 24-bar momentum baseline is too slow (it can sit
// in a dead name for a full day) and too narrow (3 names x the 25% weight cap leaves a quarter
// of the book in cash even in a clean uptrend). This bot instead:
//
//   - Scores every symbol each rebalance with a volatility-adjusted blend of 6/12/24-bar log
//     returns (short horizons weighted most, each scaled by 1/sqrt(horizon) so the horizons are
//     comparable, the blend divided by recent hourly volatility). A fast move in a calm name
//     outranks the same move in a name that whipsaws hourly.
//   - Filters for trend: a name is only eligible with a positive score and its close at/above
//     its trailing mean (up to 24 bars), unless the last 6 bars are strongly up. If nothing is
//     eligible the book goes to cash, which is how it beats buy-and-hold in a falling window.
//   - Sizes exposure by market regime: the median 12-bar return across the universe decides
//     whether it holds 4, 3 or 2 names (each capped just under hello's max_weight_bps), so a
//     broad selloff shrinks the book instead of rotating into the least-bad loser at full size.
//   - Rebalances every 8 bars (first one as soon as 6 bars of history exist, or on the first
//     tradable bar after a warm-up), with an 18% incumbency bonus in the ranking so a held name
//     is not churned out for a marginally better score: round trips cost fee + slippage +
//     pool impact, so turnover has to earn its keep. Weights are tilted mildly toward the
//     higher scores and trimmed/topped-up back toward target when they drift.
//   - Watches every bar between rebalances for exits: a position down 8% from cost, or one that
//     was up at least 6% and has since given back 7% from its peak value ratio, is sold in full
//     and banned from re-entry for 12 bars. That caps single-name damage well inside the 25%
//     drawdown guardrail without reacting to ordinary hourly noise.
//   - Sells settle before buys: a rebalance that sells anything sends its buys on the next bar
//     with the proceeds in cash (a sell never funds a same-reply buy). Orders respect every cap
//     in hello (open positions, orders per bar, weight, min notional) and carry a 6% slippage
//     bound (10% on stop exits, where getting out matters more than the last tick).
//
// No clock, no randomness, no environment: identical bars in, identical orders out.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 8;
const MIN_HISTORY = 6;
const MAX_NAMES = 4;
const LOOKBACKS: readonly (readonly [number, number])[] = [[6, 0.45], [12, 0.35], [24, 0.2]];
const INCUMBENCY_BONUS = 1.18;
const HARD_STOP = -0.08;
const TRAIL_ARM = 1.06;
const TRAIL_GIVEBACK = 0.93;
const STOP_BAN_BARS = 12;
const BUY_SLIPPAGE_BPS = 600;
const STOP_SLIPPAGE_BPS = 1000;

/** Latest close per symbol for every batch so far (null before its first bar), indexed by seq. */
const closes = new Map<string, (number | null)[]>();
/** Best value/cost ratio seen for each open position, for the trailing exit. */
const peakRatio = new Map<string, number>();
/** Symbol -> first seq it may be bought again after a stop exit. */
const bannedUntil = new Map<string, number>();
let nextRebalance = MIN_HISTORY;
/** Target weights (bps of equity) chosen on a selling rebalance bar, bought on the next bar. */
let pending: { symbol: string; bps: number }[] | null = null;

function logReturn(symbol: string, horizon: number): number | null {
  const series = closes.get(symbol);
  if (series === undefined || series.length <= horizon) return null;
  const now = series[series.length - 1];
  const then = series[series.length - 1 - horizon];
  if (now === null || now === undefined || then === null || then === undefined || now <= 0 || then <= 0) return null;
  return Math.log(now / then);
}

/** Stdev of the last up-to-24 hourly log returns; floored so a dead-flat name cannot explode the score. */
function hourlyVol(symbol: string): number {
  const series = closes.get(symbol) ?? [];
  const rets: number[] = [];
  for (let i = Math.max(1, series.length - 24); i < series.length; i++) {
    const a = series[i - 1];
    const b = series[i];
    if (a !== null && a !== undefined && b !== null && b !== undefined && a > 0 && b > 0) rets.push(Math.log(b / a));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((s, r) => s + r, 0) / rets.length;
  const variance = rets.reduce((s, r) => s + (r - mean) * (r - mean), 0) / rets.length;
  return Math.min(0.05, Math.max(0.004, Math.sqrt(variance)));
}

/** Trailing mean of the last up-to-24 closes, or null with no closes at all. */
function trailingMean(symbol: string): number | null {
  const series = (closes.get(symbol) ?? []).filter((c): c is number => c !== null && c !== undefined);
  if (series.length === 0) return null;
  const window = series.slice(-24);
  return window.reduce((s, c) => s + c, 0) / window.length;
}

interface Scored { symbol: string; score: number; rankScore: number }

/** Eligible symbols, best first: positive blended momentum, trend filter passed, not stop-banned. */
function rankUniverse(state: BarsState, seq: number): Scored[] {
  const scored: Scored[] = [];
  for (const { symbol } of state.hello.symbols) {
    if ((bannedUntil.get(symbol) ?? -1) > seq) continue;
    if (state.close(symbol) === null) continue;
    let blend = 0;
    let weight = 0;
    for (const [horizon, w] of LOOKBACKS) {
      const r = logReturn(symbol, horizon);
      if (r === null) continue;
      blend += (w * r) / Math.sqrt(horizon);
      weight += w;
    }
    if (weight === 0) continue;
    const score = blend / weight / (hourlyVol(symbol) + 0.006);
    if (score <= 0) continue;
    const series = closes.get(symbol) ?? [];
    const last = series[series.length - 1];
    const mean = trailingMean(symbol);
    const fast = logReturn(symbol, 6) ?? 0;
    const inTrend = last !== null && last !== undefined && mean !== null && last >= mean * 0.995;
    if (!inTrend && fast <= 0.005) continue;
    const held = state.positions.has(symbol);
    scored.push({ symbol, score, rankScore: held ? score * INCUMBENCY_BONUS : score });
  }
  scored.sort((a, b) => (b.rankScore - a.rankScore) || (a.symbol < b.symbol ? -1 : 1));
  return scored;
}

/** How many names to hold: 4 normally, fewer when the median name is falling over 12 bars. */
function slotCount(state: BarsState): number {
  const medians: number[] = [];
  for (const { symbol } of state.hello.symbols) {
    const r = logReturn(symbol, 12) ?? logReturn(symbol, 6);
    if (r !== null) medians.push(r);
  }
  medians.sort((a, b) => a - b);
  const median = medians.length === 0 ? 0 : medians[Math.floor(medians.length / 2)]!;
  const byRegime = median < -0.04 ? 2 : median < -0.015 ? 3 : MAX_NAMES;
  return Math.max(1, Math.min(byRegime, state.hello.caps.max_open_positions, state.hello.caps.max_orders_per_bar));
}

/** Target weight per chosen name in bps: near-equal, mildly tilted to score, under the weight cap. */
function targetWeights(state: BarsState, chosen: Scored[]): { symbol: string; bps: number }[] {
  if (chosen.length === 0) return [];
  const capBps = Math.min(state.hello.caps.max_weight_bps - 100, Math.floor(9600 / chosen.length));
  const avgScore = chosen.reduce((s, c) => s + c.score, 0) / chosen.length;
  return chosen.map((c) => {
    const tilt = avgScore > 0 ? 0.75 + 0.25 * (c.score / avgScore) : 1;
    const bps = Math.max(1000, Math.min(capBps, Math.round(capBps * tilt)));
    return { symbol: c.symbol, bps };
  });
}

/** Buys that move each target name toward its weight, funded from cash on hand, caps respected. */
function buysToward(state: BarsState, targets: readonly { symbol: string; bps: number }[], seq: number): BuyInput[] {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const room = state.hello.caps.max_open_positions - state.positions.size;
  const wanted: { symbol: string; amount: bigint }[] = [];
  let newNames = 0;
  for (const t of targets) {
    if ((bannedUntil.get(t.symbol) ?? -1) > seq) continue;
    const held = state.positions.get(t.symbol);
    if (held === undefined) {
      if (newNames >= room) continue;
      newNames++;
    }
    const desired = (state.equity * BigInt(t.bps)) / BPS;
    const current = held === undefined ? 0n : state.value(t.symbol, held.qty);
    let amount = desired - current;
    // Ignore dust top-ups: below 1.5% of equity the fee+impact eats the point of the trade.
    if (amount < minNotional || amount * 1000n < state.equity * 15n) continue;
    const weightRoom = (state.weightRoom(t.symbol) * 98n) / 100n;
    if (amount > weightRoom) amount = weightRoom;
    if (amount >= minNotional) wanted.push({ symbol: t.symbol, amount });
  }
  const total = wanted.reduce((s, w) => s + w.amount, 0n);
  const spendable = (state.cash * 99n) / 100n;
  const orders: BuyInput[] = [];
  for (const w of wanted) {
    const amount = total > spendable && total > 0n ? (w.amount * spendable) / total : w.amount;
    if (amount >= minNotional) {
      orders.push({ side: 'buy', symbol: w.symbol, notional_quote_units: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
    }
  }
  return orders;
}

/** Full exits for positions that hit the hard stop or gave back too much from their peak. */
function stopExits(state: BarsState, seq: number): SellInput[] {
  const exits: SellInput[] = [];
  for (const [symbol, pos] of state.positions) {
    if (pos.cost === 0n) continue;
    const ratio = Number(state.value(symbol, pos.qty)) / Number(pos.cost);
    const peak = Math.max(peakRatio.get(symbol) ?? ratio, ratio);
    peakRatio.set(symbol, peak);
    const hardStop = ratio - 1 <= HARD_STOP;
    const trailing = peak >= TRAIL_ARM && ratio <= peak * TRAIL_GIVEBACK;
    if (hardStop || trailing) {
      exits.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: STOP_SLIPPAGE_BPS });
      bannedUntil.set(symbol, seq + STOP_BAN_BARS);
      peakRatio.delete(symbol);
    }
  }
  for (const symbol of [...peakRatio.keys()]) {
    if (!state.positions.has(symbol)) peakRatio.delete(symbol);
  }
  return exits;
}

await runBars({
  onHello(state) {
    nextRebalance = Math.max(MIN_HISTORY, state.warmupBars);
  },
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const series = closes.get(symbol) ?? [];
      const close = state.close(symbol);
      series.push(close === null ? null : Number(close));
      closes.set(symbol, series);
    }
    if (state.warmingUp) return [];

    const seq = batch.seq;
    const maxOrders = state.hello.caps.max_orders_per_bar;
    const stops = stopExits(state, seq);
    const stopped = new Set(stops.map((s) => s.symbol));

    // A selling rebalance last bar left buys for this bar, now that proceeds are cash.
    if (pending !== null) {
      const targets = pending.filter((t) => !stopped.has(t.symbol));
      pending = null;
      return [...stops, ...buysToward(state, targets, seq)].slice(0, maxOrders);
    }
    if (seq < nextRebalance) {
      // Stops just emptied the book mid-cycle: pull the next look-in closer (4 bars) so a
      // rebound is not watched from cash for the rest of the 8-bar cycle.
      if (stops.length > 0 && stops.length >= state.positions.size) {
        nextRebalance = Math.min(nextRebalance, seq + 4);
      }
      return stops.slice(0, maxOrders);
    }

    const chosen = rankUniverse(state, seq)
      .filter((c) => !stopped.has(c.symbol))
      .slice(0, slotCount(state));
    const targets = targetWeights(state, chosen);
    // Flat or nearly flat: look again in 4 bars instead of waiting out the full cycle, so a
    // rebound after a cash exit is not missed for most of a day.
    nextRebalance = seq + (targets.length === 0 ? 4 : REBALANCE_EVERY);

    const targetBySymbol = new Map(targets.map((t) => [t.symbol, t.bps]));
    const sells: SellInput[] = [...stops];
    for (const [symbol, pos] of state.positions) {
      if (stopped.has(symbol)) continue;
      const bps = targetBySymbol.get(symbol);
      if (bps === undefined) {
        sells.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: BUY_SLIPPAGE_BPS });
        peakRatio.delete(symbol);
        continue;
      }
      // Trim a name that drifted well above target; the cash funds next bar's top-ups.
      const desired = (state.equity * BigInt(bps)) / BPS;
      const current = state.value(symbol, pos.qty);
      const excess = current - desired;
      if (current > 0n && excess * 1000n > state.equity * 25n && excess * 100n > desired * 12n) {
        const qty = (pos.qty * excess) / current;
        if (qty > 0n) sells.push({ side: 'sell', symbol, qty, max_slippage_bps: BUY_SLIPPAGE_BPS });
      }
    }
    if (sells.length > 0) {
      pending = targets;
      return sells.slice(0, maxOrders) as OrderInput[];
    }
    return buysToward(state, targets, seq).slice(0, maxOrders);
  },
});
