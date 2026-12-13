// Concentrated dip-reload pyramid for the pump.fun paper replay (agent-fun/replay/v2).
//
// Idea, distilled from earlier entries in this family: broad momentum books bled fees and a
// timid probe book made nothing, while the entries that finished green concentrated on a few
// confirmed runners and pyramided into strength toward graduation. So this bot is picky and
// top-heavy:
//
//   Entry  - only a curve that already proved demand over a long lookback (real SOL reserve at
//            least minGrowth times its level longWin slots ago, heavy net inflow and many
//            distinct buyers over flowWin slots, price well above the lookback start) AND is
//            currently on a pullback (price between dipLow and dipHigh of the lookback high,
//            recent flow no longer collapsing). Buying the dip of a proven run, not the spike.
//   Sizing - first buy initialSol, then pyramid adds of addSol, each only after price steps
//            addStep above the previous add and recent flow is not negative, up to stakeSol
//            per coin. Every order is also clipped by the harness cap of 1% of real reserve,
//            so size naturally scales with how much real SOL the curve already holds.
//            At most maxMain main positions and maxExposureSol at cost at once: concentration
//            over diversification, because curve fees (~1.25% a side) punish spreading thin.
//   Exit   - hard stop at -stopLoss of cost, a wide trailing stop (arms at +trailArm, exits on
//            a trailDrop fall from peak value) so a graduation ride is not shaken out early,
//            a flow-fade exit when net outflow over fadeWin is heavy, and a stale exit that
//            recycles capital from positions going nowhere. Near graduation (real reserve at
//            least rideRqSol) the fade/stale/max-hold exits are suspended: ride it out, the
//            replay closes the position when the curve completes.
//   Probes - the guardrail needs a >=0.01 SOL round trip on >=20 coins. Tiny probeSol round
//            trips on liquid curves, paced by block time to reach targetCoins distinct coins
//            well before the window ends, sold as soon as the buy lands. Main positions count
//            toward the same total, so probes only fill the gap.
//
// Deterministic: no clock, no randomness, iteration only over insertion-ordered maps fed by
// the batch stream; ties break on the mint string. Paper only: orders are replies to the
// harness, nothing here touches a wallet or the network.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  longWin: number;
  flowWin: number;
  recentWin: number;
  minGrowth: number;
  minNetFlow: number;
  minBuys: number;
  minBuyers: number;
  minPriceUpLong: number;
  dipLow: number;
  dipHigh: number;
  maxBuyerShare: number;
  minRecentNet: number;
  minRqSol: number;
  maxRqSol: number;
  initialSol: number;
  addSol: number;
  stakeSol: number;
  addStep: number;
  addCooldownSlots: number;
  addIfUp: number;
  minBuySol: number;
  buySlipBps: number;
  stopLoss: number;
  trailArm: number;
  trailDrop: number;
  fadeWin: number;
  fadeNetSol: number;
  staleSlots: number;
  maxHoldSlots: number;
  holdIfUp: number;
  rideRqSol: number;
  cooldownSlots: number;
  maxEntries: number;
  maxMain: number;
  maxExposureSol: number;
  probeSol: number;
  targetCoins: number;
  paceSecs: number;
  noNewMainAfterSecs: number;
}

export const PARAMS: Params = {
  longWin: 200,
  flowWin: 100,
  recentWin: 30,
  minGrowth: 1.5,
  minNetFlow: 0.8,
  minBuys: 6,
  minBuyers: 5,
  minPriceUpLong: 0.2,
  dipLow: 0.7,
  dipHigh: 0.9,
  maxBuyerShare: 0.45,
  minRecentNet: 0.2,
  minRqSol: 2,
  maxRqSol: 50,
  initialSol: 0.15,
  addSol: 0.3,
  stakeSol: 2.0,
  addStep: 0.10,
  addCooldownSlots: 100,
  addIfUp: 0.10,
  minBuySol: 0.04,
  buySlipBps: 2500,
  stopLoss: 0.30,
  trailArm: 0.4,
  trailDrop: 0.3,
  fadeWin: 120,
  fadeNetSol: 1.0,
  staleSlots: 1800,
  maxHoldSlots: 4500,
  holdIfUp: 0.5,
  rideRqSol: 50,
  cooldownSlots: 600,
  maxEntries: 2,
  maxMain: 3,
  maxExposureSol: 7.5,
  probeSol: 0.02,
  targetCoins: 23,
  paceSecs: 12600,
  noNewMainAfterSecs: 90000,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
  rq: number;
}

interface Tape {
  trades: Trade[];
  entries: number;
  lastExitSlot: number;
  lastTradeSlot: number;
}

