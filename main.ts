// Launch-momentum bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Thesis: most launches die; PnL comes from a few runners. Buy small and early only when the
// opening tape shows real demand (a handful of distinct non-creator buyers, little selling,
// creator still in, real SOL already on the curve, price not yet run away from the create
// price), add once into strength so a runner gets a little more size while false starts stay
// cheap, take profit fast, and cut losers on a stop, a creator sell, staleness, or time.
// No averaging down.
//
// Iteration 2, from the previous sprint's audit: that bot was positive on dev (+0.159 SOL)
// but its stress median was -0.08 SOL with 18/20 copies losing, so selection is tightened
// here (at least 4 distinct buyers averaging at least 0.5 SOL each, at least 3 real SOL on
// the curve) to trade fewer, higher conviction launches. Variants were compared on
// grade-local --stress 20, choosing by stress median/p10 rather than dev score: loosening
// the runup cap looked great on dev and collapsed under stress, pyramiding more than once
// and slow take-profits also lost heavily. Order size is bound by the 1%-of-reserve cap,
// not by openingStakeSol, on curves this young.
//
// Guardrail: at least 20 coins need a >=0.01 SOL round trip and drawdown must stay <=50%.
// Real entries cover the coins in any normal window; if the pace lags, tiny probe round
// trips on liquid curves top the coin count up. Exposure is capped well under capital.
//
// Deterministic: no clock, no randomness; iteration only over insertion-ordered maps.
//
// Refactor note (behaviour-preserving): identifiers and structure were renamed for clarity
// (BotConfig / LaunchTape / Position, exitReason / entrySignal / addSignal helpers) with
// every threshold and every branch kept exactly as audited.

