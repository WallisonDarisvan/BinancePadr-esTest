/**
 * app.js — Orquestrador da UI, Gráficos <canvas>, Bot Simulador Binance e Alertas AudioContext
 */
(function (global) {
  'use strict';

  const INITIAL_BALANCE = 50000;
  const WALLET_KEY = 'crypto_monitor_binance_wallet_v1';
  const CARD_HISTORY_KEY = 'crypto_monitor_binance_card_history_v1';
  const ACTIVE_SYMS_KEY = 'crypto_monitor_binance_active_syms_v1';

  function loadCardHistoryMap() {
    try {
      const raw = localStorage.getItem(CARD_HISTORY_KEY);
      if (raw) return JSON.parse(raw);
    } catch (_) {}
    return {};
  }

  function saveCardHistoryMap() {
    try {
      const out = Object.assign({}, cardHistoryMap);
      Object.keys(analyzers).forEach(sym => {
        if (analyzers[sym] && analyzers[sym].history.length) {
          out[`${config.market}_${sym}`] = analyzers[sym].history.slice(0, 30);
        }
      });
      cardHistoryMap = out;
      localStorage.setItem(CARD_HISTORY_KEY, JSON.stringify(out));
    } catch (_) {}
  }

  function getExtraTickSymbols() {
    const activeSet = new Set(activeSymbols);
    const extras = [];
    for (const p of wallet.openPositions) {
      if (!activeSet.has(p.symbol) && !extras.includes(p.symbol)) {
        extras.push(p.symbol);
      }
    }
    return extras;
  }

  function loadSavedActiveSymbols() {
    try {
      const raw = localStorage.getItem(ACTIVE_SYMS_KEY);
      if (raw) {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr) && arr.length === 15) return arr;
      }
    } catch (_) {}
    return null;
  }

  function saveActiveSymbols() {
    try {
      localStorage.setItem(ACTIVE_SYMS_KEY, JSON.stringify(activeSymbols));
    } catch (_) {}
  }

  const statsStore = new global.StatsStore();
  const feed = new global.BinanceFeed();

  const defaultEnabled = global.PatternsEngine.PATTERNS.map(p => p.id);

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
  }, statsStore.loadConfig() || {});

  let wallet = loadWallet();
  let cardHistoryMap = loadCardHistoryMap();
  let topSymbols = [];       // Top 30 descobertos na Binance
  let activeSymbols = loadSavedActiveSymbols() || [];    // 15 pares exibidos nos cards
  let analyzers = Object.create(null);
  let klinesCache = Object.create(null);
  let dirtySymbols = new Set();
  let renderScheduled = false;
  let audioCtx = null;
  let swappingSymbols = new Set();
  let reservedSymbols = new Set();
  let lastSwapTs = Object.create(null);
  let lossCooldownUntil = Object.create(null);
  let reconnectDebounce = null;

  // DOM refs
  const el = {
    wsDot: document.getElementById('wsStatusDot'),
    wsText: document.getElementById('wsStatusText'),
    scannerGrid: document.getElementById('scannerGrid'),
    filterBomOnly: document.getElementById('filterBomOnly'),
    autoSwapRuimToggle: document.getElementById('autoSwapRuimToggle'),
    demoBalance: document.getElementById('demoBalance'),
    demoInUse: document.getElementById('demoInUse'),
    demoPnl: document.getElementById('demoPnl'),
    openPosCount: document.getElementById('openPosCount'),
    botAutoToggle: document.getElementById('botAutoToggle'),
    frenzyModeToggle: document.getElementById('frenzyModeToggle'),
    soundToggleBtn: document.getElementById('soundToggleBtn'),
    refreshFeedBtn: document.getElementById('refreshFeedBtn'),
    resetAllTopBtn: document.getElementById('resetAllTopBtn'),
    marketSelect: document.getElementById('marketSelect'),
    timeframeSelect: document.getElementById('timeframeSelect'),
    leverageInput: document.getElementById('leverageInput'),
    leverageVal: document.getElementById('leverageVal'),
    initialBalanceInput: document.getElementById('initialBalanceInput'),
    maxPosInput: document.getElementById('maxPosInput'),
    applyInitialBalanceBtn: document.getElementById('applyInitialBalanceBtn'),
    marginInput: document.getElementById('marginInput'),
    feeInput: document.getElementById('feeInput'),
    tpSlModeSelect: document.getElementById('tpSlModeSelect'),
    atrInputsRow: document.getElementById('atrInputsRow'),
    pctInputsRow: document.getElementById('pctInputsRow'),
    tpAtrInput: document.getElementById('tpAtrInput'),
    slAtrInput: document.getElementById('slAtrInput'),
    tpPctInput: document.getElementById('tpPctInput'),
    slPctInput: document.getElementById('slPctInput'),
    minConfInput: document.getElementById('minConfInput'),
    minConfVal: document.getElementById('minConfVal'),
    patternsList: document.getElementById('patternsList'),
    toggleAllPatternsBtn: document.getElementById('toggleAllPatternsBtn'),
    autoFilterBtToggle: document.getElementById('autoFilterBtToggle'),
    exportJsonBtn: document.getElementById('exportJsonBtn'),
    importJsonBtn: document.getElementById('importJsonBtn'),
    importFileInput: document.getElementById('importFileInput'),
    resetStatsBtn: document.getElementById('resetStatsBtn'),
    runBacktestBtn: document.getElementById('runBacktestBtn'),
    backtestSummary: document.getElementById('backtestSummary'),
    backtestList: document.getElementById('backtestList'),
    openPositionsBody: document.getElementById('openPositionsBody'),
    closedTradesBody: document.getElementById('closedTradesBody'),
    closeAllPosBtn: document.getElementById('closeAllPosBtn'),
    resetWalletBtn: document.getElementById('resetWalletBtn'),
    sidebarWlScore: document.getElementById('sidebarWlScore'),
    sidebarOpenInfo: document.getElementById('sidebarOpenInfo'),
    sidebarOpenList: document.getElementById('sidebarOpenList'),
    sidebarWlList: document.getElementById('sidebarWlList')
  };

  function loadWallet() {
    try {
      const raw = localStorage.getItem(WALLET_KEY);
      if (raw) return JSON.parse(raw);
    } catch (_) {}
    return {
      balance: INITIAL_BALANCE,
      realizedPnl: 0,
      openPositions: [],
      closedTrades: []
    };
  }

  function saveWallet() {
    try {
      localStorage.setItem(WALLET_KEY, JSON.stringify(wallet));
    } catch (_) {}
  }

  function formatDuration(ms) {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const hrs = Math.floor(totalSec / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    const mm = String(mins).padStart(2, '0');
    const ss = String(secs).padStart(2, '0');
    return hrs > 0 ? `${hrs}h ${mm}:${ss}` : `${mm}:${ss}`;
  }

  function formatPrice(p) {
    if (!p || isNaN(p)) return '—';
    if (p >= 1000) return p.toFixed(2);
    if (p >= 10) return p.toFixed(3);
    if (p >= 0.1) return p.toFixed(4);
    return p.toFixed(6);
  }

  function formatMoney(v) {
    const sign = v < 0 ? '-' : v > 0 ? '+' : '';
    return `${sign}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }

  function playTone(type) {
    if (!config.soundOn) return;
    try {
      if (!audioCtx) {
        const AC = global.AudioContext || global.webkitAudioContext;
        if (!AC) return;
        audioCtx = new AC();
      }
      if (audioCtx.state === 'suspended') audioCtx.resume();

      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.connect(gain);
      gain.connect(audioCtx.destination);

      const now = audioCtx.currentTime;
      if (type === 'LONG') {
        osc.type = 'sine';
        osc.frequency.setValueAtTime(660, now);
        osc.frequency.exponentialRampToValueAtTime(990, now + 0.12);
      } else if (type === 'SHORT') {
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(440, now);
        osc.frequency.exponentialRampToValueAtTime(290, now + 0.14);
      } else {
        osc.type = 'sine';
        osc.frequency.setValueAtTime(520, now);
      }
      gain.gain.setValueAtTime(0.08, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.18);
      osc.start(now);
      osc.stop(now + 0.19);
    } catch (_) {}
  }

  // ==================== INICIALIZAÇÃO & FEED ====================
  async function bootMarket() {
    feed.disconnect();
    el.wsDot.className = 'brand-dot';
    el.wsText.textContent = 'Buscando Top Pares...';

    try {
      topSymbols = await feed.fetchTopSymbols(config.market, 100);
      const savedSlots = activeSymbols.length === 15 ? activeSymbols : null;
      activeSymbols = (savedSlots || topSymbols.slice(0, 15).map(t => t.symbol));

      // Garante que activeSymbols pertença ao mercado atual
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
        const an = new global.PocketAnalyzer(sym, {
          timeframe: config.timeframe,
          feeRate: config.feePct / 100,
          minConfidence: config.minConfidence,
          enabledPatterns: enabledSet,
          statsStore
        });
        const histKey = `${config.market}_${sym}`;
        if (Array.isArray(cardHistoryMap[histKey])) {
          an.history = cardHistoryMap[histKey].slice(0, 40);
        }
        analyzers[sym] = an;
      }
      saveActiveSymbols();

      buildScannerCards();
      el.wsText.textContent = 'Carregando 180 velas...';

      const batch = await feed.loadAllKlines(config.market, activeSymbols, config.timeframe, 180);
      for (const item of batch) {
        if (item.ok && item.klines.length) {
          klinesCache[item.symbol] = item.klines;
          if (analyzers[item.symbol]) {
            analyzers[item.symbol].loadHistory(item.klines);
          }
        }
      }

      renderAllCards();
      runAndRenderBacktest(true);

      feed.setHandlers({
        onTick: handleTick,
        onKline: handleKline,
        onStatus: (status, detail) => {
          el.wsDot.className = `brand-dot ${status}`;
          el.wsText.textContent = detail;
        }
      });
      feed.connectStream(config.market, activeSymbols, config.timeframe, getExtraTickSymbols());

      // Se algum par já iniciou em RUIM, troca automaticamente por um BOM
      if (config.autoSwapRuim) {
        activeSymbols.forEach(sym => {
          if (analyzers[sym] && analyzers[sym].marketQuality === 'RUIM') {
            handleBadMarket(sym);
          }
        });
      }
    } catch (err) {
      el.wsDot.className = 'brand-dot error';
      el.wsText.textContent = 'Erro API Binance';
      console.error(err);
    }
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

    dirtySymbols.add(symbol);
    scheduleRender();
  }

  function handleKline(symbol, k) {
    const an = analyzers[symbol];
    if (!an) return;

    // Atualiza cache para backtest
    const cache = klinesCache[symbol];
    if (cache && cache.length) {
      const last = cache[cache.length - 1];
      if (last.t === k.t) {
        cache[cache.length - 1] = k;
      } else if (k.t > last.t) {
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

    dirtySymbols.add(symbol);
    scheduleRender();
  }

  function onOfficialSignal(symbol, sig, an) {
    if (!an || an.marketQuality === 'RUIM') return;
    if (config.filterBomOnly && an.marketQuality !== 'BOM') return;
    if (sig.patternId && statsStore.isPairPatternSuspended(symbol, sig.patternId)) return;
    playTone(sig.direction);
    if (config.botAuto) {
      if (lossCooldownUntil[symbol] && Date.now() < lossCooldownUntil[symbol]) return;
      openSimulatedPosition(symbol, sig.direction, sig.patternId, sig.patternName, an, true);
    }
  }

  function scheduleRender() {
    if (renderScheduled) return;
    renderScheduled = true;
    setTimeout(() => {
      renderScheduled = false;
      dirtySymbols.forEach(sym => renderCard(sym));
      dirtySymbols.clear();
      saveCardHistoryMap();
      renderWalletUI();
      if (document.getElementById('tab-positions').classList.contains('active')) {
        renderPositionsTable();
      }
    }, 220);
  }

  // ==================== UI DO SCANNER ====================
  function buildScannerCards() {
    el.scannerGrid.innerHTML = '';
    el.scannerGrid.className = `scanner-grid grid-${config.gridSize}`;

    const visibleCount = config.gridSize;
    for (let i = 0; i < activeSymbols.length; i++) {
      const sym = activeSymbols[i];
      const card = document.createElement('div');
      card.className = 'pair-card';
      card.dataset.symbol = sym;
      if (i >= visibleCount) card.classList.add('hidden');

      const optionsHtml = topSymbols
        .map(t => `<option value="${t.symbol}" ${t.symbol === sym ? 'selected' : ''}>${t.symbol}</option>`)
        .join('');

      card.innerHTML = `
        <div class="card-header">
          <div class="card-pair-wrap">
            <select class="card-pair-select" data-slot="${i}">${optionsHtml}</select>
            <span class="card-tf">${config.timeframe}</span>
          </div>
          <span class="card-price" data-role="price">—</span>
          <span class="market-pill COLETANDO" data-role="quality">COLETANDO</span>
        </div>
        <div class="card-body">
          <div class="card-top-30">
            <div class="sig-left">
              <div class="sig-dir AGUARDAR" data-role="dir">AGUARDAR</div>
              <div class="sig-pattern" data-role="pattern">Carregando...</div>
            </div>
            <div class="sig-right">
              <div class="sig-conf" data-role="conf">—</div>
              <div class="manual-trade-btns">
                <button class="mini-btn long" data-action="long" data-sym="${sym}" title="Abrir LONG simulado">L</button>
                <button class="mini-btn short" data-action="short" data-sym="${sym}" title="Abrir SHORT simulado">S</button>
              </div>
            </div>
          </div>
          <div class="card-canvas-wrap">
            <canvas class="card-canvas" data-role="canvas"></canvas>
          </div>
          <div class="card-bottom-70" data-role="history"></div>
        </div>
      `;
      el.scannerGrid.appendChild(card);
    }
  }

  function renderAllCards() {
    activeSymbols.forEach(sym => renderCard(sym));
    applyGridVisibility();
  }

  function applyGridVisibility() {
    const cards = el.scannerGrid.querySelectorAll('.pair-card');
    let shown = 0;
    cards.forEach(card => {
      const sym = card.dataset.symbol;
      const an = analyzers[sym];
      const passBom = !config.filterBomOnly || (an && an.marketQuality === 'BOM');
      if (passBom && shown < config.gridSize) {
        card.classList.remove('hidden');
        shown++;
      } else {
        card.classList.add('hidden');
      }
    });
  }

  function renderCard(symbol) {
    const card = el.scannerGrid.querySelector(`.pair-card[data-symbol="${symbol}"]`);
    const an = analyzers[symbol];
    if (!card || !an) return;

    const priceEl = card.querySelector('[data-role="price"]');
    const qualEl = card.querySelector('[data-role="quality"]');
    const dirEl = card.querySelector('[data-role="dir"]');
    const patEl = card.querySelector('[data-role="pattern"]');
    const confEl = card.querySelector('[data-role="conf"]');
    const histEl = card.querySelector('[data-role="history"]');

    priceEl.textContent = formatPrice(an.lastPrice);
    qualEl.textContent = `MERCADO · ${an.marketQuality === 'MODERADO' ? 'MOD' : an.marketQuality}`;
    qualEl.className = `market-pill ${an.marketQuality}`;

    const sig = an.signal;
    dirEl.textContent = sig.direction;
    dirEl.className = `sig-dir ${sig.direction}`;
    patEl.textContent = sig.patternName || sig.reason || '—';
    confEl.textContent = sig.confidence > 0 ? `${sig.confidence}%` : '—';

    card.classList.remove('signal-long', 'signal-short');
    if (sig.official && sig.direction === 'LONG') card.classList.add('signal-long');
    if (sig.official && sig.direction === 'SHORT') card.classList.add('signal-short');

    if (config.filterBomOnly) applyGridVisibility();

    // Render apenas posições abertas reais do par dentro do card
    const now = Date.now();
    const openForSym = wallet.openPositions.filter(p => p.symbol === symbol);
    if (openForSym.length === 0) {
      histEl.innerHTML = '<div style="color:var(--text-muted);font-size:10px;padding:4px;">Sem ordem aberta</div>';
    } else {
      histEl.innerHTML = openForSym.map(p => {
        const { netPnl } = calcUnrealizedPnl(p, p.currentPrice || an.lastPrice);
        const pnlCls = netPnl >= 0 ? 'pos' : 'neg';
        const beTag = p.beActive ? ' <span class="be-tag">BE</span>' : '';
        return `
          <div class="open-pos-pill ${p.direction}">
            <div class="open-pos-top">
              <span>● <span class="${p.direction === 'LONG' ? 'pos' : 'neg'}">${p.direction}</span> $${p.margin}${beTag}</span>
              <span><span class="${pnlCls}">${formatMoney(netPnl)}</span> · <span data-elapsed-ts="${p.openedAt}">${formatDuration(now - p.openedAt)}</span></span>
            </div>
            <div class="open-pos-pat">${p.patternName}</div>
          </div>
        `;
      }).join('');
    }

    // Desenha canvas nos modos 1 Gráfico e 2x2
    if (config.gridSize <= 4 && !card.classList.contains('hidden')) {
      drawMiniChart(card.querySelector('[data-role="canvas"]'), an);
    }
  }

  function drawMiniChart(canvas, an) {
    if (!canvas || an.candleCount < 10) return;
    const rect = canvas.parentElement.getBoundingClientRect();
    if (rect.width < 20 || rect.height < 20) return;

    const dpr = global.devicePixelRatio || 1;
    canvas.width = Math.floor(rect.width * dpr);
    canvas.height = Math.floor(rect.height * dpr);
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);

    const w = rect.width;
    const h = rect.height;
    ctx.clearRect(0, 0, w, h);

    const candles = an.getRecentCandles(60);
    let minP = Infinity, maxP = -Infinity;
    for (const c of candles) {
      if (c.l < minP) minP = c.l;
      if (c.h > maxP) maxP = c.h;
    }
    const pad = (maxP - minP) * 0.1 || 1e-6;
    minP -= pad;
    maxP += pad;

    const yOf = p => h - ((p - minP) / (maxP - minP)) * (h - 12) - 6;
    const step = w / candles.length;
    const bodyW = Math.max(2, step * 0.62);

    // Grid horizontal leve
    ctx.strokeStyle = 'rgba(255,255,255,0.05)';
    ctx.lineWidth = 1;
    for (let g = 1; g <= 3; g++) {
      const y = (h / 4) * g;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }

    // Velas
    for (let i = 0; i < candles.length; i++) {
      const c = candles[i];
      const x = i * step + step / 2;
      const bull = c.c >= c.o;
      ctx.strokeStyle = bull ? '#00ff88' : '#ff4757';
      ctx.fillStyle = bull ? '#00ff88' : '#ff4757';

      ctx.beginPath();
      ctx.moveTo(x, yOf(c.h));
      ctx.lineTo(x, yOf(c.l));
      ctx.stroke();

      const yO = yOf(c.o);
      const yC = yOf(c.c);
      const bh = Math.max(1.5, Math.abs(yC - yO));
      ctx.fillRect(x - bodyW / 2, Math.min(yO, yC), bodyW, bh);
    }
  }

  // ==================== SIMULADOR BINANCE ====================
  function saveConfigEverywhere() {
    if (isServerMode) {
      apiPost('/api/config', config);
    } else {
      statsStore.saveConfig(config);
    }
  }

  function openSimulatedPosition(symbol, direction, patternId, patternName, an, isAuto = false) {
    if (!isAuto && isServerMode) {
      apiPost('/api/trade/open', { symbol, direction });
      return;
    }
    if (direction !== 'LONG' && direction !== 'SHORT') return;
    if (isAuto && config.market === 'spot' && direction === 'SHORT') return;

    // Trava de exposição máxima (respeita estritamente Máx. Ordens, mesmo no modo Frenético)
    if (isAuto) {
      const maxPos = Math.max(1, Number(config.maxPositions) || 6);
      if (wallet.openPositions.length >= maxPos) return;
    }

    // Verifica modo frenético vs 1 posição por par
    if (!config.frenzyMode) {
      const exists = wallet.openPositions.some(p => p.symbol === symbol);
      if (exists) return;
    }

    const leverage = config.market === 'spot' ? 1 : config.leverage;
    const margin = Math.min(config.margin, wallet.balance);
    if (margin < 1) return;

    const entryPrice = an ? an.lastPrice : 0;
    if (!entryPrice || entryPrice <= 0) return;

    const atr = (an && an.atr14 > 0) ? an.atr14 : entryPrice * 0.003;
    let tpDist, slDist;
    if (config.tpSlMode === 'atr') {
      tpDist = atr * config.tpAtrMult;
      slDist = atr * config.slAtrMult;
    } else {
      tpDist = entryPrice * (config.tpPct / 100);
      slDist = entryPrice * (config.slPct / 100);
    }

    const tpPrice = direction === 'LONG' ? entryPrice + tpDist : entryPrice - tpDist;
    const slPrice = direction === 'LONG' ? entryPrice - slDist : entryPrice + slDist;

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
      tpPrice,
      slPrice,
      atr,
      tpDist,
      beActive: false,
      openedAt: Date.now()
    });

    saveWallet();
    renderWalletUI();
  }

  function calcUnrealizedPnl(pos, price) {
    const rawPct = pos.direction === 'LONG'
      ? (price - pos.entryPrice) / pos.entryPrice
      : (pos.entryPrice - price) / pos.entryPrice;
    const notional = pos.margin * pos.leverage;
    const feeCost = notional * (pos.feePct / 100) * 2;
    return {
      netPnl: (rawPct * notional) - feeCost,
      feeCost
    };
  }

  function checkPositionsOnTick(symbol, price) {
    let changed = false;
    for (let i = wallet.openPositions.length - 1; i >= 0; i--) {
      const pos = wallet.openPositions[i];
      if (pos.symbol !== symbol) continue;
      pos.currentPrice = price;

      // Break-Even + Trailing Stop automático
      const posAtr = pos.atr || (pos.entryPrice * 0.003);
      const posTpDist = pos.tpDist || (posAtr * 1.5);
      const feeBuffer = pos.entryPrice * (pos.feePct / 100) * 2.2;
      const beTrigger = Math.max(posTpDist * 0.72, feeBuffer * 2.0);
      const trailDist = Math.max(posAtr * 0.85, feeBuffer);

      if (pos.direction === 'LONG') {
        if (price - pos.entryPrice >= beTrigger) {
          pos.beActive = true;
          const beSl = pos.entryPrice + feeBuffer;
          const trailSl = price - trailDist;
          const nextSl = Math.max(beSl, trailSl);
          if (nextSl > pos.slPrice) pos.slPrice = nextSl;
        }
      } else {
        if (pos.entryPrice - price >= beTrigger) {
          pos.beActive = true;
          const beSl = pos.entryPrice - feeBuffer;
          const trailSl = price + trailDist;
          const nextSl = Math.min(beSl, trailSl);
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
      saveWallet();
      renderWalletUI();
    }
  }

  function closePositionAtIndex(idx, exitPrice, reason) {
    const pos = wallet.openPositions[idx];
    if (!pos) return;

    const { netPnl: rawNetPnl, feeCost } = calcUnrealizedPnl(pos, exitPrice);
    // Trava de liquidação: perda máxima limitada à margem alocada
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
      statsStore.recordOutcome(pos.patternId, netPnl > 0, netPnl, pos.symbol);
      renderPatternsSidebar();
    }

    wallet.openPositions.splice(idx, 1);
  }

  function closePositionsForSymbol(symbol, reason) {
    let closedAny = false;
    for (let i = wallet.openPositions.length - 1; i >= 0; i--) {
      const pos = wallet.openPositions[i];
      if (pos.symbol === symbol) {
        closePositionAtIndex(i, pos.currentPrice, reason);
        closedAny = true;
      }
    }
    if (closedAny) {
      saveWallet();
      renderWalletUI();
      if (document.getElementById('tab-positions').classList.contains('active')) {
        renderPositionsTable();
      }
    }
  }

  async function handleBadMarket(badSymbol) {
    // Não fecha posição aberta à força no meio do caminho; aguarda TP/SL/Trailing encerrar
    if (wallet.openPositions.some(p => p.symbol === badSymbol)) return;

    // 2. Evita trocas repetidas no mesmo slot/par em < 30s
    const now = Date.now();
    if (swappingSymbols.has(badSymbol)) return;
    if (lastSwapTs[badSymbol] && now - lastSwapTs[badSymbol] < 30000) return;

    const slotIdx = activeSymbols.indexOf(badSymbol);
    if (slotIdx === -1) return;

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

      // Testa candidatos em lotes de 5 (até 40 pares do Top 100) até achar um mercado BOM
      for (let i = 0; i < candidates.length && i < 40; i += 5) {
        const batchSyms = candidates.slice(i, i + 5).filter(s => !reservedSymbols.has(s));
        if (!batchSyms.length) continue;
        const batch = await feed.loadAllKlines(config.market, batchSyms, config.timeframe, 180);

        for (const item of batch) {
          if (!item.ok || !item.klines.length || reservedSymbols.has(item.symbol)) continue;
          const testAn = new global.PocketAnalyzer(item.symbol, {
            timeframe: config.timeframe,
            feeRate: config.feePct / 100,
            minConfidence: config.minConfidence,
            enabledPatterns: enabledSet,
            statsStore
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

      // Garante que o slot ainda aponta para badSymbol
      const currentIdx = activeSymbols.indexOf(badSymbol);
      if (currentIdx === -1) {
        reservedSymbols.delete(pick.symbol);
        return;
      }

      activeSymbols[currentIdx] = pick.symbol;
      saveActiveSymbols();
      delete analyzers[badSymbol];
      delete klinesCache[badSymbol];
      analyzers[pick.symbol] = pick.analyzer;
      klinesCache[pick.symbol] = pick.klines;
      lastSwapTs[pick.symbol] = Date.now();
      reservedSymbols.delete(pick.symbol);

      // Atualiza DOM do card
      const card = el.scannerGrid.querySelector(`.pair-card[data-symbol="${badSymbol}"]`);
      if (card) {
        card.dataset.symbol = pick.symbol;
        const sel = card.querySelector('.card-pair-select');
        if (sel) sel.value = pick.symbol;
        card.querySelectorAll('.mini-btn').forEach(b => { b.dataset.sym = pick.symbol; });
        renderCard(pick.symbol);
      }

      // Reconecta WebSocket com debounce para agrupar trocas simultâneas
      if (reconnectDebounce) clearTimeout(reconnectDebounce);
      reconnectDebounce = setTimeout(() => {
        feed.connectStream(config.market, activeSymbols, config.timeframe, getExtraTickSymbols());
      }, 600);
    } finally {
      swappingSymbols.delete(badSymbol);
    }
  }

  function renderWalletUI() {
    el.demoBalance.textContent = `$${wallet.balance.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

    let inUse = 0;
    for (let i = 0; i < wallet.openPositions.length; i++) {
      inUse += wallet.openPositions[i].margin || 0;
    }
    if (el.demoInUse) {
      el.demoInUse.textContent = `$${inUse.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} (${wallet.openPositions.length})`;
      el.demoInUse.className = `wallet-value mono ${wallet.openPositions.length > 0 ? 'in-use' : ''}`;
    }

    el.demoPnl.textContent = formatMoney(wallet.realizedPnl);
    el.demoPnl.className = `wallet-value mono ${wallet.realizedPnl > 0 ? 'pos' : wallet.realizedPnl < 0 ? 'neg' : ''}`;
    el.openPosCount.textContent = String(wallet.openPositions.length);
    renderSidebarOpenPositions();
    renderSidebarWinLoss();
  }

  function renderSidebarOpenPositions() {
    if (!el.sidebarOpenList) return;
    const list = wallet.openPositions || [];
    if (el.sidebarOpenInfo) el.sidebarOpenInfo.textContent = String(list.length);

    if (list.length === 0) {
      el.sidebarOpenList.innerHTML = '<div class="wl-empty">Nenhuma ordem aberta</div>';
      return;
    }

    const now = Date.now();
    el.sidebarOpenList.innerHTML = list.map((p, idx) => {
      const { netPnl } = calcUnrealizedPnl(p, p.currentPrice || p.entryPrice);
      const isPos = netPnl >= 0;
      const beTag = p.beActive ? ' <span class="be-tag">BE</span>' : '';
      return `
        <div class="open-row">
          <div class="wl-left">
            <div class="wl-sym">
              <span>${p.symbol}</span>
              <span class="${p.direction === 'LONG' ? 'pos' : 'neg'}">${p.direction}</span>
              ${beTag}
            </div>
            <div class="wl-pat">${p.patternName} · $${p.margin}</div>
          </div>
          <div class="wl-right">
            <span class="wl-pnl ${isPos ? 'pos' : 'neg'}">${formatMoney(netPnl)}</span>
            <span class="wl-time" data-elapsed-ts="${p.openedAt}">${formatDuration(now - p.openedAt)}</span>
          </div>
          <button class="open-close-x" data-sidebar-close="${idx}" title="Fechar ordem">×</button>
        </div>
      `;
    }).join('');
  }

  let lastSidebarWlKey = '';
  function renderSidebarWinLoss() {
    if (!el.sidebarWlList) return;
    const trades = wallet.closedTrades || [];

    const headTs = trades[0] ? trades[0].ts : 0;
    const renderKey = `${trades.length}_${headTs}`;
    if (renderKey === lastSidebarWlKey) return;
    lastSidebarWlKey = renderKey;

    let wins = 0;
    let losses = 0;
    for (let i = 0; i < trades.length; i++) {
      if (trades[i].netPnl >= 0) wins++;
      else losses++;
    }
    const total = wins + losses;
    const wr = total > 0 ? ` (${Math.round((wins / total) * 100)}%)` : '';
    el.sidebarWlScore.textContent = `${wins}W / ${losses}L${wr}`;

    if (trades.length === 0) {
      el.sidebarWlList.innerHTML = '<div class="wl-empty">Nenhuma operação encerrada</div>';
      return;
    }

    el.sidebarWlList.innerHTML = trades.slice(0, 1000).map(t => {
      const isWin = t.netPnl >= 0;
      const cls = isWin ? 'win' : 'loss';
      const hora = new Date(t.ts).toLocaleTimeString('pt-BR', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
      return `
        <div class="wl-row ${cls}">
          <div class="wl-left">
            <div class="wl-sym">
              <span class="wl-badge ${cls}">${isWin ? 'WIN' : 'LOSS'}</span>
              <span>${t.symbol}</span>
              <span class="${t.direction === 'LONG' ? 'pos' : 'neg'}">${t.direction}</span>
            </div>
            <div class="wl-pat">${t.patternName}</div>
          </div>
          <div class="wl-right">
            <span class="wl-pnl ${isWin ? 'pos' : 'neg'}">${formatMoney(t.netPnl)}</span>
            <span class="wl-time">${hora}</span>
          </div>
        </div>
      `;
    }).join('');
  }

  function renderPositionsTable() {
    if (wallet.openPositions.length === 0) {
      el.openPositionsBody.innerHTML = '<tr><td colspan="11" style="color:var(--text-muted);text-align:center;">Nenhuma posição aberta</td></tr>';
    } else {
      const now = Date.now();
      el.openPositionsBody.innerHTML = wallet.openPositions.map((p, idx) => {
        const { netPnl } = calcUnrealizedPnl(p, p.currentPrice);
        const beTag = p.beActive ? ' <span class="be-tag">BE</span>' : '';
        return `
          <tr>
            <td>${p.symbol}</td>
            <td class="${p.direction === 'LONG' ? 'pos' : 'neg'}">${p.direction}</td>
            <td>${p.patternName}</td>
            <td>${p.leverage}x</td>
            <td>$${p.margin.toFixed(0)}</td>
            <td>${formatPrice(p.entryPrice)}</td>
            <td>${formatPrice(p.currentPrice)}</td>
            <td>${formatPrice(p.tpPrice)} / ${formatPrice(p.slPrice)}${beTag}</td>
            <td data-elapsed-ts="${p.openedAt}">${formatDuration(now - p.openedAt)}</td>
            <td class="${netPnl >= 0 ? 'pos' : 'neg'}">${formatMoney(netPnl)}</td>
            <td><button class="btn btn-sm btn-ghost" data-close-pos="${idx}">Fechar</button></td>
          </tr>
        `;
      }).join('');
    }

    if (wallet.closedTrades.length === 0) {
      el.closedTradesBody.innerHTML = '<tr><td colspan="8" style="color:var(--text-muted);text-align:center;">Nenhuma operação encerrada</td></tr>';
    } else {
      el.closedTradesBody.innerHTML = wallet.closedTrades.slice(0, 1000).map(t => {
        const hora = new Date(t.ts).toLocaleTimeString('pt-BR', { hour12: false });
        return `
          <tr>
            <td>${hora}</td>
            <td>${t.symbol}</td>
            <td class="${t.direction === 'LONG' ? 'pos' : 'neg'}">${t.direction}</td>
            <td>${t.patternName}</td>
            <td>${formatPrice(t.entryPrice)} → ${formatPrice(t.exitPrice)}</td>
            <td>${t.reason}</td>
            <td>-$${t.feeCost.toFixed(2)}</td>
            <td class="${t.netPnl >= 0 ? 'pos' : 'neg'}">${formatMoney(t.netPnl)}</td>
          </tr>
        `;
      }).join('');
    }
  }

  // ==================== BACKTEST 2H-4H ====================
  function renderBacktestRows(rows) {
    let totalW = 0, totalL = 0, totalNet = 0;
    rows.forEach(r => {
      totalW += r.wins;
      totalL += r.losses;
      totalNet += r.netPnl;
    });
    const totalOps = totalW + totalL;
    const wr = totalOps > 0 ? Math.round((totalW / totalOps) * 100) : 0;

    el.backtestSummary.innerHTML = `
      <div class="summary-box">
        <div class="summary-label">Pares Analisados</div>
        <div class="summary-val">${activeSymbols.length} pares (${config.timeframe})</div>
      </div>
      <div class="summary-box">
        <div class="summary-label">Total de Sinais (≥${config.minConfidence}%)</div>
        <div class="summary-val">${totalOps} ops</div>
      </div>
      <div class="summary-box">
        <div class="summary-label">Assertividade Global</div>
        <div class="summary-val">${totalW}W / ${totalL}L (${wr}%)</div>
      </div>
      <div class="summary-box">
        <div class="summary-label">Lucro Líquido (c/ Taxas)</div>
        <div class="summary-val ${totalNet >= 0 ? 'pos' : 'neg'}">${formatMoney(totalNet)}</div>
      </div>
    `;

    el.backtestList.innerHTML = rows.map(r => {
      const pairsText = r.topSymbols.length
        ? 'Melhores pares: ' + r.topSymbols.map(s => `${s.symbol} (${s.wins}W/${s.losses}L ${formatMoney(s.pnl)})`).join(' · ')
        : 'Sem ocorrências suficientes na janela atual';
      return `
        <div class="bt-row">
          <div class="bt-left">
            <div class="bt-name">${r.name} <span class="badge">${r.category}</span></div>
            <div class="bt-pairs">${pairsText}</div>
          </div>
          <div class="bt-right">
            <div class="bt-stats">${r.wins}W/${r.losses}L (${r.winRate}%)</div>
            <div class="bt-pnl ${r.netPnl >= 0 ? 'pos' : 'neg'}">${formatMoney(r.netPnl)}</div>
          </div>
        </div>
      `;
    }).join('');
  }

  function runAndRenderBacktest(applyAutoFilter = false) {
    if (isServerMode) {
      apiPost('/api/backtest/run', { applyFilter: applyAutoFilter }).then(res => {
        if (res && res.backtestRows) renderBacktestRows(res.backtestRows);
      });
      return;
    }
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

    const rows = global.BacktestEngine.runBacktest(klinesCache, btConfig);

    // Auto-Filtro pelo Backtest: só aplica quando solicitado (boot ou toggle), preservando escolhas manuais
    if (applyAutoFilter && config.autoFilterBacktest && rows.length > 0) {
      const winners = rows
        .filter(r => r.netPnl > 0 && !statsStore.isPatternPunished(r.id))
        .map(r => r.id);
      if (winners.length > 0) {
        config.enabledPatterns = winners;
      } else {
        config.enabledPatterns = rows
          .filter(r => !statsStore.isPatternPunished(r.id))
          .slice(0, 3)
          .map(r => r.id);
      }
      pushConfigToAnalyzers();
      renderPatternsSidebar();
    }

    renderBacktestRows(rows);
  }

  // ==================== SIDEBAR & EVENTOS ====================
  function renderPatternsSidebar() {
    const enabledSet = new Set(config.enabledPatterns);
    el.patternsList.innerHTML = global.PatternsEngine.PATTERNS.map(p => {
      const st = statsStore.getPatternStat(p.id);
      const total = st.wins + st.losses;
      const wrText = total > 0 ? `${Math.round(st.ewmaWinRate * 100)}% (${total})` : 'EWMA —';
      const suspCount = statsStore.getSuspendedPairCount(p.id);
      const punBadge = suspCount > 0 ? `<span class="punished-tag" title="Suspenso temporariamente por 45m neste(s) par(es)">SUSP ${suspCount}</span>` : '';
      return `
        <label class="pattern-item" title="${p.desc}">
          <span class="pattern-item-left">
            <input type="checkbox" data-pat-id="${p.id}" ${enabledSet.has(p.id) ? 'checked' : ''} />
            <span class="pattern-item-name">${p.name}</span>
            ${punBadge}
          </span>
          <span class="pattern-ewma">${wrText}</span>
        </label>
      `;
    }).join('');
  }

  function syncInputsFromConfig() {
    el.marketSelect.value = config.market;
    el.timeframeSelect.value = config.timeframe;
    el.leverageInput.value = config.leverage;
    el.leverageVal.textContent = config.market === 'spot' ? '1 (Spot)' : config.leverage;
    el.leverageInput.disabled = config.market === 'spot';
    if (el.initialBalanceInput) el.initialBalanceInput.value = config.initialBalance || INITIAL_BALANCE;
    if (el.maxPosInput) el.maxPosInput.value = config.maxPositions || 6;
    el.marginInput.value = config.margin;
    el.feeInput.value = config.feePct;
    el.tpSlModeSelect.value = config.tpSlMode;
    el.atrInputsRow.classList.toggle('hidden', config.tpSlMode !== 'atr');
    el.pctInputsRow.classList.toggle('hidden', config.tpSlMode !== 'pct');
    el.tpAtrInput.value = config.tpAtrMult;
    el.slAtrInput.value = config.slAtrMult;
    el.tpPctInput.value = config.tpPct;
    el.slPctInput.value = config.slPct;
    el.minConfInput.value = config.minConfidence;
    el.minConfVal.textContent = config.minConfidence;
    el.filterBomOnly.checked = config.filterBomOnly;
    if (el.autoSwapRuimToggle) el.autoSwapRuimToggle.checked = config.autoSwapRuim;
    if (el.autoFilterBtToggle) el.autoFilterBtToggle.checked = config.autoFilterBacktest;
    el.botAutoToggle.checked = config.botAuto;
    el.frenzyModeToggle.checked = config.frenzyMode;
    el.soundToggleBtn.textContent = config.soundOn ? '🔊' : '🔇';

    document.querySelectorAll('.layout-btn').forEach(b => {
      b.classList.toggle('active', Number(b.dataset.grid) === config.gridSize);
    });
    renderPatternsSidebar();
  }

  function pushConfigToAnalyzers() {
    if (isServerMode) {
      apiPost('/api/config', config);
      return;
    }
    statsStore.saveConfig(config);
    const enabledSet = new Set(config.enabledPatterns);
    Object.values(analyzers).forEach(an => {
      an.setConfig({
        timeframe: config.timeframe,
        feeRate: config.feePct / 100,
        minConfidence: config.minConfidence,
        enabledPatterns: enabledSet
      });
    });
  }

  function bindEvents() {
    // Abas
    document.querySelectorAll('.nav-tab').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.nav-tab').forEach(t => t.classList.remove('active'));
        document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
        btn.classList.add('active');
        document.getElementById(`tab-${btn.dataset.tab}`).classList.add('active');
        if (btn.dataset.tab === 'positions') renderPositionsTable();
        if (btn.dataset.tab === 'backtest') runAndRenderBacktest();
      });
    });

    // Grade (1 / 2x2 / 3x5)
    document.querySelectorAll('.layout-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        config.gridSize = Number(btn.dataset.grid);
        document.querySelectorAll('.layout-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        el.scannerGrid.className = `scanner-grid grid-${config.gridSize}`;
        saveConfigEverywhere();
        renderAllCards();
      });
    });

    el.filterBomOnly.addEventListener('change', () => {
      config.filterBomOnly = el.filterBomOnly.checked;
      saveConfigEverywhere();
      applyGridVisibility();
    });

    if (el.autoSwapRuimToggle) {
      el.autoSwapRuimToggle.addEventListener('change', () => {
        config.autoSwapRuim = el.autoSwapRuimToggle.checked;
        saveConfigEverywhere();
        if (!isServerMode && config.autoSwapRuim) {
          activeSymbols.forEach(sym => {
            if (analyzers[sym] && analyzers[sym].marketQuality === 'RUIM') {
              handleBadMarket(sym);
            }
          });
        }
      });
    }

    el.botAutoToggle.addEventListener('change', () => {
      config.botAuto = el.botAutoToggle.checked;
      saveConfigEverywhere();
    });

    el.frenzyModeToggle.addEventListener('change', () => {
      config.frenzyMode = el.frenzyModeToggle.checked;
      saveConfigEverywhere();
    });

    el.soundToggleBtn.addEventListener('click', () => {
      config.soundOn = !config.soundOn;
      el.soundToggleBtn.textContent = config.soundOn ? '🔊' : '🔇';
      saveConfigEverywhere();
    });

    el.refreshFeedBtn.addEventListener('click', () => {
      if (isServerMode) apiPost('/api/feed/refresh');
      else bootMarket();
    });

    if (el.resetAllTopBtn) {
      el.resetAllTopBtn.addEventListener('click', () => {
        if (isServerMode) {
          lastSidebarWlKey = '';
          apiPost('/api/wallet/reset-all');
          return;
        }
        const startBal = Math.max(1, Number(config.initialBalance) || INITIAL_BALANCE);
        wallet = { balance: startBal, realizedPnl: 0, openPositions: [], closedTrades: [] };
        saveWallet();
        cardHistoryMap = {};
        try { localStorage.removeItem(CARD_HISTORY_KEY); } catch (_) {}
        try { localStorage.removeItem(ACTIVE_SYMS_KEY); } catch (_) {}
        activeSymbols = [];
        statsStore.reset();
        config.enabledPatterns = global.PatternsEngine.PATTERNS.map(p => p.id);
        statsStore.saveConfig(config);
        lastSidebarWlKey = '';
        renderWalletUI();
        renderPositionsTable();
        renderPatternsSidebar();
        bootMarket();
      });
    }

    // Troca de par em um slot do card (se já estiver em outro slot, permuta sem duplicar)
    el.scannerGrid.addEventListener('change', async (e) => {
      const sel = e.target.closest('.card-pair-select');
      if (!sel) return;
      const slot = Number(sel.dataset.slot);
      const newSym = sel.value;
      if (isServerMode) {
        await apiPost('/api/slot/change', { slot, symbol: newSym });
        return;
      }
      const existingIdx = activeSymbols.indexOf(newSym);
      if (existingIdx !== -1 && existingIdx !== slot) {
        activeSymbols[existingIdx] = activeSymbols[slot];
      }
      activeSymbols[slot] = newSym;
      saveActiveSymbols();
      await bootMarket();
    });

    // Botões manuais L / S nos cards
    el.scannerGrid.addEventListener('click', (e) => {
      const btn = e.target.closest('.mini-btn');
      if (!btn) return;
      const sym = btn.dataset.sym;
      const dir = btn.dataset.action === 'long' ? 'LONG' : 'SHORT';
      openSimulatedPosition(sym, dir, 'MANUAL', 'Entrada Manual', analyzers[sym]);
    });

    // Sidebar Mercado / Timeframe
    el.marketSelect.addEventListener('change', () => {
      config.market = el.marketSelect.value;
      config.feePct = config.market === 'spot' ? 0.10 : 0.05;
      syncInputsFromConfig();
      saveConfigEverywhere();
      if (!isServerMode) bootMarket();
    });

    el.timeframeSelect.addEventListener('change', () => {
      config.timeframe = el.timeframeSelect.value;
      saveConfigEverywhere();
      if (!isServerMode) bootMarket();
    });

    el.leverageInput.addEventListener('input', () => {
      config.leverage = Number(el.leverageInput.value);
      el.leverageVal.textContent = config.leverage;
      saveConfigEverywhere();
    });

    if (el.initialBalanceInput) {
      el.initialBalanceInput.addEventListener('change', () => {
        config.initialBalance = Math.max(1, Number(el.initialBalanceInput.value) || 100);
        saveConfigEverywhere();
      });
    }

    if (el.maxPosInput) {
      const onMaxPos = () => {
        const raw = Number(el.maxPosInput.value);
        if (!raw || raw < 1) return;
        config.maxPositions = Math.max(1, Math.min(20, Math.floor(raw)));
        saveConfigEverywhere();
      };
      el.maxPosInput.addEventListener('input', onMaxPos);
      el.maxPosInput.addEventListener('change', onMaxPos);
    }

    if (el.applyInitialBalanceBtn) {
      el.applyInitialBalanceBtn.addEventListener('click', () => {
        const val = Math.max(1, Number(el.initialBalanceInput.value) || 100);
        if (isServerMode) {
          lastSidebarWlKey = '';
          apiPost('/api/wallet/apply-balance', { initialBalance: val });
          return;
        }
        config.initialBalance = val;
        // Sugere margem e limite proporcionais se a banca for pequena e ainda estiver no padrão 500
        if (val <= 200 && config.margin > val * 0.5) {
          config.margin = Math.max(1, Math.round(val * 0.2));
          el.marginInput.value = config.margin;
        }
        statsStore.saveConfig(config);
        wallet = { balance: val, realizedPnl: 0, openPositions: [], closedTrades: [] };
        saveWallet();
        lastSidebarWlKey = '';
        renderWalletUI();
        renderPositionsTable();
      });
    }

    el.marginInput.addEventListener('change', () => {
      config.margin = Math.max(1, Number(el.marginInput.value) || 5);
      saveConfigEverywhere();
    });

    el.feeInput.addEventListener('change', () => {
      config.feePct = Math.max(0, Number(el.feeInput.value) || 0);
      pushConfigToAnalyzers();
    });

    el.tpSlModeSelect.addEventListener('change', () => {
      config.tpSlMode = el.tpSlModeSelect.value;
      syncInputsFromConfig();
      saveConfigEverywhere();
    });

    [el.tpAtrInput, el.slAtrInput, el.tpPctInput, el.slPctInput].forEach(inp => {
      inp.addEventListener('change', () => {
        config.tpAtrMult = Number(el.tpAtrInput.value) || 2.0;
        config.slAtrMult = Number(el.slAtrInput.value) || 1.0;
        config.tpPct = Number(el.tpPctInput.value) || 0.4;
        config.slPct = Number(el.slPctInput.value) || 0.25;
        saveConfigEverywhere();
      });
    });

    el.minConfInput.addEventListener('input', () => {
      config.minConfidence = Number(el.minConfInput.value);
      el.minConfVal.textContent = config.minConfidence;
      pushConfigToAnalyzers();
    });

    el.patternsList.addEventListener('change', (e) => {
      const cb = e.target.closest('input[data-pat-id]');
      if (!cb) return;
      const set = new Set(config.enabledPatterns);
      if (cb.checked) set.add(cb.dataset.patId);
      else set.delete(cb.dataset.patId);
      config.enabledPatterns = Array.from(set);
      pushConfigToAnalyzers();
    });

    if (el.autoFilterBtToggle) {
      el.autoFilterBtToggle.addEventListener('change', () => {
        config.autoFilterBacktest = el.autoFilterBtToggle.checked;
        statsStore.saveConfig(config);
        if (config.autoFilterBacktest) runAndRenderBacktest(true);
      });
    }

    el.toggleAllPatternsBtn.addEventListener('click', () => {
      const all = config.enabledPatterns.length < global.PatternsEngine.PATTERNS.length;
      config.enabledPatterns = all ? global.PatternsEngine.PATTERNS.map(p => p.id) : [];
      if (config.autoFilterBacktest) {
        config.autoFilterBacktest = false;
        if (el.autoFilterBtToggle) el.autoFilterBtToggle.checked = false;
      }
      syncInputsFromConfig();
      pushConfigToAnalyzers();
    });

    if (el.sidebarOpenList) {
      el.sidebarOpenList.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-sidebar-close]');
        if (!btn) return;
        const idx = Number(btn.dataset.sidebarClose);
        if (isServerMode) {
          apiPost('/api/trade/close', { index: idx });
          return;
        }
        const pos = wallet.openPositions[idx];
        if (!pos) return;
        closePositionAtIndex(idx, pos.currentPrice, 'Fechamento Manual');
        saveWallet();
        renderWalletUI();
        renderPositionsTable();
      });
    }

    // Posições
    el.openPositionsBody.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-close-pos]');
      if (!btn) return;
      const idx = Number(btn.dataset.closePos);
      if (isServerMode) {
        apiPost('/api/trade/close', { index: idx });
        return;
      }
      const pos = wallet.openPositions[idx];
      if (!pos) return;
      closePositionAtIndex(idx, pos.currentPrice, 'Fechamento Manual');
      saveWallet();
      renderWalletUI();
      renderPositionsTable();
    });

    el.closeAllPosBtn.addEventListener('click', () => {
      if (isServerMode) {
        apiPost('/api/trade/close-all');
        return;
      }
      for (let i = wallet.openPositions.length - 1; i >= 0; i--) {
        closePositionAtIndex(i, wallet.openPositions[i].currentPrice, 'Fechar Todas');
      }
      saveWallet();
      renderWalletUI();
      renderPositionsTable();
    });

    el.resetWalletBtn.addEventListener('click', () => {
      if (isServerMode) {
        lastSidebarWlKey = '';
        apiPost('/api/wallet/apply-balance', { initialBalance: config.initialBalance || INITIAL_BALANCE });
        return;
      }
      const startBal = Math.max(1, Number(config.initialBalance) || INITIAL_BALANCE);
      wallet = { balance: startBal, realizedPnl: 0, openPositions: [], closedTrades: [] };
      saveWallet();
      lastSidebarWlKey = '';
      renderWalletUI();
      renderPositionsTable();
    });

    // Backtest
    el.runBacktestBtn.addEventListener('click', () => runAndRenderBacktest());

    // Export / Import / Reset EWMA
    el.exportJsonBtn.addEventListener('click', () => {
      const blob = new Blob([statsStore.exportPayload(config)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `binance-monitor-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
    });

    el.importJsonBtn.addEventListener('click', () => el.importFileInput.click());
    el.importFileInput.addEventListener('change', async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      try {
        const text = await file.text();
        const data = statsStore.importPayload(text);
        if (data.config) {
          config = Object.assign(config, data.config);
          syncInputsFromConfig();
          pushConfigToAnalyzers();
        }
        renderPatternsSidebar();
      } catch (err) {
        alert('Falha ao importar JSON: ' + err.message);
      }
      e.target.value = '';
    });

    el.resetStatsBtn.addEventListener('click', () => {
      if (isServerMode) {
        apiPost('/api/stats/reset');
        return;
      }
      statsStore.reset();
      renderPatternsSidebar();
    });
  }

  let isServerMode = false;
  let serverPwd = localStorage.getItem('crypto_monitor_pwd') || '';
  let lastConfigHash = '';
  let lastActiveSymsHash = '';
  let lastNotifiedOfficialTs = Object.create(null);

  async function apiPost(url, body = {}) {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-app-password': serverPwd
      },
      body: JSON.stringify(body)
    });
    if (res.status === 401) {
      serverPwd = prompt('Senha incorreta ou necessária. Digite a APP_PASSWORD:') || '';
      localStorage.setItem('crypto_monitor_pwd', serverPwd);
      return apiPost(url, body);
    }
    return res.json();
  }

  function applyServerSnapshot(snap) {
    if (!snap) return;
    if (snap.wsStatus) {
      el.wsDot.className = `brand-dot ${snap.wsStatus.status}`;
      el.wsText.textContent = snap.wsStatus.detail;
    }
    if (snap.stats) {
      statsStore.stats = snap.stats;
    }
    if (snap.wallet) {
      wallet = snap.wallet;
      renderWalletUI();
      if (document.getElementById('tab-positions').classList.contains('active')) {
        renderPositionsTable();
      }
    }
    if (snap.config) {
      const h = JSON.stringify(snap.config);
      if (h !== lastConfigHash) {
        lastConfigHash = h;
        config = Object.assign(config, snap.config);
        syncInputsFromConfig();
      }
    }
    if (Array.isArray(snap.topSymbols)) {
      topSymbols = snap.topSymbols;
    }
    if (Array.isArray(snap.activeSymbols)) {
      const symsHash = snap.activeSymbols.join(',');
      const rebuilt = symsHash !== lastActiveSymsHash;
      activeSymbols = snap.activeSymbols;
      if (rebuilt) {
        lastActiveSymsHash = symsHash;
        buildScannerCards();
      }
    }
    if (snap.cards) {
      Object.keys(snap.cards).forEach(sym => {
        const c = snap.cards[sym];
        analyzers[sym] = {
          lastPrice: c.lastPrice,
          marketQuality: c.marketQuality,
          signal: c.signal,
          history: c.history || [],
          candleCount: (c.candles && c.candles.length) || 60,
          getRecentCandles: () => c.candles || []
        };
        if (c.signal && c.signal.official && c.signal.ts !== lastNotifiedOfficialTs[sym]) {
          if (lastNotifiedOfficialTs[sym]) playTone(c.signal.direction);
          lastNotifiedOfficialTs[sym] = c.signal.ts;
        }
        renderCard(sym);
      });
      applyGridVisibility();
    }
    if (Array.isArray(snap.backtestRows) && snap.backtestRows.length > 0 && document.getElementById('tab-backtest').classList.contains('active')) {
      renderBacktestRows(snap.backtestRows);
    }
  }

  async function initApp() {
    if (global.location && global.location.protocol && global.location.protocol.startsWith('http')) {
      try {
        const res = await fetch(`/api/auth-check?pwd=${encodeURIComponent(serverPwd)}`);
        if (res.ok) {
          const auth = await res.json();
          if (auth && typeof auth.required === 'boolean') {
            while (auth.required && !auth.ok) {
              serverPwd = prompt('Digite a senha do painel (APP_PASSWORD):') || '';
              localStorage.setItem('crypto_monitor_pwd', serverPwd);
              const r2 = await fetch(`/api/auth-check?pwd=${encodeURIComponent(serverPwd)}`);
              const a2 = await r2.json();
              if (a2.ok) break;
            }
            isServerMode = true;
            el.wsText.textContent = 'Conectando ao Servidor 24/7...';
            const es = new EventSource(`/api/stream?pwd=${encodeURIComponent(serverPwd)}`);
            es.onmessage = (evt) => {
              try { applyServerSnapshot(JSON.parse(evt.data)); } catch (_) {}
            };
            es.onerror = () => {
              el.wsDot.className = 'brand-dot error';
              el.wsText.textContent = 'Reconectando ao Servidor...';
            };
            return;
          }
        }
      } catch (_) {}
    }
    // Fallback: modo standalone no navegador (file://)
    bootMarket();
  }

  // Start
  syncInputsFromConfig();
  renderWalletUI();
  bindEvents();
  initApp();

  // Atualiza contadores de tempo aberto a cada 1 segundo
  setInterval(() => {
    const now = Date.now();
    document.querySelectorAll('[data-elapsed-ts]').forEach(node => {
      const ts = Number(node.dataset.elapsedTs);
      if (ts > 0) node.textContent = formatDuration(now - ts);
    });
  }, 1000);
})(window);
