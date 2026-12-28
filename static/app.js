/* ============================================================
   Stock Reversal Scanner – Frontend Logic (Full Market + Options)
   ============================================================ */

let scanData = [];
let currentFilter = "all";
let scanMode = "watchlist";
let currentResultMode = "watchlist";
let pollTimer = null;
let hideTimeout = null;
let userWatchlist = [];

// ── Format helpers ─────────────────────────────────────────

function fmtVolume(v) {
  if (v >= 1_000_000_000) return (v / 1_000_000_000).toFixed(1) + "B";
  if (v >= 1_000_000)     return (v / 1_000_000).toFixed(1) + "M";
  if (v >= 1_000)         return (v / 1_000).toFixed(0) + "K";
  return v.toString();
}

function rsiClass(rsi) {
  if (rsi <= 30) return "low";
  if (rsi >= 70) return "high";
  return "mid";
}

function fmtEta(seconds) {
  if (seconds <= 0) return "";
  if (seconds < 60) return `~${seconds}s left`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `~${m}m ${s}s left`;
}

function updateModeDesc() {
  const desc = document.getElementById("modeDesc");
  const subtitle = document.getElementById("headerSubtitle");
  if (desc) desc.textContent = "All Scanners → Bot List • 2.5-SD BB (Daily & 15m Intraday) • PMB (5m)";
  if (subtitle) subtitle.textContent = "2.5-SD BB & 5m PMB Scanner";
}

function showBBConfigMsg(msg, isError = false) {
  const el = document.getElementById("bbConfigMsg");
  if (!el) return;
  el.textContent = msg;
  el.classList.remove("hidden");
  el.style.color = isError ? "#f87171" : "#34d399";
}

function populateBBConfigForm(cfg) {
  if (!cfg) return;
  const setVal = (id, v) => {
    const el = document.getElementById(id);
    if (el && v !== undefined && v !== null) el.value = v;
  };
  const setChk = (id, v) => {
    const el = document.getElementById(id);
    if (el) el.checked = Boolean(v);
  };
  setVal("bbLength", cfg.length);
  setVal("bbMult", cfg.mult);
  setVal("bbScanMode", cfg.scan_mode);
  setVal("bbMinPrice", cfg.min_price);
  setVal("bbMinAvgVol", cfg.min_avg_volume);
  setVal("bbVolMult", cfg.vol_multiplier);
  setVal("bbRsiLength", cfg.rsi_length);
  setChk("bbRequireCloseInside", cfg.require_close_inside);
  setChk("bbUseVolSpike", cfg.use_volume_spike);
  setChk("bbUseRsiFilter", cfg.use_rsi_filter);
}

function readBBConfigForm() {
  const num = (id, fallback) => {
    const v = Number(document.getElementById(id)?.value);
    return Number.isFinite(v) ? v : fallback;
  };
  return {
    length: num("bbLength", 20),
    mult: num("bbMult", 2.5),
    scan_mode: document.getElementById("bbScanMode")?.value || "both",
    min_price: num("bbMinPrice", 5.0),
    min_avg_volume: num("bbMinAvgVol", 500000),
    vol_multiplier: num("bbVolMult", 1.5),
    rsi_length: num("bbRsiLength", 14),
    require_close_inside: Boolean(document.getElementById("bbRequireCloseInside")?.checked),
    use_volume_spike: Boolean(document.getElementById("bbUseVolSpike")?.checked),
    use_rsi_filter: Boolean(document.getElementById("bbUseRsiFilter")?.checked),
  };
}

async function loadWatchlistBBConfig() {
  try {
    const res = await fetch(`/api/watchlist/bb-config?t=${Date.now()}`);
    if (!res.ok) return;
    const data = await res.json();
    if (data.ok && data.config) {
      populateBBConfigForm(data.config);
    }
  } catch (e) {
    console.error("Failed to load 3-SD BB config:", e);
  }
}

async function saveWatchlistBBConfig(runAfterSave = false) {
  try {
    const payload = readBBConfigForm();
    const res = await fetch("/api/watchlist/bb-config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || "Failed to save 3-SD BB settings");
    }
    populateBBConfigForm(data.config);
    showBBConfigMsg("2.5-SD Bollinger Band settings saved.");
    if (runAfterSave) {
      closeCriteriaModal();
      runScan("watchlist");
    }
  } catch (e) {
    showBBConfigMsg(e.message, true);
  }
}

async function resetWatchlistBBConfig() {
  try {
    const res = await fetch("/api/watchlist/bb-config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reset: true }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(data.error || "Failed to reset settings");
    }
    populateBBConfigForm(data.config);
    showBBConfigMsg("Reset to default 2.5-SD Bollinger Band settings.");
  } catch (e) {
    showBBConfigMsg(e.message, true);
  }
}

function openCriteriaModal() {
  const modal = document.getElementById("criteriaModal");
  if (modal) modal.classList.remove("hidden");
  document.getElementById("bbConfigMsg")?.classList.add("hidden");
  loadWatchlistBBConfig();
}

function closeCriteriaModal() {
  const modal = document.getElementById("criteriaModal");
  if (modal) modal.classList.add("hidden");
}

// ── Market Sentiment Live UI ──────────────────────────────

function updateMarketSentimentUI(sentiment) {
  if (!sentiment) return;
  const card = document.getElementById("marketSentimentCard");
  const pill = document.getElementById("marketSentimentPill");
  if (!card || !pill) return;

  const sLabel = (sentiment.sentiment || "Bullish").toUpperCase();
  const isBull = sentiment.sentiment === "Bullish";
  const isBear = sentiment.sentiment === "Bearish";

  pill.textContent = sentiment.label || `${sLabel} ${isBull ? '🟢' : (isBear ? '🔴' : '⚪')}`;
  pill.className = `sentiment-pill sentiment-pill--${(sentiment.sentiment || 'bullish').toLowerCase()}`;
  card.className = `market-sentiment-card sentiment--${(sentiment.sentiment || 'bullish').toLowerCase()}`;

  const timeEl = document.getElementById("sentimentUpdatedTime");
  if (timeEl) {
    const now = new Date();
    const timeStr = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const sessionTag = sentiment.session ? ` (${sentiment.session})` : '';
    timeEl.innerHTML = `<span style="display:inline-block; width:6px; height:6px; background:#10b981; border-radius:50%; margin-right:4px; vertical-align:middle; box-shadow:0 0 6px #10b981;"></span>Live${sessionTag} • ${timeStr}`;
  }

  // SPY
  if (sentiment.spy) {
    const spyP = document.getElementById("spyPrice");
    const spyC = document.getElementById("spyChange");
    const spyR = document.getElementById("spyRegime");
    if (spyP && sentiment.spy.close) spyP.textContent = `$${Number(sentiment.spy.close).toFixed(2)}`;
    if (spyC && sentiment.spy.change_pct !== undefined) {
      const val = Number(sentiment.spy.change_pct);
      spyC.textContent = `${val > 0 ? '+' : ''}${val.toFixed(2)}%`;
      spyC.className = `sentiment-index-change ${val >= 0 ? 'sentiment-up' : 'sentiment-down'}`;
    }
    if (spyR) spyR.textContent = sentiment.spy.regime || (sentiment.spy.above_sma50 ? "Above 50 SMA" : "Below 50 SMA");
  }

  // QQQ
  if (sentiment.qqq) {
    const qqqP = document.getElementById("qqqPrice");
    const qqqC = document.getElementById("qqqChange");
    const qqqR = document.getElementById("qqqRegime");
    if (qqqP && sentiment.qqq.close) qqqP.textContent = `$${Number(sentiment.qqq.close).toFixed(2)}`;
    if (qqqC && sentiment.qqq.change_pct !== undefined) {
      const val = Number(sentiment.qqq.change_pct);
      qqqC.textContent = `${val > 0 ? '+' : ''}${val.toFixed(2)}%`;
      qqqC.className = `sentiment-index-change ${val >= 0 ? 'sentiment-up' : 'sentiment-down'}`;
    }
    if (qqqR) qqqR.textContent = sentiment.qqq.regime || (sentiment.qqq.above_sma50 ? "Above 50 SMA" : "Below 50 SMA");
  }

  // VIX
  if (sentiment.vix) {
    const vixP = document.getElementById("vixPrice");
    const vixS = document.getElementById("vixState");
    if (vixP && sentiment.vix.close) vixP.textContent = Number(sentiment.vix.close).toFixed(2);
    if (vixS && sentiment.vix.risk_state) {
      vixS.textContent = sentiment.vix.risk_state;
      vixS.className = `sentiment-index-risk ${sentiment.vix.close < 20 ? 'sentiment-risk--on' : 'sentiment-risk--off'}`;
    }
  }

  // Summary
  const sumEl = document.getElementById("sentimentSummary");
  if (sumEl && sentiment.summary) {
    sumEl.textContent = sentiment.summary;
  }
}

async function fetchLiveMarketSentiment(force = false, isBackground = false) {
  const btn = document.getElementById("sentimentRefreshBtn");
  if (btn && !isBackground) {
    btn.textContent = "⏳...";
    btn.classList.add("sentiment-refresh-btn--loading");
  }
  try {
    const url = `/api/market-sentiment?force=true&t=${Date.now()}`;
    const res = await fetch(url);
    if (res.ok) {
      const data = await res.json();
      if (data.ok && data.sentiment) {
        updateMarketSentimentUI(data.sentiment);
      }
    }
  } catch (e) {
    if (!isBackground) console.error("Failed to fetch market sentiment:", e);
  } finally {
    if (btn && !isBackground) {
      btn.textContent = "🔄 Live";
      btn.classList.remove("sentiment-refresh-btn--loading");
    }
  }
}

async function loadLastWatchlistScan() {
  const scanBtn = document.getElementById("scanBtn");
  if (scanBtn) scanBtn.querySelector(".scan-btn__text").textContent = "📋 2.5-SD BB Scan (Bot List)";
  try {
    showSkeleton();
    const res = await fetch("/api/scan/watchlist/results");
    if (res.ok) {
      const data = await res.json();
      if (data.ok && data.results && data.results.length > 0) {
        displayResults(data);
        fetchLiveMarketSentiment(true);
        return;
      }
    }
  } catch (e) {
    console.error("No saved Watchlist scan available yet");
  }

  document.getElementById("results").innerHTML = `
    <div class="empty-state">
      <div class="empty-state__icon">🎯</div>
      <div class="empty-state__title">2.5-SD Bollinger Band Scanner Ready</div>
      <div class="empty-state__text">Tap <b>2.5-SD BB Scan (Bot List)</b> to scan your Bot List for Lower &amp; Upper 2.5-Standard-Deviation Bollinger Band touches/pierces<br>(Adjustable via <b>Rules</b>: length, SD mult, price/volume liquidity, volume spike &amp; RSI)</div>
    </div>
  `;
  hideAuxUI();
}

function hideAuxUI() {
  document.getElementById("statsBar").classList.add("hidden");
  document.getElementById("timestamp").classList.add("hidden");
  document.getElementById("filters").classList.add("hidden");
  document.getElementById("dteFilters")?.classList.add("hidden");
  document.getElementById("flowTierFilters")?.classList.add("hidden");
  document.getElementById("scanBadge").classList.add("hidden");
}

// ── Skeleton loader ────────────────────────────────────────

function showSkeleton() {
  const el = document.getElementById("results");
  el.innerHTML = `
    <div class="skeleton">
      ${[1,2,3,4].map((_, i) => `
        <div class="skeleton-card" style="animation-delay:${i * 0.15}s">
          <div class="skeleton-line skeleton-line--short"></div>
          <div class="skeleton-line skeleton-line--long"></div>
          <div class="skeleton-line skeleton-line--med skeleton-line--last"></div>
        </div>
      `).join("")}
    </div>
  `;
}

// ── Build a single card ────────────────────────────────────

