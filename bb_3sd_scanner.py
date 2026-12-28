"""
3-Standard-Deviation (3-SD) Bollinger Band Scanner
==================================================

Configurable scanner for detecting statistical 3-SD Bollinger Band touches and
pierces (Lower Band oversold/reversion watch, Upper Band overbought/extension watch,
or Both) with price/volume liquidity filters, optional volume spike & RSI filters,
and CLI / Telegram alert support.

Adjust defaults in `DEFAULT_BB_3SD_CONFIG` below or override via CLI flags,
function arguments (`config=...`), or the Watchlist Rules modal in the web UI.
"""

import argparse
import json
import os
import sys
from datetime import datetime

import numpy as np
import pandas as pd


# ==============================================================================
# 1. TOP-LEVEL CONFIGURABLE PARAMETERS (Adjust defaults or timeframe here)
# ==============================================================================
DEFAULT_BB_3SD_CONFIG = {
    # Core Bollinger Band parameters
    "length": 20,                  # SMA & Standard Deviation lookback period
    "mult": 2.5,                   # Standard deviation multiplier (2.5 = 2.5-SD)

    # Noise & Liquidity filters
    "min_price": 5.0,              # Minimum close price ($5.00+) to filter penny stocks
    "min_avg_volume": 500000,      # Minimum SMA(volume, length) liquidity threshold

    # Trigger selection
    "scan_mode": "both",           # "lower", "upper", or "both"
    "require_close_inside": False, # If True, require touch/pierce wick AND close back inside band

    # Optional Volume Spike filter
    "use_volume_spike": False,     # Require current bar volume >= avg_volume * vol_multiplier
    "vol_multiplier": 1.5,         # Relative volume multiplier when use_volume_spike=True

    # Optional RSI Momentum filter
    "use_rsi_filter": False,       # Toggle RSI(rsi_length) confirmation
    "rsi_length": 14,              # Wilder RSI lookback period
    "rsi_oversold": 30.0,          # Lower-band max RSI when use_rsi_filter=True
    "rsi_overbought": 70.0,        # Upper-band min RSI when use_rsi_filter=True
}

# Default timeframe settings used by the standalone CLI runner (1d daily bars by default)
DEFAULT_TIMEFRAME_INTERVAL = "1d"
DEFAULT_LOOKBACK_DAYS = 120


def _to_bool(val, default=False):
    if val is None:
        return default
    if isinstance(val, bool):
        return val
    if isinstance(val, (int, float)):
        return bool(val)
    s = str(val).strip().lower()
    if s in ("true", "1", "yes", "on"):
        return True
    if s in ("false", "0", "no", "off", ""):
        return False
    return default


def _to_int(val, default, min_val=None, max_val=None):
    try:
        out = int(float(val))
    except (TypeError, ValueError):
        out = default
    if min_val is not None:
        out = max(min_val, out)
    if max_val is not None:
        out = min(max_val, out)
    return out


def _to_float(val, default, min_val=None, max_val=None):
    try:
        out = float(val)
        if not np.isfinite(out):
            out = default
    except (TypeError, ValueError):
        out = default
    if min_val is not None:
        out = max(min_val, out)
    if max_val is not None:
        out = min(max_val, out)
    return out


