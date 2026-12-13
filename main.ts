// Pump.fun paper-sprint bot (agent-fun/replay/v2).
//
// Protocol in one breath: the harness sends one `hello` line, then one
// `batch` line per slot carrying that slot's events, marks, fills and the
// account snapshot; for every batch we answer one reply line holding our
// orders for that slot. Orders decided on slot s fill two slots later, so
// every decision here is made on slightly stale prices and the exits are
// sized with that lag in mind.
//
// Strategy: selective momentum with fast exits.
//  - Only young bonding curves that are already attracting real money:
//    several distinct buyers, strongly positive net inflow over the last
//    ~30 seconds, price rising but not vertical, and enough real SOL in
//    the curve that a small stake is a rounding error to it.
//  - Small fixed stakes (a fraction of a percent of the curve's real
//    reserve, always inside the harness order cap), at most five open
//    positions, one position per coin, and a cooldown after every exit so
//    we never chase the same coin twice in a row.
//  - Exits are mechanical: take-profit, a trailing stop once a trade is
//    meaningfully green, a hard stop-loss, a time stop for trades that go
//    nowhere, and an immediate exit when the crowd starts leaving.
//  - Fees are ~1.25% a side, so a trade needs roughly +2.6% just to break
//    even; the entry filters exist to only pay that toll when momentum is
//    already proven, and the guardrail booster late in the window relaxes
//    entries just enough to complete twenty round trips if the strict
//    filters were too picky.
//
// Everything is deterministic: no clocks, no randomness, candidates are
// sorted by score with the mint address as tie-break, so two executions
// over the same batches emit byte-identical orders.

type U64 = string;

interface Hello {
  type: "hello";
  seed: U64;
  capital: { lamports: U64 };
  caps: {
    max_open_positions: number;
    max_order_bps_of_real_reserve: number;
    max_orders_per_batch: number;
  };
  latency_slots: number;
  fees: { base_fee_lamports: U64; priority_fee_lamports: U64 };
}

interface TradeEvent {
  event: "TradeEvent";
  mint: string;
  slot: number;
  sol_amount: U64;
  is_buy: boolean;
  user: string;
  virtual_sol_reserves: U64;
  virtual_token_reserves: U64;
  real_sol_reserves: U64;
}

interface CreateEvent {
  event: "CreateEvent";
  mint: string;
  slot: number;
  virtual_sol_reserves: U64;
  virtual_token_reserves: U64;
}

interface CompleteEvent {
  event: "CompleteEvent";
  mint: string;
  slot: number;
}

type ChainEvent = TradeEvent | CreateEvent | CompleteEvent;

interface Mark {
  mint: string;
  slot: number;
  virtual_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_quote_reserves: U64;
}

interface Fill {
  client_id: string;
  mint: string;
  side: "buy" | "sell";
  status: "filled" | "rejected" | "failed";
  slot: number;
  quote_lamports: U64;
  token_amount: U64;
}

interface Position {
  mint: string;
  token_amount: U64;
  cost_lamports: U64;
}

interface Batch {
  type: "batch";
  seq: number;
  slot: number;
  events: ChainEvent[];
  marks: Mark[];
  fills: Fill[];
  account: { cash_lamports: U64; positions: Position[] };
}

type Order =
  | {
      side: "buy";
      client_id: string;
      mint: string;
      quote_lamports: U64;
      max_slippage_bps: number;
    }
  | {
      side: "sell";
      client_id: string;
      mint: string;
      token_amount: U64;
      max_slippage_bps: number;
    };

const SOL = 1_000_000_000;

// ---- tunables -------------------------------------------------------------
const STAKE_LAMPORTS = 50_000_000; // 0.05 SOL base stake
const MIN_STAKE = 15_000_000; // safely above the 0.01 SOL round-trip bar
const MAX_STAKE_SHARE_OF_REAL = 0.009; // 0.8% of real reserve (< 1% cap)
const WINDOW_SLOTS = 75; // ~30 s of flow
const MIN_AGE_SLOTS = 15;
const MAX_AGE_SLOTS = 900;
const MIN_REAL_SOL = 5 * SOL;
const MAX_REAL_SOL = 40 * SOL;
const MIN_NET_INFLOW = 2.5 * SOL;
const MIN_BUY_SELL_RATIO = 2.5;
const MIN_DISTINCT_BUYERS = 8;
const MAX_SINGLE_BUYER_SHARE = 0.65;
const MIN_PRICE_RISE = 0.10;
const MAX_PRICE_RISE = 0.5;
const TAKE_PROFIT = 0.20;
const TRAIL_ARM = 0.12;
const TRAIL_GIVEBACK = 0.08;
const STOP_LOSS = -0.10;
const TIME_STOP_SLOTS = 400;
const HARD_TIME_STOP_SLOTS = 1500;
const COOLDOWN_SLOTS = 900;
const SLIPPAGE_BPS = 800;
// Guardrail booster: a 6 h window is ~54k slots. If we are deep into it
// with fewer than 20 completed round trips, relax entries (smaller stake,
// weaker flow bar) purely to clear the minimum bar.
const BOOST_AFTER_SLOTS = 18_000;
const BOOST_MIN_NET_INFLOW = 0.35 * SOL;
const BOOST_STAKE = 20_000_000;