function buildCard(item, index) {
  const is3sdBB = Boolean(item["Is_3SD_BB"]);
  const isSwingTrade = !is3sdBB && Boolean(item["Setup Type"] || item["Pre-Trade Log"]);

  const parseSignals = (str) => {
    if (!str || str === "—") return [];
    // Remove outer brackets, then split by pipe
    const inner = str.replace(/^\[/, '').replace(/\]$/, '');
    return inner.split(" | ").map(s => s.trim()).filter(s => s);
  };

  const parsePatterns = (str) => {
    if (!str || str === "—") return [];
    return str.split(" | ").map(s => s.trim()).filter(s => s);
  };

  let bullish = parseSignals(item["Bullish Signals"]);
  let bearish = parseSignals(item["Bearish Signals"]);

  // Show ONLY the single highest probability scenario per ticker card
  if (bullish.length > 0 && bearish.length > 0) {
    if (item.Direction === "Bullish" || bullish.length >= bearish.length) {
      bearish = [];
    } else {
      bullish = [];
    }
  }
  const patternsList = parsePatterns(item.Patterns);

  const rsi = item.RSI;
  const rsiCls = rsiClass(rsi);

  const maxVol = Math.max(...scanData.map(d => d.Volume || 0), 1);
  const volPct = Math.round(((item.Volume || 0) / maxVol) * 100);

  const grade = item.Grade || "B";
  const score = item.Score || 0;
  const gradeCls = grade === "A+" ? "grade--aplus" : grade === "A" ? "grade--a" : "grade--b";

  const makePill = (s, type) => {
    if (s.startsWith("News:") && item["News Details"]) {
      const encoded = encodeURIComponent(JSON.stringify(item["News Details"]));
      return `<span class="pill pill--${type} pill--clickable" onclick="openNewsModal('${encoded}')" style="cursor: pointer; text-decoration: underline;">${s}</span>`;
    }
    return `<span class="pill pill--${type}">${s}</span>`;
  };

  const bullPills = bullish.map(s => makePill(s, "bull")).join("");
  const bearPills = bearish.map(s => makePill(s, "bear")).join("");

  const bullIcon = "🟢";
  const bearIcon = "🔴";

  // Build Technical Grid
  const rvolVal = item.RVOL !== undefined ? `${item.RVOL.toFixed(1)}x` : "—";
  const rvolClass = item.RVOL >= 1.5 ? "tech-chip__value--green" : "";
  const adrVal = item.ADR !== undefined ? `${item.ADR.toFixed(1)}%` : "—";
  
  const bbVal = item.BB_Pct !== undefined ? `${Math.round(item.BB_Pct)}%` : "—";
  const bbClass = (item.BB_Pct <= 10 || item.BB_Pct >= 90) ? (item.BB_Pct <= 10 ? "tech-chip__value--green" : "tech-chip__value--red") : "";

  const ema20DistVal = item.EMA20_Dist !== undefined ? `${item.EMA20_Dist > 0 ? '+' : ''}${item.EMA20_Dist.toFixed(1)}%` : "—";
  const ema20Class = item.EMA20_Dist > 0 ? "tech-chip__value--green" : "tech-chip__value--red";

  const sma50DistVal = item.SMA50_Dist !== undefined ? `${item.SMA50_Dist > 0 ? '+' : ''}${item.SMA50_Dist.toFixed(1)}%` : "—";
  const sma50Class = item.SMA50_Dist > 0 ? "tech-chip__value--green" : "tech-chip__value--red";

  const sma200DistVal = item.SMA200_Dist !== undefined ? `${item.SMA200_Dist > 0 ? '+' : ''}${item.SMA200_Dist.toFixed(1)}%` : "—";
  const sma200Class = item.SMA200_Dist > 0 ? "tech-chip__value--green" : "tech-chip__value--red";

  const squeezeVal = item.Squeeze ? `<span class="tech-chip__value--squeeze-on">ON 🔥</span>` : "OFF";
  const squeezeCls = item.Squeeze ? "tech-chip--squeeze-on" : "";

  // Criteria & Sentiment Badges
  const sentimentAlign = item["Sentiment Alignment"] || (item.Direction === "Bullish" ? "Bullish Aligned" : "Bearish Aligned");
  const isAligned = sentimentAlign.includes("Aligned");
  const sentimentBadgeCls = sentimentAlign.includes("Bullish") ? "criteria-badge--bull" : (sentimentAlign.includes("Bearish") ? "criteria-badge--bear" : "criteria-badge--counter");
  const sentimentIcon = isAligned ? "🎯" : "🔄";

  const techTrend = item["Technical Trend"] || (item.EMA20_Dist > 0 ? "Bullish" : "Bearish");
  const techTrendCls = techTrend.includes("Bullish") ? "criteria-badge--bull" : (techTrend.includes("Bearish") ? "criteria-badge--bear" : "criteria-badge--neutral");

  // Supply / Demand Zone Badge
  const zoneStr = item["Supply/Demand Zone"];
  const inZone = item["In Zone"];
  let zoneBadgeHtml = "";
  if (zoneStr && zoneStr !== "None") {
    const isDemand = zoneStr.toLowerCase().includes("demand");
    const zoneCls = isDemand ? "criteria-badge--demand" : "criteria-badge--supply";
    const zoneIcon = isDemand ? "🧱 Demand" : "🧱 Supply";
    const statusText = inZone ? " 🔥 In Zone" : "";
    zoneBadgeHtml = `<span class="criteria-badge ${zoneCls}" title="Institutional Imbalance Zone">${zoneIcon}: ${zoneStr.replace(/^(Demand|Supply):\s*/i, '')}${statusText}</span>`;
  }

  const criteriaRowHtml = `
    <div class="card__criteria-row">
      <span class="criteria-badge ${sentimentBadgeCls}" title="Market Sentiment Alignment">${sentimentIcon} ${sentimentAlign}</span>
      <span class="criteria-badge ${techTrendCls}" title="Technical Moving Average & Momentum Posture">📊 ${techTrend}</span>
      ${zoneBadgeHtml}
    </div>
  `;

  const format52wChipValue = (level, distPct) => {
    if (level === undefined || level === null) return "—";
    const pctStr = (distPct !== undefined && distPct !== null)
      ? ` (${distPct > 0 ? '+' : ''}${Number(distPct).toFixed(1)}%)`
      : "";
    return `$${Number(level).toFixed(2)}${pctStr}`;
  };

  let techGridHtml = "";
  if (is3sdBB) {
    const isLowerBand = item["Band Side"] === "lower" || item.Direction === "Bullish";
    const zVal = item["Z_Score"] !== undefined ? `${item["Z_Score"] > 0 ? '+' : ''}${Number(item["Z_Score"]).toFixed(2)}σ` : "—";
    const zCls = isLowerBand ? "tech-chip__value--green" : "tech-chip__value--red";
    const bbLen = item["BB Length"] || 20;
    const bbMult = item["BB Mult"] || 2.5;
    const rsiLen = item["RSI Length"] || 14;
    const upperStr = item["BB Upper"] !== undefined ? `$${Number(item["BB Upper"]).toFixed(2)}` : "—";
    const midStr = item["BB Middle"] !== undefined ? `$${Number(item["BB Middle"]).toFixed(2)}` : "—";
    const lowerStr = item["BB Lower"] !== undefined ? `$${Number(item["BB Lower"]).toFixed(2)}` : "—";
    techGridHtml = `
      <div class="card__tech-grid">
        <div class="tech-chip">
          <span class="tech-chip__label">Upper ${bbMult}σ</span>
          <span class="tech-chip__value ${!isLowerBand ? 'tech-chip__value--red' : ''}">${upperStr}</span>
        </div>
        <div class="tech-chip">
          <span class="tech-chip__label">Mid (${bbLen} SMA)</span>
          <span class="tech-chip__value">${midStr}</span>
        </div>
        <div class="tech-chip">
          <span class="tech-chip__label">Lower ${bbMult}σ</span>
          <span class="tech-chip__value ${isLowerBand ? 'tech-chip__value--green' : ''}">${lowerStr}</span>
        </div>
        <div class="tech-chip">
          <span class="tech-chip__label">Z-Score</span>
          <span class="tech-chip__value ${zCls}">${zVal}</span>
        </div>
        <div class="tech-chip">
          <span class="tech-chip__label">Avg Vol (${bbLen}D)</span>
          <span class="tech-chip__value">${fmtVolume(item["Avg Volume"] || item.Volume || 0)}</span>
        </div>
        <div class="tech-chip">
          <span class="tech-chip__label">RVOL</span>
          <span class="tech-chip__value ${rvolClass}">${rvolVal}</span>
        </div>
        <div class="tech-chip">
          <span class="tech-chip__label">RSI(${rsiLen})</span>
          <span class="tech-chip__value ${rsi <= 30 ? 'tech-chip__value--green' : (rsi >= 70 ? 'tech-chip__value--red' : '')}">${rsi !== null && rsi !== undefined ? Number(rsi).toFixed(1) : '—'}</span>
        </div>
        <div class="tech-chip">
          <span class="tech-chip__label">Bar Time</span>
          <span class="tech-chip__value">${item["Bar Timestamp"] || item["Setup Time"] || '—'}</span>
        </div>
      </div>
    `;
  } else if (isSwingTrade) {
    const is50Bull = item["SMA50 Alignment"] && item["SMA50 Alignment"].includes("Bullish");
    const isEmaBull = item["EMA8_vs_EMA21"] && item["EMA8_vs_EMA21"].includes("Bullish");
    const high52wCls = item["Near_52W_High"] ? "tech-chip__value--amber" : "";
    const low52wCls = item["Near_52W_Low"] ? "tech-chip__value--green" : "";
    techGridHtml = `
      <div class="card__tech-grid">
        <div class="tech-chip">
          <span class="tech-chip__label">50 SMA</span>
          <span class="tech-chip__value ${is50Bull ? 'tech-chip__value--green' : 'tech-chip__value--red'}">${is50Bull ? 'Above 🟢' : 'Below 🔴'}</span>
        </div>
        <div class="tech-chip">
          <span class="tech-chip__label">8 vs 21 EMA</span>
          <span class="tech-chip__value ${isEmaBull ? 'tech-chip__value--green' : 'tech-chip__value--red'}">${isEmaBull ? '8 > 21 🟢' : '8 < 21 🔴'}</span>
        </div>
        <div class="tech-chip">
          <span class="tech-chip__label">ADX(14)</span>
          <span class="tech-chip__value ${item.ADX >= 20 ? 'tech-chip__value--green' : ''}">${item.ADX !== undefined ? item.ADX : '—'}${item.ADX_Rising ? ' 🔥' : ''}</span>
        </div>
        <div class="tech-chip">
          <span class="tech-chip__label">RVOL</span>
          <span class="tech-chip__value ${rvolClass}">${rvolVal}</span>
        </div>
        <div class="tech-chip">
          <span class="tech-chip__label">52w High</span>
          <span class="tech-chip__value ${high52wCls}">${format52wChipValue(item["52W High"], item["Dist_52W_High"])}</span>
        </div>
        <div class="tech-chip">
          <span class="tech-chip__label">52w Low</span>
          <span class="tech-chip__value ${low52wCls}">${format52wChipValue(item["52W Low"], item["Dist_52W_Low"])}</span>
        </div>
        <div class="tech-chip">
          <span class="tech-chip__label">20D Avg Vol</span>
          <span class="tech-chip__value">${fmtVolume(item["Avg Volume 20D"] || item.Volume)}</span>
        </div>
        <div class="tech-chip">
          <span class="tech-chip__label">Earnings</span>
          <span class="tech-chip__value tech-chip__value--green">Safe (>14d) 🛡️</span>
        </div>
      </div>
    `;
  } else if (item["Retest Type"]) {
    const isBullRetest = item.Direction === "Bullish";
    const retestCls = item["Retest Type"] === "VWAP + 8 EMA" ? "tech-chip__value--amber" : (isBullRetest ? "tech-chip__value--green" : "tech-chip__value--red");
    const pmHighVal = item["PM High"] !== undefined ? `$${Number(item["PM High"]).toFixed(2)}` : "—";
    const pmLowVal = item["PM Low"] !== undefined ? `$${Number(item["PM Low"]).toFixed(2)}` : "—";
    const vwapChipVal = item["VWAP Level"] !== undefined ? `$${Number(item["VWAP Level"]).toFixed(2)}` : "—";
    const ema8ChipVal = item["EMA8 Level"] !== undefined ? `$${Number(item["EMA8 Level"]).toFixed(2)}` : "—";
    const freshVal = item["Retest Freshness"] ? `${item["Retest Freshness"]}${item["Setup Time"] ? " (" + item["Setup Time"] + ")" : ""}` : (item["Setup Time"] || "—");
    techGridHtml = `
      <div class="card__tech-grid">
        <div class="tech-chip">
          <span class="tech-chip__label">Retest Level</span>
          <span class="tech-chip__value ${retestCls}">${item["Retest Type"]}</span>
        </div>
        <div class="tech-chip">
          <span class="tech-chip__label">PM High</span>
          <span class="tech-chip__value ${isBullRetest ? 'tech-chip__value--green' : ''}">${pmHighVal}</span>
        </div>
        <div class="tech-chip">
          <span class="tech-chip__label">PM Low</span>
          <span class="tech-chip__value ${!isBullRetest ? 'tech-chip__value--red' : ''}">${pmLowVal}</span>
        </div>
        <div class="tech-chip">
          <span class="tech-chip__label">VWAP (5m)</span>
          <span class="tech-chip__value ${isBullRetest ? 'tech-chip__value--green' : 'tech-chip__value--red'}">${vwapChipVal}</span>
        </div>
        <div class="tech-chip">
          <span class="tech-chip__label">8 EMA (5m)</span>
          <span class="tech-chip__value ${isBullRetest ? 'tech-chip__value--green' : 'tech-chip__value--red'}">${ema8ChipVal}</span>
        </div>
        <div class="tech-chip">
          <span class="tech-chip__label">RVOL</span>
          <span class="tech-chip__value ${rvolClass}">${rvolVal}</span>
        </div>
        <div class="tech-chip">
          <span class="tech-chip__label">Freshness</span>
          <span class="tech-chip__value ${item["Bars Ago"] === 0 ? 'tech-chip__value--amber' : ''}">${freshVal}</span>
        </div>
        <div class="tech-chip">
          <span class="tech-chip__label">Universe</span>
          <span class="tech-chip__value">${item["Ticker Source"] || "Combined"}</span>
        </div>
      </div>
    `;
  } else {
    techGridHtml = `
      <div class="card__tech-grid">
        <div class="tech-chip">
          <span class="tech-chip__label">RVOL</span>
          <span class="tech-chip__value ${rvolClass}">${rvolVal}</span>
        </div>
        <div class="tech-chip">
          <span class="tech-chip__label">ADR</span>
          <span class="tech-chip__value">${adrVal}</span>
        </div>
        <div class="tech-chip ${squeezeCls}">
          <span class="tech-chip__label">Squeeze</span>
          <span class="tech-chip__value">${squeezeVal}</span>
        </div>
        <div class="tech-chip">
          <span class="tech-chip__label">BB %B</span>
          <span class="tech-chip__value ${bbClass}">${bbVal}</span>
        </div>
        <div class="tech-chip">
          <span class="tech-chip__label">20 EMA</span>
          <span class="tech-chip__value ${ema20Class}">${ema20DistVal}</span>
        </div>
        <div class="tech-chip">
          <span class="tech-chip__label">50 SMA</span>
          <span class="tech-chip__value ${sma50Class}">${sma50DistVal}</span>
        </div>
        <div class="tech-chip">
          <span class="tech-chip__label">200 SMA</span>
          <span class="tech-chip__value ${sma200Class}">${sma200DistVal}</span>
        </div>
      </div>
    `;
  }

  const status52w = item["52W Status"];
  const pill52w = (status52w && status52w !== "Mid-Range")
    ? `<span class="swing-52w-pill ${status52w.includes('High') ? 'swing-52w-pill--high' : 'swing-52w-pill--low'}">📏 ${status52w} (${(status52w.includes('High') ? item["Dist_52W_High"] : item["Dist_52W_Low"]) > 0 ? '+' : ''}${(status52w.includes('High') ? item["Dist_52W_High"] : item["Dist_52W_Low"])?.toFixed?.(1) ?? '0.0'}%)</span>`
    : "";

  const bbMetaLine = is3sdBB ? `
    <div class="swing-card-meta-line">
      <span class="swing-setup-badge ${item["Band Side"] === "lower" ? "bb-trigger-badge--lower" : "bb-trigger-badge--upper"}">⚡ ${item["Band Trigger"] || item["Setup Type"]}</span>
      <span class="swing-sector-pill">📏 Z: ${item["Z_Score"] >= 0 ? '+' : ''}${Number(item["Z_Score"] || 0).toFixed(2)}σ</span>
      <span class="swing-mcap-pill">🏢 ${item.Sector || 'Equities'}</span>
    </div>
  ` : "";

  const swingMetaLine = is3sdBB ? bbMetaLine : (isSwingTrade ? `
    <div class="swing-card-meta-line">
      <span class="swing-setup-badge">⚡ ${item["Setup Type"]}</span>
      ${pill52w}
      <span class="swing-sector-pill">🏢 ${item.Sector || 'Equities'}</span>
      <span class="swing-mcap-pill">💰 ${item["Market Cap"] || '>= $10B'}</span>
    </div>
  ` : "");

  const patternBadges = patternsList.length ? `
    <div class="card__patterns">
      ${patternsList.map(pat => `<span class="pattern-badge">📐 ${pat}</span>`).join("")}
    </div>
  ` : "";

  return `
    <div class="card" style="animation-delay: ${Math.min(index * 0.04, 1.2)}s">
      <div class="card__top">
        <div class="card__ticker-wrap">
          <div class="card__ticker card__ticker--clickable" onclick="openChartModal('${item.Ticker}')" title="Click to view chart">${item.Ticker}</div>
          <button class="btn-chart" onclick="openChartModal('${item.Ticker}')" title="Open Interactive Chart">📈 Chart</button>
          <div class="grade-badge ${gradeCls}">${grade} <span class="grade-badge__score">(${score}pts)</span></div>
        </div>
        <div class="card__price">$${item["Last Price"].toFixed(2)}</div>
      </div>
      ${swingMetaLine}
      <div class="card__meta">
        <div class="card__meta-item">
          📊 <span>${fmtVolume(item.Volume)}</span>
          <div class="vol-bar"><div class="vol-bar__fill" style="width:${volPct}%"></div></div>
        </div>
        <div class="card__meta-item">
          RSI <span>${rsi !== null ? rsi.toFixed(1) : "N/A"}</span>
          <div class="rsi-gauge">
            <div class="rsi-gauge__fill rsi-gauge__fill--${rsiCls}" style="width:${rsi ?? 50}%"></div>
          </div>
        </div>
      </div>
      ${criteriaRowHtml}
      ${techGridHtml}
      ${patternBadges}
      <div class="card__signals">
        ${bullish.length ? `<div class="signal-row"><span class="signal-row__icon">${bullIcon}</span>${bullPills}</div>` : ""}
        ${bearish.length ? `<div class="signal-row"><span class="signal-row__icon">${bearIcon}</span>${bearPills}</div>` : ""}
      </div>
      ${item["Stop Loss"] || item["Profit Target"] ? `
        <div class="card__trade-levels">
          <div class="trade-level">
            <span class="trade-level__label">Stock Entry</span>
            <span class="trade-level__value trade-level__value--entry">$${typeof item["Entry"] === 'number' ? item["Entry"].toFixed(2) : (item["Entry"] || '—')}</span>
          </div>
          <div class="trade-level">
            <span class="trade-level__label">Stop Loss</span>
            <span class="trade-level__value trade-level__value--sl">${typeof item["Stop Loss"] === 'number' ? '$' + item["Stop Loss"].toFixed(2) : (item["Stop Loss"] || '-20% SL')}</span>
          </div>
          <div class="trade-level">
            <span class="trade-level__label">${item["Target 2"] ? 'Target 1 (Trim)' : (is3sdBB ? 'Mean Target (SMA)' : 'Target')}</span>
            <span class="trade-level__value trade-level__value--target">${typeof item["Profit Target"] === 'number' ? '$' + item["Profit Target"].toFixed(2) : (item["Profit Target"] || '+20% TP')}</span>
          </div>
          ${item["Target 2"] ? `
            <div class="trade-level">
              <span class="trade-level__label">Target 2 (Runner)</span>
              <span class="trade-level__value trade-level__value--target" style="color: #60a5fa;">$${item["Target 2"].toFixed(2)}</span>
            </div>
          ` : ""}
        </div>
        ${item["Risk Reward Ratio"] ? `
          <div style="margin-top: 0.35rem; font-size: 0.75rem; color: #a78bfa; font-weight: 600;">
            ⚖️ Risk-to-Reward: ${item["Risk Reward Ratio"]} (Target 1: 2.0R • Target 2: 3.2R)
          </div>
        ` : ""}
        ${item["VWAP Level"] ? `
          <div style="margin-top: 0.35rem; font-size: 0.75rem; color: #facc15; font-weight: 600;">
            ⚡ ${item["EMA8 Level"] ? `VWAP: $${Number(item["VWAP Level"]).toFixed(2)} • 8 EMA: $${Number(item["EMA8 Level"]).toFixed(2)}` : `VWAP Retest Entry: $${typeof item["VWAP Level"] === 'number' ? item["VWAP Level"].toFixed(2) : item["VWAP Level"]}`}
          </div>
        ` : ""}
      ` : ""}
      ${item["Option Play"] && typeof item["Option Play"] === "object" ? `
        <div class="card__option">
          <div class="option-tag">${isSwingTrade ? "30-60 DTE SWING OPTION (DELTA 0.45 - 0.60)" : "SUGGESTED OPTION PLAY"}</div>
          <div class="option-card-layout">
            <div class="option-card-header">
              <span class="option-card-type option-card-type--${(item["Option Play"].type || 'CALL').toLowerCase()}">${item["Option Play"].type || 'CALL'}</span>
              <span class="option-card-strike">$${item["Option Play"].strike || '—'} Strike</span>
              <span class="option-card-exp">${item["Option Play"].exp || '—'} (${item["Option Play"].dte || '0'}d DTE)</span>
            </div>
            <div class="option-card-body">
              <div class="option-card-metric">
                <span class="option-metric-label">Premium:</span>
                <span class="option-metric-value">${item["Option Play"].mid !== undefined ? '@$' + item["Option Play"].mid.toFixed(2) : '—'}</span>
              </div>
              <div class="option-card-metric">
                <span class="option-metric-label">Delta:</span>
                <span class="option-metric-value">${item["Option Play"].est_delta !== undefined ? item["Option Play"].est_delta.toFixed(2) + 'Δ' : '0.50Δ'}</span>
              </div>
              <div class="option-card-metric">
                <span class="option-metric-label">OI / Vol:</span>
                <span class="option-metric-value">${fmtVolume(item["Option Play"].oi || 0)} / ${fmtVolume(item["Option Play"].volume || 0)}</span>
              </div>
              <div class="option-card-metric">
                <span class="option-metric-label">IV:</span>
                <span class="option-metric-value option-metric-value--iv">${item["Option Play"].iv !== undefined ? item["Option Play"].iv + '%' : '—'}</span>
              </div>
              <div class="option-card-symbol">${item["Option Play"].symbol || ''}</div>
            </div>
          </div>
        </div>
      ` : (item["Suggested Option"] && item["Suggested Option"] !== "—" ? `
        <div class="card__option">
          <div class="option-tag">${isSwingTrade ? "30-60 DTE SWING OPTION" : "TRADE IDEA"}</div>
          <div class="option-val">${item["Suggested Option"]}</div>
        </div>
      ` : "")}
      ${(item["Pre-Trade Log"] || item.pre_trade_log) ? `
        <button class="btn-copy-pretrade" onclick="copyPreTradeLog('${item.Ticker}')" title="Copy institutional pre-trade execution log for your trading journal">
          📋 Copy Pre-Trade Log (Template)
        </button>
      ` : ""}
    </div>
  `;
}

// ── Build an options card ───────────────────────────────────