def normalize_bb_config(overrides=None):
    """Merge partial overrides over DEFAULT_BB_3SD_CONFIG and clamp/validate values."""
    raw = dict(DEFAULT_BB_3SD_CONFIG)
    if isinstance(overrides, dict):
        for k, v in overrides.items():
            if k in raw and v is not None:
                raw[k] = v

    mode = str(raw.get("scan_mode", "both")).strip().lower()
    if mode not in ("lower", "upper", "both"):
        mode = "both"

    return {
        "length": _to_int(raw.get("length"), 20, min_val=2, max_val=250),
        "mult": round(_to_float(raw.get("mult"), 2.5, min_val=0.5, max_val=6.0), 2),
        "min_price": round(_to_float(raw.get("min_price"), 5.0, min_val=0.0, max_val=100000.0), 2),
        "min_avg_volume": _to_int(raw.get("min_avg_volume"), 500000, min_val=0, max_val=1_000_000_000),
        "scan_mode": mode,
        "require_close_inside": _to_bool(raw.get("require_close_inside"), False),
        "use_volume_spike": _to_bool(raw.get("use_volume_spike"), False),
        "vol_multiplier": round(_to_float(raw.get("vol_multiplier"), 1.5, min_val=0.5, max_val=20.0), 2),
        "use_rsi_filter": _to_bool(raw.get("use_rsi_filter"), False),
        "rsi_length": _to_int(raw.get("rsi_length"), 14, min_val=2, max_val=100),
        "rsi_oversold": round(_to_float(raw.get("rsi_oversold"), 30.0, min_val=1.0, max_val=99.0), 1),
        "rsi_overbought": round(_to_float(raw.get("rsi_overbought"), 70.0, min_val=1.0, max_val=99.0), 1),
    }


# ==============================================================================
# 2. CORE INDICATOR & BAND CALCULATIONS
# ==============================================================================
def compute_bb_3sd_indicators(df, length=20, mult=2.5, rsi_length=14):
    """
    Calculate Bollinger Bands (SMA basis ± mult * population SD), Volume SMA,
    and Wilder's RSI on a copy of `df`.

    Uses population standard deviation (ddof=0) to match standard Bollinger Bands
    and TradingView `ta.stdev`.
    """
    out = df.copy()
    close = out["Close"].astype(float)
    volume = out["Volume"].astype(float)

    basis = close.rolling(window=length, min_periods=length).mean()
    dev = close.rolling(window=length, min_periods=length).std(ddof=0)

    out["bb_basis"] = basis
    out["bb_dev"] = dev
    out["bb_upper"] = basis + (mult * dev)
    out["bb_lower"] = basis - (mult * dev)
    out["vol_sma"] = volume.rolling(window=length, min_periods=length).mean()

    # Wilder's RSI(rsi_length) with safe zero-loss handling
    delta = close.diff()
    gain = delta.clip(lower=0.0)
    loss = (-delta).clip(lower=0.0)
    avg_gain = gain.ewm(alpha=1.0 / rsi_length, adjust=False, min_periods=rsi_length).mean()
    avg_loss = loss.ewm(alpha=1.0 / rsi_length, adjust=False, min_periods=rsi_length).mean()

    rsi = pd.Series(np.nan, index=out.index, dtype=float)
    valid = avg_gain.notna() & avg_loss.notna()
    both_zero = valid & (avg_gain == 0.0) & (avg_loss == 0.0)
    zero_loss = valid & (avg_loss == 0.0) & (avg_gain > 0.0)
    normal = valid & (avg_loss > 0.0)

    rsi.loc[both_zero] = 50.0
    rsi.loc[zero_loss] = 100.0
    rs = avg_gain.loc[normal] / avg_loss.loc[normal]
    rsi.loc[normal] = 100.0 - (100.0 / (1.0 + rs))
    out["rsi"] = rsi

    return out


def _format_bar_timestamp(index_val):
    try:
        if hasattr(index_val, "strftime"):
            # Include time if intraday; date only if midnight daily bar
            if getattr(index_val, "hour", 0) == 0 and getattr(index_val, "minute", 0) == 0:
                return index_val.strftime("%Y-%m-%d")
            return index_val.strftime("%Y-%m-%d %H:%M")
        return str(index_val)[:16]
    except Exception:
        return datetime.now().strftime("%Y-%m-%d")


