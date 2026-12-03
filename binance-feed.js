/**
 * binance-feed.js — Descoberta Top Liquidez, Carga Paralela de Klines e WebSocket Combinado
 * Suporta Binance Spot e Futuros USDT-M
 */
(function (global) {
  'use strict';

  const ENDPOINTS = {
    spot: {
      rest: 'https://api.binance.com/api/v3',
      ws: 'wss://stream.binance.com:9443/stream?streams='
    },
    futures: {
      rest: 'https://fapi.binance.com/fapi/v1',
      ws: 'wss://fstream.binance.com/stream?streams='
    }
  };

  const STABLE_EXCLUDES = new Set([
    'USDCUSDT', 'FDUSDUSDT', 'TUSDUSDT', 'BUSDUSDT', 'USDPUSDT',
    'DAIUSDT', 'EURUSDT', 'AEURUSDT', 'USDEUSDT', 'USTCUSDT', 'USD1USDT'
  ]);

  class BinanceFeed {
    constructor() {
      this.ws = null;
      this.market = 'futures';
      this.timeframe = '1m';
      this.symbols = [];
      this.reconnectTimer = null;
      this.watchdogTimer = null;
      this.lastMessageTs = 0;
      this.extraTickSymbols = [];
      this.manualClose = false;
      this.onTickCb = null;
      this.onKlineCb = null;
      this.onStatusCb = null;
    }

    setHandlers({ onTick, onKline, onStatus }) {
      this.onTickCb = onTick;
      this.onKlineCb = onKline;
      this.onStatusCb = onStatus;
    }

    _emitStatus(status, detail) {
      if (this.onStatusCb) this.onStatusCb(status, detail);
    }

    /**
     * Descobre os Top N pares USDT por volume 24h (excluindo stablecoins)
     */
    async fetchTopSymbols(market, limit = 30) {
      const ep = ENDPOINTS[market] || ENDPOINTS.futures;
      const res = await fetch(`${ep.rest}/ticker/24hr`);
      if (!res.ok) throw new Error(`HTTP ${res.status} ao buscar pares ${market}`);
      const data = await res.json();

      return data
        .filter(item => {
          const sym = item.symbol;
          const last = parseFloat(item.lastPrice);
          const hi = parseFloat(item.highPrice);
          const lo = parseFloat(item.lowPrice);
          const range24h = last > 0 && hi > lo ? (hi - lo) / last : 0;
          return (
            sym &&
            sym.endsWith('USDT') &&
            !sym.includes('_') &&
            !STABLE_EXCLUDES.has(sym) &&
            parseFloat(item.quoteVolume) > 0 &&
            last > 0 &&
            range24h >= 0.003
          );
        })
        .sort((a, b) => parseFloat(b.quoteVolume) - parseFloat(a.quoteVolume))
        .slice(0, limit)
        .map(item => ({
          symbol: item.symbol,
          lastPrice: parseFloat(item.lastPrice),
          priceChangePercent: parseFloat(item.priceChangePercent),
          quoteVolume: parseFloat(item.quoteVolume)
        }));
    }

    /**
     * Carrega histórico de klines para 1 símbolo
     */
    async fetchKlines(market, symbol, interval = '1m', limit = 180) {
      const ep = ENDPOINTS[market] || ENDPOINTS.futures;
      const url = `${ep.rest}/klines?symbol=${encodeURIComponent(symbol)}&interval=${interval}&limit=${limit}`;
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status} klines ${symbol}`);
      const raw = await res.json();
      return raw.map(k => ({
        t: Number(k[0]),
        o: parseFloat(k[1]),
        h: parseFloat(k[2]),
        l: parseFloat(k[3]),
        c: parseFloat(k[4]),
        v: parseFloat(k[5])
      }));
    }

    /**
     * Carrega histórico em paralelo (Promise.all) para todos os pares ativos
     */
    async loadAllKlines(market, symbols, interval = '1m', limit = 180) {
      const tasks = symbols.map(sym =>
        this.fetchKlines(market, sym, interval, limit)
          .then(klines => ({ symbol: sym, klines, ok: true }))
          .catch(err => ({ symbol: sym, klines: [], ok: false, err }))
      );
      return Promise.all(tasks);
    }

    /**
     * Conecta WebSocket combinado (@aggTrade + @kline_<tf>)
     */
    connectStream(market, symbols, timeframe = '1m', extraTickSymbols = []) {
      this.disconnect();
      this.market = market;
      this.symbols = symbols.slice();
      this.extraTickSymbols = extraTickSymbols.slice();
      this.timeframe = timeframe;
      this.manualClose = false;

      if (!this.symbols.length && !this.extraTickSymbols.length) return;

      const ep = ENDPOINTS[market] || ENDPOINTS.futures;
      const streams = [];
      const seen = new Set();
      for (let i = 0; i < this.symbols.length; i++) {
        const s = this.symbols[i].toLowerCase();
        seen.add(s);
        streams.push(`${s}@aggTrade`);
        streams.push(`${s}@kline_${timeframe}`);
      }
      for (let i = 0; i < this.extraTickSymbols.length; i++) {
        const s = this.extraTickSymbols[i].toLowerCase();
        if (!seen.has(s)) {
          seen.add(s);
          streams.push(`${s}@aggTrade`);
        }
      }

      const url = ep.ws + streams.join('/');
      this._emitStatus('connecting', `${market.toUpperCase()} · ${this.symbols.length} pares`);
      this.lastMessageTs = Date.now();

      const ws = new WebSocket(url);
      this.ws = ws;

      ws.onopen = () => {
        if (this.ws !== ws) return;
        this.lastMessageTs = Date.now();
        this._emitStatus('connected', `${market.toUpperCase()} · Ao Vivo (${timeframe})`);
      };

      ws.onmessage = (evt) => {
        this.lastMessageTs = Date.now();
        try {
          const msg = JSON.parse(evt.data);
          const payload = msg.data || msg;
          if (!payload || !payload.e) return;

          if (payload.e === 'aggTrade' && this.onTickCb) {
            this.onTickCb(
              payload.s,
              parseFloat(payload.p),
              Number(payload.T || payload.E)
            );
          } else if (payload.e === 'kline' && payload.k && this.onKlineCb) {
            const k = payload.k;
            this.onKlineCb(payload.s, {
              t: Number(k.t),
              o: parseFloat(k.o),
              h: parseFloat(k.h),
              l: parseFloat(k.l),
              c: parseFloat(k.c),
              v: parseFloat(k.v),
              closed: Boolean(k.x)
            });
          }
        } catch (_) {}
      };

      ws.onerror = () => {
        if (this.ws !== ws) return;
        this._emitStatus('error', 'Erro no WebSocket Binance');
      };

      ws.onclose = () => {
        if (this.ws !== ws) return;
        this._emitStatus('disconnected', 'Desconectado');
        if (!this.manualClose) {
          this.reconnectTimer = setTimeout(() => {
            this.connectStream(this.market, this.symbols, this.timeframe, this.extraTickSymbols);
          }, 2500);
        }
      };

      // Watchdog 24/7: reconecta se ficar > 25s sem receber nenhuma mensagem
      this.watchdogTimer = setInterval(() => {
        if (this.manualClose || this.ws !== ws) return;
        if (Date.now() - this.lastMessageTs > 25000) {
          this._emitStatus('connecting', 'Reconectando (Watchdog)...');
          this.connectStream(this.market, this.symbols, this.timeframe, this.extraTickSymbols);
        }
      }, 10000);
    }

    disconnect() {
      this.manualClose = true;
      if (this.watchdogTimer) {
        clearInterval(this.watchdogTimer);
        this.watchdogTimer = null;
      }
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      if (this.ws) {
        try {
          this.ws.onopen = null;
          this.ws.onmessage = null;
          this.ws.onerror = null;
          this.ws.onclose = null;
          this.ws.close();
        } catch (_) {}
        this.ws = null;
      }
    }
  }

  global.BinanceFeed = BinanceFeed;
})(window);