function buildOptionsCard(item, index) {
  const isBullish = item.Direction === "Bullish";
  const dirIcon = isBullish ? "🟢" : "🔴";
  const dirClass = isBullish ? "opts-dir--bull" : "opts-dir--bear";
  const typeClass = isBullish ? "opts-type--call" : "opts-type--put";

  const makeOptPill = (s) => {
    const type = isBullish ? 'bull' : 'bear';
    if (s.startsWith("News:") && item["News Details"]) {
      const encoded = encodeURIComponent(JSON.stringify(item["News Details"]));
      return `<span class="pill pill--${type} pill--clickable" onclick="openNewsModal('${encoded}')" style="cursor: pointer; text-decoration: underline;">${s}</span>`;
    }
    return `<span class="pill pill--${type}">${s}</span>`;
  };

  const parsePatterns = (str) => {
    if (!str || str === "—") return [];
    return str.split(" | ").map(s => s.trim()).filter(s => s);
  };

  const catalystPills = (item["Catalyst Tags"] || "").split(" | ").filter(s => s).map(makeOptPill).join("");
  const patternsList = parsePatterns(item.Patterns);

  const flowBadge = item["Unusual Flow"] ? `
    <div class="opts-flow-badge">
      <span class="opts-flow-badge__icon">🔥</span>
      <span>Unusual Flow${item["Flow Detail"] ? " · " + item["Flow Detail"] : ""}</span>
    </div>
  ` : "";

  const ivRankVal = item["IV Rank Value"];
  const ivRankDisplay = item["IV Rank"] || "Building...";
  let ivRankClass = "opts-iv--building";
  if (ivRankVal >= 0 && ivRankVal <= 15) ivRankClass = "opts-iv--low";
  else if (ivRankVal > 15 && ivRankVal <= 30) ivRankClass = "opts-iv--med";
  else if (ivRankVal > 30) ivRankClass = "opts-iv--high";

  const catScore = item["Catalyst Score"] || 0;
  let catGrade = "B";
  if (catScore >= 6) catGrade = "A+";
  else if (catScore >= 4) catGrade = "A";
  const gradeCls = catGrade === "A+" ? "grade--aplus" : catGrade === "A" ? "grade--a" : "grade--b";

  // Build Technical Grid
  const rvolVal = item.RVOL !== undefined ? `${item.RVOL.toFixed(1)}x` : "—";
  const rvolClass = item.RVOL >= 1.5 ? "tech-chip__value--green" : "";
  const adrVal = item.ADR !== undefined ? `${item.ADR.toFixed(1)}%` : "—";
  
  const bbVal = item.BB_Pct !== undefined ? `${Math.round(item.BB_Pct)}%` : "—";
  const bbClass = (item.BB_Pct <= 10 || item.BB_Pct >= 90) ? (item.BB_Pct <= 10 ? "tech-chip__value--green" : "tech-chip__value--red") : "";

  const ema20DistVal = item.EMA20_Dist !== undefined ? `${item.EMA20_Dist > 0 ? '+' : ''}${item.EMA20_Dist.toFixed(1)}%` : "—";
  const ema20Class = item.EMA20_Dist > 0 ? "tech-chip__value--green" : "tech-chip__value--red";

  const sma200DistVal = item.SMA200_Dist !== undefined ? `${item.SMA200_Dist > 0 ? '+' : ''}${item.SMA200_Dist.toFixed(1)}%` : "—";
  const sma200Class = item.SMA200_Dist > 0 ? "tech-chip__value--green" : "tech-chip__value--red";

  const squeezeVal = item.Squeeze ? `<span class="tech-chip__value--squeeze-on">ON 🔥</span>` : "OFF";
  const squeezeCls = item.Squeeze ? "tech-chip--squeeze-on" : "";

  const techGridHtml = `
    <div class="card__tech-grid" style="margin-top: 14px;">
      <div class="tech-chip">
        <span class="tech-chip__label">RVOL</span>
        <span class="tech-chip__value ${rvolClass}">${rvolVal}</span>
      </div>
      <div class="tech-chip">
        <span class="tech-chip__label">ADR</span>
        <span class="tech-chip__value">${adrVal}</span>
      </div>
      <div class="tech-chip ${squeezeCls}">
        <span class="tech-chip__label">Squeeze</span>
        <span class="tech-chip__value">${squeezeVal}</span>
      </div>
      <div class="tech-chip">
        <span class="tech-chip__label">BB %B</span>
        <span class="tech-chip__value ${bbClass}">${bbVal}</span>
      </div>
      <div class="tech-chip">
        <span class="tech-chip__label">20 EMA</span>
        <span class="tech-chip__value ${ema20Class}">${ema20DistVal}</span>
      </div>
      <div class="tech-chip">
        <span class="tech-chip__label">200 SMA</span>
        <span class="tech-chip__value ${sma200Class}">${sma200DistVal}</span>
      </div>
    </div>
  `;

  const patternBadges = patternsList.length ? `
    <div class="card__patterns" style="margin-top: 10px;">
      ${patternsList.map(pat => `<span class="pattern-badge">📐 ${pat}</span>`).join("")}
    </div>
  ` : "";

  return `
    <div class="card opts-card" style="animation-delay: ${Math.min(index * 0.04, 1.2)}s">
      <div class="card__top">
        <div class="card__ticker-wrap">
          <div class="card__ticker card__ticker--clickable" onclick="openChartModal('${item.Ticker}')" title="Click to view chart">${item.Ticker}</div>
          <button class="btn-chart" onclick="openChartModal('${item.Ticker}')" title="Open Interactive Chart">📈 Chart</button>
          <div class="opts-dir-badge ${dirClass}">${dirIcon} ${item.Direction}</div>
          <div class="grade-badge ${gradeCls}">${catGrade} <span class="grade-badge__score">(${catScore}pts)</span></div>
        </div>
        <div class="card__price">$${item["Last Price"].toFixed(2)}</div>
      </div>

      <div class="opts-contract">
        <div class="opts-contract__tag">CONTRACT</div>
        <div class="opts-contract__details">
          <span class="opts-contract__type ${typeClass}">${item.Type}</span>
          <span class="opts-contract__strike">$${item.Strike}</span>
          <span class="opts-contract__exp">${item.Exp}</span>
        </div>
        <div class="opts-contract__price">@$${item.Mid.toFixed(2)}</div>
      </div>

      <div class="opts-metrics">
        <div class="opts-metric">
          <div class="opts-metric__value">${item.DTE}d</div>
          <div class="opts-metric__label">DTE</div>
        </div>
        <div class="opts-metric">
          <div class="opts-metric__value">${item["Est Delta"].toFixed(2)}Δ</div>
          <div class="opts-metric__label">Delta</div>
        </div>
        <div class="opts-metric">
          <div class="opts-metric__value ${ivRankClass}">${ivRankDisplay}</div>
          <div class="opts-metric__label">IV Rank</div>
        </div>
        <div class="opts-metric">
          <div class="opts-metric__value">${item.IV}%</div>
          <div class="opts-metric__label">IV</div>
        </div>
      </div>

      <div class="opts-liquidity">
        <div class="opts-liq-item">
          <span class="opts-liq-label">Vol</span>
          <span class="opts-liq-value">${fmtVolume(item.Volume)}</span>
        </div>
        <div class="opts-liq-item">
          <span class="opts-liq-label">OI</span>
          <span class="opts-liq-value">${fmtVolume(item.OI)}</span>
        </div>
        <div class="opts-liq-item">
          <span class="opts-liq-label">Spread</span>
          <span class="opts-liq-value">${item.Spread}</span>
        </div>
        <div class="opts-liq-item">
          <span class="opts-liq-label">Bid/Ask</span>
          <span class="opts-liq-value">$${item.Bid.toFixed(2)}/$${item.Ask.toFixed(2)}</span>
        </div>
      </div>

      ${flowBadge}
      ${techGridHtml}
      ${patternBadges}

      <div class="card__signals">
        <div class="signal-row">
          <span class="signal-row__icon">⚡</span>
          ${catalystPills}
        </div>
      </div>
      ${item["Stop Loss"] || item["Profit Target"] ? `
        <div class="card__trade-levels">
          <div class="trade-level">
            <span class="trade-level__label">Stock Entry</span>
            <span class="trade-level__value trade-level__value--entry">$${typeof item["Entry"] === 'number' ? item["Entry"].toFixed(2) : (item["Entry"] || '—')}</span>
          </div>
          <div class="trade-level">
            <span class="trade-level__label">Stop Loss</span>
            <span class="trade-level__value trade-level__value--sl">${typeof item["Stop Loss"] === 'number' ? '$' + item["Stop Loss"].toFixed(2) : (item["Stop Loss"] || '-20% SL')}</span>
          </div>
          <div class="trade-level">
            <span class="trade-level__label">Target</span>
            <span class="trade-level__value trade-level__value--target">${typeof item["Profit Target"] === 'number' ? '$' + item["Profit Target"].toFixed(2) : (item["Profit Target"] || '+20% TP')}</span>
          </div>
        </div>
        ${item["VWAP Level"] ? `
          <div style="margin-top: 0.35rem; font-size: 0.75rem; color: #facc15; font-weight: 600;">
            ⚡ ${item["EMA8 Level"] ? `VWAP: $${Number(item["VWAP Level"]).toFixed(2)} • 8 EMA: $${Number(item["EMA8 Level"]).toFixed(2)}` : `VWAP Retest Entry: $${typeof item["VWAP Level"] === 'number' ? item["VWAP Level"].toFixed(2) : item["VWAP Level"]}`}
          </div>
        ` : ""}
      ` : ""}
    </div>
  `;
}

// ── Build a tight spreads option card ─────────────────────

function buildOptionsSpreadsCard(item, index) {
  const isCall = item.Type === "CALL";
  const typeClass = isCall ? "opts-type--call" : "opts-type--put";
  const spreadPct = item["Spread (%)"] !== undefined ? item["Spread (%)"] : 0;
  const spreadDollar = item["Spread ($)"] !== undefined ? item["Spread ($)"] : 0;

  return `
    <div class="card card--option" style="animation-delay: ${index * 0.05}s">
      <div class="card__header">
        <div class="card__symbol-group">
          <span class="card__symbol card__symbol--clickable" onclick="openChartModal('${item.Ticker}')">${item.Ticker}</span>
          <span class="opts-type ${typeClass}">${item.Type}</span>
          <span class="pill pill--bull">Spread: ${spreadPct}% ($${spreadDollar.toFixed(2)})</span>
        </div>
        <div class="card__score-badge grade--aplus">
          ${item.DTE}d DTE
        </div>
      </div>

      <div class="opts-card-details" style="display: grid; grid-template-columns: repeat(2, 1fr); gap: 10px; margin-top: 12px; background: rgba(15, 23, 42, 0.6); padding: 12px; border-radius: 8px; border: 1px solid rgba(255, 255, 255, 0.05);">
        <div class="opts-detail-row">
          <span class="opts-detail-label" style="font-size: 0.75rem; color: #94a3b8; display: block;">Strike / Exp</span>
          <span class="opts-detail-val" style="color: #f8fafc; font-weight: 600;">$${item.Strike} (${item.Expiration})</span>
        </div>
        <div class="opts-detail-row">
          <span class="opts-detail-label" style="font-size: 0.75rem; color: #94a3b8; display: block;">Bid / Ask</span>
          <span class="opts-detail-val" style="color: #60a5fa; font-weight: 600;">$${item.Bid.toFixed(2)} / $${item.Ask.toFixed(2)}</span>
        </div>
        <div class="opts-detail-row">
          <span class="opts-detail-label" style="font-size: 0.75rem; color: #94a3b8; display: block;">Mid Price</span>
          <span class="opts-detail-val" style="color: #4ade80; font-weight: 700;">$${item["Mid Price"].toFixed(2)}</span>
        </div>
        <div class="opts-detail-row">
          <span class="opts-detail-label" style="font-size: 0.75rem; color: #94a3b8; display: block;">Volume / OI</span>
          <span class="opts-detail-val" style="color: #e2e8f0;">${(item.Volume || 0).toLocaleString()} / ${(item.OI || 0).toLocaleString()}</span>
        </div>
      </div>

      <div class="card__option" style="margin-top: 10px; background: rgba(16, 185, 129, 0.1); border: 1px solid rgba(16, 185, 129, 0.3); padding: 8px 12px; border-radius: 6px;">
        <div class="option-tag" style="color: #34d399; font-size: 0.7rem; font-weight: 700; letter-spacing: 0.5px;">🎯 TIGHT SPREAD PLAY</div>
        <div class="option-val" style="color: #f1f5f9; font-size: 0.9rem; font-weight: 600; margin-top: 2px;">${item["Suggested Option"]}</div>
      </div>
    </div>
  `;
}

// ── Build an unusual options flow card ─────────────────────

function buildUnusualOptionsCard(item, index) {
  const isBullish = item.Direction === "Bullish";
  const dirIcon = isBullish ? "🟢" : "🔴";
  const dirClass = isBullish ? "opts-dir--bull" : "opts-dir--bear";
  const typeClass = item.Type === "CALL" ? "opts-type--call" : "opts-type--put";

  const volOi = item["Vol/OI"] || 0;
  let volOiBadgeClass = "unusual-voloi--normal";
  let volOiLabel = `${volOi}x`;
  if (volOi >= 10) {
    volOiBadgeClass = "unusual-voloi--extreme";
    volOiLabel = `🔥🔥 ${volOi}x`;
  } else if (volOi >= 5) {
    volOiBadgeClass = "unusual-voloi--high";
    volOiLabel = `🔥 ${volOi}x`;
  }

  const vol = item.Volume || 0;
  let volBadge = `<span class="unusual-sweep-badge">⚡ SWEEP</span>`;
  if (vol >= 2500) {
    volBadge += ` <span class="unusual-heavy-badge">Heavy ${vol.toLocaleString()}</span>`;
  }

  const premStr = item.Premium_Str || (item.Premium ? `$${Math.round(item.Premium / 1000)}K` : "");
  let premBadge = "";
  if (item.Premium >= 500000) {
    premBadge = `<span class="unusual-prem-badge unusual-prem--whale">🐋 ${premStr}</span>`;
  } else if (item.Premium >= 100000) {
    premBadge = `<span class="unusual-prem-badge unusual-prem--high">💰 ${premStr}</span>`;
  } else if (premStr) {
    premBadge = `<span class="unusual-prem-badge unusual-prem--med">💵 ${premStr}</span>`;
  }

  const callPct = item["Call Pct"] || 50;
  let skewBadge = "";
  if (callPct > 65) {
    skewBadge = `<span class="unusual-skew-badge unusual-skew--bull">Calls ${callPct}%</span>`;
  } else if (callPct < 35) {
    skewBadge = `<span class="unusual-skew-badge unusual-skew--bear">Puts ${100 - callPct}%</span>`;
  }

  const isWeekly = (item.DTE || 0) <= 7;
  const dteBadge = isWeekly 
    ? `<span class="unusual-dte-badge unusual-dte--weekly">⚡ ${item.DTE}d Weekly</span>`
    : `<span class="unusual-dte-badge unusual-dte--swing">📈 ${item.DTE}d Swing</span>`;

  return `
    <div class="card unusual-card" style="animation-delay: ${Math.min(index * 0.04, 1.2)}s">
      <div class="card__top">
        <div class="card__ticker-wrap">
          <div class="card__ticker card__ticker--clickable" onclick="openChartModal('${item.Ticker}')" title="Click to view chart">${item.Ticker}</div>
          <button class="btn-chart" onclick="openChartModal('${item.Ticker}')" title="Open Interactive Chart">📈 Chart</button>
          <div class="opts-dir-badge ${dirClass}">${dirIcon} ${item.Direction}</div>
        </div>
        <div class="card__price">$${item["Last Price"].toFixed(2)}</div>
      </div>

      <div class="unusual-voloi-row">
        <div class="unusual-voloi-badge ${volOiBadgeClass}">
          <span class="unusual-voloi-label">Vol/OI</span>
          <span class="unusual-voloi-value">${volOiLabel}</span>
        </div>
        ${dteBadge}
        ${premBadge}
        ${volBadge}
        ${skewBadge}
      </div>

      <div class="opts-contract">
        <div class="opts-contract__tag">CONTRACT</div>
        <div class="opts-contract__details">
          <span class="opts-contract__type ${typeClass}">${item.Type}</span>
          <span class="opts-contract__strike">$${item.Strike}</span>
          <span class="opts-contract__exp">${item.Exp} (${item.DTE}d)</span>
        </div>
        <div class="opts-contract__price">@$${item.Mid.toFixed(2)}</div>
      </div>

      <div class="opts-metrics">
        <div class="opts-metric">
          <div class="opts-metric__value">${fmtVolume(item.Volume)}</div>
          <div class="opts-metric__label">Vol</div>
        </div>
        <div class="opts-metric">
          <div class="opts-metric__value">${fmtVolume(item.OI)}</div>
          <div class="opts-metric__label">OI</div>
        </div>
        <div class="opts-metric">
          <div class="opts-metric__value">${item.IV}%</div>
          <div class="opts-metric__label">IV</div>
        </div>
        <div class="opts-metric">
          <div class="opts-metric__value">${item.Spread}</div>
          <div class="opts-metric__label">Spread</div>
        </div>
      </div>

      <div class="opts-liquidity">
        <div class="opts-liq-item">
          <span class="opts-liq-label">Bid</span>
          <span class="opts-liq-value">$${item.Bid.toFixed(2)}</span>
        </div>
        <div class="opts-liq-item">
          <span class="opts-liq-label">Ask</span>
          <span class="opts-liq-value">$${item.Ask.toFixed(2)}</span>
        </div>
        <div class="opts-liq-item">
          <span class="opts-liq-label">Mkt Vol</span>
          <span class="opts-liq-value">${fmtVolume(item["Total Opt Vol"] || 0)}</span>
        </div>
      </div>

      <div class="card__signals">
        <div class="signal-row">
          <span class="signal-row__icon">⚡</span>
          <span class="pill pill--${isBullish ? 'bull' : 'bear'}">${item["Flow Detail"]}</span>
        </div>
      </div>
    </div>
  `;
}


// ── Render results ─────────────────────────────────────────

function matches52wFilter(d, side) {
  const status = (d["52W Status"] || "").toLowerCase();
  const bull = (d["Bullish Signals"] || "").toLowerCase();
  const bear = (d["Bearish Signals"] || "").toLowerCase();
  const hasToken = (token) => status.includes(token) || bull.includes(token) || bear.includes(token);
  if (side === "high") return Boolean(d["Near_52W_High"]) || hasToken("52w high");
  if (side === "low") return Boolean(d["Near_52W_Low"]) || hasToken("52w low");
  return Boolean(d["Near_52W"]) || matches52wFilter(d, "high") || matches52wFilter(d, "low");
}

function renderResults() {
  const el = document.getElementById("results");
  const isOptionsSpreads = (currentResultMode === "options_spreads");
  const isOptions = (currentResultMode === "options" || currentResultMode === "options_watchlist");
  const isUnusualOptions = (currentResultMode === "unusual_options");

  let filtered = scanData;
  if (isUnusualOptions) {
    if (currentFilter === "bullish") {
      filtered = scanData.filter(d => d.Type === "CALL");
    } else if (currentFilter === "bearish") {
      filtered = scanData.filter(d => d.Type === "PUT");
    }

    if (currentDteFilter === "weekly") {
      filtered = filtered.filter(d => (d.DTE || 0) <= 7);
    } else if (currentDteFilter === "swing") {
      filtered = filtered.filter(d => (d.DTE || 0) > 7);
    }

    if (currentFlowTierFilter === "100k") {
      filtered = filtered.filter(d => (d.Premium || 0) >= 100000);
    } else if (currentFlowTierFilter === "whale") {
      filtered = filtered.filter(d => (d.Premium || 0) >= 500000);
    } else if (currentFlowTierFilter === "extreme") {
      filtered = filtered.filter(d => (d["Vol/OI"] || 0) >= 5.0);
    }
  } else if (isOptionsSpreads) {
    if (currentFilter === "bullish") {
      filtered = scanData.filter(d => d.Type === "CALL");
    } else if (currentFilter === "bearish") {
      filtered = scanData.filter(d => d.Type === "PUT");
    }
  } else if (isOptions) {
    if (currentFilter === "bullish") {
      filtered = scanData.filter(d => d.Direction === "Bullish");
    } else if (currentFilter === "bearish") {
      filtered = scanData.filter(d => d.Direction === "Bearish");
    }
  } else {
    if (currentFilter === "aplus") {
      filtered = scanData.filter(d => (d.Grade === "A+" || (d.Score && d.Score >= 19)));
    } else if (currentFilter === "near52w") {
      filtered = scanData.filter(d => matches52wFilter(d, "any"));
    } else if (currentFilter === "near52w_high") {
      filtered = scanData.filter(d => matches52wFilter(d, "high"));
    } else if (currentFilter === "near52w_low") {
      filtered = scanData.filter(d => matches52wFilter(d, "low"));
    } else if (currentFilter === "bullish") {
      filtered = scanData.filter(d =>
        d["Bullish Signals"] && d["Bullish Signals"] !== "—");
    } else if (currentFilter === "bearish") {
      filtered = scanData.filter(d =>
        d["Bearish Signals"] && d["Bearish Signals"] !== "—");
    } else if (currentFilter === "aligned") {
      filtered = scanData.filter(d =>
        d["Sentiment Alignment"] && d["Sentiment Alignment"].includes("Aligned"));
    } else if (currentFilter === "counter") {
      filtered = scanData.filter(d =>
        d["Sentiment Alignment"] && d["Sentiment Alignment"].includes("Counter"));
    } else if (currentFilter === "zone") {
      filtered = scanData.filter(d =>
        d["Supply/Demand Zone"] && (d["In Zone"] || d["Supply/Demand Zone"] !== "None"));
    } else if (currentFilter === "both") {
      filtered = scanData.filter(d =>
        (d["Bullish Signals"] && d["Bullish Signals"] !== "—") &&
        (d["Bearish Signals"] && d["Bearish Signals"] !== "—"));
    }
  }

  if (filtered.length === 0) {
    el.innerHTML = `
      <div class="empty-state">
        <div class="empty-state__icon">🏜️</div>
        <div class="empty-state__title">No matches</div>
        <div class="empty-state__text">Try a different filter or scan again later</div>
      </div>
    `;
    return;
  }

  let cardBuilder = buildCard;
  if (isUnusualOptions) cardBuilder = buildUnusualOptionsCard;
  else if (isOptionsSpreads) cardBuilder = buildOptionsSpreadsCard;
  else if (isOptions) cardBuilder = buildOptionsCard;

  el.innerHTML = `<div class="cards">${filtered.map(cardBuilder).join("")}</div>`;
}

