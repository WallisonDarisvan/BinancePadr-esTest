/**
 * stats-store.js — Persistência localStorage + Aprendizado EWMA + Export/Import JSON
 */
(function (global) {
  'use strict';

  const STORAGE_KEY = 'crypto_monitor_binance_stats_v1';
  const CONFIG_KEY = 'crypto_monitor_binance_config_v1';
  const EWMA_ALPHA = 0.18;

  class StatsStore {
    constructor() {
      this.stats = this._loadStats();
    }

    _loadStats() {
      try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (raw) return JSON.parse(raw);
      } catch (_) {}
      return { patterns: {}, pairPatterns: {}, totalWins: 0, totalLosses: 0, totalPnl: 0 };
    }

    save() {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(this.stats));
      } catch (_) {}
    }

    recordOutcome(patternId, isWin, pnl, symbol) {
      if (!patternId) return;
      if (!this.stats.patterns[patternId]) {
        this.stats.patterns[patternId] = {
          wins: 0,
          losses: 0,
          ewmaWinRate: 0.55,
          netPnl: 0
        };
      }
      const p = this.stats.patterns[patternId];
      if (isWin) {
        p.wins += 1;
        this.stats.totalWins += 1;
      } else {
        p.losses += 1;
        this.stats.totalLosses += 1;
      }
      p.ewmaWinRate = EWMA_ALPHA * (isWin ? 1 : 0) + (1 - EWMA_ALPHA) * p.ewmaWinRate;
      p.netPnl += pnl;
      this.stats.totalPnl += pnl;

      // Rastreamento por Par + Padrão (punição temporária local de 45 min)
      if (symbol) {
        if (!this.stats.pairPatterns) this.stats.pairPatterns = {};
        const key = `${symbol}_${patternId}`;
        if (!this.stats.pairPatterns[key]) {
          this.stats.pairPatterns[key] = { wins: 0, losses: 0, ewmaWinRate: 0.55, netPnl: 0, suspendedUntil: 0 };
        }
        const pp = this.stats.pairPatterns[key];
        if (isWin) pp.wins += 1;
        else pp.losses += 1;
        pp.ewmaWinRate = EWMA_ALPHA * (isWin ? 1 : 0) + (1 - EWMA_ALPHA) * pp.ewmaWinRate;
        pp.netPnl += pnl;

        const ppTotal = pp.wins + pp.losses;
        if (ppTotal >= 3 && (pp.ewmaWinRate < 0.45 || pp.netPnl < 0)) {
          pp.suspendedUntil = Date.now() + 45 * 60 * 1000;
        }
      }

      this.save();
    }

    getPatternStat(patternId) {
      return this.stats.patterns[patternId] || {
        wins: 0,
        losses: 0,
        ewmaWinRate: 0.55,
        netPnl: 0
      };
    }

    /**
     * Ajuste de confiança [-6, +6] baseado no EWMA do padrão
     */
    getConfidenceAdjust(patternId) {
      const p = this.stats.patterns[patternId];
      if (!p || (p.wins + p.losses) < 3) return 0;
      const diff = p.ewmaWinRate - 0.55;
      return Math.max(-6, Math.min(6, Math.round(diff * 25)));
    }

    /**
     * Verifica se a combinação específica Par + Padrão está suspensa temporariamente
     */
    isPairPatternSuspended(symbol, patternId) {
      if (!symbol || !patternId || !this.stats.pairPatterns) return false;
      const key = `${symbol}_${patternId}`;
      const pp = this.stats.pairPatterns[key];
      if (!pp || !pp.suspendedUntil) return false;
      if (Date.now() < pp.suspendedUntil) return true;
      // Expirou a suspensão: limpa para reavaliar no novo momento do mercado
      pp.suspendedUntil = 0;
      pp.wins = 0;
      pp.losses = 0;
      pp.netPnl = 0;
      pp.ewmaWinRate = 0.55;
      this.save();
      return false;
    }

    getSuspendedPairCount(patternId) {
      if (!this.stats.pairPatterns) return 0;
      const now = Date.now();
      let count = 0;
      const suffix = `_${patternId}`;
      for (const [k, pp] of Object.entries(this.stats.pairPatterns)) {
        if (k.endsWith(suffix) && pp.suspendedUntil > now) count++;
      }
      return count;
    }

    isPatternPunished() {
      return false;
    }

    reset() {
      this.stats = { patterns: {}, pairPatterns: {}, totalWins: 0, totalLosses: 0, totalPnl: 0 };
      this.save();
    }

    exportPayload(currentConfig) {
      return JSON.stringify({
        version: 1,
        exportedAt: new Date().toISOString(),
        config: currentConfig,
        stats: this.stats
      }, null, 2);
    }

    importPayload(jsonText) {
      const data = JSON.parse(jsonText);
      if (!data || typeof data !== 'object') throw new Error('JSON inválido');
      if (data.stats && data.stats.patterns) {
        this.stats = data.stats;
        this.save();
      }
      if (data.config) {
        this.saveConfig(data.config);
      }
      return data;
    }

    saveConfig(cfg) {
      try {
        localStorage.setItem(CONFIG_KEY, JSON.stringify(cfg));
      } catch (_) {}
    }

    loadConfig() {
      try {
        const raw = localStorage.getItem(CONFIG_KEY);
        if (raw) return JSON.parse(raw);
      } catch (_) {}
      return null;
    }
  }

  global.StatsStore = StatsStore;
})(window);