# ==============================================================================
# 3. SINGLE-TICKER SCAN & TRIGGER EVALUATION
# ==============================================================================
def analyze_3sd_bollinger_band(ticker, df, config=None, market_sentiment=None):
    """
    Evaluate the latest bar of `df` for 3-SD Bollinger Band touches/pierces
    and apply configured liquidity, volume spike, and RSI filters.

    Returns a dict containing both clean programmatic fields (`timestamp`,
    `ticker`, `close`, `upper_band`, `middle_band`, `lower_band`, `volume`,
    `triggered_condition`) and UI card fields, or None if not triggered.
    """
    cfg = normalize_bb_config(config)
    length = cfg["length"]
    mult = cfg["mult"]
    rsi_length = cfg["rsi_length"]

    if df is None or df.empty:
        return None
    required_cols = {"High", "Low", "Close", "Volume"}
    if not required_cols.issubset(set(df.columns)):
        return None
    min_bars = max(length, rsi_length + 1)
    if len(df) < min_bars:
        return None

    ind = compute_bb_3sd_indicators(df, length=length, mult=mult, rsi_length=rsi_length)
    last = ind.iloc[-1]

    close_px = float(last["Close"])
    high_px = float(last["High"])
    low_px = float(last["Low"])
    vol = float(last["Volume"])
    basis = float(last["bb_basis"]) if pd.notna(last["bb_basis"]) else np.nan
    dev = float(last["bb_dev"]) if pd.notna(last["bb_dev"]) else np.nan
    upper_band = float(last["bb_upper"]) if pd.notna(last["bb_upper"]) else np.nan
    lower_band = float(last["bb_lower"]) if pd.notna(last["bb_lower"]) else np.nan
    avg_vol = float(last["vol_sma"]) if pd.notna(last["vol_sma"]) else np.nan
    rsi_val = float(last["rsi"]) if pd.notna(last["rsi"]) else 50.0

    if not np.isfinite(basis) or not np.isfinite(dev) or not np.isfinite(avg_vol) or dev <= 0.0:
        return None

    # --- Noise & Liquidity Filters ---
    if close_px < cfg["min_price"]:
        return None
    if avg_vol < cfg["min_avg_volume"]:
        return None

    rvol = round(vol / avg_vol, 2) if avg_vol > 0 else 0.0
    if cfg["use_volume_spike"] and vol < (avg_vol * cfg["vol_multiplier"]):
        return None

    # --- Band Touch / Pierce Trigger Conditions ---
    lower_touch = (low_px <= lower_band) or (close_px < lower_band)
    upper_touch = (high_px >= upper_band) or (close_px > upper_band)

    if cfg["require_close_inside"]:
        lower_ok = lower_touch and (close_px >= lower_band)
        upper_ok = upper_touch and (close_px <= upper_band)
    else:
        lower_ok = lower_touch
        upper_ok = upper_touch

    # Apply scan_mode selection ("lower", "upper", "both")
    scan_mode = cfg["scan_mode"]
    if scan_mode == "lower":
        upper_ok = False
    elif scan_mode == "upper":
        lower_ok = False

    # Optional RSI momentum confirmation
    if cfg["use_rsi_filter"]:
        if lower_ok and rsi_val > cfg["rsi_oversold"]:
            lower_ok = False
        if upper_ok and rsi_val < cfg["rsi_overbought"]:
            upper_ok = False

    if not (lower_ok or upper_ok):
        return None

    # Resolve side if both extreme bands were touched on a single wide bar
    if lower_ok and upper_ok:
        band_side = "lower" if close_px < basis else "upper"
    elif lower_ok:
        band_side = "lower"
    else:
        band_side = "upper"

    is_long = band_side == "lower"
    z_score = round((close_px - basis) / dev, 2)
    band_width = upper_band - lower_band
    bb_pct = round(((close_px - lower_band) / band_width) * 100.0, 1) if band_width > 0 else 50.0

    if is_long:
        direction = "Bullish"
        setup_type = f"Lower {mult:g}-SD BB Reversion"
        if close_px < lower_band:
            triggered_condition = f"Lower {mult:g}-SD Pierce (Close < Lower)"
        elif cfg["require_close_inside"]:
            triggered_condition = f"Lower {mult:g}-SD Rejection (Close Inside)"
        else:
            triggered_condition = f"Lower {mult:g}-SD Touch (Low <= Lower)"
        entry_px = round(close_px, 2)
        profit_target_px = round(basis, 2)
        stop_loss_px = round(max(0.01, low_px - (0.5 * dev)), 2)
    else:
        direction = "Bearish"
        setup_type = f"Upper {mult:g}-SD BB Extension"
        if close_px > upper_band:
            triggered_condition = f"Upper {mult:g}-SD Pierce (Close > Upper)"
        elif cfg["require_close_inside"]:
            triggered_condition = f"Upper {mult:g}-SD Rejection (Close Inside)"
        else:
            triggered_condition = f"Upper {mult:g}-SD Touch (High >= Upper)"
        entry_px = round(close_px, 2)
        profit_target_px = round(basis, 2)
        stop_loss_px = round(high_px + (0.5 * dev), 2)

    # Conviction scoring
    score = 14
    closed_outside = (close_px < lower_band) if is_long else (close_px > upper_band)
    if closed_outside:
        score += 3
    if abs(z_score) >= (mult + 0.2):
        score += 2
    if rvol >= cfg["vol_multiplier"]:
        score += 3
    if (is_long and rsi_val <= cfg["rsi_oversold"]) or (not is_long and rsi_val >= cfg["rsi_overbought"]):
        score += 3
    if market_sentiment and isinstance(market_sentiment, dict):
        if bool(market_sentiment.get("is_bullish")) == is_long:
            score += 2

    grade = "A+" if score >= 20 else ("A" if score >= 17 else "B")

    # Company & sector enrichment (optional local lookup)
    comp_name = ticker
    try:
        from premarket_movers import COMPANY_NAMES
        comp_name = COMPANY_NAMES.get(ticker, ticker)
    except Exception:
        pass

    sector = "Equities"
    try:
        from reversal_scanner import SECTOR_MAP
        sector = SECTOR_MAP.get(ticker, "Equities")
    except Exception:
        pass

    bar_ts = _format_bar_timestamp(ind.index[-1])
    tech_trend = f"Oversold (< -{mult:g}σ)" if is_long else f"Overbought (> +{mult:g}σ)"
    sent_align = "Neutral / Mean Reversion"
    if market_sentiment and isinstance(market_sentiment, dict):
        mkt_bull = bool(market_sentiment.get("is_bullish"))
        sent_align = "Bullish Aligned" if (mkt_bull and is_long) else ("Bearish Aligned" if (not mkt_bull and not is_long) else "Counter-Trend")

    signal_pills = [
        triggered_condition,
        f"Z-Score {z_score:+.2f}σ",
        f"SMA({length}) ${basis:.2f}",
    ]
    if rvol >= cfg["vol_multiplier"]:
        signal_pills.append(f"Vol Spike {rvol:.1f}x")
    if (is_long and rsi_val <= cfg["rsi_oversold"]) or (not is_long and rsi_val >= cfg["rsi_overbought"]):
        signal_pills.append(f"RSI({rsi_length}) {rsi_val:.1f}")

    bull_str = " | ".join(signal_pills) if is_long else "—"
    bear_str = " | ".join(signal_pills) if not is_long else "—"

    pre_trade_log = (
        "================================================================================\n"
        f"                 {mult:g}-SD BOLLINGER BAND SCANNER EXECUTION LOG\n"
        "================================================================================\n"
        f"TICKER:              {ticker} ({comp_name})\n"
        f"BAR TIMESTAMP:       {bar_ts}\n"
        f"TRIGGER:             {triggered_condition} [{direction}]\n"
        f"BANDS ({length}, {mult:g}σ):      Upper ${upper_band:.2f} | Mid ${basis:.2f} | Lower ${lower_band:.2f}\n"
        f"PRICE / Z-SCORE:     ${close_px:.2f} (Z = {z_score:+.2f}σ | BB% = {bb_pct:.1f}%)\n"
        f"LIQUIDITY / RSI:     Vol {int(vol):,} | AvgVol {int(avg_vol):,} ({rvol:.2f}x) | RSI({rsi_length}) {rsi_val:.1f}\n"
        f"REVERSION PLAN:      Entry ${entry_px:.2f} | Stop ${stop_loss_px:.2f} | Mean Target (SMA) ${profit_target_px:.2f}\n"
        "================================================================================"
    )

    return {
        # Snake-case output fields matching CLI/API spec
        "timestamp": bar_ts,
        "ticker": ticker,
        "close": round(close_px, 2),
        "upper_band": round(upper_band, 2),
        "middle_band": round(basis, 2),
        "lower_band": round(lower_band, 2),
        "volume": int(vol),
        "avg_volume": int(avg_vol),
        "rvol": rvol,
        "rsi": round(rsi_val, 1),
        "z_score": z_score,
        "triggered_condition": triggered_condition,
        "band_side": band_side,

        # Web UI / card-compatible fields
        "Is_3SD_BB": True,
        "Ticker": ticker,
        "Company": comp_name,
        "Sector": sector,
        "Setup Type": setup_type,
        "Direction": direction,
        "Grade": grade,
        "Score": score,
        "Last Price": round(close_px, 2),
        "Volume": int(vol),
        "Avg Volume": int(avg_vol),
        "RVOL": rvol,
        "RSI": round(rsi_val, 1),
        "RSI Length": rsi_length,
        "BB Upper": round(upper_band, 2),
        "BB Middle": round(basis, 2),
        "BB Lower": round(lower_band, 2),
        "BB Length": length,
        "BB Mult": mult,
        "BB_Pct": bb_pct,
        "Z_Score": z_score,
        "Band Trigger": triggered_condition,
        "Band Side": band_side,
        "Bar Timestamp": bar_ts,
        "Bullish Signals": bull_str,
        "Bearish Signals": bear_str,
        "Patterns": f"{triggered_condition} | Z {z_score:+.2f}σ",
        "Entry": entry_px,
        "Stop Loss": stop_loss_px,
        "Profit Target": profit_target_px,
        "Technical Trend": tech_trend,
        "Sentiment Alignment": sent_align,
        "Pre-Trade Log": pre_trade_log,
        "pre_trade_log": pre_trade_log,
        "Setup Time": bar_ts,
    }