// ── Stats bar ──────────────────────────────────────────────

function updateStats() {
  const isOptionsSpreads = (currentResultMode === "options_spreads");
  const isOptions = (currentResultMode === "options" || currentResultMode === "options_watchlist");
  const isUnusualOptions = (currentResultMode === "unusual_options");

  if (isUnusualOptions) {
    const callsCount = scanData.filter(d => d.Type === "CALL").length;
    const putsCount = scanData.filter(d => d.Type === "PUT").length;
    document.getElementById("statTotal").textContent = scanData.length;
    document.getElementById("statBull").textContent = callsCount;
    document.getElementById("statBear").textContent = putsCount;
    document.querySelectorAll(".stat__label")[1].textContent = "Calls";
    document.querySelectorAll(".stat__label")[2].textContent = "Puts";
  } else if (isOptionsSpreads) {
    const callsCount = scanData.filter(d => d.Type === "CALL").length;
    const putsCount = scanData.filter(d => d.Type === "PUT").length;
    document.getElementById("statTotal").textContent = scanData.length;
    document.getElementById("statBull").textContent = callsCount;
    document.getElementById("statBear").textContent = putsCount;
    document.querySelectorAll(".stat__label")[1].textContent = "Calls";
    document.querySelectorAll(".stat__label")[2].textContent = "Puts";
  } else if (isOptions) {
    const bullCount = scanData.filter(d => d.Direction === "Bullish").length;
    const bearCount = scanData.filter(d => d.Direction === "Bearish").length;
    document.getElementById("statTotal").textContent = scanData.length;
    document.getElementById("statBull").textContent = bullCount;
    document.getElementById("statBear").textContent = bearCount;
    document.querySelectorAll(".stat__label")[1].textContent = "Calls";
    document.querySelectorAll(".stat__label")[2].textContent = "Puts";
  } else {
    const bullCount = scanData.filter(d =>
      d["Bullish Signals"] && d["Bullish Signals"] !== "—").length;
    const bearCount = scanData.filter(d =>
      d["Bearish Signals"] && d["Bearish Signals"] !== "—").length;
    document.getElementById("statTotal").textContent = scanData.length;
    document.getElementById("statBull").textContent = bullCount;
    document.getElementById("statBear").textContent = bearCount;
    document.querySelectorAll(".stat__label")[1].textContent = "Bullish";
    document.querySelectorAll(".stat__label")[2].textContent = "Bearish";
  }
}

// ── Display results (shared logic) ─────────────────────────

function displayResults(data) {
  // Track the mode from the API so we use the correct card builder
  currentResultMode = data.mode || "watchlist";

  const isOptionsSpreads = (currentResultMode === "options_spreads");
  const isOptions = (currentResultMode === "options" || currentResultMode === "options_watchlist");
  const isUnusualOptions = (currentResultMode === "unusual_options");

  if (isUnusualOptions) {
    scanData = (data.results || []).sort((a, b) => (b["Vol/OI"] || 0) - (a["Vol/OI"] || 0));
  } else if (isOptionsSpreads) {
    scanData = (data.results || []).sort((a, b) => (a["Spread (%)"] || 0) - (b["Spread (%)"] || 0));
  } else if (isOptions) {
    scanData = (data.results || []).sort((a, b) => (b["Catalyst Score"] || 0) - (a["Catalyst Score"] || 0));
  } else {
    scanData = (data.results || []).sort((a, b) => (b.Score || 0) - (a.Score || 0));
  }

  document.getElementById("statsBar").classList.remove("hidden");
  document.getElementById("timestamp").classList.remove("hidden");
  document.getElementById("filters").classList.remove("hidden");
  document.getElementById("tsValue").textContent = data.timestamp;

  const badge = document.getElementById("scanBadge");
  const scannedSuffix = data.tickers_scanned ? ` • ${data.tickers_scanned} tickers` : "";
  if (data.mode === "unusual_options") {
    badge.textContent = `⚡ Unusual Options Sweeps — Bot List${scannedSuffix} (${data.count || 0} contracts)`;
    badge.classList.remove("hidden");
  } else if (data.mode === "top50") {
    badge.textContent = `🔥 Bot List — PM Breakouts${scannedSuffix} (${data.count || 0} setups)`;
    badge.classList.remove("hidden");
  } else if (data.mode === "intraday_retest") {
    const bbCfg = data.bb_config;
    const cfgHint = bbCfg ? ` (${bbCfg.length} SMA ± ${bbCfg.mult}σ, ${bbCfg.scan_mode})` : "";
    const sdLabel = bbCfg ? `${bbCfg.mult}-SD` : "2.5-SD";
    badge.textContent = `🎯 ${sdLabel} BB Intraday (15m) — Bot List${cfgHint}${scannedSuffix} (${data.count || 0} setups)`;
    badge.classList.remove("hidden");
  } else if (data.mode === "rsidiv") {
    badge.textContent = `📊 Daily RSI Divergence — Bot List${scannedSuffix} (${data.count || 0} setups)`;
    badge.classList.remove("hidden");
  } else if (data.mode === "watchlist") {
    const bbCfg = data.bb_config;
    const cfgHint = bbCfg ? ` (${bbCfg.length} SMA ± ${bbCfg.mult}σ, ${bbCfg.scan_mode})` : "";
    const sdLabel = bbCfg ? `${bbCfg.mult}-SD` : "2.5-SD";
    badge.textContent = `🎯 ${sdLabel} Bollinger Band — Bot List${cfgHint}${scannedSuffix} (${data.count || 0} setups)`;
    badge.classList.remove("hidden");
  } else if (data.tickers_scanned) {
    badge.textContent = `Scanned ${data.tickers_scanned.toLocaleString()} tickers`;
    badge.classList.remove("hidden");
  } else {
    badge.classList.add("hidden");
  }

  // Always fetch and display current live market sentiment rather than historical scan snapshot
  fetchLiveMarketSentiment(true, true);

  updateStats();

  currentFilter = "all";
  document.querySelectorAll(".filter-btn").forEach(b =>
    b.classList.remove("filter-btn--active"));
  document.querySelector('[data-filter="all"]').classList.add("filter-btn--active");

  const dteFiltersEl = document.getElementById("dteFilters");
  const flowTierFiltersEl = document.getElementById("flowTierFilters");
  if (dteFiltersEl) {
    if (isUnusualOptions) {
      dteFiltersEl.classList.remove("hidden");
      currentDteFilter = "all";
      document.querySelectorAll("[data-dte]").forEach(b => b.classList.remove("filter-btn--active"));
      document.querySelector('[data-dte="all"]')?.classList.add("filter-btn--active");
    } else {
      dteFiltersEl.classList.add("hidden");
    }
  }
  if (flowTierFiltersEl) {
    if (isUnusualOptions) {
      flowTierFiltersEl.classList.remove("hidden");
      currentFlowTierFilter = "all";
      document.querySelectorAll("[data-tier]").forEach(b => b.classList.remove("filter-btn--active"));
      document.querySelector('[data-tier="all"]')?.classList.add("filter-btn--active");
    } else {
      flowTierFiltersEl.classList.add("hidden");
    }
  }

  let bullLabel, bearLabel;
  if (isUnusualOptions || isOptionsSpreads || isOptions) {
    bullLabel = "🟢 Calls";
    bearLabel = "🔴 Puts";
  } else {
    bullLabel = "🟢 Bullish";
    bearLabel = "🔴 Bearish";
  }
  document.querySelector('[data-filter="bullish"]').textContent = bullLabel;
  document.querySelector('[data-filter="bearish"]').textContent = bearLabel;

  const bothBtn = document.querySelector('[data-filter="both"]');
  const isOptionsMode = isUnusualOptions || isOptionsSpreads || isOptions;
  if (isOptionsMode) {
    bothBtn.classList.add("hidden");
  } else {
    bothBtn.classList.remove("hidden");
  }
  document.querySelectorAll(".filter-btn--52w").forEach(btn => {
    btn.classList.toggle("hidden", isOptionsMode);
  });

  if (scanData.length === 0) {
    if (data.timestamp === "Ready" || !data.timestamp) {
      document.getElementById("results").innerHTML = `
        <div class="empty-state">
          <div class="empty-state__icon">📋</div>
          <div class="empty-state__title">Ready to scan</div>
          <div class="empty-state__text">Click <b>2.5-SD BB Scan</b>, <b>RSI Divergence</b>, or any scanner above to scan your 48 Bot Tickers.</div>
        </div>
      `;
      hideAuxUI();
      return;
    }

    let emptyTitle, emptyText;
    if (isUnusualOptions) {
      emptyTitle = "No unusual sweeps detected";
      emptyText = "No aggressive sweep contracts meeting criteria right now.";
    } else if (isOptions) {
      emptyTitle = "No setups found";
      emptyText = "No options meeting all criteria right now.";
    } else if (currentResultMode === "intraday_retest") {
      emptyTitle = "All clear";
      emptyText = "No 15-minute 2.5-SD Bollinger Band touches or pierces matched your current filters.";
    } else if (currentResultMode === "watchlist") {
      emptyTitle = "All clear";
      emptyText = "No 2.5-SD Bollinger Band touches or pierces matched your current Watchlist filters.";
    } else {
      emptyTitle = "All clear";
      emptyText = "No reversal setups found right now.";
    }
    
    document.getElementById("results").innerHTML = `
      <div class="empty-state">
        <div class="empty-state__icon">✅</div>
        <div class="empty-state__title">${emptyTitle}</div>
        <div class="empty-state__text">${emptyText}<br>Check back after the next session.</div>
      </div>
    `;
  } else {
    renderResults();
  }
}

// ── Filter handler ─────────────────────────────────────────

let currentDteFilter = "all";
let currentFlowTierFilter = "all";

function setFilter(filter, btnEl) {
  currentFilter = filter;
  document.querySelectorAll("#filters .filter-btn").forEach(b =>
    b.classList.remove("filter-btn--active"));
  btnEl.classList.add("filter-btn--active");
  renderResults();
}

function setDteFilter(dteType, btnEl) {
  currentDteFilter = dteType;
  document.querySelectorAll("#dteFilters .filter-btn").forEach(b =>
    b.classList.remove("filter-btn--active"));
  if (btnEl) btnEl.classList.add("filter-btn--active");
  renderResults();
}

function setFlowTierFilter(tier, btnEl) {
  currentFlowTierFilter = tier;
  document.querySelectorAll("#flowTierFilters .filter-btn").forEach(b =>
    b.classList.remove("filter-btn--active"));
  if (btnEl) btnEl.classList.add("filter-btn--active");
  renderResults();
}

// ── Progress polling (both scan modes) ─────────────────────

function startProgressPolling(scanType = "watchlist", expectedScanId = null) {
  if (hideTimeout) {
    clearTimeout(hideTimeout);
    hideTimeout = null;
  }
  const wrap = document.getElementById("progressWrap");
  wrap.classList.remove("hidden");
  document.getElementById("progressPct").textContent = "1%";
  document.getElementById("progressFill").style.width = "1%";
  document.getElementById("progressPhase").textContent = "Initiating scan...";
  document.getElementById("progressDetail").textContent = "";

  const allBtnIds = ["scanBtn", "scanTop50Btn", "scanRsiDivBtn", "scanUnusualOptsBtn", "scanIntradayRetestBtn"];
  let activeBtnId = "scanBtn";
  if (scanType === "unusual_options") activeBtnId = "scanUnusualOptsBtn";
  else if (scanType === "rsidiv") activeBtnId = "scanRsiDivBtn";
  else if (scanType === "top50") activeBtnId = "scanTop50Btn";
  else if (scanType === "intraday_retest") activeBtnId = "scanIntradayRetestBtn";

  allBtnIds.forEach(id => {
    const b = document.getElementById(id);
    if (b) {
      if (id === activeBtnId) {
        b.classList.add("scan-btn--loading");
      } else {
        b.classList.remove("scan-btn--loading");
      }
      b.disabled = true;
    }
  });

  if (pollTimer) {
    clearInterval(pollTimer);
  }

  let maxSeenPct = 0;
  let hasStartedRunning = false;

  let pollCount = 0;
  pollTimer = setInterval(async () => {
    pollCount++;
    try {
      const res = await fetch(`/api/scan/progress?t=${Date.now()}`);
      const p = await res.json();

      if (p.market_sentiment) {
        updateMarketSentimentUI(p.market_sentiment);
      }

      // Check if this progress update matches our requested scan mode
      const isOurMode = !p.mode || p.mode === scanType || (scanType === "watchlist" && p.mode === "watchlist") || (scanType === "top50" && p.mode === "top50");

      // Only skip if the progress update belongs to an entirely different scan mode
      if (p.mode && !isOurMode) {
        return;
      }

      if (p.status === "running" && isOurMode) {
        hasStartedRunning = true;
      }

      // Ignore 'done' or 'idle' on initial polls before scan has actually started running
      if (!hasStartedRunning && pollCount <= 5 && (p.status === "done" || p.status === "idle")) {
        return;
      }

      // Complete when server reports done for our mode, or transitioned from running to idle, or server already idle after warmup
      const isIdleAfterRunning = hasStartedRunning && (p.status === "idle" || p.status === "done");
      const isWarmupIdle = (!hasStartedRunning && pollCount > 8 && p.status === "idle");
      const isMatchingDone = ((p.status === "done") && isOurMode) || isIdleAfterRunning || isWarmupIdle;
      const isFinished = isMatchingDone || p.status === "error" || pollCount > 600;
      if (isFinished) {
        if (isMatchingDone) {
          document.getElementById("progressPct").textContent = "100%";
          document.getElementById("progressFill").style.width = "100%";
        }
        stopProgressPolling();

        if (isMatchingDone) {
          let resultsUrl = "/api/scan/watchlist/results";
          if (scanType === "unusual_options") {
            resultsUrl = "/api/scan/unusual-options/results";
          } else if (scanType === "rsidiv") {
            resultsUrl = "/api/scan/rsidiv/results";
          } else if (scanType === "top50") {
            resultsUrl = "/api/scan/top50/results";
          } else if (scanType === "intraday_retest") {
            resultsUrl = "/api/scan/intraday-retest/results";
          }
          const resData = await fetch(`${resultsUrl}?t=${Date.now()}`);
          const data = await resData.json();
          if (data.ok) {
            displayResults(data);
          }
        } else if (p.status === "error") {
          document.getElementById("results").innerHTML = `
            <div class="empty-state">
              <div class="empty-state__icon">⚠️</div>
              <div class="empty-state__title">Scan error</div>
              <div class="empty-state__text">${p.phase_label || "An error occurred during scan."}</div>
            </div>
          `;
        } else if (pollCount > 600) {
          document.getElementById("results").innerHTML = `
            <div class="empty-state">
              <div class="empty-state__icon">⏱️</div>
              <div class="empty-state__title">Scan timed out</div>
              <div class="empty-state__text">The scan is taking longer than expected. Please check back shortly or try again.</div>
            </div>
          `;
        }

        document.getElementById("scanBtn")?.classList.remove("scan-btn--loading");
        if (document.getElementById("scanBtn")) document.getElementById("scanBtn").disabled = false;
        if (document.getElementById("scanTop50Btn")) {
          document.getElementById("scanTop50Btn").classList.remove("scan-btn--loading");
          document.getElementById("scanTop50Btn").disabled = false;
        }
        if (document.getElementById("scanRsiDivBtn")) {
          document.getElementById("scanRsiDivBtn").classList.remove("scan-btn--loading");
          document.getElementById("scanRsiDivBtn").disabled = false;
        }
        if (document.getElementById("scanUnusualOptsBtn")) {
          document.getElementById("scanUnusualOptsBtn").classList.remove("scan-btn--loading");
          document.getElementById("scanUnusualOptsBtn").disabled = false;
        }
        if (document.getElementById("scanIntradayRetestBtn")) {
          document.getElementById("scanIntradayRetestBtn").classList.remove("scan-btn--loading");
          document.getElementById("scanIntradayRetestBtn").disabled = false;
        }
        return;
      }

      if (typeof p.pct === "number" && p.pct > maxSeenPct) {
        maxSeenPct = p.pct;
      }
      const displayPct = Math.max(maxSeenPct, p.pct || 0);

      document.getElementById("progressPhase").textContent = p.phase_label || "Scanning market...";
      document.getElementById("progressPct").textContent = `${displayPct}%`;
      document.getElementById("progressFill").style.width = `${displayPct}%`;
      document.getElementById("progressDetail").textContent =
        p.found > 0 ? `${p.found} matches found` : (p.ticker ? `Processing ${p.ticker}` : "");
      document.getElementById("progressEta").textContent = fmtEta(p.eta_seconds);

      const fill = document.getElementById("progressFill");
      if (p.phase === "downloading") {
        fill.style.background = "linear-gradient(90deg, #6366f1, #818cf8)";
      } else if (p.phase === "analyzing") {
        fill.style.background = "linear-gradient(90deg, #22c55e, #4ade80)";
      }
    } catch (e) {
      console.error("Progress poll error:", e);
    }
  }, 1500);
}

function stopProgressPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  if (hideTimeout) {
    clearTimeout(hideTimeout);
    hideTimeout = null;
  }
  hideTimeout = setTimeout(() => {
    document.getElementById("progressWrap").classList.add("hidden");
    hideTimeout = null;
  }, 800);
}

// ── Main scan ──────────────────────────────────────────────

