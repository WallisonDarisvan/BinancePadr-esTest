/**
 * server.js — Motor 24/7 em Node.js para EasyPanel / VPS
 * Roda PocketAnalyzer, Bot Auto, Simulador, Backtest e Feed Binance 24h
 * Sincroniza em tempo real com PC e Celular via SSE + REST
 */
'use strict';

const fs = require('fs');
const path = require('path');
const express = require('express');
const WebSocket = require('ws');

// Carrega .env local se existir (no EasyPanel as vars vêm do ambiente)
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) {
      process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
    }
  }
}

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const APP_PASSWORD = (process.env.APP_PASSWORD || '').trim();
const STATE_FILE = path.join(DATA_DIR, 'state.json');

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

// Reaproveita módulos isomórficos do projeto
require('./patterns.js');
require('./analyzer.js');
require('./backtest.js');

const PatternsEngine = globalThis.PatternsEngine;
const PocketAnalyzer = globalThis.PocketAnalyzer;
const BacktestEngine = globalThis.BacktestEngine;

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

const EWMA_ALPHA = 0.18;
const defaultEnabled = PatternsEngine.PATTERNS.map(p => p.id);

// ==================== ESTADO PERSISTENTE ====================
function loadState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch (err) {
    console.error('Erro ao ler state.json:', err.message);
  }
  return null;
}

const saved = loadState() || {};
let config = Object.assign({
  market: 'futures',
  timeframe: '5m',
  leverage: 5,
  initialBalance: 50000,
  maxPositions: 6,
  margin: 500,
  feePct: 0.05,
  tpSlMode: 'atr',
  tpAtrMult: 2.0,
  slAtrMult: 1.0,
  tpPct: 0.40,
  slPct: 0.25,
  minConfidence: 70,
  gridSize: 15,
  filterBomOnly: false,
  autoSwapRuim: true,
  autoFilterBacktest: true,
  botAuto: false,
  frenzyMode: false,
  soundOn: true,
  enabledPatterns: defaultEnabled
}, saved.config || {});

let wallet = Object.assign({
  balance: config.initialBalance || 50000,
  realizedPnl: 0,
  openPositions: [],
  closedTrades: []
}, saved.wallet || {});

let statsData = Object.assign({
  patterns: {},
  pairPatterns: {},
  totalWins: 0,
  totalLosses: 0,
  totalPnl: 0
}, saved.stats || {});

let activeSymbols = Array.isArray(saved.activeSymbols) && saved.activeSymbols.length === 15
  ? saved.activeSymbols
  : [];

let cardHistoryMap = saved.cardHistoryMap && typeof saved.cardHistoryMap === 'object'
  ? saved.cardHistoryMap
  : {};

let saveTimer = null;
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveNow();
  }, 600);
}

function saveNow() {
  try {
    Object.keys(analyzers).forEach(sym => {
      if (analyzers[sym] && analyzers[sym].history.length) {
        cardHistoryMap[`${config.market}_${sym}`] = analyzers[sym].history.slice(0, 30);
      }
    });
    const payload = {
      config,
      wallet,
      stats: statsData,
      activeSymbols,
      cardHistoryMap
    };
    const tmp = STATE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(payload));
    fs.renameSync(tmp, STATE_FILE);
  } catch (err) {
    console.error('Erro ao salvar state.json:', err.message);
  }
}