# ==============================================================================
# 4. BATCH SCANNER & TELEGRAM ALERT / CLI SUPPORT
# ==============================================================================
def scan_tickers_3sd_bb(tickers, config=None, interval=DEFAULT_TIMEFRAME_INTERVAL, days=DEFAULT_LOOKBACK_DAYS):
    """Fetch OHLCV history concurrently and scan `tickers` for 3-SD BB triggers."""
    cfg = normalize_bb_config(config)
    clean_tickers = [str(t).strip().upper() for t in (tickers or []) if str(t).strip()]
    if not clean_tickers:
        return []

    candle_data = {}
    try:
        from reversal_scanner import fetch_batch_concurrent
        candle_data = fetch_batch_concurrent(
            clean_tickers,
            days=max(days, cfg["length"] * 4),
            max_workers=20,
            delay=0.01,
            interval=interval,
            includePrePost="false",
        )
    except Exception as e:
        print(f"[3-SD BB] fetch_batch_concurrent fallback ({e})")
        try:
            import yfinance as yf
            for sym in clean_tickers:
                df_yf = yf.download(sym, period=f"{max(days, cfg['length'] * 4)}d", interval=interval, progress=False)
                if df_yf is not None and not df_yf.empty:
                    if isinstance(df_yf.columns, pd.MultiIndex):
                        df_yf.columns = df_yf.columns.get_level_values(0)
                    candle_data[sym] = df_yf
        except Exception as yf_err:
            print(f"[3-SD BB] yfinance fallback failed: {yf_err}")

    results = []
    for sym in clean_tickers:
        df = candle_data.get(sym)
        hit = analyze_3sd_bollinger_band(sym, df, config=cfg)
        if hit:
            results.append(hit)

    results.sort(key=lambda r: (r.get("Score", 0), abs(r.get("z_score", 0.0))), reverse=True)
    return results