async function runScan(scanType = "watchlist") {
  let btnId = "scanBtn";
  if (scanType === "rsidiv") btnId = "scanRsiDivBtn";
  else if (scanType === "top50") btnId = "scanTop50Btn";
  else if (scanType === "intraday_retest") btnId = "scanIntradayRetestBtn";
  const btn = document.getElementById(btnId) || document.getElementById("scanBtn");
  if (btn) {
    btn.classList.add("scan-btn--loading");
    btn.disabled = true;
  }

  // Immediately refresh live market sentiment card when scan starts
  fetchLiveMarketSentiment(true);

  document.getElementById("emptyState")?.classList.add("hidden");
  document.getElementById("results").innerHTML = "";

  document.getElementById("statsBar")?.classList.add("hidden");
  document.getElementById("timestamp")?.classList.add("hidden");
  document.getElementById("scanBadge")?.classList.add("hidden");
  document.getElementById("filters")?.classList.add("hidden");

  const extHours = document.getElementById("extHoursToggle")?.checked || false;

  let endpoint = "/api/scan/watchlist";
  let payload = { extended_hours: extHours };
  if (scanType === "rsidiv") {
    endpoint = "/api/scan/rsidiv";
    payload = { extended_hours: extHours, use_watchlist: false };
  } else if (scanType === "top50") {
    endpoint = "/api/scan/top50";
    payload = { extended_hours: extHours };
  } else if (scanType === "intraday_retest") {
    endpoint = "/api/scan/intraday-retest";
    payload = { extended_hours: extHours };
  }

  const maxRetries = 3;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      if (attempt > 1) {
        document.getElementById("results").innerHTML = `
          <div class="empty-state">
            <div class="empty-state__icon">⏳</div>
            <div class="empty-state__title">Waking up server...</div>
            <div class="empty-state__text">Free servers sleep when idle. Retrying (${attempt}/${maxRetries})...</div>
          </div>
        `;
        await new Promise(r => setTimeout(r, 3000));
      }

      const res = await fetch(endpoint, { 
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (!data.ok) {
        if (res.status === 409 || (data.error && data.error.includes("already running"))) {
          console.log("Scan already running on server — attaching to active scan progress...");
          startProgressPolling(scanType);
          return;
        }
        throw new Error(data.error || "Failed to start scan");
      }
      startProgressPolling(scanType, data.scan_id);
      return;
    } catch (err) {
      if (err.message && err.message.includes("already running")) {
        startProgressPolling(scanType);
        return;
      }
      if (attempt === maxRetries) {
        let errorHtml = `
          <div class="empty-state">
            <div class="empty-state__icon">⚠️</div>
            <div class="empty-state__title">Scan error</div>
            <div class="empty-state__text">${err.message}</div>
        `;
        
        if (err.message.includes("already running") || err.message.includes("409")) {
          errorHtml += `
            <button class="reset-btn" onclick="resetServerScanState(this)" style="margin-top: 15px; padding: 10px 20px; background: linear-gradient(135deg, #ef4444, #f87171); border: none; border-radius: 6px; color: white; font-weight: 600; cursor: pointer; transition: all 0.2s; box-shadow: 0 4px 12px rgba(239, 68, 68, 0.3);">
              🔓 Reset Server Scan State
            </button>
          `;
        } else {
          errorHtml += `<small style="display:block;margin-top:10px;opacity:0.7;">The server may be starting up — try again in 30 seconds.</small>`;
        }
        
        errorHtml += `</div>`;
        document.getElementById("results").innerHTML = errorHtml;
        btn.classList.remove("scan-btn--loading");
        btn.disabled = false;
      }
    }
  }
}

// ── Unusual Options Flow Scan ─────────────────────────────────

async function runUnusualOptionsScan() {
  const btn = document.getElementById("scanUnusualOptsBtn");
  if (btn) {
    btn.classList.add("scan-btn--loading");
    btn.disabled = true;
  }

  // Immediately refresh live market sentiment card when scan starts
  fetchLiveMarketSentiment(true);

  document.getElementById("emptyState")?.classList.add("hidden");
  document.getElementById("results").innerHTML = "";

  document.getElementById("statsBar")?.classList.add("hidden");
  document.getElementById("timestamp")?.classList.add("hidden");
  document.getElementById("scanBadge")?.classList.add("hidden");
  document.getElementById("filters")?.classList.add("hidden");

  const extHours = document.getElementById("extHoursToggle")?.checked || false;

  try {
    const res = await fetch("/api/scan/unusual-options", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ extended_hours: extHours })
    });
    const data = await res.json();
    if (!data.ok) {
      if (res.status === 409 || (data.error && data.error.includes("already running"))) {
        startProgressPolling("unusual_options");
        return;
      }
      throw new Error(data.error || "Failed to start scan");
    }
    startProgressPolling("unusual_options", data.scan_id);
  } catch (err) {
    if (err.message && err.message.includes("already running")) {
      startProgressPolling("unusual_options");
      return;
    }
    document.getElementById("results").innerHTML = `
      <div class="empty-state">
        <div class="empty-state__icon">⚠️</div>
        <div class="empty-state__title">Scan error</div>
        <div class="empty-state__text">${err.message}</div>
      </div>
    `;
    if (btn) {
      btn.classList.remove("scan-btn--loading");
      btn.disabled = false;
    }
  }
}

// ── Self-Healing Scan State Reset ───────────────────────────

async function resetServerScanState(btnEl) {
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = "Resetting...";
    btnEl.style.opacity = "0.7";
  }
  try {
    const res = await fetch("/api/scan/reset", { method: "POST" });
    const data = await res.json();
    if (data.ok) {
      document.getElementById("results").innerHTML = `
        <div class="empty-state">
          <div class="empty-state__icon">🔓</div>
          <div class="empty-state__title">Scan Reset</div>
          <div class="empty-state__text">The server has been reset to idle. You can start a new scan now!</div>
        </div>
      `;
    } else {
      alert("Failed to reset: " + (data.error || "Unknown error"));
      if (btnEl) {
        btnEl.disabled = false;
        btnEl.textContent = "🔓 Reset Server Scan State";
        btnEl.style.opacity = "1";
      }
    }
  } catch (e) {
    alert("Network error resetting scan state: " + e.message);
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.textContent = "🔓 Reset Server Scan State";
      btnEl.style.opacity = "1";
    }
  }
}

// ── Init ───────────────────────────────────────────────────────

async function checkActiveScan() {
  try {
    const res = await fetch(`/api/scan/progress?t=${Date.now()}`);
    if (!res.ok) return false;
    const p = await res.json();
    if (p.status === "running") {
      const activeMode = p.mode || "watchlist";
      startProgressPolling(activeMode, p.scan_id);
      return true;
    }
  } catch (e) {
    console.error("Error checking active scan:", e);
  }
  return false;
}

checkActiveScan().then(running => {
  if (!running) {
    loadLastWatchlistScan();
  }
});

// Fetch user watchlist from server on app load
fetchWatchlist();
fetchLiveMarketSentiment(true);

// Auto-refresh market sentiment card every 15 seconds to always display live data
setInterval(() => {
  fetchLiveMarketSentiment(true, true);
}, 15000);

// ── Watchlist Manager Functions ───────────────────────────────────

async function fetchWatchlist() {
  try {
    const res = await fetch("/api/watchlist");
    if (res.ok) {
      const data = await res.json();
      if (data.ok && Array.isArray(data.watchlist)) {
        userWatchlist = data.watchlist;
        localStorage.setItem("userWatchlist", JSON.stringify(userWatchlist));
      }
    }
  } catch (e) {
    console.error("Error fetching watchlist:", e);
    const saved = localStorage.getItem("userWatchlist");
    if (saved) {
      try { userWatchlist = JSON.parse(saved); } catch (_) {}
    }
  }
  updatePaperBannerCount();
}

function updatePaperBannerCount() {
  const el = document.getElementById("paperWatchlistCount");
  if (el && Array.isArray(userWatchlist) && userWatchlist.length > 0) {
    el.textContent = userWatchlist.length;
  }
}

function renderWatchlistUI() {
  updatePaperBannerCount();
  const container = document.getElementById("watchlistContainer");
  const countEl = document.getElementById("watchlistCount");
  if (!container) return;

  if (countEl) {
    countEl.textContent = `${userWatchlist.length} TICKER${userWatchlist.length === 1 ? '' : 'S'}`;
  }

  if (userWatchlist.length === 0) {
    container.innerHTML = `<div class="modal__empty">No tickers in watchlist. Add one above!</div>`;
    return;
  }

  container.innerHTML = userWatchlist.map(sym => `
    <div class="ticker-chip">
      <span>${sym}</span>
      <button class="ticker-chip__remove" onclick="deleteTicker('${sym}')">&times;</button>
    </div>
  `).join("");
}

async function openWatchlistModal() {
  await fetchWatchlist();
  renderWatchlistUI();
  const msgEl = document.getElementById("modalMsg");
  if (msgEl) msgEl.classList.add("hidden");
  document.getElementById("watchlistModal")?.classList.remove("hidden");
}

function closeWatchlistModal() {
  document.getElementById("watchlistModal")?.classList.add("hidden");
}

async function addTickerFromInput() {
  const input = document.getElementById("newTickerInput");
  if (!input) return;
  const raw = input.value.trim().toUpperCase();
  if (!raw) return;

  const msgEl = document.getElementById("modalMsg");
  input.value = "";

  try {
    const res = await fetch("/api/watchlist/add", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ticker: raw })
    });
    const data = await res.json();
    if (data.ok) {
      userWatchlist = data.watchlist;
      localStorage.setItem("userWatchlist", JSON.stringify(userWatchlist));
      renderWatchlistUI();
      if (msgEl) {
        msgEl.textContent = `Added ${raw} to watchlist`;
        msgEl.className = "modal__msg modal__msg--success";
        msgEl.classList.remove("hidden");
        setTimeout(() => msgEl.classList.add("hidden"), 3000);
      }
    } else {
      if (msgEl) {
        msgEl.textContent = data.error || "Failed to add ticker";
        msgEl.className = "modal__msg modal__msg--error";
        msgEl.classList.remove("hidden");
      }
    }
  } catch (e) {
    if (msgEl) {
      msgEl.textContent = "Network error adding ticker";
      msgEl.className = "modal__msg modal__msg--error";
      msgEl.classList.remove("hidden");
    }
  }
}

function handleNewTickerKey(e) {
  if (e.key === "Enter") {
    addTickerFromInput();
  }
}

async function deleteTicker(sym) {
  const msgEl = document.getElementById("modalMsg");
  try {
    const res = await fetch("/api/watchlist/remove", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ticker: sym })
    });
    const data = await res.json();
    if (data.ok) {
      userWatchlist = data.watchlist;
      localStorage.setItem("userWatchlist", JSON.stringify(userWatchlist));
      renderWatchlistUI();
    } else if (msgEl) {
      msgEl.textContent = data.error || "Failed to remove ticker";
      msgEl.className = "modal__msg modal__msg--error";
      msgEl.classList.remove("hidden");
    }
  } catch (e) {
    if (msgEl) {
      msgEl.textContent = "Network error removing ticker";
      msgEl.className = "modal__msg modal__msg--error";
      msgEl.classList.remove("hidden");
    }
  }
}

async function importFromWebull() {
  const btn = document.getElementById("importWebullBtn");
  const msgEl = document.getElementById("modalMsg");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "⏳ Importing from Webull...";
  }
  try {
    const res = await fetch("/api/watchlist/import-webull", { method: "POST" });
    const data = await res.json();
    if (data.ok) {
      userWatchlist = data.watchlist;
      localStorage.setItem("userWatchlist", JSON.stringify(userWatchlist));
      renderWatchlistUI();
      if (msgEl) {
        msgEl.textContent = `Imported ${data.added_count} new ticker(s) from Webull! (${data.total_imported} total)`;
        msgEl.className = "modal__msg modal__msg--success";
        msgEl.classList.remove("hidden");
      }
    } else if (msgEl) {
      msgEl.textContent = data.error || "Import failed";
      msgEl.className = "modal__msg modal__msg--error";
      msgEl.classList.remove("hidden");
    }
  } catch (e) {
    if (msgEl) {
      msgEl.textContent = "Network error importing Webull watchlists";
      msgEl.className = "modal__msg modal__msg--error";
      msgEl.classList.remove("hidden");
    }
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = "📥 Import from Webull";
    }
  }
}

// ── Top 50 Stocks Modal & Actions ─────────────────────────

let cachedTop50Stocks = null;

async function fetchTop50Stocks(forceRefresh = false) {
  if (!forceRefresh && cachedTop50Stocks && cachedTop50Stocks.length > 0) return cachedTop50Stocks;
  try {
    const res = await fetch("/api/top50/tickers");
    const data = await res.json();
    if (data.ok && data.stocks) {
      cachedTop50Stocks = data.stocks;
      return cachedTop50Stocks;
    }
  } catch (e) {
    console.error("Failed to fetch bot tickers:", e);
  }
  return [];
}

async function openTop50Modal() {
  const modal = document.getElementById("top50Modal");
  if (!modal) return;
  modal.classList.remove("hidden");
  const msgEl = document.getElementById("top50ModalMsg");
  if (msgEl) msgEl.classList.add("hidden");
  const input = document.getElementById("newTop50TickerInput");
  if (input) {
    input.value = "";
    input.focus();
  }
  const container = document.getElementById("top50Container");
  if (container) {
    container.innerHTML = `<div style="text-align: center; padding: 24px; color: var(--text-muted);">Loading Bot Tickers...</div>`;
    const stocks = await fetchTop50Stocks(true);
    renderTop50UI(stocks);
  }
}

function closeTop50Modal() {
  document.getElementById("top50Modal")?.classList.add("hidden");
}

function handleNewTop50TickerKey(e) {
  if (e.key === "Enter") {
    e.preventDefault();
    addTop50TickerFromInput();
  }
}

async function addTop50TickerFromInput() {
  const input = document.getElementById("newTop50TickerInput");
  if (!input) return;
  const raw = input.value.trim().toUpperCase();
  if (!raw) return;

  const msgEl = document.getElementById("top50ModalMsg");
  input.value = "";

  try {
    const res = await fetch("/api/top50/add", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ticker: raw })
    });
    const data = await res.json();
    if (data.ok) {
      cachedTop50Stocks = data.stocks;
      renderTop50UI(data.stocks);
      if (msgEl) {
        msgEl.textContent = `✓ Added ${raw} to Bot Tickers`;
        msgEl.className = "modal__msg modal__msg--success";
        msgEl.classList.remove("hidden");
        setTimeout(() => msgEl.classList.add("hidden"), 3000);
      }
    } else {
      if (msgEl) {
        msgEl.textContent = data.error || `Could not add ${raw}`;
        msgEl.className = "modal__msg modal__msg--error";
        msgEl.classList.remove("hidden");
        setTimeout(() => msgEl.classList.add("hidden"), 3500);
      }
    }
  } catch (err) {
    console.error("Error adding bot ticker:", err);
  }
}

async function removeTop50Ticker(ticker) {
  const msgEl = document.getElementById("top50ModalMsg");
  try {
    const res = await fetch("/api/top50/remove", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ticker: ticker })
    });
    const data = await res.json();
    if (data.ok) {
      cachedTop50Stocks = data.stocks;
      renderTop50UI(data.stocks);
      if (msgEl) {
        msgEl.textContent = `✓ Removed ${ticker} from Bot Tickers`;
        msgEl.className = "modal__msg modal__msg--success";
        msgEl.classList.remove("hidden");
        setTimeout(() => msgEl.classList.add("hidden"), 2500);
      }
    } else {
      if (msgEl) {
        msgEl.textContent = data.error || `Could not remove ${ticker}`;
        msgEl.className = "modal__msg modal__msg--error";
        msgEl.classList.remove("hidden");
      }
    }
  } catch (err) {
    console.error("Error removing bot ticker:", err);
  }
}

function renderTop50UI(stocks) {
  const container = document.getElementById("top50Container");
  const countEl = document.getElementById("top50Count");
  if (!container) return;
  if (!stocks || stocks.length === 0) {
    container.innerHTML = `<div style="text-align: center; padding: 24px; color: var(--text-muted);">No bot tickers found. Add some above.</div>`;
    if (countEl) countEl.textContent = "0 TICKERS • SCANNED BY 3-SIGMA BOT";
    return;
  }
  if (countEl) {
    countEl.textContent = `${stocks.length} TICKERS • SCANNED BY 3-SIGMA BOT`;
  }
  container.innerHTML = stocks.map((s, idx) => `
    <div class="top50-row">
      <div class="top50-row__left">
        <span class="top50-row__rank">#${s.rank || (idx + 1)}</span>
        <span class="top50-row__symbol">${s.ticker}</span>
        <span class="top50-row__name" title="${s.name || ''}">${s.name || ''}</span>
      </div>
      <button class="top50-remove-btn" onclick="removeTop50Ticker('${s.ticker}')" title="Remove ${s.ticker} from Bot Tickers">✕</button>
    </div>
  `).join("");
}

async function loadTop50IntoWatchlist(fromTop50Modal = false) {
  const stocks = await fetchTop50Stocks();
  if (!stocks || stocks.length === 0) {
    alert("Could not load Top 50 ticker list.");
    return;
  }
  const topTickers = stocks.map(s => s.ticker);

  let targetWatchlist;
  let addedCount = 0;
  if (fromTop50Modal) {
    const confirmMsg = `Replace your current watchlist (${userWatchlist.length} tickers) with the Top 50 most active stocks?`;
    if (!confirm(confirmMsg)) {
      return;
    }
    targetWatchlist = topTickers;
  } else {
    const currentSet = new Set(userWatchlist);
    targetWatchlist = [...userWatchlist];
    for (const t of topTickers) {
      if (!currentSet.has(t)) {
        targetWatchlist.push(t);
        addedCount++;
      }
    }
    targetWatchlist.sort();
  }

  const btn = document.getElementById("importTop50Btn");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "⏳ Loading...";
  }

  try {
    const res = await fetch("/api/watchlist", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ watchlist: targetWatchlist })
    });
    const data = await res.json();
    if (data.ok) {
      userWatchlist = data.watchlist;
      localStorage.setItem("userWatchlist", JSON.stringify(userWatchlist));
      renderWatchlistUI();
      if (fromTop50Modal) {
        closeTop50Modal();
        openWatchlistModal();
      }
      const msgEl = document.getElementById("modalMsg");
      if (msgEl) {
        msgEl.textContent = fromTop50Modal
          ? `Replaced watchlist with ${userWatchlist.length} Top 50 tickers!`
          : `Added ${addedCount} new Top 50 ticker(s)! Total: ${userWatchlist.length}`;
        msgEl.className = "modal__msg modal__msg--success";
        msgEl.classList.remove("hidden");
        setTimeout(() => msgEl.classList.add("hidden"), 3500);
      }
    }
  } catch (e) {
    console.error("Error loading top 50 into watchlist:", e);
    alert("Error updating watchlist.");
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = "🔥 Load Top 50";
    }
  }
}

function openNewsModal(newsJsonEncoded) {
  try {
    const news = JSON.parse(decodeURIComponent(newsJsonEncoded));
    document.getElementById("newsModalTitle").textContent = news.title || "No Title Available";
    document.getElementById("newsModalPublisher").textContent = news.publisher || "Unknown";
    document.getElementById("newsModalTime").textContent = news.publish_time || "Unknown";
    
    const linkEl = document.getElementById("newsModalLink");
    if (news.url) {
      linkEl.href = news.url;
      linkEl.style.display = "block";
    } else {
      linkEl.style.display = "none";
    }
    
    document.getElementById("newsModal").classList.remove("hidden");
  } catch (e) {
    console.error("Error opening news modal:", e);
  }
}

function closeNewsModal() {
  document.getElementById("newsModal").classList.add("hidden");
}

// ── Interactive Chart Modal ────────────────────────────────────

function openChartModal(ticker) {
  const modal = document.getElementById("chartModal");
  const tickerEl = document.getElementById("chartModalTicker");
  const extLink = document.getElementById("chartExternalLink");
  
  if (tickerEl) tickerEl.textContent = ticker;
  if (extLink) extLink.href = `https://www.tradingview.com/chart/?symbol=${encodeURIComponent(ticker)}`;
  
  if (modal) modal.classList.remove("hidden");
  document.body.style.overflow = "hidden";

  const container = document.getElementById("tradingview_chart");
  if (container) container.innerHTML = "";

  if (typeof TradingView !== "undefined") {
    try {
      new TradingView.widget({
        "autosize": true,
        "symbol": ticker,
        "interval": "15",
        "timezone": "Etc/UTC",
        "theme": "dark",
        "style": "1",
        "locale": "en",
        "toolbar_bg": "#0a0e17",
        "enable_publishing": false,
        "allow_symbol_change": true,
        "container_id": "tradingview_chart",
        "studies": [
          "STD;Bollinger_Bands",
          "STD;RSI"
        ]
      });
    } catch (err) {
      console.warn("TradingView widget init error, using iframe fallback:", err);
      container.innerHTML = `<iframe src="https://s.tradingview.com/widgetembed/?symbol=${encodeURIComponent(ticker)}&interval=15&symboledit=1&saveimage=1&toolbarbg=0a0e17&theme=dark&style=1&timezone=Exchange&studies=%5B%22STD%3BBollinger_Bands%22%2C%22STD%3BRSI%22%5D" style="width:100%;height:100%;border:0;" allowfullscreen></iframe>`;
    }
  } else {
    container.innerHTML = `<iframe src="https://s.tradingview.com/widgetembed/?symbol=${encodeURIComponent(ticker)}&interval=15&symboledit=1&saveimage=1&toolbarbg=0a0e17&theme=dark&style=1&timezone=Exchange&studies=%5B%22STD%3BBollinger_Bands%22%2C%22STD%3BRSI%22%5D" style="width:100%;height:100%;border:0;" allowfullscreen></iframe>`;
  }
}