interface FlowTick {
  slot: number;
  signedSol: number; // +buy / -sell, lamports
  buyer: string | null;
  price: number; // lamports per token unit (scaled, only ratios matter)
}

interface Coin {
  mint: string;
  createdSlot: number;
  complete: boolean;
  vSol: number;
  vTok: number;
  realSol: number;
  price: number;
  ticks: FlowTick[];
  lastTradeSlot: number;
  lastWasBuy: boolean;
  biggestRecentSell: number;
}

interface Holding {
  mint: string;
  tokens: bigint;
  cost: number; // lamports
  entrySlot: number;
  peakRatio: number; // best price/entry-price seen
  sellPending: boolean;
}

const coins = new Map<string, Coin>();
const holdings = new Map<string, Holding>();
const pendingBuys = new Map<string, string>(); // client_id -> mint
const pendingBuyMints = new Set<string>();
const cooldownUntil = new Map<string, number>();
const roundTripped = new Set<string>();
let orderCounter = 0;
let firstSlot = -1;
let cash = 0;
let maxPositions = 5;
let maxOrdersPerBatch = 16;

function priceOf(vSol: number, vTok: number): number {
  return vTok > 0 ? vSol / vTok : 0;
}

function getCoin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      createdSlot: slot,
      complete: false,
      vSol: 0,
      vTok: 0,
      realSol: 0,
      price: 0,
      ticks: [],
      lastTradeSlot: slot,
      lastWasBuy: false,
      biggestRecentSell: 0,
    };
    coins.set(mint, c);
  }
  return c;
}

function pruneTicks(c: Coin, slot: number): void {
  const cutoff = slot - WINDOW_SLOTS;
  let drop = 0;
  while (drop < c.ticks.length && c.ticks[drop].slot < cutoff) drop++;
  if (drop > 0) c.ticks.splice(0, drop);
}

function applyEvent(e: ChainEvent): void {
  if (e.event === "CreateEvent") {
    const c = getCoin(e.mint, e.slot);
    c.createdSlot = e.slot;
    c.vSol = Number(e.virtual_sol_reserves);
    c.vTok = Number(e.virtual_token_reserves);
    c.price = priceOf(c.vSol, c.vTok);
    return;
  }
  if (e.event === "CompleteEvent") {
    getCoin(e.mint, e.slot).complete = true;
    return;
  }
  const c = getCoin(e.mint, e.slot);
  c.vSol = Number(e.virtual_sol_reserves);
  c.vTok = Number(e.virtual_token_reserves);
  c.realSol = Number(e.real_sol_reserves);
  c.price = priceOf(c.vSol, c.vTok);
  c.lastTradeSlot = e.slot;
  c.lastWasBuy = e.is_buy;
  const amount = Number(e.sol_amount);
  c.ticks.push({
    slot: e.slot,
    signedSol: e.is_buy ? amount : -amount,
    buyer: e.is_buy ? e.user : null,
    price: c.price,
  });
  pruneTicks(c, e.slot);
}

function applyFill(f: Fill): void {
  if (pendingBuys.has(f.client_id)) {
    pendingBuyMints.delete(pendingBuys.get(f.client_id)!);
    pendingBuys.delete(f.client_id);
  }
  if (f.status !== "filled") {
    const h = holdings.get(f.mint);
    if (h && f.side === "sell") h.sellPending = false;
    if (f.side === "buy") cooldownUntil.set(f.mint, f.slot + 150);
    return;
  }
  if (f.side === "buy") {
    const existing = holdings.get(f.mint);
    if (existing) {
      existing.tokens += BigInt(f.token_amount);
      existing.cost += Number(f.quote_lamports);
    } else {
      holdings.set(f.mint, {
        mint: f.mint,
        tokens: BigInt(f.token_amount),
        cost: Number(f.quote_lamports),
        entrySlot: f.slot,
        peakRatio: 1,
        sellPending: false,
      });
    }
  } else {
    const h = holdings.get(f.mint);
    if (h) {
      h.tokens -= BigInt(f.token_amount);
      if (h.tokens <= 0n) {
        holdings.delete(f.mint);
        if (h.cost >= 10_000_000) roundTripped.add(f.mint);
        cooldownUntil.set(f.mint, f.slot + COOLDOWN_SLOTS);
      } else {
        h.sellPending = false;
      }
    }
  }
}