// Adapter StatsStore compatível com PocketAnalyzer
const serverStatsStore = {
  recordOutcome(patternId, isWin, pnl, symbol) {
    if (!patternId) return;
    if (!statsData.patterns[patternId]) {
      statsData.patterns[patternId] = { wins: 0, losses: 0, ewmaWinRate: 0.55, netPnl: 0 };
    }
    const p = statsData.patterns[patternId];
    if (isWin) { p.wins += 1; statsData.totalWins += 1; }
    else { p.losses += 1; statsData.totalLosses += 1; }
    p.ewmaWinRate = EWMA_ALPHA * (isWin ? 1 : 0) + (1 - EWMA_ALPHA) * p.ewmaWinRate;
    p.netPnl += pnl;
    statsData.totalPnl += pnl;

    if (symbol) {
      if (!statsData.pairPatterns) statsData.pairPatterns = {};
      const key = `${symbol}_${patternId}`;
      if (!statsData.pairPatterns[key]) {
        statsData.pairPatterns[key] = { wins: 0, losses: 0, ewmaWinRate: 0.55, netPnl: 0, suspendedUntil: 0 };
      }
      const pp = statsData.pairPatterns[key];
      if (isWin) pp.wins += 1; else pp.losses += 1;
      pp.ewmaWinRate = EWMA_ALPHA * (isWin ? 1 : 0) + (1 - EWMA_ALPHA) * pp.ewmaWinRate;
      pp.netPnl += pnl;
      if (pp.wins + pp.losses >= 3 && (pp.ewmaWinRate < 0.45 || pp.netPnl < 0)) {
        pp.suspendedUntil = Date.now() + 45 * 60 * 1000;
      }
    }
    scheduleSave();
  },
  getConfidenceAdjust(patternId) {
    const p = statsData.patterns[patternId];
    if (!p || (p.wins + p.losses) < 3) return 0;
    const diff = p.ewmaWinRate - 0.55;
    return Math.max(-6, Math.min(6, Math.round(diff * 25)));
  },
  isPairPatternSuspended(symbol, patternId) {
    if (!symbol || !patternId || !statsData.pairPatterns) return false;
    const pp = statsData.pairPatterns[`${symbol}_${patternId}`];
    if (!pp || !pp.suspendedUntil) return false;
    if (Date.now() < pp.suspendedUntil) return true;
    pp.suspendedUntil = 0;
    pp.wins = 0; pp.losses = 0; pp.netPnl = 0; pp.ewmaWinRate = 0.55;
    scheduleSave();
    return false;
  },
  reset() {
    statsData = { patterns: {}, pairPatterns: {}, totalWins: 0, totalLosses: 0, totalPnl: 0 };
    scheduleSave();
  }
};

// ==================== MOTOR BINANCE 24/7 ====================
let topSymbols = [];
let analyzers = Object.create(null);
let klinesCache = Object.create(null);
let backtestRows = [];
let wsStatus = { status: 'connecting', detail: 'Iniciando servidor...' };
let wsClient = null;
let wsReconnectTimer = null;
let wsWatchdogTimer = null;
let wsLastMsgTs = 0;
let wsManualClose = false;
let swappingSymbols = new Set();
let reservedSymbols = new Set();
let lastSwapTs = Object.create(null);
let lossCooldownUntil = Object.create(null);
let reconnectDebounce = null;