function closeChartModal() {
  const modal = document.getElementById("chartModal");
  if (modal) modal.classList.add("hidden");
  document.body.style.overflow = "";
  const container = document.getElementById("tradingview_chart");
  if (container) container.innerHTML = "";
}

function handleChartModalOverlayClick(event) {
  if (event.target.id === "chartModal") {
    closeChartModal();
  }
}

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    closeChartModal();
    closeNewsModal();
  }
});

/* ============================================================
   Paper Trader Dashboard & Main Tab Switching
   ============================================================ */

let currentMainTab = "scanner";
let paperPollTimer = null;

let knownTradeIds = new Set();
let isInitialTradeLoad = true;

function switchMainTab(tab) {
  currentMainTab = tab;
  const scannerView = document.getElementById("scannerView");
  const paperView = document.getElementById("paperTraderView");
  const premarketView = document.getElementById("premarketMoversView");
  const moversView = document.getElementById("dailyMoversView");
  const scannerBtn = document.getElementById("tabScannerBtn");
  const paperBtn = document.getElementById("tabPaperBtn");
  const premarketBtn = document.getElementById("tabPremarketBtn");
  const moversBtn = document.getElementById("tabMoversBtn");

  if (scannerView) scannerView.classList.add("hidden");
  if (paperView) paperView.classList.add("hidden");
  if (premarketView) premarketView.classList.add("hidden");
  if (moversView) moversView.classList.add("hidden");
  if (scannerBtn) scannerBtn.classList.remove("main-tab--active");
  if (paperBtn) paperBtn.classList.remove("main-tab--active");
  if (premarketBtn) premarketBtn.classList.remove("main-tab--active");
  if (moversBtn) moversBtn.classList.remove("main-tab--active");

  if (tab === "paper") {
    if (paperView) paperView.classList.remove("hidden");
    if (paperBtn) paperBtn.classList.add("main-tab--active");
    fetchPaperData();
  } else if (tab === "premarket") {
    if (premarketView) premarketView.classList.remove("hidden");
    if (premarketBtn) premarketBtn.classList.add("main-tab--active");
    loadPremarketMovers();
  } else if (tab === "movers") {
    if (moversView) moversView.classList.remove("hidden");
    if (moversBtn) moversBtn.classList.add("main-tab--active");
    loadDailyMovers();
  } else {
    if (scannerView) scannerView.classList.remove("hidden");
    if (scannerBtn) scannerBtn.classList.add("main-tab--active");
  }
}

function showTradeToast(trade) {
  const container = document.getElementById("tradeToastContainer");
  if (!container) return;

  const toast = document.createElement("div");
  toast.className = "trade-toast";
  toast.onclick = () => {
    switchMainTab("paper");
    toast.remove();
  };

  const actionEmoji = trade.type === "CALL" ? "🟢" : "🔴";
  toast.innerHTML = `
    <div class="trade-toast__icon">🚀</div>
    <div class="trade-toast__content">
      <div class="trade-toast__title">New A+ VWAP Trade Placed</div>
      <div class="trade-toast__desc">
        ${actionEmoji} <strong>${trade.ticker}</strong> ${trade.type} $${trade.strike} @ $${(trade.entry_price || 0).toFixed(2)}<br>
        <span style="color: #94a3b8; font-size: 0.75rem;">VWAP Retest (Entry): $${(trade.vwap_entry || trade.vwap_target) ? (trade.vwap_entry || trade.vwap_target).toFixed(2) : '—'} | Target: +20% | SL: -20%</span>
      </div>
      <div class="trade-toast__time">Just now • Tap to view simulator</div>
    </div>
  `;

  container.appendChild(toast);

  // Auto remove after 7 seconds
  setTimeout(() => {
    if (toast.parentNode) {
      toast.style.animation = "slideInToast 0.3s reverse";
      setTimeout(() => toast.remove(), 280);
    }
  }, 7000);
}

async function fetchPaperData() {
  updatePaperBannerCount();
  try {
    // 1. Fetch Paper Status
    const resStatus = await fetch("/api/paper/status");
    if (resStatus.ok) {
      const data = await resStatus.json();
      updatePaperStatusUI(data);
    }

    // 2. Fetch Open Positions
    const resPos = await fetch("/api/paper/positions");
    if (resPos.ok) {
      const data = await resPos.json();
      const positions = data.open_positions || [];
      renderPaperOpenPositions(positions);

      // Check for new trades to show toast
      positions.forEach(p => {
        if (!knownTradeIds.has(p.id)) {
          knownTradeIds.add(p.id);
          if (!isInitialTradeLoad) {
            showTradeToast(p);
          }
        }
      });
    }

    // 3. Fetch Trade Log
    const resLog = await fetch("/api/paper/trade-log");
    if (resLog.ok) {
      const data = await resLog.json();
      renderPaperTradeLog(data);

      (data.trades || []).forEach(t => {
        if (!knownTradeIds.has(t.id)) {
          knownTradeIds.add(t.id);
        }
      });
    }

    isInitialTradeLoad = false;
  } catch (e) {
    console.error("Error fetching paper data:", e);
  }
}

function updatePaperStatusUI(data) {
  const status = data.account_balance || data.status || {};
  const risk = data.risk_limits || {};

  const netLiqEl = document.getElementById("paperNetLiq");
  const modeTextEl = document.getElementById("paperModeText");
  const toggleBtn = document.getElementById("paperToggleBtn");

  if (netLiqEl && status.total_net_liquidation_value) {
    const val = parseFloat(status.total_net_liquidation_value);
    netLiqEl.textContent = `$${val.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }

  if (modeTextEl && status.mode) {
    modeTextEl.textContent = `🛡️ ${status.mode}`;
  }

  if (toggleBtn && typeof risk.enabled === "boolean") {
    toggleBtn.checked = risk.enabled;
  }
}

function formatOptionExp(p) {
  if (p.expiration) return p.expiration;
  if (p.exp) return p.exp;
  const sym = p.option_symbol || '';
  const match = sym.match(/^[A-Z]+(\d{2})(\d{2})(\d{2})[CP]/);
  if (match) {
    const months = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
    const m = parseInt(match[2], 10) - 1;
    const d = match[3];
    if (m >= 0 && m < 12) {
      return `${months[m]} ${d}`;
    }
  }
  return p.dte ? `${p.dte} DTE` : '—';
}

function getTradeDateKey(timeStr) {
  if (!timeStr) return "Unknown Date";
  try {
    const d = new Date(timeStr);
    if (isNaN(d.getTime())) return String(timeStr).slice(0, 10);
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(d);
  } catch (e) {
    return String(timeStr).slice(0, 10);
  }
}

function formatTradeDateHeader(dateKey, sampleIsoStr) {
  if (!dateKey || dateKey === "Unknown Date") return "Unknown Date";
  try {
    const d = sampleIsoStr ? new Date(sampleIsoStr) : new Date(dateKey + "T12:00:00");
    const todayKey = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    const yesterdayKey = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(yesterday);

    const formatted = d.toLocaleDateString("en-US", {
      timeZone: "America/New_York",
      weekday: "long",
      year: "numeric",
      month: "long",
      day: "numeric"
    });

    if (dateKey === todayKey) return `Today — ${formatted}`;
    if (dateKey === yesterdayKey) return `Yesterday — ${formatted}`;
    return formatted;
  } catch (e) {
    return dateKey;
  }
}

function formatTradeDateTime(timeStr) {
  if (!timeStr) return "—";
  try {
    const d = new Date(timeStr);
    if (isNaN(d.getTime())) return String(timeStr).slice(0, 16).replace("T", " ");
    const datePart = d.toLocaleDateString("en-US", {
      timeZone: "America/New_York",
      month: "short",
      day: "numeric",
      year: "numeric"
    });
    const timePart = d.toLocaleTimeString("en-US", {
      timeZone: "America/New_York",
      hour: "2-digit",
      minute: "2-digit",
      hour12: true
    });
    return `${datePart} • ${timePart} ET`;
  } catch (e) {
    return String(timeStr).slice(0, 16).replace("T", " ");
  }
}

function formatTradeDateShort(timeStr) {
  if (!timeStr) return "—";
  try {
    const d = new Date(timeStr);
    if (isNaN(d.getTime())) return String(timeStr).slice(0, 10);
    return d.toLocaleDateString("en-US", {
      timeZone: "America/New_York",
      month: "short",
      day: "numeric",
      year: "numeric"
    });
  } catch (e) {
    return String(timeStr).slice(0, 10);
  }
}

function renderPaperOpenPositions(positions) {
  const container = document.getElementById("paperOpenPositionsList");
  const badge = document.getElementById("paperBadge");
  const openCountEl = document.getElementById("paperOpenCount");

  if (badge) badge.textContent = positions.length;
  if (openCountEl) openCountEl.textContent = positions.length;

  if (!container) return;

  if (!positions || positions.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <div class="empty-state__icon">💼</div>
        <div class="empty-state__title">No Open Positions</div>
        <div class="empty-state__text">When A+ VWAP pullback signals fire during market hours, paper trades will automatically appear here!</div>
      </div>
    `;
    return;
  }

  container.innerHTML = positions.map(p => {
    const isCall = p.type === 'CALL';
    const typeClass = isCall ? 'paper-card__type--call' : 'paper-card__type--put';
    const entryTimeFormatted = formatTradeDateTime(p.entry_time);
    const expStr = formatOptionExp(p);
    const entryDateShort = formatTradeDateShort(p.entry_time);
    
    return `
      <div class="paper-card">
        <div class="paper-card__top">
          <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
            <span class="paper-card__symbol">${p.ticker}</span>
            <span class="paper-card__type ${typeClass}">
              ${p.type || 'OPTION'} $${p.strike || ''}
            </span>
            <span style="font-size: 0.75rem; color: #a78bfa; background: rgba(167, 139, 250, 0.12); padding: 3px 8px; border-radius: 6px; font-weight: 600; border: 1px solid rgba(167, 139, 250, 0.25);">
              📅 Exp: ${expStr} ${p.dte ? `(${p.dte} DTE)` : ''}
            </span>
            <span style="font-size: 0.72rem; color: #38bdf8; background: rgba(56, 189, 248, 0.12); padding: 3px 8px; border-radius: 6px; font-weight: 600; border: 1px solid rgba(56, 189, 248, 0.25);">
              🗓️ Entered: ${entryDateShort}
            </span>
          </div>
          <span style="font-size: 0.75rem; color: #38bdf8; background: rgba(56, 189, 248, 0.12); padding: 3px 8px; border-radius: 6px; font-weight: 600;">
            🟢 MONITORED
          </span>
        </div>

        <div class="paper-card__details paper-card__details--4col">
          <div>
            <span class="paper-card__stat-label">Entry Price</span>
            <span class="paper-card__stat-val">$${(p.entry_price || 0).toFixed(2)}</span>
          </div>
          <div>
            <span class="paper-card__stat-label">Expiration</span>
            <span class="paper-card__stat-val" style="color: #c4b5fd; font-weight: 700;">${expStr}</span>
          </div>
          <div>
            <span class="paper-card__stat-label">VWAP Retest Level</span>
            <span class="paper-card__stat-val" style="color: #facc15;">$${(p.vwap_entry || p.vwap_target) ? (p.vwap_entry || p.vwap_target).toFixed(2) : '—'}</span>
          </div>
          <div>
            <span class="paper-card__stat-label">Date Entered</span>
            <span class="paper-card__stat-val" style="font-size: 0.75rem; color: #38bdf8;">${entryTimeFormatted}</span>
          </div>
        </div>

        <div class="paper-card__bottom">
          <span style="font-size: 0.75rem; color: #94a3b8;">Contract: <strong style="color: #cbd5e1; font-family: 'JetBrains Mono', monospace;">${p.option_symbol || 'Standard'}</strong> (${p.quantity || 1}x)</span>
          <button class="paper-close-btn" onclick="closePaperPosition('${p.id}')">
            🛑 Close Position
          </button>
        </div>
      </div>
    `;
  }).join("");
}

function renderPaperTradeLog(data) {
  const container = document.getElementById("paperTradeLogList");
  const summary = data.summary || {};
  const trades = data.trades || [];

  const totalPnlEl = document.getElementById("paperTotalPnl");
  const winRateEl = document.getElementById("paperWinRate");

  if (totalPnlEl) {
    const pnl = summary.total_pnl || 0;
    const sign = pnl >= 0 ? "+" : "";
    totalPnlEl.textContent = `${sign}$${pnl.toFixed(2)}`;
    totalPnlEl.style.color = pnl >= 0 ? "var(--green)" : "var(--red)";
  }

  if (winRateEl) {
    winRateEl.textContent = `${summary.win_rate || 0}% (${summary.wins || 0}W / ${summary.losses || 0}L)`;
  }

  if (!container) return;

  const closed = trades.filter(t => t.status === "closed");
  if (closed.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <div class="empty-state__icon">📋</div>
        <div class="empty-state__title">No Trade History Yet</div>
        <div class="empty-state__text">Completed paper trades with entry/exit prices and realized P&L will log here.</div>
      </div>
    `;
    return;
  }

  // Group closed trades by the date they were entered
  const dayGroups = {};
  closed.forEach(t => {
    const dayKey = getTradeDateKey(t.entry_time || t.exit_time);
    if (!dayGroups[dayKey]) {
      dayGroups[dayKey] = [];
    }
    dayGroups[dayKey].push(t);
  });

  // Sort day groups descending (most recent entry day first)
  const sortedDayKeys = Object.keys(dayGroups).sort((a, b) => b.localeCompare(a));

  container.innerHTML = sortedDayKeys.map(dayKey => {
    const dayTrades = dayGroups[dayKey];
    // Sort trades within each day descending (newest entered first)
    dayTrades.sort((a, b) => new Date(b.entry_time || b.exit_time || 0) - new Date(a.entry_time || a.exit_time || 0));

    // Calculate day metrics
    const dayPnl = dayTrades.reduce((sum, t) => sum + (t.pnl || 0), 0);
    const daySign = dayPnl >= 0 ? "+" : "";
    const dayPnlClass = dayPnl >= 0 ? "paper-day-pnl--positive" : "paper-day-pnl--negative";
    const dayWins = dayTrades.filter(t => (t.pnl || 0) > 0).length;
    const dayLosses = dayTrades.filter(t => (t.pnl || 0) < 0).length;
    const dayCount = dayTrades.length;
    const headerTitle = formatTradeDateHeader(dayKey, dayTrades[0]?.entry_time || dayTrades[0]?.exit_time);

    const tradesHtml = dayTrades.map(t => {
      const pnl = t.pnl || 0;
      const pnlColor = pnl >= 0 ? "var(--green)" : "var(--red)";
      const sign = pnl >= 0 ? "+" : "";
      const pnlPct = t.entry_price ? ((pnl / (t.entry_price * 100)) * 100).toFixed(1) : "0.0";
      const entryTimeFormatted = formatTradeDateTime(t.entry_time);
      const exitTimeFormatted = formatTradeDateTime(t.exit_time);
      const reasonBadge = t.exit_reason === 'take_profit' ? '🎯 Take Profit' : 
                          t.exit_reason === 'profit_target_2r' ? '🎯 2R Target' :
                          t.exit_reason === 'profit_target_2r_partial' ? '🎯 2R Partial' :
                          t.exit_reason === 'ema8_whole_candle_runner' ? '🏁 8EMA Runner' :
                          t.exit_reason === 'trailing_stop' ? '🛡️ Trailing Stop' :
                          t.exit_reason === 'breakeven_stop' ? '🔒 Breakeven' :
                          (t.exit_reason === 'stock_breakeven_stop' || t.exit_reason === 'breakeven_runner_stop') ? '🔒 Stock BE' :
                          t.exit_reason === 'time_stop' ? '⌛ Time Stop' :
                          t.exit_reason === 'stop_loss' ? '🛑 Stop Loss' :
                          t.exit_reason === 'eod_close' ? '🕓 EOD Close' : (t.exit_reason || 'Closed');
      const expStr = formatOptionExp(t);
      const entryDateShort = formatTradeDateShort(t.entry_time);

      return `
        <div class="paper-card" style="opacity: 0.95;">
          <div class="paper-card__top">
            <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
              <span class="paper-card__symbol">${t.ticker}</span>
              <span style="font-size: 0.8rem; color: #94a3b8;">${t.type} $${t.strike}</span>
              <span style="font-size: 0.72rem; color: #a78bfa; background: rgba(167, 139, 250, 0.12); padding: 2px 6px; border-radius: 4px;">
                📅 Exp: ${expStr}
              </span>
              <span style="font-size: 0.72rem; color: #38bdf8; background: rgba(56, 189, 248, 0.12); padding: 2px 6px; border-radius: 4px; border: 1px solid rgba(56, 189, 248, 0.25);">
                🗓️ Entered: ${entryDateShort}
              </span>
            </div>
            <div style="text-align: right;">
              <span style="font-size: 0.95rem; font-weight: 800; color: ${pnlColor}; font-family: 'JetBrains Mono', monospace;">
                ${sign}$${pnl.toFixed(2)}
              </span>
              <span style="display: block; font-size: 0.72rem; color: ${pnlColor}; font-weight: 600;">
                (${sign}${pnlPct}%)
              </span>
            </div>
          </div>

          <div class="paper-card__details paper-card__details--4col">
            <div>
              <span class="paper-card__stat-label">Date Entered</span>
              <span class="paper-card__stat-val" style="color: #38bdf8; font-size: 0.75rem;">${entryTimeFormatted}</span>
            </div>
            <div>
              <span class="paper-card__stat-label">Entry → Exit</span>
              <span class="paper-card__stat-val">$${(t.entry_price || 0).toFixed(2)} → $${(t.exit_price || 0).toFixed(2)}</span>
            </div>
            <div>
              <span class="paper-card__stat-label">Exit Reason</span>
              <span class="paper-card__stat-val" style="color: #cbd5e1; font-size: 0.75rem;">${reasonBadge}</span>
            </div>
            <div>
              <span class="paper-card__stat-label">Closed Time</span>
              <span class="paper-card__stat-val" style="font-size: 0.75rem;">${exitTimeFormatted}</span>
            </div>
          </div>

          <div class="paper-card__bottom">
            <span style="font-size: 0.75rem; color: #94a3b8;">Contract: <strong style="color: #cbd5e1; font-family: 'JetBrains Mono', monospace;">${t.option_symbol || 'Standard'}</strong> (${t.quantity || 1}x)</span>
            <span style="font-size: 0.72rem; color: #64748b;">ID #${t.id}</span>
          </div>
        </div>
      `;
    }).join("");

    return `
      <div class="paper-trade-day-group">
        <div class="paper-day-header">
          <div class="paper-day-title">
            <span class="paper-day-title-icon">🗓️</span>
            <span>${headerTitle}</span>
            <span class="paper-day-badge">${dayCount} trade${dayCount === 1 ? '' : 's'}</span>
          </div>
          <div class="paper-day-stats">
            <span class="paper-day-badge" style="color: #cbd5e1;">${dayWins}W / ${dayLosses}L</span>
            <span class="paper-day-pnl ${dayPnlClass}">Day P&L: ${daySign}$${dayPnl.toFixed(2)}</span>
          </div>
        </div>
        <div class="paper-day-trades">
          ${tradesHtml}
        </div>
      </div>
    `;
  }).join("");
}


async function closePaperPosition(tradeId) {
  if (!confirm(`Are you sure you want to close position #${tradeId}?`)) return;

  try {
    const res = await fetch("/api/paper/close-position", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ trade_id: tradeId })
    });
    const data = await res.json();
    if (data.ok) {
      alert("Position closed successfully!");
      fetchPaperData();
    } else {
      alert(`Error closing position: ${data.error || "Failed"}`);
    }
  } catch (e) {
    alert(`Error: ${e.message}`);
  }
}

