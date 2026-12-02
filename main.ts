// Trend Ladder Rider — a 60-bar trend-riding bot for four tokenized stocks (NVDAX, QQQX, SPYX, TSLAX).
//
// Idea: on 1-minute bars the four xStocks mostly drift sideways and only rarely break into a
// sustained directional move (a few dozen bps over an hour). Frequent trading loses to the ~42 bps
// round-trip cost (10 bps fee + 5 bps slippage each way, plus pool impact), so this bot trades
// rarely and only when a move is already proven, then manages the ride in tranches:
//
//   1. Core ride ("trend"): when an asset's close is up >= 100 bps over the last 60 bars and the
//      last 15 bars agree (r15 >= 0), buy 35% of equity. A second tranche ("add-on", +20% of
//      equity) is added once the position is up 60 bps. The exit is a ladder: sell 1/3 at +100 bps,
//      half of the rest at +200 bps, and let the remainder ride a trailing stop 100 bps below its
//      peak close, or out when the 60-bar return turns below -25 bps, or a 150 bps stop.
//   2. Leader-follower ("follow"): when any asset is leading (r60 >= 100 bps), a second asset
//      whose own r60 is 50-99 bps joins with a small 10% stake and a quick take-profit/stop
//      (+60/-50 bps, 80 bps trail, 240-bar cap). Market-wide moves in these names travel together,
//      so the follower rides the same wave at a lower entry bar.
//   3. Weak follow ("weak"): same idea one notch lower (r60 35-49 bps), 5% stake, +50/-40 bps.
//   4. Dip ("dip"): a sharp 30-bar drop (>= 80 bps) that has started to bounce (5-bar return
//      >= +25 bps) with real volatility behind it (ATR >= 2.5 bps) is bought small (20%) for a
//      quick +60 bps, -80 bps stop, 180-bar cap.
//   5. Activity floor: the guardrail needs >= 20 filled orders. If fills are scarce late in the
//      window (fewer than 10 by bar 900, fewer than 15 by bar 1200) the follower bar is loosened
//      (r60 40, then 35; dip 70 bps), so a quiet day still produces enough trades. The floor is
//      dormant on a normal day.
//
// Nothing here reads the clock, the environment, or any randomness: every decision is a pure
// function of the bars the harness has sent, in fixed universe order, so two runs on the same
// data produce the same orders byte for byte.

import { BPS, runBars, type BarsState, type Batch, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
const WINDOW_BARS = 1440;
const MAX_SLIPPAGE_BPS = 100;
const MIN_NOTIONAL = 1_000_000n; // 1 USDC, in micro-USDC

// --- core ride ---
const ENTRY_R60_BPS = 100;
const ENTRY_R15_BPS = 0;
const TRAIL_BPS = 100;
const EXIT_R60_BPS = -25;
const STOP_BPS = 150;
const TP_LADDER_BPS = [100, 200];
const LADDER_DIV = 3n;
const STAKE1_BPS = 3500;
const STAKE2_BPS = 2000;
const ADD_ON_BPS = 60;
const MAX_HOLD_BARS = 720;
// --- dip ---
const DIP_R30_BPS = 80;
const DIP_BOUNCE_BPS = 25;
const DIP_MIN_ATR_BPS = 2.5;
const DIP_STAKE_BPS = 2000;
const DIP_TP_BPS = 60;
const DIP_TRAIL_BPS = 60;
const DIP_STOP_BPS = 80;
const DIP_MAX_HOLD_BARS = 180;
// --- follower ---
const FOLLOW_R60_BPS = 50;
const FOLLOW_R15_BPS = 0;
const FOLLOW_STAKE_BPS = 1000;
const FOLLOW_TP_BPS = 60;
const FOLLOW_TRAIL_BPS = 80;
const FOLLOW_STOP_BPS = 50;
const FOLLOW_MAX_HOLD_BARS = 240;
// --- weak follower ---
const WEAK_R60_BPS = 35;
const WEAK_STAKE_BPS = 500;
const WEAK_TP_BPS = 50;
const WEAK_TRAIL_BPS = 50;
const WEAK_STOP_BPS = 40;
const WEAK_MAX_HOLD_BARS = 120;
// --- housekeeping ---
const COOLDOWN_BARS = 10;
const ENTRY_CUTOFF_BARS = 60;
const EMA_SPAN = 20;
const ATR_SPAN = 14;

type Kind = 'trend' | 'follow' | 'weak' | 'dip';

interface Series {
  closes: number[];
  ema: number | null;
  atr: number | null;
  trs: number[];
  prevC: number | null;
}

interface Ride {
  kind: Kind;
  entryBar: number;
  peakClose: number;
  stage: number;
  added: boolean;
}

const series = new Map<string, Series>();
const rides = new Map<string, Ride>();
const lastExit = new Map<string, number>();
const sent = new Map<string, { bar: number; kind: Kind | 'sell' | 'trend-add' }>();
let fills = 0;

function getSeries(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { closes: [], ema: null, atr: null, trs: [], prevC: null };
    series.set(symbol, s);
  }
  return s;
}

