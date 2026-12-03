/**
 * analyzer.js — PocketAnalyzer adaptado para Binance (Spot & Futuros USDT-M)
 * Buffers circulares Float64Array O(1): MAX_TICKS = 64, MAX_CANDLES = 256
 * Indicadores: EMA 9, EMA 21, EMA 5m, RSI 14, ATR 14, Kaufman ER, Z-Score,
 * Regressão Linear de ticks (slope, r2, accel, n >= 8) e S/R dinâmico (24 velas).
 */
(function (global) {
  'use strict';

  const MAX_TICKS = 64;
  const MAX_CANDLES = 256;

  class PocketAnalyzer {
    constructor(symbol, options = {}) {
      this.symbol = symbol;
      this.timeframe = options.timeframe || '1m';
      this.feeRate = typeof options.feeRate === 'number' ? options.feeRate : 0.001; // 0.10% default
      this.minConfidence = typeof options.minConfidence === 'number' ? options.minConfidence : 70;
      this.enabledPatterns = options.enabledPatterns || null;
      this.statsStore = options.statsStore || null;

      // Buffers circulares de ticks
      this.tickPrices = new Float64Array(MAX_TICKS);
      this.tickTimes = new Float64Array(MAX_TICKS);
      this.tickHead = 0;
      this.tickCount = 0;

      // Buffers circulares de velas
      this.cOpen = new Float64Array(MAX_CANDLES);
      this.cHigh = new Float64Array(MAX_CANDLES);
      this.cLow = new Float64Array(MAX_CANDLES);
      this.cClose = new Float64Array(MAX_CANDLES);
      this.cVol = new Float64Array(MAX_CANDLES);
      this.cTime = new Float64Array(MAX_CANDLES);
      this.candleHead = 0;
      this.candleCount = 0;

      // Estado de indicadores
      this.ema9 = 0;
      this.ema21 = 0;
      this.ema5m = 0;
      this.rsi14 = 50;
      this.atr14 = 0;
      this.er = 0;
      this.zScore = 0;
      this.swingHigh = 0;
      this.swingLow = 0;
      this.lastPrice = 0;
      this.lastTickTs = 0;

      // Estado atual de sinal
      this.marketQuality = 'COLETANDO';
      this.signal = {
        direction: 'AGUARDAR',
        patternId: null,
        patternName: 'Coletando dados...',
        confidence: 0,
        official: false,
        reason: '',
        ts: 0
      };
      this.history = []; // Histórico linha-a-linha de sinais do par
      this.lastOfficialTs = 0;
    }

    setConfig({ timeframe, feeRate, minConfidence, enabledPatterns }) {
      if (timeframe) this.timeframe = timeframe;
      if (typeof feeRate === 'number') this.feeRate = feeRate;
      if (typeof minConfidence === 'number') this.minConfidence = minConfidence;
      if (enabledPatterns !== undefined) this.enabledPatterns = enabledPatterns;
    }

    resetData() {
      this.tickHead = 0;
      this.tickCount = 0;
      this.candleHead = 0;
      this.candleCount = 0;
      this.ema9 = 0;
      this.ema21 = 0;
      this.ema5m = 0;
      this.rsi14 = 50;
      this.atr14 = 0;
      this.er = 0;
      this.zScore = 0;
      this.swingHigh = 0;
      this.swingLow = 0;
      this.marketQuality = 'COLETANDO';
    }

    /**
     * Carrega lote inicial de klines REST da Binance.
     * Cada kline: { t, o, h, l, c, v }
     */
    loadHistory(klines) {
      this.resetData();
      if (!Array.isArray(klines) || klines.length === 0) return;

      for (let i = 0; i < klines.length; i++) {
        const k = klines[i];
        this._pushCandle(k.t, k.o, k.h, k.l, k.c, k.v);
      }
      this.lastPrice = klines[klines.length - 1].c;
      this.lastTickTs = Date.now();
      this._recomputeIndicators();
      this.evaluate(false);
    }

    /**
     * Atualiza ou adiciona vela vinda do stream @kline_1m / @kline_5m
     */
    onKline(k) {
      if (this.candleCount === 0) {
        this._pushCandle(k.t, k.o, k.h, k.l, k.c, k.v);
      } else {
        const lastIdx = (this.candleHead - 1 + MAX_CANDLES) % MAX_CANDLES;
        if (this.cTime[lastIdx] === k.t) {
          this.cOpen[lastIdx] = k.o;
          this.cHigh[lastIdx] = k.h;
          this.cLow[lastIdx] = k.l;
          this.cClose[lastIdx] = k.c;
          this.cVol[lastIdx] = k.v;
        } else if (k.t > this.cTime[lastIdx]) {
          this._pushCandle(k.t, k.o, k.h, k.l, k.c, k.v);
        }
      }
      this.lastPrice = k.c;
      this._recomputeIndicators();
      return this.evaluate(Boolean(k.closed));
    }

    /**
     * Alimenta tick em tempo real (@aggTrade)
     */
    onTick(price, ts) {
      if (!price || price <= 0) return null;
      this.lastPrice = price;
      this.lastTickTs = ts || Date.now();

      this.tickPrices[this.tickHead] = price;
      this.tickTimes[this.tickHead] = this.lastTickTs;
      this.tickHead = (this.tickHead + 1) % MAX_TICKS;
      if (this.tickCount < MAX_TICKS) this.tickCount++;

      // Atualiza vela corrente com o tick
      if (this.candleCount > 0) {
        const lastIdx = (this.candleHead - 1 + MAX_CANDLES) % MAX_CANDLES;
        if (price > this.cHigh[lastIdx]) this.cHigh[lastIdx] = price;
        if (price < this.cLow[lastIdx]) this.cLow[lastIdx] = price;
        this.cClose[lastIdx] = price;
      }

      // Throttle de recálculo de indicadores no onTick (máx. 1x a cada 400ms por par)
      const now = Date.now();
      if (this._lastTickEvalTs && now - this._lastTickEvalTs < 400) {
        return this.signal;
      }
      this._lastTickEvalTs = now;

      this._recomputeIndicators();
      return this.evaluate(false);
    }

    _pushCandle(t, o, h, l, c, v) {
      this.cTime[this.candleHead] = t;
      this.cOpen[this.candleHead] = o;
      this.cHigh[this.candleHead] = h;
      this.cLow[this.candleHead] = l;
      this.cClose[this.candleHead] = c;
      this.cVol[this.candleHead] = v || 0;
      this.candleHead = (this.candleHead + 1) % MAX_CANDLES;
      if (this.candleCount < MAX_CANDLES) this.candleCount++;
    }

    getCandle(offsetFromEnd) {
      if (offsetFromEnd >= this.candleCount) return null;
      const idx = (this.candleHead - 1 - offsetFromEnd + MAX_CANDLES * 2) % MAX_CANDLES;
      return {
        t: this.cTime[idx],
        o: this.cOpen[idx],
        h: this.cHigh[idx],
        l: this.cLow[idx],
        c: this.cClose[idx],
        v: this.cVol[idx]
      };
    }

    getRecentCandles(count) {
      const n = Math.min(count, this.candleCount);
      const out = new Array(n);
      for (let i = 0; i < n; i++) {
        out[i] = this.getCandle(n - 1 - i);
      }
      return out;
    }

    _computeEMA(period) {
      if (this.candleCount === 0) return 0;
      const k = 2 / (period + 1);
      const start = Math.max(0, this.candleCount - period * 3);
      let ema = this.getCandle(this.candleCount - 1 - start).c;
      for (let i = start + 1; i < this.candleCount; i++) {
        const c = this.getCandle(this.candleCount - 1 - i).c;
        ema = c * k + ema * (1 - k);
      }
      return ema;
    }

    _computeTickRegression() {
      const n = this.tickCount;
      if (n < 8) return { n, slope: 0, r2: 0, accel: 0 };

      let sumX = 0, sumY = 0, sumXY = 0, sumXX = 0, sumYY = 0;
      const baseT = this.tickTimes[(this.tickHead - n + MAX_TICKS) % MAX_TICKS];
      for (let i = 0; i < n; i++) {
        const idx = (this.tickHead - n + i + MAX_TICKS) % MAX_TICKS;
        const x = (this.tickTimes[idx] - baseT) / 1000; // segundos
        const y = this.tickPrices[idx];
        sumX += x;
        sumY += y;
        sumXY += x * y;
        sumXX += x * x;
        sumYY += y * y;
      }

      const denom = n * sumXX - sumX * sumX;
      if (Math.abs(denom) < 1e-12) return { n, slope: 0, r2: 0, accel: 0 };
      const slope = (n * sumXY - sumX * sumY) / denom;
      const numR = n * sumXY - sumX * sumY;
      const denR = Math.sqrt(Math.max(0, (n * sumXX - sumX * sumX) * (n * sumYY - sumY * sumY)));
      const r = denR > 0 ? numR / denR : 0;

      // Aceleração simples comparando segunda metade vs primeira metade
      const half = Math.floor(n / 2);
      const p0 = this.tickPrices[(this.tickHead - n + MAX_TICKS) % MAX_TICKS];
      const pMid = this.tickPrices[(this.tickHead - n + half + MAX_TICKS) % MAX_TICKS];
      const pLast = this.tickPrices[(this.tickHead - 1 + MAX_TICKS) % MAX_TICKS];
      const accel = (pLast - pMid) - (pMid - p0);

      return { n, slope, r2: r * r, accel };
    }

    _recomputeIndicators() {
      const n = this.candleCount;
      if (n < 20) {
        this.marketQuality = 'COLETANDO';
        return;
      }

      this.ema9 = this._computeEMA(9);
      this.ema21 = this._computeEMA(21);
      // EMA 5m equivalente: em M1 usa período 45 (~9 velas de 5m), em M5 usa 21
      this.ema5m = this._computeEMA(this.timeframe === '1m' ? 45 : 21);

      // RSI 14
      let gains = 0, losses = 0;
      for (let i = 13; i >= 0; i--) {
        const curr = this.getCandle(i);
        const prev = this.getCandle(i + 1);
        if (!curr || !prev) continue;
        const diff = curr.c - prev.c;
        if (diff > 0) gains += diff;
        else losses -= diff;
      }
      const avgGain = gains / 14;
      const avgLoss = losses / 14;
      this.rsi14 = avgLoss === 0 ? (avgGain === 0 ? 50 : 100) : 100 - 100 / (1 + avgGain / avgLoss);

      // ATR 14
      let trSum = 0;
      for (let i = 0; i < 14; i++) {
        const curr = this.getCandle(i);
        const prev = this.getCandle(i + 1);
        if (!curr || !prev) continue;
        const tr = Math.max(
          curr.h - curr.l,
          Math.abs(curr.h - prev.c),
          Math.abs(curr.l - prev.c)
        );
        trSum += tr;
      }
      this.atr14 = trSum / 14;

      // Kaufman Efficiency Ratio (10 velas)
      const cNow = this.getCandle(0);
      const cPast = this.getCandle(10);
      if (cNow && cPast) {
        const netChange = Math.abs(cNow.c - cPast.c);
        let volatilitySum = 0;
        for (let i = 0; i < 10; i++) {
          const a = this.getCandle(i);
          const b = this.getCandle(i + 1);
          if (a && b) volatilitySum += Math.abs(a.c - b.c);
        }
        this.er = volatilitySum > 0 ? netChange / volatilitySum : 0;
      }

      // Z-Score (20 velas)
      let mean = 0;
      for (let i = 0; i < 20; i++) mean += this.getCandle(i).c;
      mean /= 20;
      let variance = 0;
      for (let i = 0; i < 20; i++) {
        const d = this.getCandle(i).c - mean;
        variance += d * d;
      }
      const std = Math.sqrt(variance / 20);
      this.zScore = std > 0 ? (cNow.c - mean) / std : 0;

      // S/R dinâmico (24 velas anteriores à atual)
      let hi = -Infinity, lo = Infinity;
      const srLen = Math.min(24, n - 1);
      for (let i = 1; i <= srLen; i++) {
        const c = this.getCandle(i);
        if (c.h > hi) hi = c.h;
        if (c.l < lo) lo = c.l;
      }
      this.swingHigh = hi;
      this.swingLow = lo;

      // Classificação de mercado com filtro Volatilidade vs Taxa Binance (mínimo 2.5x taxa por lado)
      const atrPct = this.lastPrice > 0 ? this.atr14 / this.lastPrice : 0;
      const minAtrForFee = Math.max(0.0012, this.feeRate * 2.5);

      if (atrPct < minAtrForFee * 0.75 || this.er < 0.14) {
        this.marketQuality = 'RUIM';
      } else if (atrPct >= minAtrForFee && this.er >= 0.28) {
        this.marketQuality = 'BOM';
      } else {
        this.marketQuality = 'MODERADO';
      }
    }

    evaluate(isCandleClose) {
      if (this.candleCount < 25 || !global.PatternsEngine) {
        this.signal = {
          direction: 'AGUARDAR',
          patternId: null,
          patternName: 'Coletando velas...',
          confidence: 0,
          official: false,
          reason: '',
          ts: Date.now()
        };
        return this.signal;
      }

      // Volume relativo (vela atual / média das 20 anteriores)
      let volSum = 0;
      for (let i = 1; i <= 20; i++) {
        const cv = this.getCandle(i);
        if (cv) volSum += cv.v;
      }
      const avgVol = volSum / 20;
      const c0 = this.getCandle(0);
      const volRatio = avgVol > 0 && c0 ? c0.v / avgVol : 1;

      const ctx = {
        c0,
        c1: this.getCandle(1),
        c2: this.getCandle(2),
        c3: this.getCandle(3),
        c4: this.getCandle(4),
        ema9: this.ema9,
        ema21: this.ema21,
        ema5m: this.ema5m,
        rsi14: this.rsi14,
        atr14: this.atr14,
        er: this.er,
        zScore: this.zScore,
        swingHigh: this.swingHigh,
        swingLow: this.swingLow,
        reg: this._computeTickRegression(),
        price: this.lastPrice,
        volRatio
      };

      const block = global.PatternsEngine.checkBlocks(ctx);
      if (block) {
        this.signal = {
          direction: 'EVITAR',
          patternId: block.blockId,
          patternName: block.blockId,
          confidence: 0,
          official: false,
          reason: block.reason,
          ts: Date.now()
        };
        if (isCandleClose) this._pushHistory(this.signal);
        return this.signal;
      }

      const candidates = global.PatternsEngine.evaluatePatterns(
        ctx,
        this.enabledPatterns,
        this.statsStore
      );

      if (candidates.length === 0) {
        this.signal = {
          direction: 'AGUARDAR',
          patternId: null,
          patternName: 'Sem padrão ativo',
          confidence: 0,
          official: false,
          reason: this.marketQuality === 'RUIM' ? 'Volatilidade baixa vs taxa' : '',
          ts: Date.now()
        };
        return this.signal;
      }

      const top = candidates[0];
      const canEmitOfficial =
        this.marketQuality !== 'RUIM' &&
        top.confidence >= this.minConfidence;

      const now = Date.now();
      const candleTime = ctx.c0 ? ctx.c0.t : 0;
      const cooldownOk = now - this.lastOfficialTs > (this.timeframe === '5m' ? 45000 : 18000);
      const tickAligned = ctx.reg && ctx.reg.n >= 8 && ctx.reg.r2 >= 0.42;
      const head = this.history[0];
      const sameCandleHead = head && head.candleTime === candleTime && head.patternId === top.id && head.direction === top.direction;
      const isOfficial = !sameCandleHead && canEmitOfficial && (isCandleClose || (cooldownOk && tickAligned));

      this.signal = {
        direction: top.direction,
        patternId: top.id,
        patternName: top.name,
        confidence: top.confidence,
        official: isOfficial,
        reason: top.detail,
        candleTime,
        ts: now
      };

      if (isOfficial) {
        this.lastOfficialTs = now;
        this._pushHistory(this.signal);
      } else if (isCandleClose && top.confidence >= 60) {
        this._pushHistory(this.signal);
      }

      return this.signal;
    }

    _pushHistory(sig) {
      // Evita duplicar o mesmo padrão/direção na mesma vela ou em < 60s (preserva o cronômetro original)
      const head = this.history[0];
      if (head && head.patternId === sig.patternId && head.direction === sig.direction) {
        if ((head.candleTime && sig.candleTime && head.candleTime === sig.candleTime) || (sig.ts - head.ts < 60000)) {
          if (sig.confidence > head.confidence) head.confidence = sig.confidence;
          if (sig.official && !head.official) head.official = true;
          return;
        }
      }
      this.history.unshift({
        ts: sig.ts,
        candleTime: sig.candleTime || 0,
        direction: sig.direction,
        patternId: sig.patternId,
        patternName: sig.patternName,
        confidence: sig.confidence,
        official: sig.official,
        price: this.lastPrice
      });
      if (this.history.length > 40) this.history.length = 40;
    }
  }

  global.PocketAnalyzer = PocketAnalyzer;
})(typeof window !== 'undefined' ? window : globalThis);