async function togglePaperTrading(enabled) {
  try {
    await fetch("/api/paper/toggle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: enabled })
    });
    fetchPaperData();
  } catch (e) {
    console.error("Error toggling paper trader:", e);
  }
}

// Continuous Background Polling for live auto-trader simulator updates (every 4s)
document.addEventListener("DOMContentLoaded", () => {
  fetchPaperData();
  setInterval(fetchPaperData, 4000);
});

// ============================================================
// Daily Movers (Market Close Top 10 Gainers & Losers) Controller
// ============================================================

let currentMoversDate = null;
let moversAvailableDates = [];
let allMoversDataList = [];
let currentMoversSubtab = "both";
let moversRefreshTimer = null;

function formatCompactVolume(vol) {
  if (!vol || isNaN(vol)) return "—";
  if (vol >= 1e9) return (vol / 1e9).toFixed(2) + "B";
  if (vol >= 1e6) return (vol / 1e6).toFixed(1) + "M";
  if (vol >= 1e3) return (vol / 1e3).toFixed(0) + "K";
  return vol.toLocaleString();
}

async function loadDailyMovers(targetDate = null) {
  try {
    const url = targetDate ? `/api/movers?date=${encodeURIComponent(targetDate)}` : "/api/movers";
    const res = await fetch(url);
    const data = await res.json();

    if (!data.ok) {
      console.error("Failed to load daily movers:", data.error);
      return;
    }

    currentMoversDate = data.date;
    moversAvailableDates = data.available_dates || [];
    allMoversDataList = data.all_movers || [];

    // Populate or sync date dropdown
    populateMoversDateDropdown(data.available_dates, data.date);

    // Update Subtitle & Status
    const subtitleEl = document.getElementById("moversSubtitle");
    if (subtitleEl && data.display_date) {
      subtitleEl.textContent = `Official Market Close • ${data.display_date}`;
    }

    const asOfEl = document.getElementById("moversAsOfText");
    if (asOfEl && data.updated_at) {
      try {
        const d = new Date(data.updated_at);
        asOfEl.textContent = `Snapshotted: ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} ET`;
      } catch (e) {
        asOfEl.textContent = `Updated: ${data.date}`;
      }
    }

    // Update Prev / Next buttons
    updateMoversNavButtons(data.date);

    // Update KPIs
    updateMoversKPIs(data.stats, data.top_gainers, data.top_losers);

    // Render Lists
    renderMoversList("topGainersList", data.top_gainers || [], "gainer");
    renderMoversList("topLosersList", data.top_losers || [], "loser");

    // Update Badges
    const gRangeEl = document.getElementById("gainersRangeBadge");
    if (gRangeEl && data.top_gainers && data.top_gainers.length > 0) {
      const gFirst = data.top_gainers[0].change_pct;
      const gLast = data.top_gainers[data.top_gainers.length - 1].change_pct;
      gRangeEl.textContent = `+${gLast.toFixed(2)}% to +${gFirst.toFixed(2)}%`;
    }

    const lRangeEl = document.getElementById("losersRangeBadge");
    if (lRangeEl && data.top_losers && data.top_losers.length > 0) {
      const lFirst = data.top_losers[0].change_pct;
      const lLast = data.top_losers[data.top_losers.length - 1].change_pct;
      lRangeEl.textContent = `${lFirst.toFixed(2)}% to ${lLast.toFixed(2)}%`;
    }

    // Render Full Watchlist Table
    renderAllMoversTable(allMoversDataList);

  } catch (err) {
    console.error("Error fetching daily movers:", err);
  }
}

function populateMoversDateDropdown(availableDates, activeDate) {
  const select = document.getElementById("moversDateSelect");
  if (!select || !availableDates || availableDates.length === 0) return;

  select.innerHTML = "";
  availableDates.forEach(d => {
    const opt = document.createElement("option");
    opt.value = d.date;
    opt.textContent = d.label;
    if (d.date === activeDate) {
      opt.selected = true;
    }
    select.appendChild(opt);
  });
}

function updateMoversNavButtons(activeDate) {
  const prevBtn = document.getElementById("moversPrevBtn");
  const nextBtn = document.getElementById("moversNextBtn");
  if (!prevBtn || !nextBtn || !moversAvailableDates.length) return;

  // availableDates is ordered descending (latest is index 0)
  const idx = moversAvailableDates.findIndex(d => d.date === activeDate);
  if (idx === -1) return;

  // Next Day (more recent) is index - 1
  nextBtn.disabled = (idx <= 0);
  // Prev Day (older) is index + 1
  prevBtn.disabled = (idx >= moversAvailableDates.length - 1);
}

function onMoversDateChange(selectedDate) {
  if (selectedDate && selectedDate !== currentMoversDate) {
    loadDailyMovers(selectedDate);
  }
}

function navigateMoversDate(direction) {
  if (!moversAvailableDates.length || !currentMoversDate) return;
  const idx = moversAvailableDates.findIndex(d => d.date === currentMoversDate);
  if (idx === -1) return;

  let targetIdx = idx;
  if (direction === "prev" && idx < moversAvailableDates.length - 1) {
    targetIdx = idx + 1;
  } else if (direction === "next" && idx > 0) {
    targetIdx = idx - 1;
  }

  const targetDate = moversAvailableDates[targetIdx].date;
  const select = document.getElementById("moversDateSelect");
  if (select) select.value = targetDate;
  loadDailyMovers(targetDate);
}

function updateMoversKPIs(stats, gainers, losers) {
  if (!stats) return;

  const totalEl = document.getElementById("moversKpiTotal");
  if (totalEl) totalEl.textContent = stats.total_scanned || 0;

  const breadthEl = document.getElementById("moversKpiBreadth");
  if (breadthEl) {
    breadthEl.textContent = `${stats.gainers_count || 0}🟢 / ${stats.losers_count || 0}🔴`;
  }

  const avgEl = document.getElementById("moversKpiAvg");
  if (avgEl) {
    const avg = stats.avg_change_pct || 0;
    avgEl.textContent = (avg >= 0 ? `+${avg.toFixed(2)}%` : `${avg.toFixed(2)}%`);
    avgEl.className = "movers-kpi__val " + (avg >= 0 ? "movers-kpi__val--green" : "movers-kpi__val--red");
  }

  const topGainerEl = document.getElementById("moversKpiTopGainer");
  const topGainerSub = document.getElementById("moversKpiTopGainerSub");
  if (topGainerEl && stats.top_gainer) {
    topGainerEl.textContent = `${stats.top_gainer.ticker} +${(stats.top_gainer.change_pct || 0).toFixed(2)}%`;
    if (topGainerSub) topGainerSub.textContent = `$${(stats.top_gainer.close || 0).toFixed(2)}`;
  } else if (topGainerEl && gainers && gainers.length > 0) {
    topGainerEl.textContent = `${gainers[0].ticker} +${gainers[0].change_pct.toFixed(2)}%`;
    if (topGainerSub) topGainerSub.textContent = `$${gainers[0].close.toFixed(2)}`;
  }

  const topLoserEl = document.getElementById("moversKpiTopLoser");
  const topLoserSub = document.getElementById("moversKpiTopLoserSub");
  if (topLoserEl && stats.top_loser) {
    topLoserEl.textContent = `${stats.top_loser.ticker} ${(stats.top_loser.change_pct || 0).toFixed(2)}%`;
    if (topLoserSub) topLoserSub.textContent = `$${(stats.top_loser.close || 0).toFixed(2)}`;
  } else if (topLoserEl && losers && losers.length > 0) {
    topLoserEl.textContent = `${losers[0].ticker} ${losers[0].change_pct.toFixed(2)}%`;
    if (topLoserSub) topLoserSub.textContent = `$${losers[0].close.toFixed(2)}`;
  }
}

function renderMoversList(containerId, list, type) {
  const container = document.getElementById(containerId);
  if (!container) return;

  if (!list || list.length === 0) {
    container.innerHTML = `
      <div style="padding: 24px; text-align: center; color: var(--text-muted); font-size: 0.85rem;">
        No ${type}s recorded for this trading day.
      </div>
    `;
    return;
  }

  const isGainer = (type === "gainer");
  container.innerHTML = list.map(item => {
    const isUp = item.change >= 0;
    const sign = isUp ? "+" : "";
    const pctBadgeClass = isUp ? "mover-pct-badge--up" : "mover-pct-badge--down";
    const rankClass = item.rank <= 3 ? `mover-rank--${item.rank}` : "";

    // Range bar position clamped between 0 and 100%
    const rangePos = Math.max(0, Math.min(100, item.range_pos !== undefined ? item.range_pos : 50));

    return `
      <div class="mover-card">
        <div class="mover-card-top">
          <div class="mover-card-left">
            <span class="mover-rank ${rankClass}">#${item.rank}</span>
            <div class="mover-ticker-info">
              <span class="mover-ticker-sym" onclick="openChartModal('${item.ticker}')" title="Click to view chart">${item.ticker}</span>
              <span class="mover-ticker-name" title="${item.name || item.ticker}">${item.name || item.ticker}</span>
            </div>
          </div>
          <div class="mover-card-right">
            <div class="mover-price-wrap">
              <span class="mover-price">$${item.close.toFixed(2)}</span>
              <span class="mover-diff">${sign}$${item.change.toFixed(2)}</span>
            </div>
            <span class="mover-pct-badge ${pctBadgeClass}">${sign}${item.change_pct.toFixed(2)}%</span>
          </div>
        </div>

        <div class="mover-card-bottom">
          <div class="mover-range-wrap">
            <div class="mover-range-labels">
              <span>L: $${item.low.toFixed(2)}</span>
              <span>H: $${item.high.toFixed(2)}</span>
            </div>
            <div class="mover-range-bar" title="Closed at ${rangePos}% of daily range">
              <div class="mover-range-pointer" style="left: ${rangePos}%;"></div>
            </div>
          </div>

          <div class="mover-meta-wrap">
            <span class="mover-vol-badge" title="Volume / 20D Avg">${formatCompactVolume(item.volume)} (${item.rvol || 1.0}x)</span>
            <button class="mover-chart-btn" onclick="openChartModal('${item.ticker}')">📈 Chart</button>
          </div>
        </div>
      </div>
    `;
  }).join("");
}

function setMoversSubtab(tab) {
  currentMoversSubtab = tab;

  // Toggle active button
  const btns = ["subtabBoth", "subtabGainers", "subtabLosers", "subtabAll"];
  btns.forEach(id => {
    const el = document.getElementById(id);
    if (el) el.classList.remove("movers-subtab--active");
  });

  const activeBtnId = tab === "both" ? "subtabBoth" :
                      tab === "gainers" ? "subtabGainers" :
                      tab === "losers" ? "subtabLosers" : "subtabAll";
  const activeBtn = document.getElementById(activeBtnId);
  if (activeBtn) activeBtn.classList.add("movers-subtab--active");

  const colsContainer = document.getElementById("moversColumns");
  const colGainers = document.getElementById("colGainers");
  const colLosers = document.getElementById("colLosers");
  const allWrap = document.getElementById("moversAllWrap");

  if (tab === "all") {
    if (colsContainer) colsContainer.classList.add("hidden");
    if (allWrap) allWrap.classList.remove("hidden");
  } else {
    if (allWrap) allWrap.classList.add("hidden");
    if (colsContainer) colsContainer.classList.remove("hidden");

    if (tab === "gainers") {
      if (colGainers) colGainers.classList.remove("hidden");
      if (colLosers) colLosers.classList.add("hidden");
    } else if (tab === "losers") {
      if (colGainers) colGainers.classList.add("hidden");
      if (colLosers) colLosers.classList.remove("hidden");
    } else {
      if (colGainers) colGainers.classList.remove("hidden");
      if (colLosers) colLosers.classList.remove("hidden");
    }
  }
}

function renderAllMoversTable(list) {
  const tbody = document.getElementById("allMoversTableBody");
  if (!tbody) return;

  if (!list || list.length === 0) {
    tbody.innerHTML = `<tr><td colspan="8" style="text-align: center; padding: 20px;">No stocks found.</td></tr>`;
    return;
  }

  tbody.innerHTML = list.map((item, idx) => {
    const isUp = item.change >= 0;
    const sign = isUp ? "+" : "";
    const colorClass = isUp ? "td-green" : "td-red";
    return `
      <tr>
        <td class="td-mono">${idx + 1}</td>
        <td>
          <strong style="color: #38bdf8; cursor: pointer;" onclick="openChartModal('${item.ticker}')">${item.ticker}</strong>
          <div style="font-size: 0.7rem; color: var(--text-muted);">${item.name || ''}</div>
        </td>
        <td class="td-mono">$${item.close.toFixed(2)}</td>
        <td class="td-mono ${colorClass}">${sign}$${item.change.toFixed(2)}</td>
        <td class="td-mono ${colorClass}">${sign}${item.change_pct.toFixed(2)}%</td>
        <td class="td-mono" style="font-size: 0.72rem;">$${item.low.toFixed(2)} – $${item.high.toFixed(2)}</td>
        <td class="td-mono">${formatCompactVolume(item.volume)}</td>
        <td>
          <button class="mover-chart-btn" onclick="openChartModal('${item.ticker}')">📈</button>
        </td>
      </tr>
    `;
  }).join("");
}

function filterAllMovers(query) {
  const q = (query || "").trim().toUpperCase();
  if (!q) {
    renderAllMoversTable(allMoversDataList);
    return;
  }
  const filtered = allMoversDataList.filter(item => {
    return item.ticker.toUpperCase().includes(q) ||
           (item.name && item.name.toUpperCase().includes(q));
  });
  renderAllMoversTable(filtered);
}

async function triggerMoversRefresh() {
  const spinner = document.getElementById("moversSpinner");
  const btnText = document.getElementById("moversRefreshText");
  const progressWrap = document.getElementById("moversProgressWrap");

  if (spinner) spinner.classList.remove("hidden");
  if (btnText) btnText.textContent = "Scanning...";
  if (progressWrap) progressWrap.classList.remove("hidden");
  fetchLiveMarketSentiment(true);

  try {
    const res = await fetch("/api/movers/refresh", { method: "POST" });
    const data = await res.json();
    if (data.ok) {
      pollMoversProgress();
    } else {
      alert(`Could not start scan: ${data.message || 'Busy'}`);
      if (spinner) spinner.classList.add("hidden");
      if (btnText) btnText.textContent = "🔄 Refresh Close";
      if (progressWrap) progressWrap.classList.add("hidden");
    }
  } catch (e) {
    console.error("Error triggering refresh:", e);
    if (spinner) spinner.classList.add("hidden");
    if (btnText) btnText.textContent = "🔄 Refresh Close";
    if (progressWrap) progressWrap.classList.add("hidden");
  }
}

function pollMoversProgress() {
  if (moversRefreshTimer) clearInterval(moversRefreshTimer);

  moversRefreshTimer = setInterval(async () => {
    try {
      const res = await fetch("/api/movers/progress");
      const prog = await res.json();

      const phaseEl = document.getElementById("moversProgressPhase");
      const pctEl = document.getElementById("moversProgressPct");
      const fillEl = document.getElementById("moversProgressFill");

      if (phaseEl && prog.message) phaseEl.textContent = prog.message;
      if (pctEl) pctEl.textContent = `${prog.pct || 0}%`;
      if (fillEl) fillEl.style.width = `${prog.pct || 0}%`;

      if (prog.status === "complete" || prog.status === "error" || (prog.pct >= 100)) {
        clearInterval(moversRefreshTimer);
        moversRefreshTimer = null;

        setTimeout(() => {
          const spinner = document.getElementById("moversSpinner");
          const btnText = document.getElementById("moversRefreshText");
          const progressWrap = document.getElementById("moversProgressWrap");

          if (spinner) spinner.classList.add("hidden");
          if (btnText) btnText.textContent = "🔄 Refresh Close";
          if (progressWrap) progressWrap.classList.add("hidden");

          loadDailyMovers();
        }, 800);
      }
    } catch (e) {
      console.error("Error polling movers progress:", e);
    }
  }, 1000);
}

// ── PREMARKET MOVERS (WATCHLIST + TOP 50) ─────────────────────────────
let currentPremarketSubtab = "both";
let allPremarketDataList = [];
let premarketRefreshTimer = null;
let premarketAutoPollTimer = null;
let isPremarketAutoPollActive = false;

async function loadPremarketMovers(forceRefresh = false) {
  try {
    const url = forceRefresh ? "/api/premarket?force=1" : "/api/premarket";
    const res = await fetch(url);
    const data = await res.json();

    if (!data.ok) {
      console.error("Failed to load premarket movers:", data.error);
      return;
    }

    allPremarketDataList = data.all_movers || [];

    // Subtitle & Session
    const subtitleEl = document.getElementById("pmSubtitle");
    if (subtitleEl && data.display_date) {
      const modeLabel = data.is_live_premarket ? "Live Trading" : "Session Recap";
      subtitleEl.textContent = `Bot Tickers Universe • ${data.display_date} (${modeLabel})`;
    }

    // Status Pill & Dot
    const statusPill = document.getElementById("pmStatusPill");
    const statusDot = document.getElementById("pmStatusDot");
    const statusText = document.getElementById("pmStatusText");
    if (statusText && data.status_text) {
      statusText.textContent = data.status_text;
    }
    if (statusDot) {
      if (data.is_live_premarket) {
        statusDot.className = "status-dot green-dot pm-pulse-dot";
      } else {
        statusDot.className = "status-dot yellow-dot";
      }
    }

    // Universe Text
    const universeText = document.getElementById("pmUniverseText");
    if (universeText && data.universe_info) {
      universeText.textContent = `Universe: Bot Tickers (${data.universe_info.total_tickers} Stocks)`;
    }

    // Updated As Of
    const asOfEl = document.getElementById("pmAsOfText");
    if (asOfEl) {
      if (data.updated_at_display) {
        asOfEl.textContent = `Scanned: ${data.updated_at_display}`;
      } else if (data.updated_at) {
        try {
          const d = new Date(data.updated_at);
          asOfEl.textContent = `Scanned: ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })} ET`;
        } catch (e) {
          asOfEl.textContent = `Scanned: ${data.date}`;
        }
      }
    }

    // Update KPIs
    updatePremarketKPIs(data.stats, data.top_gainers, data.top_losers, data.most_active);

    // Render Lists
    renderPremarketList("pmTopGainersList", data.top_gainers || [], "gainer");
    renderPremarketList("pmTopLosersList", data.top_losers || [], "loser");
    renderPremarketList("pmMostActiveList", data.most_active || [], "active");

    // Update Badges
    const gRangeEl = document.getElementById("pmGainersRangeBadge");
    if (gRangeEl && data.top_gainers && data.top_gainers.length > 0) {
      const gFirst = data.top_gainers[0].change_pct;
      const gLast = data.top_gainers[data.top_gainers.length - 1].change_pct;
      gRangeEl.textContent = `+${gLast.toFixed(2)}% to +${gFirst.toFixed(2)}%`;
    }

    const lRangeEl = document.getElementById("pmLosersRangeBadge");
    if (lRangeEl && data.top_losers && data.top_losers.length > 0) {
      const lFirst = data.top_losers[0].change_pct;
      const lLast = data.top_losers[data.top_losers.length - 1].change_pct;
      lRangeEl.textContent = `${lFirst.toFixed(2)}% to ${lLast.toFixed(2)}%`;
    }

    // Render Full Universe Table
    renderAllPremarketTable(allPremarketDataList);

  } catch (err) {
    console.error("Error fetching premarket movers:", err);
  }
}

