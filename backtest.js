/**
 * backtest.js — Scanner de Backtest 2h–4h com simulação de TP/SL e desconto de taxas Binance
 * Testa todos os 13 padrões nas velas históricas carregadas, sem filtros de rigidez,
 * respeitando apenas a Confiança mínima.
 */
(function (global) {
  'use strict';

  function computeIndicatorsAt(candles, idx, timeframe) {
    // Precisa de pelo menos 25 velas anteriores
    if (idx < 25) return null;

    // EMA 9, 21, 5m
    const ema = (period) => {
      const k = 2 / (period + 1);
      const start = Math.max(0, idx - period * 3);
      let val = candles[start].c;
      for (let i = start + 1; i <= idx; i++) {
        val = candles[i].c * k + val * (1 - k);
      }
      return val;
    };

    const ema9 = ema(9);
    const ema21 = ema(21);
    const ema5m = ema(timeframe === '1m' ? 45 : 21);

    // RSI 14
    let gains = 0, losses = 0;
    for (let i = idx - 13; i <= idx; i++) {
      const diff = candles[i].c - candles[i - 1].c;
      if (diff > 0) gains += diff;
      else losses -= diff;
    }
    const ag = gains / 14;
    const al = losses / 14;
    const rsi14 = al === 0 ? (ag === 0 ? 50 : 100) : 100 - 100 / (1 + ag / al);

    // ATR 14
    let trSum = 0;
    for (let i = idx - 13; i <= idx; i++) {
      const curr = candles[i];
      const prev = candles[i - 1];
      trSum += Math.max(curr.h - curr.l, Math.abs(curr.h - prev.c), Math.abs(curr.l - prev.c));
    }
    const atr14 = trSum / 14;

    // Kaufman ER (10 velas)
    const netChange = Math.abs(candles[idx].c - candles[idx - 10].c);
    let volSum = 0;
    for (let i = idx - 9; i <= idx; i++) {
      volSum += Math.abs(candles[i].c - candles[i - 1].c);
    }
    const er = volSum > 0 ? netChange / volSum : 0;

    // Z-Score (20 velas)
    let mean = 0;
    for (let i = idx - 19; i <= idx; i++) mean += candles[i].c;
    mean /= 20;
    let variance = 0;
    for (let i = idx - 19; i <= idx; i++) {
      const d = candles[i].c - mean;
      variance += d * d;
    }
    const std = Math.sqrt(variance / 20);
    const zScore = std > 0 ? (candles[idx].c - mean) / std : 0;

    // S/R 24 velas anteriores
    let swingHigh = -Infinity, swingLow = Infinity;
    for (let i = idx - 24; i < idx; i++) {
      if (candles[i].h > swingHigh) swingHigh = candles[i].h;
      if (candles[i].l < swingLow) swingLow = candles[i].l;
    }

    // Volume relativo (20 velas anteriores)
    let avgVol = 0;
    for (let i = idx - 20; i < idx; i++) avgVol += (candles[i].v || 0);
    avgVol /= 20;
    const volRatio = avgVol > 0 ? (candles[idx].v || 0) / avgVol : 1;

    return {
      c0: candles[idx],
      c1: candles[idx - 1],
      c2: candles[idx - 2],
      c3: candles[idx - 3],
      c4: candles[idx - 4],
      ema9,
      ema21,
      ema5m,
      rsi14,
      atr14,
      er,
      zScore,
      swingHigh,
      swingLow,
      reg: null,
      price: candles[idx].c,
      volRatio
    };
  }

  /**
   * Simula operação nas velas futuras (até 24 velas) verificando TP antes de SL.
   */
  function simulateTrade(candles, entryIdx, direction, atr14, config) {
    const entryPrice = candles[entryIdx].c;
    if (entryPrice <= 0) return null;

    let tpDist, slDist;
    if (config.tpSlMode === 'atr') {
      tpDist = atr14 * config.tpAtrMult;
      slDist = atr14 * config.slAtrMult;
    } else {
      tpDist = entryPrice * (config.tpPct / 100);
      slDist = entryPrice * (config.slPct / 100);
    }

    const tpPrice = direction === 'LONG' ? entryPrice + tpDist : entryPrice - tpDist;
    let slPrice = direction === 'LONG' ? entryPrice - slDist : entryPrice + slDist;

    const feeBuffer = entryPrice * (config.feePct / 100) * 2.2;
    const beTrigger = Math.max(tpDist * 0.72, feeBuffer * 2.0);
    const trailDist = Math.max(atr14 * 0.85, feeBuffer);

    let exitPrice = entryPrice;
    let resolved = false;
    const maxLookahead = Math.min(candles.length - 1, entryIdx + 24);

    for (let j = entryIdx + 1; j <= maxLookahead; j++) {
      const k = candles[j];
      if (direction === 'LONG') {
        if (k.l <= slPrice) {
          exitPrice = slPrice;
          resolved = true;
          break;
        }
        if (k.h >= tpPrice) {
          exitPrice = tpPrice;
          resolved = true;
          break;
        }
        if (k.h - entryPrice >= beTrigger) {
          const nextSl = Math.max(entryPrice + feeBuffer, k.h - trailDist);
          if (nextSl > slPrice) slPrice = nextSl;
        }
      } else {
        if (k.h >= slPrice) {
          exitPrice = slPrice;
          resolved = true;
          break;
        }
        if (k.l <= tpPrice) {
          exitPrice = tpPrice;
          resolved = true;
          break;
        }
        if (entryPrice - k.l >= beTrigger) {
          const nextSl = Math.min(entryPrice - feeBuffer, k.l + trailDist);
          if (nextSl < slPrice) slPrice = nextSl;
        }
      }
    }

    if (!resolved) {
      exitPrice = candles[maxLookahead].c;
    }

    const rawPct = direction === 'LONG'
      ? (exitPrice - entryPrice) / entryPrice
      : (entryPrice - exitPrice) / entryPrice;

    const notional = config.margin * config.leverage;
    const feeCost = notional * (config.feePct / 100) * 2;
    const netPnl = (rawPct * notional) - feeCost;

    return { isWin: netPnl > 0, netPnl };
  }

  /**
   * Executa backtest sobre um mapa { symbol: klines[] }
   */
  function runBacktest(klinesBySymbol, config) {
    const patterns = global.PatternsEngine.PATTERNS;
    const resultsMap = Object.create(null);

    patterns.forEach(p => {
      resultsMap[p.id] = {
        id: p.id,
        name: p.name,
        category: p.category,
        wins: 0,
        losses: 0,
        netPnl: 0,
        bySymbol: Object.create(null)
      };
    });

    const symbols = Object.keys(klinesBySymbol);
    for (let s = 0; s < symbols.length; s++) {
      const sym = symbols[s];
      const candles = klinesBySymbol[sym];
      if (!candles || candles.length < 35) continue;

      let cooldownUntil = -1;
      for (let i = 26; i < candles.length - 2; i++) {
        if (i < cooldownUntil) continue;

        const ctx = computeIndicatorsAt(candles, i, config.timeframe);
        if (!ctx || ctx.atr14 <= 0) continue;

        const candidates = global.PatternsEngine.evaluatePatterns(ctx, null, null);
        if (candidates.length === 0) continue;

        // Testa todos candidatos que batem a confiança mínima
        let triggered = false;
        for (let c = 0; c < candidates.length; c++) {
          const cand = candidates[c];
          if (cand.confidence < config.minConfidence) continue;

          const outcome = simulateTrade(candles, i, cand.direction, ctx.atr14, config);
          if (!outcome) continue;

          const row = resultsMap[cand.id];
          if (outcome.isWin) row.wins++;
          else row.losses++;
          row.netPnl += outcome.netPnl;

          if (!row.bySymbol[sym]) row.bySymbol[sym] = { wins: 0, losses: 0, pnl: 0 };
          if (outcome.isWin) row.bySymbol[sym].wins++;
          else row.bySymbol[sym].losses++;
          row.bySymbol[sym].pnl += outcome.netPnl;
          triggered = true;
        }
        if (triggered) cooldownUntil = i + 2;
      }
    }

    const list = Object.values(resultsMap).map(r => {
      const total = r.wins + r.losses;
      const winRate = total > 0 ? Math.round((r.wins / total) * 100) : 0;
      const topSymbols = Object.entries(r.bySymbol)
        .filter(([, st]) => st.wins + st.losses >= 1)
        .sort((a, b) => b[1].pnl - a[1].pnl)
        .slice(0, 3)
        .map(([sym, st]) => ({
          symbol: sym,
          wins: st.wins,
          losses: st.losses,
          pnl: st.pnl
        }));

      return {
        id: r.id,
        name: r.name,
        category: r.category,
        wins: r.wins,
        losses: r.losses,
        total,
        winRate,
        netPnl: r.netPnl,
        topSymbols
      };
    });

    // Ordenar por lucro líquido descendente
    list.sort((a, b) => b.netPnl - a.netPnl);
    return list;
  }

  global.BacktestEngine = {
    runBacktest
  };
})(typeof window !== 'undefined' ? window : globalThis);