async function fetchTopSymbols(market, limit = 100) {
  const ep = ENDPOINTS[market] || ENDPOINTS.futures;
  const res = await fetch(`${ep.rest}/ticker/24hr`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  return data
    .filter(item => {
      const sym = item.symbol;
      const last = parseFloat(item.lastPrice);
      const hi = parseFloat(item.highPrice);
      const lo = parseFloat(item.lowPrice);
      const range24h = last > 0 && hi > lo ? (hi - lo) / last : 0;
      return sym && sym.endsWith('USDT') && !sym.includes('_') && !STABLE_EXCLUDES.has(sym) &&
        parseFloat(item.quoteVolume) > 0 && last > 0 && range24h >= 0.003;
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

async function fetchKlines(market, symbol, interval = '5m', limit = 180) {
  const ep = ENDPOINTS[market] || ENDPOINTS.futures;
  const res = await fetch(`${ep.rest}/klines?symbol=${encodeURIComponent(symbol)}&interval=${interval}&limit=${limit}`);
  if (!res.ok) throw new Error(`HTTP ${res.status} klines ${symbol}`);
  const raw = await res.json();
  return raw.map(k => ({
    t: Number(k[0]), o: parseFloat(k[1]), h: parseFloat(k[2]),
    l: parseFloat(k[3]), c: parseFloat(k[4]), v: parseFloat(k[5])
  }));
}

async function loadAllKlines(market, symbols, interval = '5m', limit = 180) {
  return Promise.all(symbols.map(sym =>
    fetchKlines(market, sym, interval, limit)
      .then(klines => ({ symbol: sym, klines, ok: true }))
      .catch(err => ({ symbol: sym, klines: [], ok: false, err }))
  ));
}

function getExtraTickSymbols() {
  const activeSet = new Set(activeSymbols);
  const extras = [];
  for (const p of wallet.openPositions) {
    if (!activeSet.has(p.symbol) && !extras.includes(p.symbol)) extras.push(p.symbol);
  }
  return extras;
}

function disconnectWS() {
  wsManualClose = true;
  if (wsWatchdogTimer) { clearInterval(wsWatchdogTimer); wsWatchdogTimer = null; }
  if (wsReconnectTimer) { clearTimeout(wsReconnectTimer); wsReconnectTimer = null; }
  if (wsClient) {
    const oldWs = wsClient;
    wsClient = null;
    try {
      oldWs.removeAllListeners();
      // Mantém listener de erro para evitar crash quando fechar em estado CONNECTING
      oldWs.on('error', () => {});
      if (oldWs.readyState === WebSocket.CONNECTING) oldWs.terminate();
      else oldWs.close();
    } catch (_) {}
  }
}

function connectWS() {
  disconnectWS();
  const extras = getExtraTickSymbols();
  if (!activeSymbols.length && !extras.length) return;

  wsManualClose = false;
  const ep = ENDPOINTS[config.market] || ENDPOINTS.futures;
  const streams = [];
  const seen = new Set();

  for (const sym of activeSymbols) {
    const s = sym.toLowerCase();
    seen.add(s);
    streams.push(`${s}@aggTrade`);
    streams.push(`${s}@kline_${config.timeframe}`);
  }
  for (const sym of extras) {
    const s = sym.toLowerCase();
    if (!seen.has(s)) { seen.add(s); streams.push(`${s}@aggTrade`); }
  }

  const url = ep.ws + streams.join('/');
  wsStatus = { status: 'connecting', detail: `${config.market.toUpperCase()} · ${activeSymbols.length} pares` };
  wsLastMsgTs = Date.now();
  broadcastSSE();

  const ws = new WebSocket(url);
  wsClient = ws;

  ws.on('open', () => {
    if (wsClient !== ws) return;
    wsLastMsgTs = Date.now();
    wsStatus = { status: 'connected', detail: `${config.market.toUpperCase()} · 24/7 (${config.timeframe})` };
    broadcastSSE();
  });

  ws.on('message', (raw) => {
    wsLastMsgTs = Date.now();
    try {
      const msg = JSON.parse(raw.toString());
      const payload = msg.data || msg;
      if (!payload || !payload.e) return;

      if (payload.e === 'aggTrade') {
        handleTick(payload.s, parseFloat(payload.p), Number(payload.T || payload.E));
      } else if (payload.e === 'kline' && payload.k) {
        const k = payload.k;
        handleKline(payload.s, {
          t: Number(k.t), o: parseFloat(k.o), h: parseFloat(k.h),
          l: parseFloat(k.l), c: parseFloat(k.c), v: parseFloat(k.v),
          closed: Boolean(k.x)
        });
      }
    } catch (_) {}
  });

  ws.on('error', () => {
    if (wsClient !== ws) return;
    wsStatus = { status: 'error', detail: 'Erro WebSocket Binance' };
  });

  ws.on('close', () => {
    if (wsClient !== ws) return;
    wsStatus = { status: 'disconnected', detail: 'Reconectando...' };
    if (!wsManualClose) {
      wsReconnectTimer = setTimeout(connectWS, 2500);
    }
  });

  wsWatchdogTimer = setInterval(() => {
    if (wsManualClose || wsClient !== ws) return;
    if (Date.now() - wsLastMsgTs > 25000) {
      wsStatus = { status: 'connecting', detail: 'Reconectando (Watchdog)...' };
      connectWS();
    }
  }, 10000);
}

function handleTick(symbol, price, ts) {
  checkPositionsOnTick(symbol, price);
  const an = analyzers[symbol];
  if (!an) return;

  const prevOfficialTs = an.lastOfficialTs;
  const sig = an.onTick(price, ts);
  if (sig && sig.official && an.lastOfficialTs !== prevOfficialTs) {
    onOfficialSignal(symbol, sig, an);
  }
  markDirty();
}

function handleKline(symbol, k) {
  const an = analyzers[symbol];
  if (!an) return;

  const cache = klinesCache[symbol];
  if (cache && cache.length) {
    const last = cache[cache.length - 1];
    if (last.t === k.t) cache[cache.length - 1] = k;
    else if (k.t > last.t) {
      cache.push(k);
      if (cache.length > 256) cache.shift();
    }
  }

  const prevOfficialTs = an.lastOfficialTs;
  const sig = an.onKline(k);
  if (sig && sig.official && an.lastOfficialTs !== prevOfficialTs) {
    onOfficialSignal(symbol, sig, an);
  }
  if (config.autoSwapRuim && an.marketQuality === 'RUIM') {
    handleBadMarket(symbol);
  }
  markDirty();
}

function onOfficialSignal(symbol, sig, an) {
  if (!an || an.marketQuality === 'RUIM') return;
  if (config.filterBomOnly && an.marketQuality !== 'BOM') return;
  if (sig.patternId && serverStatsStore.isPairPatternSuspended(symbol, sig.patternId)) return;

  if (config.botAuto) {
    if (lossCooldownUntil[symbol] && Date.now() < lossCooldownUntil[symbol]) return;
    openSimulatedPosition(symbol, sig.direction, sig.patternId, sig.patternName, an, true);
  }
}

function openSimulatedPosition(symbol, direction, patternId, patternName, an, isAuto = false) {
  if (direction !== 'LONG' && direction !== 'SHORT') return;
  if (isAuto && config.market === 'spot' && direction === 'SHORT') return;
  if (isAuto) {
    const maxPos = Math.max(1, Number(config.maxPositions) || 6);
    if (wallet.openPositions.length >= maxPos) return;
  }
  if (!config.frenzyMode && wallet.openPositions.some(p => p.symbol === symbol)) return;

  const leverage = config.market === 'spot' ? 1 : config.leverage;
  const margin = Math.min(config.margin, wallet.balance);
  if (margin < 1) return;

  const entryPrice = an ? an.lastPrice : 0;
  if (!entryPrice || entryPrice <= 0) return;

  const atr = (an && an.atr14 > 0) ? an.atr14 : entryPrice * 0.003;
  const tpDist = config.tpSlMode === 'atr' ? atr * config.tpAtrMult : entryPrice * (config.tpPct / 100);
  const slDist = config.tpSlMode === 'atr' ? atr * config.slAtrMult : entryPrice * (config.slPct / 100);

  wallet.balance -= margin;
  wallet.openPositions.push({
    id: `${symbol}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    symbol,
    direction,
    patternId: patternId || 'MANUAL',
    patternName: patternName || 'Entrada Manual',
    leverage,
    margin,
    feePct: config.feePct,
    entryPrice,
    currentPrice: entryPrice,
    tpPrice: direction === 'LONG' ? entryPrice + tpDist : entryPrice - tpDist,
    slPrice: direction === 'LONG' ? entryPrice - slDist : entryPrice + slDist,
    atr,
    tpDist,
    beActive: false,
    openedAt: Date.now()
  });

  scheduleSave();
  broadcastSSE();
}

function calcUnrealizedPnl(pos, price) {
  const rawPct = pos.direction === 'LONG'
    ? (price - pos.entryPrice) / pos.entryPrice
    : (pos.entryPrice - price) / pos.entryPrice;
  const notional = pos.margin * pos.leverage;
  const feeCost = notional * (pos.feePct / 100) * 2;
  return { netPnl: (rawPct * notional) - feeCost, feeCost };
}

function checkPositionsOnTick(symbol, price) {
  let changed = false;
  for (let i = wallet.openPositions.length - 1; i >= 0; i--) {
    const pos = wallet.openPositions[i];
    if (pos.symbol !== symbol) continue;
    pos.currentPrice = price;

    const posAtr = pos.atr || (pos.entryPrice * 0.003);
    const posTpDist = pos.tpDist || (posAtr * 2.0);
    const feeBuffer = pos.entryPrice * (pos.feePct / 100) * 2.2;
    const beTrigger = Math.max(posTpDist * 0.72, feeBuffer * 2.0);
    const trailDist = Math.max(posAtr * 0.85, feeBuffer);

    if (pos.direction === 'LONG') {
      if (price - pos.entryPrice >= beTrigger) {
        pos.beActive = true;
        const nextSl = Math.max(pos.entryPrice + feeBuffer, price - trailDist);
        if (nextSl > pos.slPrice) pos.slPrice = nextSl;
      }
    } else {
      if (pos.entryPrice - price >= beTrigger) {
        pos.beActive = true;
        const nextSl = Math.min(pos.entryPrice - feeBuffer, price + trailDist);
        if (nextSl < pos.slPrice) pos.slPrice = nextSl;
      }
    }

    let reason = null;
    if (pos.direction === 'LONG') {
      if (price >= pos.tpPrice) reason = 'TP Atingido';
      else if (price <= pos.slPrice) reason = pos.beActive ? 'Trailing / BE' : 'SL Atingido';
    } else {
      if (price <= pos.tpPrice) reason = 'TP Atingido';
      else if (price >= pos.slPrice) reason = pos.beActive ? 'Trailing / BE' : 'SL Atingido';
    }

    if (reason) {
      closePositionAtIndex(i, price, reason);
      changed = true;
    }
  }
  if (changed) {
    scheduleSave();
    broadcastSSE();
  }
}

function closePositionAtIndex(idx, exitPrice, reason) {
  const pos = wallet.openPositions[idx];
  if (!pos) return;
  const { netPnl: rawNetPnl, feeCost } = calcUnrealizedPnl(pos, exitPrice);
  const netPnl = Math.max(-pos.margin, rawNetPnl);
  wallet.balance += pos.margin + netPnl;
  wallet.realizedPnl += netPnl;

  wallet.closedTrades.unshift({
    ts: Date.now(),
    symbol: pos.symbol,
    direction: pos.direction,
    patternName: pos.patternName,
    entryPrice: pos.entryPrice,
    exitPrice,
    reason,
    feeCost,
    netPnl
  });
  if (wallet.closedTrades.length > 1000) wallet.closedTrades.length = 1000;

  if (netPnl < 0) {
    const coolMs = config.timeframe === '5m' ? 15 * 60 * 1000 : 4 * 60 * 1000;
    lossCooldownUntil[pos.symbol] = Date.now() + coolMs;
  }
  if (pos.patternId && pos.patternId !== 'MANUAL') {
    serverStatsStore.recordOutcome(pos.patternId, netPnl > 0, netPnl, pos.symbol);
  }
  wallet.openPositions.splice(idx, 1);
}

async function handleBadMarket(badSymbol) {
  if (wallet.openPositions.some(p => p.symbol === badSymbol)) return;
  const now = Date.now();
  if (swappingSymbols.has(badSymbol)) return;
  if (lastSwapTs[badSymbol] && now - lastSwapTs[badSymbol] < 30000) return;
  if (activeSymbols.indexOf(badSymbol) === -1) return;

  swappingSymbols.add(badSymbol);
  lastSwapTs[badSymbol] = now;

  try {
    const activeSet = new Set(activeSymbols);
    const candidates = topSymbols
      .map(t => t.symbol)
      .filter(s => !activeSet.has(s) && !swappingSymbols.has(s) && !reservedSymbols.has(s));

    const enabledSet = new Set(config.enabledPatterns);
    let chosen = null;
    let fallbackMod = null;

    for (let i = 0; i < candidates.length && i < 40; i += 5) {
      const batchSyms = candidates.slice(i, i + 5).filter(s => !reservedSymbols.has(s));
      if (!batchSyms.length) continue;
      const batch = await loadAllKlines(config.market, batchSyms, config.timeframe, 180);

      for (const item of batch) {
        if (!item.ok || !item.klines.length || reservedSymbols.has(item.symbol)) continue;
        const testAn = new PocketAnalyzer(item.symbol, {
          timeframe: config.timeframe,
          feeRate: config.feePct / 100,
          minConfidence: config.minConfidence,
          enabledPatterns: enabledSet,
          statsStore: serverStatsStore
        });
        testAn.loadHistory(item.klines);

        if (testAn.marketQuality === 'BOM') {
          chosen = { symbol: item.symbol, klines: item.klines, analyzer: testAn };
          break;
        } else if (!fallbackMod && testAn.marketQuality === 'MODERADO') {
          fallbackMod = { symbol: item.symbol, klines: item.klines, analyzer: testAn };
        }
      }
      if (chosen) break;
    }

    const pick = chosen || fallbackMod;
    if (!pick || reservedSymbols.has(pick.symbol) || activeSymbols.includes(pick.symbol)) return;

    reservedSymbols.add(pick.symbol);
    const currentIdx = activeSymbols.indexOf(badSymbol);
    if (currentIdx === -1) { reservedSymbols.delete(pick.symbol); return; }

    activeSymbols[currentIdx] = pick.symbol;
    delete analyzers[badSymbol];
    delete klinesCache[badSymbol];
    analyzers[pick.symbol] = pick.analyzer;
    klinesCache[pick.symbol] = pick.klines;
    lastSwapTs[pick.symbol] = Date.now();
    reservedSymbols.delete(pick.symbol);
    scheduleSave();

    if (reconnectDebounce) clearTimeout(reconnectDebounce);
    reconnectDebounce = setTimeout(connectWS, 600);
    broadcastSSE();
  } finally {
    swappingSymbols.delete(badSymbol);
  }
}

function runBacktest(applyAutoFilter = false) {
  const btConfig = {
    timeframe: config.timeframe,
    leverage: config.market === 'spot' ? 1 : config.leverage,
    margin: config.margin,
    feePct: config.feePct,
    tpSlMode: config.tpSlMode,
    tpAtrMult: config.tpAtrMult,
    slAtrMult: config.slAtrMult,
    tpPct: config.tpPct,
    slPct: config.slPct,
    minConfidence: config.minConfidence
  };
  backtestRows = BacktestEngine.runBacktest(klinesCache, btConfig);

  if (applyAutoFilter && config.autoFilterBacktest && backtestRows.length > 0) {
    const winners = backtestRows.filter(r => r.netPnl > 0).map(r => r.id);
    config.enabledPatterns = winners.length > 0
      ? winners
      : backtestRows.slice(0, 3).map(r => r.id);
    pushConfigToAnalyzers();
  }
  return backtestRows;
}

function pushConfigToAnalyzers() {
  const enabledSet = new Set(config.enabledPatterns);
  Object.values(analyzers).forEach(an => {
    an.setConfig({
      timeframe: config.timeframe,
      feeRate: config.feePct / 100,
      minConfidence: config.minConfidence,
      enabledPatterns: enabledSet
    });
  });
  scheduleSave();
}

async function bootMarket() {
  disconnectWS();
  wsStatus = { status: 'connecting', detail: 'Buscando Top 100 Binance...' };
  broadcastSSE();

  try {
    topSymbols = await fetchTopSymbols(config.market, 100);
    if (activeSymbols.length !== 15) {
      activeSymbols = topSymbols.slice(0, 15).map(t => t.symbol);
    }
    const availableSet = new Set(topSymbols.map(t => t.symbol));
    const fallback = topSymbols.map(t => t.symbol);
    let fbIdx = 0;
    activeSymbols = activeSymbols.map(s => {
      if (availableSet.has(s)) return s;
      while (fbIdx < fallback.length && activeSymbols.includes(fallback[fbIdx])) fbIdx++;
      return fallback[fbIdx++] || fallback[0];
    });

    const enabledSet = new Set(config.enabledPatterns);
    analyzers = Object.create(null);
    klinesCache = Object.create(null);

    for (const sym of activeSymbols) {
      const an = new PocketAnalyzer(sym, {
        timeframe: config.timeframe,
        feeRate: config.feePct / 100,
        minConfidence: config.minConfidence,
        enabledPatterns: enabledSet,
        statsStore: serverStatsStore
      });
      const histKey = `${config.market}_${sym}`;
      if (Array.isArray(cardHistoryMap[histKey])) {
        an.history = cardHistoryMap[histKey].slice(0, 40);
      }
      analyzers[sym] = an;
    }

    const batch = await loadAllKlines(config.market, activeSymbols, config.timeframe, 180);
    for (const item of batch) {
      if (item.ok && item.klines.length) {
        klinesCache[item.symbol] = item.klines;
        if (analyzers[item.symbol]) analyzers[item.symbol].loadHistory(item.klines);
      }
    }

    runBacktest(true);
    scheduleSave();
    connectWS();
    broadcastSSE();

    if (config.autoSwapRuim) {
      activeSymbols.forEach(sym => {
        if (analyzers[sym] && analyzers[sym].marketQuality === 'RUIM') {
          handleBadMarket(sym);
        }
      });
    }
  } catch (err) {
    wsStatus = { status: 'error', detail: 'Erro API Binance' };
    console.error('bootMarket error:', err.message);
    setTimeout(bootMarket, 5000);
  }
}

// ==================== SNAPSHOT & SSE ====================
function buildSnapshot(includeCandles = false) {
  const cards = {};
  for (const sym of activeSymbols) {
    const an = analyzers[sym];
    if (!an) continue;
    cards[sym] = {
      symbol: sym,
      lastPrice: an.lastPrice,
      marketQuality: an.marketQuality,
      signal: an.signal,
      history: an.history.slice(0, 18),
      candles: includeCandles ? an.getRecentCandles(60) : undefined
    };
  }
  return {
    config,
    wallet,
    stats: statsData,
    topSymbols,
    activeSymbols,
    cards,
    wsStatus,
    backtestRows
  };
}

const sseClients = new Set();
let dirtyBroadcastTimer = null;

function markDirty() {
  if (dirtyBroadcastTimer) return;
  dirtyBroadcastTimer = setTimeout(() => {
    dirtyBroadcastTimer = null;
    broadcastSSE();
  }, 450);
}

function broadcastSSE() {
  if (sseClients.size === 0) return;
  const includeCandles = config.gridSize <= 4;
  const payload = `data: ${JSON.stringify(buildSnapshot(includeCandles))}\n\n`;
  for (const res of sseClients) {
    try { res.write(payload); } catch (_) { sseClients.delete(res); }
  }
}

// ==================== EXPRESS HTTP + API ====================
const app = express();
app.use(express.json({ limit: '2mb' }));

function authMiddleware(req, res, next) {
  if (!APP_PASSWORD) return next();
  const provided = req.headers['x-app-password'] || req.query.pwd || '';
  if (provided === APP_PASSWORD) return next();
  return res.status(401).json({ error: 'Senha inválida ou não informada' });
}

app.get('/health', (_req, res) => {
  res.json({ ok: true, wsStatus, openPositions: wallet.openPositions.length });
});

app.get('/api/auth-check', (req, res) => {
  if (!APP_PASSWORD) return res.json({ required: false, ok: true });
  const provided = req.headers['x-app-password'] || req.query.pwd || '';
  return res.json({ required: true, ok: provided === APP_PASSWORD });
});

app.get('/api/state', authMiddleware, (_req, res) => {
  res.json(buildSnapshot(true));
});

app.get('/api/stream', authMiddleware, (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'X-Accel-Buffering': 'no',
    Connection: 'keep-alive'
  });
  res.write(`data: ${JSON.stringify(buildSnapshot(true))}\n\n`);
  sseClients.add(res);
  const keepalive = setInterval(() => {
    try { res.write(': keepalive\n\n'); } catch (_) {}
  }, 15000);
  req.on('close', () => {
    clearInterval(keepalive);
    sseClients.delete(res);
  });
});

app.post('/api/config', authMiddleware, async (req, res) => {
  const prevMarket = config.market;
  const prevTf = config.timeframe;
  Object.assign(config, req.body || {});
  pushConfigToAnalyzers();

  if (config.market !== prevMarket || config.timeframe !== prevTf) {
    await bootMarket();
  } else if (config.autoSwapRuim) {
    activeSymbols.forEach(sym => {
      if (analyzers[sym] && analyzers[sym].marketQuality === 'RUIM') handleBadMarket(sym);
    });
  }
  broadcastSSE();
  res.json({ ok: true, config });
});

app.post('/api/trade/open', authMiddleware, (req, res) => {
  const { symbol, direction } = req.body || {};
  openSimulatedPosition(symbol, direction, 'MANUAL', 'Entrada Manual', analyzers[symbol], false);
  res.json({ ok: true, wallet });
});

app.post('/api/trade/close', authMiddleware, (req, res) => {
  const { index } = req.body || {};
  const pos = wallet.openPositions[index];
  if (pos) {
    closePositionAtIndex(index, pos.currentPrice, 'Fechamento Manual');
    scheduleSave();
    broadcastSSE();
  }
  res.json({ ok: true, wallet });
});

app.post('/api/trade/close-all', authMiddleware, (_req, res) => {
  for (let i = wallet.openPositions.length - 1; i >= 0; i--) {
    closePositionAtIndex(i, wallet.openPositions[i].currentPrice, 'Fechar Todas');
  }
  scheduleSave();
  broadcastSSE();
  res.json({ ok: true, wallet });
});

app.post('/api/wallet/apply-balance', authMiddleware, (req, res) => {
  const val = Math.max(1, Number(req.body?.initialBalance) || 100);
  config.initialBalance = val;
  if (val <= 200 && config.margin > val * 0.5) {
    config.margin = Math.max(1, Math.round(val * 0.2));
  }
  wallet = { balance: val, realizedPnl: 0, openPositions: [], closedTrades: [] };
  saveNow();
  broadcastSSE();
  res.json({ ok: true, config, wallet });
});

app.post('/api/wallet/reset-all', authMiddleware, async (_req, res) => {
  const startBal = Math.max(1, Number(config.initialBalance) || 50000);
  wallet = { balance: startBal, realizedPnl: 0, openPositions: [], closedTrades: [] };
  cardHistoryMap = {};
  activeSymbols = [];
  serverStatsStore.reset();
  config.enabledPatterns = defaultEnabled.slice();
  saveNow();
  await bootMarket();
  res.json({ ok: true });
});

app.post('/api/stats/reset', authMiddleware, (_req, res) => {
  serverStatsStore.reset();
  broadcastSSE();
  res.json({ ok: true });
});

app.post('/api/stats/import', authMiddleware, (req, res) => {
  const { stats, config: impCfg } = req.body || {};
  if (stats && stats.patterns) statsData = stats;
  if (impCfg) Object.assign(config, impCfg);
  pushConfigToAnalyzers();
  saveNow();
  broadcastSSE();
  res.json({ ok: true });
});

app.post('/api/backtest/run', authMiddleware, (req, res) => {
  const applyFilter = Boolean(req.body?.applyFilter);
  const rows = runBacktest(applyFilter);
  broadcastSSE();
  res.json({ ok: true, backtestRows: rows });
});

app.post('/api/slot/change', authMiddleware, async (req, res) => {
  const { slot, symbol } = req.body || {};
  const existingIdx = activeSymbols.indexOf(symbol);
  if (existingIdx !== -1 && existingIdx !== slot) {
    activeSymbols[existingIdx] = activeSymbols[slot];
  }
  activeSymbols[slot] = symbol;
  saveNow();
  await bootMarket();
  res.json({ ok: true });
});

app.post('/api/feed/refresh', authMiddleware, async (_req, res) => {
  await bootMarket();
  res.json({ ok: true });
});

// Arquivos estáticos da UI
app.use(express.static(__dirname));

process.on('uncaughtException', (err) => {
  console.error('uncaughtException:', err && err.message ? err.message : err);
});
process.on('unhandledRejection', (err) => {
  console.error('unhandledRejection:', err && err.message ? err.message : err);
});
process.on('SIGINT', () => { saveNow(); process.exit(0); });
process.on('SIGTERM', () => { saveNow(); process.exit(0); });

app.listen(PORT, () => {
  console.log(`Binance Monitor 24/7 rodando na porta ${PORT} (DATA_DIR=${DATA_DIR})`);
  bootMarket();
});