function updatePremarketKPIs(stats, gainers, losers, mostActive) {
  if (!stats) return;

  const totalEl = document.getElementById("pmKpiTotal");
  if (totalEl) totalEl.textContent = stats.total_scanned || 0;

  const breadthEl = document.getElementById("pmKpiBreadth");
  if (breadthEl) {
    const unch = stats.unchanged_count || 0;
    breadthEl.textContent = `${stats.gainers_count || 0}🟢 / ${stats.losers_count || 0}🔴` + (unch > 0 ? ` / ${unch}⚪` : '');
  }

  const avgEl = document.getElementById("pmKpiAvg");
  if (avgEl) {
    const avg = stats.avg_change_pct || 0;
    avgEl.textContent = (avg >= 0 ? `+${avg.toFixed(2)}%` : `${avg.toFixed(2)}%`);
    avgEl.className = "movers-kpi__val " + (avg >= 0 ? "movers-kpi__val--green" : "movers-kpi__val--red");
  }

  const topGainerEl = document.getElementById("pmKpiTopGainer");
  const topGainerSub = document.getElementById("pmKpiTopGainerSub");
  if (topGainerEl && stats.top_gainer) {
    topGainerEl.textContent = `${stats.top_gainer.ticker} +${(stats.top_gainer.change_pct || 0).toFixed(2)}%`;
    if (topGainerSub) topGainerSub.textContent = `$${(stats.top_gainer.price || 0).toFixed(2)} • ${stats.top_gainer.name || ''}`;
  } else if (topGainerEl && gainers && gainers.length > 0) {
    topGainerEl.textContent = `${gainers[0].ticker} +${gainers[0].change_pct.toFixed(2)}%`;
    if (topGainerSub) topGainerSub.textContent = `$${gainers[0].price.toFixed(2)} • ${gainers[0].name || ''}`;
  }

  const topLoserEl = document.getElementById("pmKpiTopLoser");
  const topLoserSub = document.getElementById("pmKpiTopLoserSub");
  if (topLoserEl && stats.top_loser) {
    topLoserEl.textContent = `${stats.top_loser.ticker} ${(stats.top_loser.change_pct || 0).toFixed(2)}%`;
    if (topLoserSub) topLoserSub.textContent = `$${(stats.top_loser.price || 0).toFixed(2)} • ${stats.top_loser.name || ''}`;
  } else if (topLoserEl && losers && losers.length > 0) {
    topLoserEl.textContent = `${losers[0].ticker} ${losers[0].change_pct.toFixed(2)}%`;
    if (topLoserSub) topLoserSub.textContent = `$${losers[0].price.toFixed(2)} • ${losers[0].name || ''}`;
  }

  const activeEl = document.getElementById("pmKpiMostActive");
  const activeSub = document.getElementById("pmKpiMostActiveSub");
  if (activeEl && stats.most_active) {
    activeEl.textContent = `${stats.most_active.ticker} ${formatCompactVolume(stats.most_active.volume)}`;
    if (activeSub) {
      const sign = (stats.most_active.change_pct || 0) >= 0 ? "+" : "";
      activeSub.textContent = `${sign}${(stats.most_active.change_pct || 0).toFixed(2)}% Premarket`;
    }
  } else if (activeEl && mostActive && mostActive.length > 0) {
    activeEl.textContent = `${mostActive[0].ticker} ${formatCompactVolume(mostActive[0].volume)}`;
    if (activeSub) {
      const sign = (mostActive[0].change_pct || 0) >= 0 ? "+" : "";
      activeSub.textContent = `${sign}${(mostActive[0].change_pct || 0).toFixed(2)}% Premarket`;
    }
  }
}

function renderPremarketList(containerId, list, type) {
  const container = document.getElementById(containerId);
  if (!container) return;

  if (!list || list.length === 0) {
    container.innerHTML = `
      <div style="padding: 24px; text-align: center; color: var(--text-muted); font-size: 0.85rem;">
        No stocks recorded for this category.
      </div>
    `;
    return;
  }

  container.innerHTML = list.map(item => {
    const isUp = item.change >= 0;
    const sign = isUp ? "+" : "";
    const pctBadgeClass = isUp ? "mover-pct-badge--up" : "mover-pct-badge--down";
    const rankClass = item.rank <= 3 ? `mover-rank--${item.rank}` : "";

    // Tags rendering
    const tagsHtml = (item.tags || []).map(t => {
      if (t.startsWith("Top 50")) {
        return `<span class="pm-tag pm-tag--top50">${t}</span>`;
      }
      return `<span class="pm-tag pm-tag--watchlist">WL</span>`;
    }).join("");

    // Range bar position clamped between 0 and 100%
    const rangePos = Math.max(0, Math.min(100, item.range_pos !== undefined ? item.range_pos : 50));

    return `
      <div class="mover-card pm-mover-card">
        <div class="mover-card-top">
          <div class="mover-card-left">
            <span class="mover-rank ${rankClass}">#${item.rank}</span>
            <div class="mover-ticker-info">
              <div class="pm-sym-row">
                <span class="mover-ticker-sym" onclick="openChartModal('${item.ticker}')" title="Click to view chart">${item.ticker}</span>
                ${tagsHtml}
              </div>
              <span class="mover-ticker-name" title="${item.name || item.ticker}">${item.name || item.ticker}</span>
            </div>
          </div>
          <div class="mover-card-right">
            <div class="mover-price-wrap">
              <span class="mover-price">$${item.price.toFixed(2)}</span>
              <span class="mover-diff">${sign}$${item.change.toFixed(2)}</span>
            </div>
            <span class="mover-pct-badge ${pctBadgeClass}">${sign}${item.change_pct.toFixed(2)}%</span>
          </div>
        </div>

        <div class="mover-card-bottom">
          <div class="mover-range-wrap">
            <div class="mover-range-labels">
              <span>PM L: $${item.low.toFixed(2)}</span>
              <span>PM H: $${item.high.toFixed(2)}</span>
            </div>
            <div class="mover-range-bar" title="Current price at ${rangePos}% of premarket range">
              <div class="mover-range-pointer" style="left: ${rangePos}%;"></div>
            </div>
          </div>

          <div class="mover-meta-wrap">
            <span class="mover-vol-badge" title="Premarket volume traded">${formatCompactVolume(item.volume)} PM Vol</span>
            <button class="mover-chart-btn" onclick="openChartModal('${item.ticker}')" title="View Chart">📈 Chart</button>
            <button class="mover-chart-btn pm-news-btn" onclick="openNewsModal('${item.ticker}')" title="View News">📰 News</button>
          </div>
        </div>
      </div>
    `;
  }).join("");
}

function setPremarketSubtab(tab) {
  currentPremarketSubtab = tab;

  // Toggle active button
  const btns = ["pmSubtabBoth", "pmSubtabGainers", "pmSubtabLosers", "pmSubtabActive", "pmSubtabAll"];
  btns.forEach(id => {
    const el = document.getElementById(id);
    if (el) el.classList.remove("movers-subtab--active");
  });

  const activeBtnId = tab === "both" ? "pmSubtabBoth" :
                      tab === "gainers" ? "pmSubtabGainers" :
                      tab === "losers" ? "pmSubtabLosers" :
                      tab === "active" ? "pmSubtabActive" : "pmSubtabAll";
  const activeBtn = document.getElementById(activeBtnId);
  if (activeBtn) activeBtn.classList.add("movers-subtab--active");

  const colsContainer = document.getElementById("pmColumns");
  const colGainers = document.getElementById("pmColGainers");
  const colLosers = document.getElementById("pmColLosers");
  const activeWrap = document.getElementById("pmActiveWrap");
  const allWrap = document.getElementById("pmAllWrap");

  if (tab === "all") {
    if (colsContainer) colsContainer.classList.add("hidden");
    if (activeWrap) activeWrap.classList.add("hidden");
    if (allWrap) allWrap.classList.remove("hidden");
  } else if (tab === "active") {
    if (colsContainer) colsContainer.classList.add("hidden");
    if (allWrap) allWrap.classList.add("hidden");
    if (activeWrap) activeWrap.classList.remove("hidden");
  } else {
    if (allWrap) allWrap.classList.add("hidden");
    if (activeWrap) activeWrap.classList.add("hidden");
    if (colsContainer) colsContainer.classList.remove("hidden");

    if (tab === "gainers") {
      if (colGainers) colGainers.classList.remove("hidden");
      if (colLosers) colLosers.classList.add("hidden");
    } else if (tab === "losers") {
      if (colGainers) colGainers.classList.add("hidden");
      if (colLosers) colLosers.classList.remove("hidden");
    } else {
      if (colGainers) colGainers.classList.remove("hidden");
      if (colLosers) colLosers.classList.remove("hidden");
    }
  }
}

function renderAllPremarketTable(list) {
  const tbody = document.getElementById("pmAllTableBody");
  if (!tbody) return;

  if (!list || list.length === 0) {
    tbody.innerHTML = `<tr><td colspan="10" style="text-align: center; padding: 20px;">No stocks found.</td></tr>`;
    return;
  }

  tbody.innerHTML = list.map((item, idx) => {
    const isUp = item.change >= 0;
    const sign = isUp ? "+" : "";
    const colorClass = isUp ? "td-green" : "td-red";

    const tagsHtml = (item.tags || []).map(t => {
      if (t.startsWith("Top 50")) {
        return `<span class="pm-tag pm-tag--top50">${t}</span>`;
      }
      return `<span class="pm-tag pm-tag--watchlist">WL</span>`;
    }).join(" ");

    const gapBadgeClass = item.gap_type === "GAP UP" ? "pm-gap-badge--up" :
                          item.gap_type === "GAP DOWN" ? "pm-gap-badge--down" : "pm-gap-badge--flat";

    return `
      <tr>
        <td class="td-mono">${idx + 1}</td>
        <td>
          <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap;">
            <strong style="color: #38bdf8; cursor: pointer; font-size: 0.95rem;" onclick="openChartModal('${item.ticker}')">${item.ticker}</strong>
            ${tagsHtml}
          </div>
          <div style="font-size: 0.72rem; color: var(--text-muted);">${item.name || ''}</div>
        </td>
        <td class="td-mono">$${item.price.toFixed(2)}</td>
        <td class="td-mono" style="color: var(--text-muted);">$${item.prev_close.toFixed(2)}</td>
        <td class="td-mono ${colorClass}">${sign}$${item.change.toFixed(2)}</td>
        <td class="td-mono ${colorClass}">${sign}${item.change_pct.toFixed(2)}%</td>
        <td class="td-mono" style="font-size: 0.75rem;">$${item.low.toFixed(2)} – $${item.high.toFixed(2)}</td>
        <td class="td-mono">${formatCompactVolume(item.volume)}</td>
        <td><span class="pm-gap-badge ${gapBadgeClass}">${item.gap_type || 'FLAT'}</span></td>
        <td>
          <div style="display: flex; gap: 4px;">
            <button class="mover-chart-btn" onclick="openChartModal('${item.ticker}')" title="Chart">📈</button>
            <button class="mover-chart-btn pm-news-btn" onclick="openNewsModal('${item.ticker}')" title="News">📰</button>
          </div>
        </td>
      </tr>
    `;
  }).join("");
}

function filterAllPremarket() {
  const searchInput = document.getElementById("pmSearchInput");
  const filterSelect = document.getElementById("pmUniverseFilterSelect");

  const q = (searchInput ? searchInput.value : "").trim().toUpperCase();
  const filter = filterSelect ? filterSelect.value : "all";

  let filtered = allPremarketDataList;

  // Universe filter
  if (filter === "watchlist") {
    filtered = filtered.filter(item => item.in_watchlist);
  } else if (filter === "top50") {
    filtered = filtered.filter(item => item.in_top50);
  } else if (filter === "gainers") {
    filtered = filtered.filter(item => item.change_pct > 0);
  } else if (filter === "losers") {
    filtered = filtered.filter(item => item.change_pct < 0);
  }

  // Text search
  if (q) {
    filtered = filtered.filter(item => {
      return item.ticker.toUpperCase().includes(q) ||
             (item.name && item.name.toUpperCase().includes(q));
    });
  }

  renderAllPremarketTable(filtered);
}

async function triggerPremarketRefresh() {
  const spinner = document.getElementById("pmSpinner");
  const btnText = document.getElementById("pmRefreshText");
  const progressWrap = document.getElementById("pmProgressWrap");

  if (spinner) spinner.classList.remove("hidden");
  if (btnText) btnText.textContent = "Scanning...";
  if (progressWrap) progressWrap.classList.remove("hidden");
  fetchLiveMarketSentiment(true);

  try {
    const res = await fetch("/api/premarket/refresh", { method: "POST" });
    const data = await res.json();
    if (data.ok) {
      pollPremarketProgress();
    } else {
      alert(`Could not start premarket scan: ${data.message || 'Busy'}`);
      if (spinner) spinner.classList.add("hidden");
      if (btnText) btnText.textContent = "🔄 Refresh Premarket";
      if (progressWrap) progressWrap.classList.add("hidden");
    }
  } catch (e) {
    console.error("Error triggering premarket refresh:", e);
    if (spinner) spinner.classList.add("hidden");
    if (btnText) btnText.textContent = "🔄 Refresh Premarket";
    if (progressWrap) progressWrap.classList.add("hidden");
  }
}

function pollPremarketProgress() {
  if (premarketRefreshTimer) clearInterval(premarketRefreshTimer);

  premarketRefreshTimer = setInterval(async () => {
    try {
      const res = await fetch("/api/premarket/progress");
      const prog = await res.json();

      const phaseEl = document.getElementById("pmProgressPhase");
      const pctEl = document.getElementById("pmProgressPct");
      const fillEl = document.getElementById("pmProgressFill");

      if (phaseEl && prog.message) phaseEl.textContent = prog.message;
      if (pctEl) pctEl.textContent = `${prog.pct || 0}%`;
      if (fillEl) fillEl.style.width = `${prog.pct || 0}%`;

      if (prog.status === "complete" || prog.status === "error" || (prog.pct >= 100)) {
        clearInterval(premarketRefreshTimer);
        premarketRefreshTimer = null;

        setTimeout(() => {
          const spinner = document.getElementById("pmSpinner");
          const btnText = document.getElementById("pmRefreshText");
          const progressWrap = document.getElementById("pmProgressWrap");

          if (spinner) spinner.classList.add("hidden");
          if (btnText) btnText.textContent = "🔄 Refresh Premarket";
          if (progressWrap) progressWrap.classList.add("hidden");

          loadPremarketMovers();
        }, 800);
      }
    } catch (e) {
      console.error("Error polling premarket progress:", e);
    }
  }, 1000);
}

function togglePremarketAutoPoll() {
  const btn = document.getElementById("pmAutoPollBtn");
  const indicator = document.getElementById("pmPollIndicator");
  const text = document.getElementById("pmAutoPollText");

  isPremarketAutoPollActive = !isPremarketAutoPollActive;

  if (isPremarketAutoPollActive) {
    if (btn) btn.classList.add("pm-poll-toggle-btn--active");
    if (indicator) indicator.classList.add("poll-indicator--active");
    if (text) text.textContent = "⚡ Live Poll: ON (45s)";

    // Run poll every 45 seconds
    if (premarketAutoPollTimer) clearInterval(premarketAutoPollTimer);
    premarketAutoPollTimer = setInterval(() => {
      if (currentMainTab === "premarket") {
        loadPremarketMovers();
      }
    }, 45000);
  } else {
    if (btn) btn.classList.remove("pm-poll-toggle-btn--active");
    if (indicator) indicator.classList.remove("poll-indicator--active");
    if (text) text.textContent = "⚡ Live Poll: OFF";

    if (premarketAutoPollTimer) {
      clearInterval(premarketAutoPollTimer);
      premarketAutoPollTimer = null;
    }
  }
}

// ── Toast Notification & Pre-Trade Log Clipboard Helper ──

function showToast(msg) {
  let toast = document.getElementById("appToast");
  if (!toast) {
    toast = document.createElement("div");
    toast.id = "appToast";
    toast.className = "app-toast";
    document.body.appendChild(toast);
  }
  toast.textContent = msg;
  toast.classList.add("app-toast--show");
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => {
    toast.classList.remove("app-toast--show");
  }, 2600);
}

function copyPreTradeLog(ticker) {
  const item = scanData.find(d => d.Ticker === ticker);
  if (!item || (!item["Pre-Trade Log"] && !item.pre_trade_log)) {
    console.error("No pre-trade log found for", ticker);
    return;
  }
  const text = item["Pre-Trade Log"] || item.pre_trade_log;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(() => {
      showToast(`✓ Copied ${ticker} Pre-Trade Log to Clipboard!`);
    }).catch(() => {
      _fallbackCopy(text, ticker);
    });
  } else {
    _fallbackCopy(text, ticker);
  }
}

function _fallbackCopy(text, ticker) {
  const ta = document.createElement("textarea");
  ta.value = text;
  document.body.appendChild(ta);
  ta.select();
  document.execCommand("copy");
  document.body.removeChild(ta);
  showToast(`✓ Copied ${ticker} Pre-Trade Log to Clipboard!`);
}

// ── Test Trade Execution Action ──
async function executeTestTrade() {
  const btn = document.getElementById("btnExecuteTestTrade");
  const ticker = document.getElementById("testTradeTicker")?.value || "SPY";
  const signal_type = document.getElementById("testTradeDirection")?.value || "bullish";

  if (btn) {
    btn.disabled = true;
    btn.textContent = "⏳ Placing Trade...";
  }

  showToast(`⚡ Submitting test order: ${ticker} ${signal_type.toUpperCase()}...`);

  try {
    const res = await fetch("/api/paper/test-trade", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ticker, signal_type })
    });
    const data = await res.json();
    if (data.ok) {
      showToast(`✅ Test Trade Placed: ${ticker} ${signal_type.toUpperCase()} filled!`);
      if (typeof fetchPaperData === "function") {
        await fetchPaperData();
      }
    } else {
      showToast(`❌ Trade Failed: ${data.error || 'Check server logs'}`);
    }
  } catch (err) {
    console.error("Test trade request failed:", err);
    showToast(`❌ Error: ${err.message}`);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = "⚡ Execute Test Trade";
    }
  }
}