def format_alert_message(results, config=None):
    """Format 3-SD BB scan results into a clean HTML Telegram alert."""
    cfg = normalize_bb_config(config)
    lines = [
        f"🎯 <b>3-SD BOLLINGER BAND SCAN ({cfg['length']} SMA ± {cfg['mult']:g}σ)</b>",
        f"<i>Mode: {cfg['scan_mode'].upper()} | Min Price: ${cfg['min_price']:.2f} | Min Avg Vol: {cfg['min_avg_volume']:,}</i>",
        "",
    ]
    for r in results[:15]:
        icon = "🟢" if r["band_side"] == "lower" else "🔴"
        lines.append(
            f"{icon} <b>{r['ticker']}</b> ${r['close']:.2f} ({r['z_score']:+.2f}σ) — {r['triggered_condition']}\n"
            f"   Mid: ${r['middle_band']:.2f} | Low: ${r['lower_band']:.2f} | High: ${r['upper_band']:.2f} | "
            f"Vol: {r['volume']:,} ({r['rvol']:.1f}x) | RSI: {r['rsi']:.1f}"
        )
    if len(results) > 15:
        lines.append(f"\n<i>...and {len(results) - 15} more tickers matched.</i>")
    return "\n".join(lines)


def send_3sd_telegram_alert(results, config=None):
    """Send 3-SD BB scan matches via existing Telegram notifier when results exist."""
    if not results:
        return False
    try:
        from indicator_bot import send_telegram_notification
        return bool(send_telegram_notification(format_alert_message(results, config)))
    except Exception as e:
        print(f"[3-SD BB] Telegram alert error: {e}")
        return False