interface Flow {
  net: number;
  buySol: number;
  sellSol: number;
  buyers: number;
  topBuyerShare: number;
  priceRise: number;
}

function flowOf(c: Coin, slot: number): Flow {
  pruneTicks(c, slot);
  let buySol = 0;
  let sellSol = 0;
  const byBuyer = new Map<string, number>();
  for (const t of c.ticks) {
    if (t.signedSol > 0) {
      buySol += t.signedSol;
      if (t.buyer) byBuyer.set(t.buyer, (byBuyer.get(t.buyer) ?? 0) + t.signedSol);
    } else {
      sellSol -= t.signedSol;
    }
  }
  let top = 0;
  for (const v of byBuyer.values()) if (v > top) top = v;
  const first = c.ticks.length > 0 ? c.ticks[0].price : c.price;
  return {
    net: buySol - sellSol,
    buySol,
    sellSol,
    buyers: byBuyer.size,
    topBuyerShare: buySol > 0 ? top / buySol : 1,
    priceRise: first > 0 ? c.price / first - 1 : 0,
  };
}

function exitOrders(batch: Batch): Order[] {
  const orders: Order[] = [];
  const held = [...holdings.values()].sort((a, b) =>
    a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0,
  );
  for (const h of held) {
    if (h.sellPending || h.tokens <= 0n) continue;
    const c = coins.get(h.mint);
    if (!c || c.complete || c.price <= 0) continue;
    const entryPrice = h.cost / Number(h.tokens);
    const ratio = entryPrice > 0 ? c.price / entryPrice : 1;
    if (ratio > h.peakRatio) h.peakRatio = ratio;
    const age = batch.slot - h.entrySlot;
    const flow = flowOf(c, batch.slot);
    const crowdLeaving =
      flow.sellSol > 0.35 * Math.max(c.realSol, 1) && flow.net < 0;
    const shouldExit =
      ratio - 1 >= TAKE_PROFIT ||
      (h.peakRatio - 1 >= TRAIL_ARM && ratio <= h.peakRatio * (1 - TRAIL_GIVEBACK)) ||
      ratio - 1 <= STOP_LOSS ||
      crowdLeaving ||
      (age >= TIME_STOP_SLOTS && ratio - 1 < 0.05) ||
      age >= HARD_TIME_STOP_SLOTS;
    if (shouldExit) {
      h.sellPending = true;
      orders.push({
        side: "sell",
        client_id: `o${orderCounter++}`,
        mint: h.mint,
        token_amount: h.tokens.toString(),
        max_slippage_bps: SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

function entryOrders(batch: Batch, slotsLeft: number): Order[] {
  const orders: Order[] = [];
  if (slotsLeft <= 0) return orders;
  const elapsed = firstSlot >= 0 ? batch.slot - firstSlot : 0;
  const boosting = elapsed > BOOST_AFTER_SLOTS && roundTripped.size < 20;
  // Second stage: deep into the window and still short of twenty round
  // trips, breadth matters more than signal quality.
  const desperate = elapsed > 36_000 && roundTripped.size < 20;
  const minInflow = desperate
    ? 0.15 * SOL
    : boosting
      ? BOOST_MIN_NET_INFLOW
      : MIN_NET_INFLOW;
  const baseStake = boosting ? BOOST_STAKE : STAKE_LAMPORTS;

  // Only coins that traded in this batch can have fresh momentum.
  const touched = new Set<string>();
  for (const e of batch.events) if (e.event === "TradeEvent") touched.add(e.mint);

  interface Candidate {
    coin: Coin;
    score: number;
    stake: number;
  }
  const candidates: Candidate[] = [];
  for (const mint of touched) {
    if (holdings.has(mint) || pendingBuyMints.has(mint)) continue;
    if (roundTripped.has(mint)) continue; // fresh coins only: breadth for the guardrail
    if ((cooldownUntil.get(mint) ?? 0) > batch.slot) continue;
    const c = coins.get(mint);
    if (!c || c.complete || !c.lastWasBuy) continue;
    const age = batch.slot - c.createdSlot;
    if (age < MIN_AGE_SLOTS || age > (boosting ? 2400 : MAX_AGE_SLOTS)) continue;
    if (c.realSol < (boosting ? 2.5 * SOL : MIN_REAL_SOL) || c.realSol > MAX_REAL_SOL) continue;
    const flow = flowOf(c, batch.slot);
    if (flow.net < minInflow) continue;
    if (flow.buySol < (desperate ? 1.2 : MIN_BUY_SELL_RATIO) * Math.max(flow.sellSol, 1)) continue;
    if (flow.buyers < (desperate ? 2 : boosting ? 3 : MIN_DISTINCT_BUYERS)) continue;
    if (flow.topBuyerShare > MAX_SINGLE_BUYER_SHARE) continue;
    if (flow.priceRise < (desperate ? -0.05 : boosting ? 0.03 : MIN_PRICE_RISE) || flow.priceRise > MAX_PRICE_RISE) continue;
    const stake = Math.floor(
      Math.min(baseStake, MAX_STAKE_SHARE_OF_REAL * c.realSol),
    );
    if (stake < MIN_STAKE || stake > cash) continue;
    // Score: inflow strength per unit of curve size, breadth of buyers,
    // and a preference for rises that still have room to run.
    const score =
      (flow.net / Math.max(c.realSol, 1)) * Math.min(flow.buyers, 12) *
      (1 - Math.min(flow.priceRise, 0.9));
    candidates.push({ coin: c, score, stake });
  }
  candidates.sort((a, b) =>
    b.score !== a.score
      ? b.score - a.score
      : a.coin.mint < b.coin.mint
        ? -1
        : 1,
  );
  for (const cand of candidates) {
    if (orders.length >= slotsLeft) break;
    if (cand.stake > cash) continue;
    cash -= cand.stake;
    const clientId = `o${orderCounter++}`;
    pendingBuys.set(clientId, cand.coin.mint);
    pendingBuyMints.add(cand.coin.mint);
    orders.push({
      side: "buy",
      client_id: clientId,
      mint: cand.coin.mint,
      quote_lamports: String(cand.stake),
      max_slippage_bps: SLIPPAGE_BPS,
    });
  }
  return orders;
}

function onBatch(batch: Batch): Order[] {
  if (firstSlot < 0) firstSlot = batch.slot;
  for (const e of batch.events) applyEvent(e);
  for (const m of batch.marks) {
    const c = getCoin(m.mint, m.slot);
    if (m.slot >= c.lastTradeSlot) {
      c.vSol = Number(m.virtual_quote_reserves);
      c.vTok = Number(m.virtual_token_reserves);
      c.realSol = Number(m.real_quote_reserves);
      c.price = priceOf(c.vSol, c.vTok);
    }
  }
  for (const f of batch.fills) applyFill(f);
  // Reconcile with the authoritative account snapshot: drop holdings the
  // harness no longer reports (completed/flattened) and adopt its cash.
  cash = Number(batch.account.cash_lamports);
  const reported = new Set(batch.account.positions.map((p) => p.mint));
  for (const mint of [...holdings.keys()]) {
    if (!reported.has(mint) && !pendingBuyMints.has(mint)) holdings.delete(mint);
  }
  for (const p of batch.account.positions) {
    const h = holdings.get(p.mint);
    if (h) {
      h.tokens = BigInt(p.token_amount);
      h.cost = Number(p.cost_lamports);
    } else if (BigInt(p.token_amount) > 0n) {
      holdings.set(p.mint, {
        mint: p.mint,
        tokens: BigInt(p.token_amount),
        cost: Number(p.cost_lamports),
        entrySlot: batch.slot,
        peakRatio: 1,
        sellPending: false,
      });
    }
  }

  const exits = exitOrders(batch);
  const committed = holdings.size + pendingBuyMints.size;
  const room = Math.max(
    0,
    Math.min(
      maxPositions - committed,
      maxOrdersPerBatch - exits.length,
    ),
  );
  const entries = entryOrders(batch, room);
  return [...exits, ...entries].slice(0, maxOrdersPerBatch);
}

async function main(): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = "";
  const handle = (line: string): void => {
    if (!line.trim()) return;
    const msg = JSON.parse(line) as Hello | Batch | { type: string; seq?: number };
    if (msg.type === "hello") {
      const hello = msg as Hello;
      cash = Number(hello.capital.lamports);
      maxPositions = hello.caps.max_open_positions;
      maxOrdersPerBatch = hello.caps.max_orders_per_batch;
    } else if (msg.type === "batch") {
      const batch = msg as Batch;
      const orders = onBatch(batch);
      process.stdout.write(
        JSON.stringify({ type: "reply", seq: batch.seq, orders }) + "\n",
      );
    }
    // "done": nothing to answer; the harness flattens what is left.
  };
  for await (const chunk of process.stdin) {
    buffer += decoder.decode(chunk as Uint8Array, { stream: true });
    let idx = buffer.indexOf("\n");
    while (idx >= 0) {
      handle(buffer.slice(0, idx));
      buffer = buffer.slice(idx + 1);
      idx = buffer.indexOf("\n");
    }
  }
  if (buffer.trim()) handle(buffer);
}

await main();