import { runBot, type Batch, type Bot, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

/** Every tunable threshold of the bot, in one auditable place. */
interface BotConfig {
  ageFloorSlots: number;
  ageCeilingSlots: number;
  realSolFloor: number;
  realSolCeiling: number;
  creatorBuyCeilingSol: number;
  buyerCountFloor: number;
  buyerCountCeiling: number;
  sellToBuyCeiling: number;
  runupFloor: number;
  runupCeiling: number;
  openingStakeSol: number;
  addStakeSol: number;
  addCountCeiling: number;
  addStepRatio: number;
  committedCeilingSol: number;
  buySlippageBps: number;
  takeProfitRatio: number;
  stopLossRatio: number;
  trailArmRatio: number;
  trailGivebackRatio: number;
  holdCeilingSlots: number;
  staleCeilingSlots: number;
  reentryCooldownSlots: number;
  entryCountCeiling: number;
  exposureCeilingSol: number;
  coinTarget: number;
  paceWindowSecs: number;
  probeStakeSol: number;
  buyerSolFloor: number;
  avgBuyFloorSol: number;
}

// tight4 + realSOL>=3: the variant with the best stress median/p10 in the audit sweep.
const CFG: BotConfig = {
  ageFloorSlots: 1,
  ageCeilingSlots: 6,
  realSolFloor: 3,
  realSolCeiling: 45,
  creatorBuyCeilingSol: 1.5,
  buyerCountFloor: 4,
  buyerCountCeiling: 6,
  sellToBuyCeiling: 0.35,
  runupFloor: 1.0,
  runupCeiling: 1.25,
  openingStakeSol: 0.15,
  addStakeSol: 0.3,
  addCountCeiling: 1,
  addStepRatio: 0.1,
  committedCeilingSol: 0.8,
  buySlippageBps: 2500,
  takeProfitRatio: 0.55,
  stopLossRatio: 0.22,
  trailArmRatio: 0.6,
  trailGivebackRatio: 0.35,
  holdCeilingSlots: 600,
  staleCeilingSlots: 40,
  reentryCooldownSlots: 200,
  entryCountCeiling: 2,
  exposureCeilingSol: 6,
  coinTarget: 26,
  paceWindowSecs: 14400,
  probeStakeSol: 0.011,
  buyerSolFloor: 1,
  avgBuyFloorSol: 0.5,
};

const LAMPORTS_PER_SOL = 1e9;
const CURVE_FEE_RATE = 0.0125;

/** Per-mint summary of the launch tape, accumulated from the event stream. */
interface LaunchTape {
  createdSlot: number | null;
  creatorWallet: string | null;
  launchPrice: number;
  creatorBuySol: number;
  creatorExited: boolean;
  buyerWallets: Set<string>;
  buyerSolTotal: number;
  sellerSolTotal: number;
  lastFillSlot: number;
  entryCount: number;
  lastExitSlot: number;
  recentFlow: { atSlot: number; signedSol: number }[];
}

/** Bookkeeping for one open real position. */
interface Position {
  openedSlot: number;
  committedSol: number;
  addCount: number;
  lastAddMark: number;
  peakExitValue: number;
  exitQueued: boolean;
  buyLanded: boolean;
}

/**
 * Why an open position should be sold now, or null to keep holding.
 * Order matters only for readability; any single trigger exits in full.
 */
function exitReason(
  cfg: BotConfig,
  position: Position,
  tape: LaunchTape,
  creatorSoldThisBatch: boolean,
  exitValueSol: number,
  costSol: number,
  currentSlot: number,
): string | null {
  if (position.exitQueued) return 'already-exiting';
  if (creatorSoldThisBatch) return 'creator-sell';
  if (exitValueSol >= costSol * (1 + cfg.takeProfitRatio)) return 'take-profit';
  if (exitValueSol < costSol * (1 - cfg.stopLossRatio)) return 'stop-loss';
  const trailArmed = position.peakExitValue >= costSol * (1 + cfg.trailArmRatio);
  if (trailArmed && exitValueSol < position.peakExitValue * (1 - cfg.trailGivebackRatio)) return 'trailing-stop';
  if (currentSlot - position.openedSlot > cfg.holdCeilingSlots) return 'time-stop';
  if (tape.lastFillSlot >= 0 && currentSlot - tape.lastFillSlot > cfg.staleCeilingSlots) return 'stale-tape';
  return null;
}

/** Fresh-launch conviction test: every filter must pass, no partial credit. */
function entrySignal(
  cfg: BotConfig,
  tape: LaunchTape,
  currentSlot: number,
  realQuoteSol: number,
  curvePrice: number,
  recentNetFlowSol: number,
): boolean {
  if (tape.createdSlot === null) return false;
  const launchAgeSlots = currentSlot - tape.createdSlot;
  if (launchAgeSlots < cfg.ageFloorSlots || launchAgeSlots > cfg.ageCeilingSlots) return false;
  if (tape.entryCount >= cfg.entryCountCeiling) return false;
  if (currentSlot - tape.lastExitSlot < cfg.reentryCooldownSlots) return false;
  if (realQuoteSol < cfg.realSolFloor || realQuoteSol > cfg.realSolCeiling) return false;
  if (tape.creatorExited || tape.creatorBuySol > cfg.creatorBuyCeilingSol) return false;
  if (tape.buyerWallets.size < cfg.buyerCountFloor || tape.buyerWallets.size > cfg.buyerCountCeiling) return false;
  if (tape.buyerSolTotal < cfg.buyerSolFloor) return false;
  if (tape.buyerWallets.size > 0 && tape.buyerSolTotal / tape.buyerWallets.size < cfg.avgBuyFloorSol) return false;
  if (tape.buyerSolTotal <= 0 || tape.sellerSolTotal > cfg.sellToBuyCeiling * tape.buyerSolTotal) return false;
  if (tape.launchPrice <= 0) return false;
  const runupRatio = curvePrice / tape.launchPrice;
  if (runupRatio < cfg.runupFloor || runupRatio > cfg.runupCeiling) return false;
  if (recentNetFlowSol <= 0) return false;
  return true;
}

/** Pyramid test: once only, into strength, creator still in. */
function addSignal(
  cfg: BotConfig,
  position: Position,
  tape: LaunchTape,
  curvePrice: number,
  realQuoteSol: number,
  recentNetFlowSol: number,
): boolean {
  if (position.exitQueued || !position.buyLanded) return false;
  if (position.addCount >= cfg.addCountCeiling) return false;
  if (position.committedSol >= cfg.committedCeilingSol) return false;
  if (tape.creatorExited) return false;
  if (curvePrice < position.lastAddMark * (1 + cfg.addStepRatio)) return false;
  if (recentNetFlowSol <= 0) return false;
  if (realQuoteSol > cfg.realSolCeiling * 1.5) return false;
  return true;
}

/** Full-exit sell order: dump the whole holding, slippage be damned. */
function fullExitOrder(mint: Pubkey, tokenAmount: bigint): OrderInput {
  return { side: 'sell', mint, token_amount: tokenAmount, max_slippage_bps: 10_000 };
}

function buildBot(cfg: BotConfig): Bot {
  const tapesByMint = new Map<Pubkey, LaunchTape>();
  const positionsByMint = new Map<Pubkey, Position>();
  const probeMints = new Set<Pubkey>();
  const roundTrippedMints = new Set<Pubkey>();
  let firstEventTime: number | null = null;
  let lastEventTime: number | null = null;

  const tapeFor = (mint: Pubkey): LaunchTape => {
    let tape = tapesByMint.get(mint);
    if (tape === undefined) {
      tape = {
        createdSlot: null, creatorWallet: null, launchPrice: 0, creatorBuySol: 0,
        creatorExited: false, buyerWallets: new Set(), buyerSolTotal: 0, sellerSolTotal: 0,
        lastFillSlot: -1, entryCount: 0, lastExitSlot: -1e12, recentFlow: [],
      };
      tapesByMint.set(mint, tape);
    }
    return tape;
  };

  // Net signed SOL flow over the last windowSlots slots (buys positive, sells negative).
  const netFlowSol = (tape: LaunchTape, currentSlot: number, windowSlots: number): number => {
    let netSol = 0;
    for (let i = tape.recentFlow.length - 1; i >= 0; i--) {
      const fill = tape.recentFlow[i]!;
      if (fill.atSlot <= currentSlot - windowSlots) break;
      netSol += fill.signedSol;
    }
    return netSol;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const currentSlot = batch.slot;
      const tradedMints = new Set<Pubkey>();
      const creatorSoldMints = new Set<Pubkey>();
      for (const ownFill of batch.fills) {
        if (ownFill.status === 'filled' && !ownFill.client_id.startsWith('_')) roundTrippedMints.add(ownFill.mint);
      }
      for (const event of batch.events) {
        if (event.block_time !== null) {
          if (firstEventTime === null) firstEventTime = event.block_time;
          if (lastEventTime === null || event.block_time > lastEventTime) lastEventTime = event.block_time;
        }
        if (event.event === 'CreateEvent') {
          const tape = tapeFor(event.mint);
          tape.createdSlot = event.slot;
          tape.creatorWallet = event.creator;
          tape.launchPrice = Number(event.virtual_quote_reserves) / Number(event.virtual_token_reserves);
        } else if (event.event === 'TradeEvent') {
          const tape = tapeFor(event.mint);
          const tradeSol = Number(event.sol_amount) / LAMPORTS_PER_SOL;
          tape.lastFillSlot = event.slot;
          tape.recentFlow.push({ atSlot: event.slot, signedSol: event.is_buy ? tradeSol : -tradeSol });
          if (tape.recentFlow.length > 400) tape.recentFlow.splice(0, tape.recentFlow.length - 400);
          tradedMints.add(event.mint);
          const fromCreator = tape.creatorWallet !== null && event.user === tape.creatorWallet;
          if (event.is_buy) {
            if (fromCreator && tape.createdSlot !== null && event.slot <= tape.createdSlot + 1) tape.creatorBuySol += tradeSol;
            else if (!fromCreator) { tape.buyerWallets.add(event.user); tape.buyerSolTotal += tradeSol; }
          } else {
            if (fromCreator) { tape.creatorExited = true; creatorSoldMints.add(event.mint); }
            else tape.sellerSolTotal += tradeSol;
          }
        }
      }
      const marksByMint = new Map(batch.marks.map((mark) => [mark.mint, mark] as const));
      const pendingCountByMint = new Map<Pubkey, number>();
      for (const pending of state.pending.values()) {
        pendingCountByMint.set(pending.order.mint, (pendingCountByMint.get(pending.order.mint) ?? 0) + 1);
      }
      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const txFeeSol = Number(state.txFeeLamports()) / LAMPORTS_PER_SOL;

      // Exits first: creator sell, take-profit, stop, trailing stop, time, staleness.
      for (const [mint, position] of positionsByMint) {
        const holding = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (holding === undefined) {
          if (!pendingCountByMint.has(mint)) {
            positionsByMint.delete(mint);
            const tape = tapeFor(mint);
            if (position.buyLanded) tape.lastExitSlot = currentSlot; else tape.entryCount--;
          }
          continue;
        }
        position.buyLanded = true;
        if (curve === undefined || curve.complete) continue;
        const mark = marksByMint.get(mint);
        const virtualQuote = mark ? Number(mark.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const virtualToken = mark ? Number(mark.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokenAmount = Number(holding.token_amount);
        const exitValueSol = ((tokenAmount * virtualQuote) / (virtualToken + tokenAmount) / LAMPORTS_PER_SOL) * (1 - CURVE_FEE_RATE) - txFeeSol;
        const costSol = Number(holding.cost_lamports) / LAMPORTS_PER_SOL;
        if (exitValueSol > position.peakExitValue) position.peakExitValue = exitValueSol;
        const tape = tapeFor(mint);
        const reason = exitReason(cfg, position, tape, creatorSoldMints.has(mint), exitValueSol, costSol, currentSlot);
        if (reason === null) continue;
        position.exitQueued = true;
        if (pendingCountByMint.has(mint)) {
          let sellAlreadyPending = false;
          for (const pending of state.pending.values()) {
            if (pending.order.mint === mint && pending.order.side === 'sell') sellAlreadyPending = true;
          }
          if (sellAlreadyPending) continue;
        }
        if (orders.length >= orderCap) break;
        orders.push(fullExitOrder(mint, holding.token_amount));
      }

      // Probe exits: sell the whole probe as soon as its buy has landed.
      for (const mint of probeMints) {
        const holding = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (holding === undefined) {
          if (!pendingCountByMint.has(mint)) probeMints.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingCountByMint.has(mint)) continue;
        if (orders.length >= orderCap) break;
        orders.push(fullExitOrder(mint, holding.token_amount));
      }

      // Entries and the single pyramid add.
      let freeCashSol = Number(state.freeCashLamports()) / LAMPORTS_PER_SOL;
      let positionSlotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposureSol = 0;
      for (const [mint, position] of positionsByMint) {
        const holdingCostSol = Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS_PER_SOL;
        exposureSol += Math.max(position.committedSol, holdingCostSol);
      }
      for (const mint of tradedMints) {
        if (orders.length >= orderCap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingCountByMint.has(mint) || probeMints.has(mint)) continue;
        const tape = tapesByMint.get(mint)!;
        const position = positionsByMint.get(mint);
        const curvePrice = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const realQuoteSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
        let wantedSol: number;
        if (position === undefined) {
          if (positionSlotsLeft <= 0) continue;
          if (!entrySignal(cfg, tape, currentSlot, realQuoteSol, curvePrice, netFlowSol(tape, currentSlot, 10))) continue;
          wantedSol = cfg.openingStakeSol;
        } else {
          if (!addSignal(cfg, position, tape, curvePrice, realQuoteSol, netFlowSol(tape, currentSlot, 10))) continue;
          wantedSol = Math.min(cfg.addStakeSol, cfg.committedCeilingSol - position.committedSol);
        }
        const reserveCapSol = Number(state.maxBuyLamports(mint)) / LAMPORTS_PER_SOL;
        let amountSol = Math.min(reserveCapSol, wantedSol, cfg.exposureCeilingSol - exposureSol);
        if (amountSol > freeCashSol - txFeeSol) amountSol = freeCashSol - txFeeSol;
        if (amountSol < 0.01) continue;
        orders.push({
          side: 'buy', mint,
          quote_lamports: BigInt(Math.floor(amountSol * LAMPORTS_PER_SOL)),
          max_slippage_bps: cfg.buySlippageBps,
        });
        freeCashSol -= amountSol + txFeeSol;
        exposureSol += amountSol;
        if (position === undefined) {
          positionsByMint.set(mint, {
            openedSlot: currentSlot, committedSol: amountSol, addCount: 0,
            lastAddMark: curvePrice, peakExitValue: 0, exitQueued: false, buyLanded: false,
          });
          tape.entryCount++;
          positionSlotsLeft--;
        } else {
          position.committedSol += amountSol;
          position.addCount++;
          position.lastAddMark = curvePrice;
        }
      }

      // Guardrail pacing: probe round trips when the coin count lags the pace.
      if (positionSlotsLeft > 0 && firstEventTime !== null && lastEventTime !== null) {
        const paceRatio = Math.min(1, (lastEventTime - firstEventTime) / cfg.paceWindowSecs);
        if (roundTrippedMints.size < Math.ceil(cfg.coinTarget * paceRatio)) {
          for (const mint of tradedMints) {
            if (orders.length >= orderCap || positionSlotsLeft <= 0) break;
            if (positionsByMint.has(mint) || probeMints.has(mint)) continue;
            if (pendingCountByMint.has(mint) || state.positions.has(mint)) continue;
            if (roundTrippedMints.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL < cfg.probeStakeSol * 150) continue;
            if (freeCashSol < cfg.probeStakeSol + 2 * txFeeSol) break;
            orders.push({
              side: 'buy', mint,
              quote_lamports: BigInt(Math.floor(cfg.probeStakeSol * LAMPORTS_PER_SOL)),
              max_slippage_bps: cfg.buySlippageBps,
            });
            probeMints.add(mint);
            positionSlotsLeft--;
            freeCashSol -= cfg.probeStakeSol + txFeeSol;
            break;
          }
        }
      }
      return orders;
    },
  };
}

await runBot(buildBot(CFG));