def _load_default_watchlist():
    bot_paths = [
        os.path.join(os.getenv("SCAN_DATA_DIR", os.path.dirname(__file__)), "top50_stocks.json"),
        os.path.join(os.path.dirname(__file__), "top50_stocks.json"),
    ]
    for p in bot_paths:
        if os.path.exists(p):
            try:
                with open(p, "r") as f:
                    data = json.load(f)
                if isinstance(data, list) and data:
                    seen = set()
                    out = []
                    for item in data:
                        if isinstance(item, dict) and item.get("ticker"):
                            sym = str(item["ticker"]).strip().upper()
                            if sym and sym not in seen:
                                seen.add(sym)
                                out.append(sym)
                    if out:
                        return out
            except Exception:
                pass
    wl_paths = [
        os.path.join(os.getenv("SCAN_DATA_DIR", os.path.dirname(__file__)), "watchlist.json"),
        os.path.join(os.path.dirname(__file__), "watchlist.json"),
    ]
    for p in wl_paths:
        if os.path.exists(p):
            try:
                with open(p, "r") as f:
                    data = json.load(f)
                if isinstance(data, list) and data:
                    return data
            except Exception:
                pass
    return ["AAPL", "MSFT", "NVDA", "AMD", "TSLA", "META", "AMZN", "GOOGL", "SPY", "QQQ"]


