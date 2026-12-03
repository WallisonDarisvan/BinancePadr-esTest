/**
 * patterns.js — 13 Padrões de Entrada + 3 Bloqueios (EVITAR) + Trava Anti-Chicote
 * Adaptado para Binance Spot & Futuros USDT-M (LONG / SHORT)
 */
(function (global) {
  'use strict';

  const PATTERNS = [
    // Continuação (tendem a render melhor em tendências de cripto)
    { id: 'RESPIRO_ROMPIMENTO', name: 'Respiro Rompimento', category: 'CONTINUACAO', desc: 'Rompimento de topo/fundo com respiro curto e retomada.' },
    { id: 'PULLBACK_EMA9', name: 'Pullback EMA9', category: 'CONTINUACAO', desc: 'Retorno à EMA9 em tendência definida com rejeição.' },
    { id: 'BULL_FLAG_BREAKOUT', name: 'Flag Breakout', category: 'CONTINUACAO', desc: 'Consolidação estreita após impulso seguida de rompimento.' },
    { id: 'FORCA_COMPRADORA', name: 'Força Direcional', category: 'CONTINUACAO', desc: 'Sequência de velas fortes com fluxo e inclinação alinhados.' },
    // Liquidez & Reversão
    { id: 'LIQUIDITY_SWEEP', name: 'Liquidity Sweep', category: 'REVERSAO', desc: 'Varredura de pavio além do S/R com retorno imediato.' },
    { id: 'SR_BOUNCE', name: 'S/R Bounce', category: 'REVERSAO', desc: 'Toque em suporte/resistência de 24 velas com rejeição.' },
    { id: 'BOLLINGER_EXTREMO', name: 'Extremo Z-Score', category: 'REVERSAO', desc: 'Desvio extremo (|Z| >= 2.0) com perda de momento.' },
    { id: 'CONTRA_ENGOLFO', name: 'Contra Engolfo', category: 'REVERSAO', desc: 'Engolfo após movimento esticado contra a média.' },
    { id: 'EXAUSTAO_3_VELAS', name: 'Exaustão 3 Velas', category: 'REVERSAO', desc: 'Três velas consecutivas esticadas com desaceleração.' },
    { id: 'ESTRELA_REVERSAO', name: 'Estrela Reversão', category: 'REVERSAO', desc: 'Vela de corpo pequeno / pavio longo após impulso.' },
    { id: 'HARAMI_REVERSAO', name: 'Harami Reversão', category: 'REVERSAO', desc: 'Vela contida dentro do corpo anterior sinalizando pausa/virada.' },
    { id: 'MARTELO', name: 'Martelo / Shooting', category: 'REVERSAO', desc: 'Pavio >= 2x corpo rejeitando extremo local.' },
    { id: 'ENGOLFO_ALTA', name: 'Engolfo Clássico', category: 'REVERSAO', desc: 'Corpo atual envolve completamente o corpo da vela anterior.' },
    // Novos Padrões Vencedores Cripto (Fluxo & Compressão)
    { id: 'SQUEEZE_BREAKOUT', name: 'Squeeze Breakout', category: 'CONTINUACAO', desc: 'Compressão estreita seguida de rompimento com volume >= 1.3x.' },
    { id: 'EMA21_RECLAIM', name: 'Reclaim EMA21', category: 'CONTINUACAO', desc: 'Recuperação imediata da EMA21 com tendência alinhada.' },
    { id: 'VOLUME_MOMENTUM', name: 'Volume Momentum', category: 'CONTINUACAO', desc: 'Vela de impulso >= 0.85x ATR com pico de volume >= 1.6x.' },
    { id: 'VOL_CLIMAX_REVERSAL', name: 'Clímax de Volume', category: 'REVERSAO', desc: 'Pico de volume >= 2.0x com pavio de rejeição >= 45% em extremo Z-Score.' },
    { id: 'ASYMMETRIC_WICK_TRAP', name: 'Armadilha de Pavio', category: 'REVERSAO', desc: 'Pavio assimétrico >= 0.75x ATR com volume >= 1.2x em desvio Z-Score.' }
  ];

  const BLOCKS = [
    { id: 'EXAUSTAO_TOPO', name: 'Exaustão de Extremo', desc: 'RSI extremo sem espaço para TP antes de correção.' },
    { id: 'PAVIO_TOPO', name: 'Pavio Excessivo', desc: 'Rejeição forte contra a direção pretendida (>60% da vela).' },
    { id: 'DOJI_LATERAL', name: 'Doji Lateral', desc: 'Mercado sem direção clara (ER baixo e corpo mínimo).' },
    { id: 'CHICOTE_VELA', name: 'Trava Anti-Chicote', desc: 'Vela com amplitude anômala (>2.8x ATR) gerando risco de stop.' }
  ];

  const PATTERN_MAP = Object.create(null);
  PATTERNS.forEach(p => { PATTERN_MAP[p.id] = p; });

  function clamp(v, min, max) {
    return v < min ? min : v > max ? max : v;
  }

  /**
   * Avalia bloqueios (EVITAR) antes de buscar padrões de entrada.
   */
  function checkBlocks(ctx) {
    const { c0, c1, atr14, rsi14, er, zScore } = ctx;
    if (!c0 || !c1 || atr14 <= 0) return null;

    const range0 = c0.h - c0.l;
    const body0 = Math.abs(c0.c - c0.o);
    const upperWick = c0.h - Math.max(c0.o, c0.c);
    const lowerWick = Math.min(c0.o, c0.c) - c0.l;

    // Trava anti-chicote: vela atual com amplitude > 2.8x ATR
    if (range0 > atr14 * 2.8) {
      return { blockId: 'CHICOTE_VELA', reason: 'Amplitude > 2.8× ATR' };
    }

    // Doji lateral: ER muito baixo e corpo pequeno
    if (er < 0.16 && range0 > 0 && body0 / range0 < 0.22) {
      return { blockId: 'DOJI_LATERAL', reason: 'ER baixo + Doji sem fluxo' };
    }

    // Pavio de topo/fundo excessivo contra a direção da vela
    if (range0 > 0) {
      if (c0.c >= c0.o && upperWick / range0 > 0.62 && body0 / range0 < 0.28) {
        return { blockId: 'PAVIO_TOPO', reason: 'Pavio superior > 62% da vela' };
      }
      if (c0.c < c0.o && lowerWick / range0 > 0.62 && body0 / range0 < 0.28) {
        return { blockId: 'PAVIO_TOPO', reason: 'Pavio inferior > 62% da vela' };
      }
    }

    // Exaustão extrema de RSI + Z-Score
    if ((rsi14 > 82 && zScore > 2.6) || (rsi14 < 18 && zScore < -2.6)) {
      return { blockId: 'EXAUSTAO_TOPO', reason: `RSI ${rsi14.toFixed(0)} / Z ${zScore.toFixed(1)}` };
    }

    return null;
  }

  /**
   * Avalia os 13 padrões sobre o estado atual do PocketAnalyzer.
   * Retorna array de candidatos ordenados por confiança descrescente.
   */
  function evaluatePatterns(ctx, enabledSet, statsStore) {
    const {
      c0, c1, c2, c3, c4,
      ema9, ema21, ema5m,
      rsi14, atr14, er, zScore,
      swingHigh, swingLow,
      reg, price, volRatio = 1
    } = ctx;

    if (!c0 || !c1 || !c2 || !c3 || atr14 <= 0 || price <= 0) return [];

    const candidates = [];
    const bullTrend = ema9 > ema21 && (ema5m === 0 || price >= ema5m * 0.998);
    const bearTrend = ema9 < ema21 && (ema5m === 0 || price <= ema5m * 1.002);

    const body0 = Math.abs(c0.c - c0.o);
    const body1 = Math.abs(c1.c - c1.o);
    const body2 = Math.abs(c2.c - c2.o);
    const range0 = Math.max(1e-12, c0.h - c0.l);
    const range1 = Math.max(1e-12, c1.h - c1.l);
    const upperWick0 = c0.h - Math.max(c0.o, c0.c);
    const lowerWick0 = Math.min(c0.o, c0.c) - c0.l;
    const isBull0 = c0.c > c0.o;
    const isBear0 = c0.c < c0.o;
    const isBull1 = c1.c > c1.o;
    const isBear1 = c1.c < c1.o;
    const isBull2 = c2.c > c2.o;
    const isBear2 = c2.c < c2.o;

    const regBull = reg && reg.n >= 8 && reg.slope > 0 && reg.r2 >= 0.35;
    const regBear = reg && reg.n >= 8 && reg.slope < 0 && reg.r2 >= 0.35;

    function push(id, dir, baseConf, detail) {
      if (enabledSet && !enabledSet.has(id)) return;
      let conf = baseConf;
      // Bônus leve por alinhamento com regressão de ticks e ER
      if (dir === 'LONG' && regBull) conf += 4;
      if (dir === 'SHORT' && regBear) conf += 4;
      if (er >= 0.35) conf += 3;

      // Ajuste EWMA do histórico de acertos do padrão
      if (statsStore && typeof statsStore.getConfidenceAdjust === 'function') {
        conf += statsStore.getConfidenceAdjust(id);
      }

      candidates.push({
        id,
        name: PATTERN_MAP[id].name,
        category: PATTERN_MAP[id].category,
        direction: dir,
        confidence: Math.round(clamp(conf, 40, 97)),
        detail
      });
    }

    // 1. RESPIRO_ROMPIMENTO
    if (bullTrend && isBear1 && isBull0 && c0.c > c1.h && body1 < atr14 * 0.9) {
      push('RESPIRO_ROMPIMENTO', 'LONG', 74, 'Rompeu máxima do respiro em alta');
    } else if (bearTrend && isBull1 && isBear0 && c0.c < c1.l && body1 < atr14 * 0.9) {
      push('RESPIRO_ROMPIMENTO', 'SHORT', 74, 'Rompeu mínima do respiro em baixa');
    }

    // 2. PULLBACK_EMA9
    const distEma9 = Math.abs(c0.l - ema9) / atr14;
    const distEma9Hi = Math.abs(c0.h - ema9) / atr14;
    if (bullTrend && distEma9 <= 0.45 && isBull0 && c0.c > ema9 && rsi14 < 68) {
      push('PULLBACK_EMA9', 'LONG', 73, 'Toque na EMA9 com retomada compradora');
    } else if (bearTrend && distEma9Hi <= 0.45 && isBear0 && c0.c < ema9 && rsi14 > 32) {
      push('PULLBACK_EMA9', 'SHORT', 73, 'Toque na EMA9 com retomada vendedora');
    }

    // 3. BULL_FLAG_BREAKOUT (Flag Breakout para LONG ou SHORT)
    const tight12 = body1 < atr14 * 0.55 && body2 < atr14 * 0.55;
    if (bullTrend && tight12 && isBull0 && c0.c > Math.max(c1.h, c2.h) && body0 > atr14 * 0.6) {
      push('BULL_FLAG_BREAKOUT', 'LONG', 75, 'Rompimento de bandeira de alta');
    } else if (bearTrend && tight12 && isBear0 && c0.c < Math.min(c1.l, c2.l) && body0 > atr14 * 0.6) {
      push('BULL_FLAG_BREAKOUT', 'SHORT', 75, 'Rompimento de bandeira de baixa');
    }

    // 4. FORCA_COMPRADORA (Força Direcional)
    if (isBull0 && isBull1 && isBull2 && c0.c > c1.c && c1.c > c2.c && body0 > atr14 * 0.7 && er > 0.4 && rsi14 < 74) {
      push('FORCA_COMPRADORA', 'LONG', 71, '3 velas de força compradora + ER alto');
    } else if (isBear0 && isBear1 && isBear2 && c0.c < c1.c && c1.c < c2.c && body0 > atr14 * 0.7 && er > 0.4 && rsi14 > 26) {
      push('FORCA_COMPRADORA', 'SHORT', 71, '3 velas de força vendedora + ER alto');
    }

    // 5. LIQUIDITY_SWEEP
    if (swingLow > 0 && c0.l < swingLow && c0.c > swingLow && lowerWick0 > body0 * 1.3) {
      push('LIQUIDITY_SWEEP', 'LONG', 77, 'Varredura abaixo do suporte + recuperação');
    } else if (swingHigh > 0 && c0.h > swingHigh && c0.c < swingHigh && upperWick0 > body0 * 1.3) {
      push('LIQUIDITY_SWEEP', 'SHORT', 77, 'Varredura acima da resistência + rejeição');
    }

    // 6. SR_BOUNCE
    if (swingLow > 0 && Math.abs(c0.l - swingLow) <= atr14 * 0.35 && isBull0 && lowerWick0 > atr14 * 0.25) {
      push('SR_BOUNCE', 'LONG', 72, 'Rebote confirmado em suporte de 24 velas');
    } else if (swingHigh > 0 && Math.abs(c0.h - swingHigh) <= atr14 * 0.35 && isBear0 && upperWick0 > atr14 * 0.25) {
      push('SR_BOUNCE', 'SHORT', 72, 'Rejeição confirmada em resistência de 24 velas');
    }

    // 7. BOLLINGER_EXTREMO (Extremo Z-Score)
    if (zScore <= -2.0 && isBull0 && rsi14 <= 36) {
      push('BOLLINGER_EXTREMO', 'LONG', 74, `Z-Score ${zScore.toFixed(2)} em sobrevenda`);
    } else if (zScore >= 2.0 && isBear0 && rsi14 >= 64) {
      push('BOLLINGER_EXTREMO', 'SHORT', 74, `Z-Score +${zScore.toFixed(2)} em sobrecompra`);
    }

    // 8. CONTRA_ENGOLFO
    if (zScore <= -1.2 && isBear1 && isBull0 && c0.c > c1.o && c0.o <= c1.c) {
      push('CONTRA_ENGOLFO', 'LONG', 72, 'Engolfo de reversão após queda esticada');
    } else if (zScore >= 1.2 && isBull1 && isBear0 && c0.c < c1.o && c0.o >= c1.c) {
      push('CONTRA_ENGOLFO', 'SHORT', 72, 'Engolfo de reversão após alta esticada');
    }

    // 9. EXAUSTAO_3_VELAS
    if (isBear1 && isBear2 && c3.c < c3.o && body0 < body1 && isBull0 && rsi14 < 40) {
      push('EXAUSTAO_3_VELAS', 'LONG', 70, 'Exaustão após 3 velas de baixa');
    } else if (isBull1 && isBull2 && c3.c > c3.o && body0 < body1 && isBear0 && rsi14 > 60) {
      push('EXAUSTAO_3_VELAS', 'SHORT', 70, 'Exaustão após 3 velas de alta');
    }

    // 10. ESTRELA_REVERSAO
    if (isBear1 && body1 > atr14 * 0.6 && body0 < range0 * 0.32 && lowerWick0 > body0 && c0.c > c1.c && rsi14 < 42) {
      push('ESTRELA_REVERSAO', 'LONG', 69, 'Estrela de reversão em fundo');
    } else if (isBull1 && body1 > atr14 * 0.6 && body0 < range0 * 0.32 && upperWick0 > body0 && c0.c < c1.c && rsi14 > 58) {
      push('ESTRELA_REVERSAO', 'SHORT', 69, 'Estrela de reversão em topo');
    }

    // 11. HARAMI_REVERSAO
    if (isBear1 && isBull0 && body1 > atr14 * 0.7 && c0.o >= c1.c && c0.c <= c1.o && body0 < body1 * 0.6) {
      push('HARAMI_REVERSAO', 'LONG', 67, 'Harami de alta após vela vendedora forte');
    } else if (isBull1 && isBear0 && body1 > atr14 * 0.7 && c0.o <= c1.c && c0.c >= c1.o && body0 < body1 * 0.6) {
      push('HARAMI_REVERSAO', 'SHORT', 67, 'Harami de baixa após vela compradora forte');
    }

    // 12. MARTELO
    if (lowerWick0 >= body0 * 2.0 && upperWick0 <= body0 * 0.5 && body0 > 0 && rsi14 < 48) {
      push('MARTELO', 'LONG', 71, 'Martelo com rejeição inferior >= 2× corpo');
    } else if (upperWick0 >= body0 * 2.0 && lowerWick0 <= body0 * 0.5 && body0 > 0 && rsi14 > 52) {
      push('MARTELO', 'SHORT', 71, 'Shooting Star com rejeição superior >= 2× corpo');
    }

    // 13. ENGOLFO_ALTA (Engolfo Clássico)
    if (isBear1 && isBull0 && body0 > body1 * 1.1 && c0.c >= c1.o && c0.o <= c1.c) {
      push('ENGOLFO_ALTA', 'LONG', 70, 'Engolfo clássico comprador');
    } else if (isBull1 && isBear0 && body0 > body1 * 1.1 && c0.c <= c1.o && c0.o >= c1.c) {
      push('ENGOLFO_ALTA', 'SHORT', 70, 'Engolfo clássico vendedor');
    }

    // 14. SQUEEZE_BREAKOUT (Compressão + Rompimento com Volume)
    if (c4) {
      const avgComp = ((c1.h - c1.l) + (c2.h - c2.l) + (c3.h - c3.l) + (c4.h - c4.l)) / 4;
      const boxHi = Math.max(c1.h, c2.h, c3.h, c4.h);
      const boxLo = Math.min(c1.l, c2.l, c3.l, c4.l);
      if (avgComp < atr14 * 0.72 && volRatio >= 1.3 && body0 > atr14 * 0.6) {
        if (isBull0 && c0.c > boxHi && ema9 >= ema21 && rsi14 < 72) {
          push('SQUEEZE_BREAKOUT', 'LONG', 76, `Rompimento de compressão (Vol ${volRatio.toFixed(1)}×)`);
        } else if (isBear0 && c0.c < boxLo && ema9 <= ema21 && rsi14 > 28) {
          push('SQUEEZE_BREAKOUT', 'SHORT', 76, `Rompimento de compressão (Vol ${volRatio.toFixed(1)}×)`);
        }
      }
    }

    // 15. EMA21_RECLAIM (Stop-hunt na EMA21 + Retomada)
    if (isBull0 && c1.c < ema21 && c0.c > ema21 && body0 > atr14 * 0.45 && (ema5m === 0 || c0.c >= ema5m * 0.997) && rsi14 < 66) {
      push('EMA21_RECLAIM', 'LONG', 74, 'Reclaim da EMA21 com retomada de alta');
    } else if (isBear0 && c1.c > ema21 && c0.c < ema21 && body0 > atr14 * 0.45 && (ema5m === 0 || c0.c <= ema5m * 1.003) && rsi14 > 34) {
      push('EMA21_RECLAIM', 'SHORT', 74, 'Perda da EMA21 com retomada de baixa');
    }

    // 16. VOLUME_MOMENTUM (Impulso Institucional com Volume >= 1.6x)
    if (volRatio >= 1.6 && body0 > atr14 * 0.85 && er >= 0.32) {
      if (isBull0 && bullTrend && rsi14 >= 42 && rsi14 <= 68 && upperWick0 < body0 * 0.4) {
        push('VOLUME_MOMENTUM', 'LONG', 75, `Impulso comprador com volume ${volRatio.toFixed(1)}×`);
      } else if (isBear0 && bearTrend && rsi14 >= 32 && rsi14 <= 58 && lowerWick0 < body0 * 0.4) {
        push('VOLUME_MOMENTUM', 'SHORT', 75, `Impulso vendedor com volume ${volRatio.toFixed(1)}×`);
      }
    }

    // 17. VOL_CLIMAX_REVERSAL (Descoberto via Backtest 1000 velas: Train +$206 / Val +$93)
    if (volRatio >= 2.0 && body0 < range0 * 0.45) {
      if (isBull0 && lowerWick0 > range0 * 0.45 && zScore <= -1.3 && rsi14 <= 40) {
        push('VOL_CLIMAX_REVERSAL', 'LONG', 77, `Clímax de volume ${volRatio.toFixed(1)}× com rejeição inferior`);
      } else if (isBear0 && upperWick0 > range0 * 0.45 && zScore >= 1.3 && rsi14 >= 60) {
        push('VOL_CLIMAX_REVERSAL', 'SHORT', 77, `Clímax de volume ${volRatio.toFixed(1)}× com rejeição superior`);
      }
    }

    // 18. ASYMMETRIC_WICK_TRAP (Descoberto via Backtest 1000 velas: Train 75% / Val 67%)
    if (volRatio >= 1.2) {
      if (isBull0 && lowerWick0 >= atr14 * 0.75 && upperWick0 <= body0 * 0.25 && zScore <= -0.8) {
        push('ASYMMETRIC_WICK_TRAP', 'LONG', 75, 'Armadilha de pavio inferior com volume');
      } else if (isBear0 && upperWick0 >= atr14 * 0.75 && lowerWick0 <= body0 * 0.25 && zScore >= 0.8) {
        push('ASYMMETRIC_WICK_TRAP', 'SHORT', 75, 'Armadilha de pavio superior com volume');
      }
    }

    candidates.sort((a, b) => b.confidence - a.confidence);
    return candidates;
  }

  global.PatternsEngine = {
    PATTERNS,
    BLOCKS,
    PATTERN_MAP,
    checkBlocks,
    evaluatePatterns
  };
})(typeof window !== 'undefined' ? window : globalThis);