function pushBar(s: Series, bar: { o: string; h: string; l: string; c: string }): void {
  const c = Number(bar.c);
  const h = Number(bar.h);
  const l = Number(bar.l);
  s.closes.push(c);
  if (s.ema === null) s.ema = c;
  else s.ema += (2 / (EMA_SPAN + 1)) * (c - s.ema);
  if (s.prevC !== null) {
    const tr = Math.max(h - l, Math.abs(h - s.prevC), Math.abs(l - s.prevC));
    if (s.atr === null) {
      s.trs.push(tr);
      if (s.trs.length === ATR_SPAN) s.atr = s.trs.reduce((a, x) => a + x, 0) / ATR_SPAN;
    } else {
      s.atr = (s.atr * (ATR_SPAN - 1) + tr) / ATR_SPAN;
    }
  }
  s.prevC = c;
}

function retBps(closes: number[], back: number): number {
  if (closes.length <= back) return -1e9;
  const c = closes[closes.length - 1];
  const then = closes[closes.length - 1 - back];
  return (c / then - 1) * 10000;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Count this batch's fills (own orders only; the harness's _flatten_ closes are excluded).
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) fills++;
    }
    for (const bar of batch.bars) pushBar(getSeries(bar.symbol), bar);
    if (state.warmingUp) return [];

    const seq = batch.seq;
    const barsLeft = WINDOW_BARS - 1 - seq;

    // Per-symbol 60/30/15/5-bar returns and ATR, from closes so far.
    const stats = new Map<string, { c: number; r60: number; r30: number; r15: number; r5: number; atrBps: number }>();
    for (const symbol of SYMBOLS) {
      const s = series.get(symbol);
      if (s === undefined || s.closes.length === 0) continue;
      const c = s.closes[s.closes.length - 1];
      stats.set(symbol, {
        c,
        r60: retBps(s.closes, 60),
        r30: retBps(s.closes, 30),
        r15: retBps(s.closes, 15),
        r5: retBps(s.closes, 5),
        atrBps: s.atr !== null && c > 0 ? (s.atr / c) * 10000 : 0,
      });
    }
    const leader = [...stats.values()].some((st) => st.r60 >= ENTRY_R60_BPS && st.r15 >= 0);

    // Activity floor: loosen the follower/dip bars late if fills are scarce.
    let followR60 = FOLLOW_R60_BPS;
    let dipR30 = DIP_R30_BPS;
    if (seq >= 900 && fills < 10) followR60 = 40;
    if (seq >= 1200 && fills < 15) {
      followR60 = 35;
      dipR30 = 70;
    }

    const orders: OrderInput[] = [];
    let cashLeft = state.cash;
    for (const symbol of SYMBOLS) {
      const st = stats.get(symbol);
      if (st === undefined) continue;
      const pos = state.positions.get(symbol);
      const c = st.c;

      if (pos !== undefined && !rides.has(symbol)) {
        const kind = sent.get(symbol)?.kind;
        rides.set(symbol, {
          kind: kind === 'follow' || kind === 'weak' || kind === 'dip' ? kind : 'trend',
          entryBar: seq,
          peakClose: c,
          stage: 0,
          added: false,
        });
      }
      if (pos === undefined && rides.has(symbol)) {
        lastExit.set(symbol, seq);
        rides.delete(symbol);
      }
      const sentRec = sent.get(symbol);
      if (sentRec !== undefined && seq - sentRec.bar > 2) sent.delete(symbol);

      if ((series.get(symbol)?.closes.length ?? 0) <= 61) continue;

      if (pos === undefined) {
        if (sent.has(symbol)) continue;
        if (barsLeft < ENTRY_CUTOFF_BARS) continue;
        const last = lastExit.get(symbol);
        if (last !== undefined && seq - last < COOLDOWN_BARS) continue;
        const buy = (stakeBps: number, kind: Kind): boolean => {
          let stake = (state.equity * BigInt(stakeBps)) / BPS;
          if (stake > cashLeft) stake = cashLeft;
          const room = state.weightRoom(symbol);
          if (stake > room) stake = room;
          if (stake < MIN_NOTIONAL) return false;
          orders.push({ side: 'buy', symbol, notional_quote_units: stake, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput);
          sent.set(symbol, { bar: seq, kind });
          cashLeft -= stake;
          return true;
        };
        // Core ride: a proven 60-bar move, confirmed by the last 15 bars.
        if (st.r60 >= ENTRY_R60_BPS && st.r15 >= ENTRY_R15_BPS) {
          if (buy(STAKE1_BPS, 'trend')) continue;
        }
        // Follower: a leader is running and this name is joining the same wave.
        if (leader && st.r60 >= followR60 && st.r60 < ENTRY_R60_BPS && st.r15 >= FOLLOW_R15_BPS) {
          if (buy(FOLLOW_STAKE_BPS, 'follow')) continue;
        }
        // Weak follower: one notch lower, tiny stake.
        if (leader && st.r60 >= WEAK_R60_BPS && st.r60 < followR60 && st.r15 >= 0) {
          if (buy(WEAK_STAKE_BPS, 'weak')) continue;
        }
        // Dip: a sharp 30-bar drop that has started to bounce, with real volatility.
        if (st.r30 <= -dipR30 && st.r5 >= DIP_BOUNCE_BPS && st.atrBps >= DIP_MIN_ATR_BPS) {
          buy(DIP_STAKE_BPS, 'dip');
        }
      } else {
        const ride = rides.get(symbol);
        if (ride === undefined) continue;
        if (c > ride.peakClose) ride.peakClose = c;
        const value = state.value(symbol, pos.qty);
        const ratio = Number(value) / Number(pos.cost);
        const kind = ride.kind;
        const isTrend = kind === 'trend';
        let trailBps: number;
        let stopBps: number;
        let maxHold: number;
        let tpBps: number;
        if (kind === 'dip') {
          trailBps = DIP_TRAIL_BPS;
          stopBps = DIP_STOP_BPS;
          maxHold = DIP_MAX_HOLD_BARS;
          tpBps = DIP_TP_BPS;
        } else if (kind === 'follow') {
          trailBps = FOLLOW_TRAIL_BPS;
          stopBps = FOLLOW_STOP_BPS;
          maxHold = FOLLOW_MAX_HOLD_BARS;
          tpBps = FOLLOW_TP_BPS;
        } else if (kind === 'weak') {
          trailBps = WEAK_TRAIL_BPS;
          stopBps = WEAK_STOP_BPS;
          maxHold = WEAK_MAX_HOLD_BARS;
          tpBps = WEAK_TP_BPS;
        } else {
          trailBps = TRAIL_BPS;
          stopBps = STOP_BPS;
          maxHold = MAX_HOLD_BARS;
          tpBps = 0;
        }
        const trailStop = ride.peakClose * (1 - trailBps / 10000);
        // Add-on tranche while the trend strengthens.
        if (isTrend && !ride.added && ratio >= 1 + ADD_ON_BPS / 10000 && !sent.has(symbol)) {
          let stake = (state.equity * BigInt(STAKE2_BPS)) / BPS;
          if (stake > cashLeft) stake = cashLeft;
          const room = state.weightRoom(symbol);
          if (stake > room) stake = room;
          if (stake >= MIN_NOTIONAL) {
            orders.push({ side: 'buy', symbol, notional_quote_units: stake, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput);
            sent.set(symbol, { bar: seq, kind: 'trend-add' });
            ride.added = true;
            cashLeft -= stake;
            continue;
          }
        }
        let sellQty = 0n;
        if (!isTrend) {
          if (ratio >= 1 + tpBps / 10000 || ratio <= 1 - stopBps / 10000 || seq - ride.entryBar > maxHold || c < trailStop) {
            sellQty = pos.qty;
          }
        } else {
          if (ride.stage < TP_LADDER_BPS.length && ratio >= 1 + TP_LADDER_BPS[ride.stage] / 10000) {
            sellQty = ride.stage === 0 ? pos.qty / LADDER_DIV : pos.qty / 2n;
            ride.stage++;
          } else if (c < trailStop || st.r60 < EXIT_R60_BPS || ratio <= 1 - stopBps / 10000 || seq - ride.entryBar > maxHold) {
            sellQty = pos.qty;
          }
        }
        if (sellQty > 0n && !sent.has(symbol)) {
          orders.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput);
          sent.set(symbol, { bar: seq, kind: 'sell' });
        }
      }
    }
    return orders;
  },
});