def main():
    parser = argparse.ArgumentParser(description="3-SD Bollinger Band Scanner")
    parser.add_argument("--tickers", nargs="*", help="Tickers to scan (defaults to watchlist.json)")
    parser.add_argument("--length", type=int, default=DEFAULT_BB_3SD_CONFIG["length"], help="BB SMA/SD length (default: 20)")
    parser.add_argument("--mult", type=float, default=DEFAULT_BB_3SD_CONFIG["mult"], help="SD multiplier (default: 2.5)")
    parser.add_argument("--min-price", type=float, default=DEFAULT_BB_3SD_CONFIG["min_price"], help="Min close price (default: 5.0)")
    parser.add_argument("--min-avg-volume", type=int, default=DEFAULT_BB_3SD_CONFIG["min_avg_volume"], help="Min SMA(volume) (default: 500000)")
    parser.add_argument("--scan-mode", choices=["lower", "upper", "both"], default=DEFAULT_BB_3SD_CONFIG["scan_mode"])
    parser.add_argument("--require-close-inside", action="store_true", help="Require touch/pierce wick and close back inside band")
    parser.add_argument("--use-volume-spike", action="store_true", help="Require volume >= avg_volume * vol_multiplier")
    parser.add_argument("--vol-multiplier", type=float, default=DEFAULT_BB_3SD_CONFIG["vol_multiplier"])
    parser.add_argument("--use-rsi-filter", action="store_true", help="Require RSI <= 30 (lower) or RSI >= 70 (upper)")
    parser.add_argument("--rsi-length", type=int, default=DEFAULT_BB_3SD_CONFIG["rsi_length"])
    parser.add_argument("--interval", default=DEFAULT_TIMEFRAME_INTERVAL, help="Candle interval (default: 1d)")
    parser.add_argument("--days", type=int, default=DEFAULT_LOOKBACK_DAYS, help="Lookback calendar/trading days (default: 120)")
    parser.add_argument("--json", action="store_true", help="Output JSON instead of table")
    parser.add_argument("--alert", action="store_true", help="Send matches to Telegram")
    args = parser.parse_args()

    cfg = normalize_bb_config({
        "length": args.length,
        "mult": args.mult,
        "min_price": args.min_price,
        "min_avg_volume": args.min_avg_volume,
        "scan_mode": args.scan_mode,
        "require_close_inside": args.require_close_inside,
        "use_volume_spike": args.use_volume_spike,
        "vol_multiplier": args.vol_multiplier,
        "use_rsi_filter": args.use_rsi_filter,
        "rsi_length": args.rsi_length,
    })

    tickers = args.tickers if args.tickers else _load_default_watchlist()
    results = scan_tickers_3sd_bb(tickers, config=cfg, interval=args.interval, days=args.days)

    if args.json:
        out_rows = [
            {
                "timestamp": r["timestamp"],
                "ticker": r["ticker"],
                "close": r["close"],
                "upper_band": r["upper_band"],
                "middle_band": r["middle_band"],
                "lower_band": r["lower_band"],
                "volume": r["volume"],
                "triggered_condition": r["triggered_condition"],
                "rsi": r["rsi"],
                "z_score": r["z_score"],
            }
            for r in results
        ]
        print(json.dumps(out_rows, indent=2))
    else:
        print(f"\n3-SD Bollinger Band Scan ({len(results)} matches / {len(tickers)} tickers) | Config: {cfg}")
        if not results:
            print("  No tickers matched the criteria.")
        else:
            header = f"{'TIME':<16} {'TICKER':<7} {'CLOSE':>9} {'LOWER':>9} {'MID':>9} {'UPPER':>9} {'VOLUME':>11} {'CONDITION'}"
            print(header)
            print("-" * len(header))
            for r in results:
                print(
                    f"{r['timestamp']:<16} {r['ticker']:<7} "
                    f"${r['close']:>8.2f} ${r['lower_band']:>8.2f} ${r['middle_band']:>8.2f} ${r['upper_band']:>8.2f} "
                    f"{r['volume']:>11,} {r['triggered_condition']}"
                )

    if args.alert and results:
        ok = send_3sd_telegram_alert(results, config=cfg)
        print(f"\nTelegram alert sent: {ok}")


if __name__ == "__main__":
    sys.exit(main())