interface Held {
  openedSlot: number;
  invested: number;
  peakValue: number;
  lastValue: number;
  lastAddPrice: number;
  lastAddSlot: number;
  filled: boolean;
  exiting: boolean;
}

interface Sent {
  mint: Pubkey;
  amount: number;
  kind: 'main' | 'probe';
}

export function createStrategy(p: Params = PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Set<Pubkey>();
  const sent = new Map<string, Sent>();
  const boughtCoins = new Set<Pubkey>();
  const roundTripCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  let orderSeq = 0;
  const keepSlots = p.longWin + 60;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { trades: [], entries: 0, lastExitSlot: -1e12, lastTradeSlot: -1 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net recorded SOL (buys minus sells) over the last w slots of a tape. */
  const flowNet = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /**
   * Entry score for a curve at slot `now`, or -1 when it does not qualify. Higher is a
   * stronger proven run: mostly net inflow, with a bonus for breadth of buyers.
   */
  const entryScore = (t: Tape, now: number, rqSol: number, priceNow: number): number => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return -1;
    // Base point: the last recorded trade at or before the long lookback horizon.
    let base: Trade | null = null;
    let high = 0;
    for (const tr of t.trades) {
      if (tr.slot <= now - p.longWin) base = tr;
      else if (tr.price > high) high = tr.price;
    }
    if (base === null || base.rq < 0.2 || high <= 0) return -1;
    if (rqSol < base.rq * p.minGrowth) return -1;
    if (priceNow < base.price * (1 + p.minPriceUpLong)) return -1;
    const dipRatio = priceNow / high;
    if (dipRatio < p.dipLow || dipRatio > p.dipHigh) return -1;
    // Flow window: net inflow, buy count, distinct buyers, concentration.
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    const byUser = new Map<string, number>();
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - p.flowWin) break;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else sellSol += tr.sol;
    }
    const net = buySol - sellSol;
    if (net < p.minNetFlow || buys < p.minBuys || byUser.size < p.minBuyers) return -1;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (buySol <= 0 || top > p.maxBuyerShare * buySol) return -1;
    // The dip must be stabilising, not a collapse in progress.
    if (flowNet(t, now, p.recentWin) < p.minRecentNet) return -1;
    return net + byUser.size * 0.1;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      const orderCap = state.hello.caps.max_orders_per_batch;
      const orders: OrderInput[] = [];

      // Fills: track guardrail round trips and unwind bookkeeping for buys that never landed.
      for (const f of batch.fills) {
        const mine = sent.get(f.client_id);
        if (mine !== undefined) sent.delete(f.client_id);
        if (f.client_id.startsWith('_')) {
          if (f.side === 'sell' && boughtCoins.has(f.mint)) roundTripCoins.add(f.mint);
          continue;
        }
        if (f.status === 'filled') {
          if (f.side === 'buy') {
            if (Number(f.quote_lamports) / LAMPORTS >= 0.01) boughtCoins.add(f.mint);
            const h = held.get(f.mint);
            if (h !== undefined) h.filled = true;
          } else if (boughtCoins.has(f.mint)) roundTripCoins.add(f.mint);
        } else if (mine !== undefined && mine.kind === 'main') {
          const h = held.get(mine.mint);
          if (h !== undefined) {
            h.invested -= mine.amount;
            if (!h.filled && h.invested <= 0.0001 && !state.positions.has(mine.mint)) {
              held.delete(mine.mint);
              tapeOf(mine.mint).entries--;
            }
          }
        } else if (mine !== undefined && mine.kind === 'probe' && !state.positions.has(mine.mint)) {
          probes.delete(mine.mint);
        }
      }

      // Fold this batch's trades into tapes.
      const traded = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event !== 'TradeEvent') continue;
        const t = tapeOf(e.mint);
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(e.sol_amount) / LAMPORTS,
          user: e.user,
          price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          rq: Number(e.real_quote_reserves) / LAMPORTS,
        });
        t.lastTradeSlot = e.slot;
        traded.add(e.mint);
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keepSlots) cut++;
        // Keep one trade at or before the horizon as the growth base point.
        if (cut > 1) t.trades.splice(0, cut - 1);
      }
      // Occasionally forget dead tapes so memory stays flat over a long window.
      if (batch.seq % 2000 === 1999) {
        for (const [mint, t] of tapes) {
          if (!held.has(mint) && !probes.has(mint) && now - t.lastTradeSlot > keepSlots * 2) tapes.delete(mint);
        }
      }

      const pendingMints = new Set<Pubkey>();
      const sellPending = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        pendingMints.add(po.order.mint);
        if (po.order.side === 'sell') sellPending.add(po.order.mint);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const elapsed = firstTime !== null && lastTime !== null ? lastTime - firstTime : 0;

      // Exits first: free the position slots before considering anything new.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingMints.has(mint)) {
            held.delete(mint);
            if (h.filled) tapeOf(mint).lastExitSlot = now;
          }
          continue;
        }
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const rqSol = (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const riding = rqSol >= p.rideRqSol;
        const age = now - h.openedSlot;
        let exit = h.exiting;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trailDrop)) exit = true;
        if (!exit && !riding && flowNet(tapeOf(mint), now, p.fadeWin) < -p.fadeNetSol && value < cost * 1.3) exit = true;
        if (!exit && !riding && age > p.staleSlots && value < cost * 1.05) exit = true;
        if (!exit && !riding && age > p.maxHoldSlots && value < cost * (1 + p.holdIfUp)) exit = true;
        if (!exit || sellPending.has(mint) || orders.length >= orderCap) continue;
        h.exiting = true;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probes sell the moment their buy has landed.
      for (const mint of probes) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingMints.has(mint)) probes.delete(mint);
          continue;
        }
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete || pendingMints.has(mint)) continue;
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Buys: pyramid adds for held runners, then fresh entries ranked by score.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      const sendBuy = (mint: Pubkey, want: number, kind: 'main' | 'probe'): number => {
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure, free - tx);
        if (kind === 'probe') amount = Math.min(capSol, want, free - tx);
        if (amount < (kind === 'probe' ? p.probeSol * 0.99 : p.minBuySol)) return 0;
        const clientId = `b${++orderSeq}`;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: p.buySlipBps,
          client_id: clientId,
        });
        sent.set(clientId, { mint, amount, kind });
        free -= amount + tx;
        if (kind === 'main') exposure += amount;
        return amount;
      };

      for (const [mint, h] of held) {
        if (orders.length >= orderCap) break;
        if (h.exiting || !h.filled || pendingMints.has(mint)) continue;
        if (h.invested >= p.stakeSol - p.minBuySol) continue;
        const curve = state.curves.get(mint);
        const pos = state.positions.get(mint);
        if (curve === undefined || curve.complete || pos === undefined) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        if (price < h.lastAddPrice * (1 + p.addStep)) continue;
        if (now - h.lastAddSlot < p.addCooldownSlots) continue;
        if (h.lastValue < Number(pos.cost_lamports) / LAMPORTS * (1 + p.addIfUp)) continue;
        if (flowNet(tapeOf(mint), now, p.recentWin) < -0.2) continue;
        const amount = sendBuy(mint, Math.min(p.addSol, p.stakeSol - h.invested), 'main');
        if (amount > 0) {
          h.invested += amount;
          h.lastAddPrice = price;
          h.lastAddSlot = now;
        }
      }

      if (held.size < p.maxMain && elapsed <= p.noNewMainAfterSecs) {
        const candidates: { mint: Pubkey; score: number; price: number }[] = [];
        for (const mint of traded) {
          if (held.has(mint) || probes.has(mint) || pendingMints.has(mint)) continue;
          const t = tapes.get(mint)!;
          if (t.entries >= p.maxEntries || now - t.lastExitSlot < p.cooldownSlots) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
          const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
          const score = entryScore(t, now, rqSol, price);
          if (score >= 0) candidates.push({ mint, score, price });
        }
        candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
        for (const c of candidates) {
          if (orders.length >= orderCap || held.size >= p.maxMain) break;
          if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= state.hello.caps.max_open_positions) break;
          const amount = sendBuy(c.mint, p.initialSol, 'main');
          if (amount <= 0) continue;
          held.set(c.mint, {
            openedSlot: now,
            invested: amount,
            peakValue: 0,
            lastValue: 0,
            lastAddPrice: c.price,
            lastAddSlot: now,
            filled: false,
            exiting: false,
          });
          tapeOf(c.mint).entries++;
        }
      }

      // Guardrail probes, paced so the distinct-coin count is safely met mid-window.
      const pace = Math.min(1, elapsed / p.paceSecs);
      const need = Math.ceil(p.targetCoins * pace);
      if (probes.size === 0 && roundTripCoins.size + held.size < need && orders.length < orderCap) {
        if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length < state.hello.caps.max_open_positions) {
          let best: Pubkey | null = null;
          let bestRq = 0;
          for (const mint of traded) {
            if (held.has(mint) || probes.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
            if (roundTripCoins.has(mint) || boughtCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
            if (rqSol < p.probeSol * 150) continue; // cap (1% of reserve) must cover the probe with room
            if (flowNet(tapes.get(mint)!, now, p.recentWin) < 0) continue;
            if (rqSol > bestRq) {
              bestRq = rqSol;
              best = mint;
            }
          }
          if (best !== null && sendBuy(best, p.probeSol, 'probe') > 0) probes.add(best);
        }
      }
      return orders;
    },
  };
}
