import os
import sys

# Ensure process runs in script's directory so config/tokens are found
_APP_DIR = os.path.dirname(os.path.abspath(__file__))
os.chdir(_APP_DIR)
sys.path.insert(0, _APP_DIR)

import pandas as pd
import numpy as np
from flask import Flask, jsonify, send_from_directory, request
from flask_cors import CORS
from reversal_scanner import (
    three_sigma_full_market_scan,
    two_sigma_full_market_scan,
    fifty_two_week_reversal_scan,
    rsi_divergence_full_market_scan,
    options_directional_exhaustion_scan,
    tight_spread_options_scan,
    watchlist_scan,
    intraday_retest_scan,
    options_watchlist_scan,
    unusual_options_full_market_scan,
    scan_progress, _reset_progress,
    get_market_sentiment
)
from bb_3sd_scanner import DEFAULT_BB_3SD_CONFIG, normalize_bb_config
from datetime import datetime, timedelta
import time
import socket
import threading
import json
import os
import traceback
import pytz

def get_ny_timezone():
    try:
        from zoneinfo import ZoneInfo
        return ZoneInfo("America/New_York")
    except Exception:
        return pytz.timezone("America/New_York")

app = Flask(__name__, static_folder="static", static_url_path="")
app.config["SEND_FILE_MAX_AGE_DEFAULT"] = 0  # No browser caching of static files
CORS(app)

@app.after_request
def add_header(r):
    """Disable caching for all dynamic API responses."""
    if request.path.startswith("/api/"):
        r.headers["Cache-Control"] = "no-cache, no-store, must-revalidate, public, max-age=0"
        r.headers["Pragma"] = "no-cache"
        r.headers["Expires"] = "0"
    return r

# ── Start 3-Sigma Background Alerting Bot ──────────────────────────────
# Skip bot thread in web container when a dedicated indicator_bot container handles it
_skip_bot = os.environ.get("SKIP_BOT_THREAD", "").lower() in ("1", "true", "yes")
if _skip_bot:
    print("[STARTUP] SKIP_BOT_THREAD is set — bot thread handled by dedicated container")
else:
    try:
        from indicator_bot import start_bot_thread
        start_bot_thread()
    except Exception as e:
        print(f"Error starting background indicator bot: {e}")

try:
    from daily_movers import start_movers_background_watcher
    start_movers_background_watcher()
except Exception as e:
    print(f"Error starting daily movers background watcher: {e}")

try:
    from premarket_movers import start_premarket_background_watcher
    start_premarket_background_watcher()
except Exception as e:
    print(f"Error starting premarket movers background watcher: {e}")

# ── Scan Persistence ───────────────────────────────────────────────────
# Use SCAN_DATA_DIR env var for Docker volume persistence; falls back to app directory for local dev
SCAN_DATA_DIR = os.environ.get("SCAN_DATA_DIR", os.path.dirname(__file__))
os.makedirs(SCAN_DATA_DIR, exist_ok=True)

THREE_SIGMA_RESULTS_FILE = os.path.join(SCAN_DATA_DIR, "last_3sigma_scan.json")
TWO_SIGMA_RESULTS_FILE = os.path.join(SCAN_DATA_DIR, "last_2sigma_scan.json")
FIFTY_TWO_WEEK_RESULTS_FILE = os.path.join(SCAN_DATA_DIR, "last_52w_scan.json")
RSIDIV_RESULTS_FILE = os.path.join(SCAN_DATA_DIR, "last_rsidiv_scan.json")
OPTIONS_RESULTS_FILE = os.path.join(SCAN_DATA_DIR, "last_options_scan.json")
OPTIONS_SPREADS_RESULTS_FILE = os.path.join(SCAN_DATA_DIR, "last_options_spreads_scan.json")
WATCHLIST_FILE = os.path.join(SCAN_DATA_DIR, "watchlist.json")
WATCHLIST_RESULTS_FILE = os.path.join(SCAN_DATA_DIR, "last_watchlist_scan.json")
WATCHLIST_BB_CONFIG_FILE = os.path.join(SCAN_DATA_DIR, "watchlist_bb_config.json")
OPTIONS_WATCHLIST_RESULTS_FILE = os.path.join(SCAN_DATA_DIR, "last_options_watchlist_scan.json")
UNUSUAL_OPTIONS_RESULTS_FILE = os.path.join(SCAN_DATA_DIR, "last_unusual_options_scan.json")
TOP_50_RESULTS_FILE = os.path.join(SCAN_DATA_DIR, "last_top50_scan.json")
TOP_50_STOCKS_FILE = os.path.join(SCAN_DATA_DIR, "top50_stocks.json")
INTRADAY_RETEST_RESULTS_FILE = os.path.join(SCAN_DATA_DIR, "last_intraday_retest_scan.json")

def load_top50_stocks():
    """Load top 50 / bot tickers with rank, ticker, and company name."""
    scan_dir_path = os.path.join(SCAN_DATA_DIR, "top50_stocks.json")
    base_dir_path = os.path.join(os.path.dirname(__file__), "top50_stocks.json")
    target = scan_dir_path if os.path.exists(scan_dir_path) else base_dir_path
    if os.path.exists(target):
        try:
            with open(target, "r") as f:
                data = json.load(f)
                if isinstance(data, list) and len(data) > 0:
                    return data
        except Exception as e:
            print(f"Error loading bot tickers from {target}: {e}")
    return []

def save_top50_stocks(stocks):
    """Save bot tickers list to disk in SCAN_DATA_DIR and base dir."""
    paths = [os.path.join(SCAN_DATA_DIR, "top50_stocks.json")]
    base = os.path.join(os.path.dirname(__file__), "top50_stocks.json")
    if os.path.abspath(base) != os.path.abspath(paths[0]):
        paths.append(base)
    for p in paths:
        try:
            os.makedirs(os.path.dirname(p), exist_ok=True)
            with open(p, "w") as f:
                json.dump(stocks, f, indent=2)
        except Exception as e:
            print(f"Error saving bot tickers to {p}: {e}")

def load_top50_tickers():
    """Return deduplicated uppercase list of Bot Tickers (source of truth for all scanner tabs)."""
    stocks = load_top50_stocks()
    seen = set()
    out = []
    for s in stocks:
        if isinstance(s, dict) and s.get("ticker"):
            sym = str(s["ticker"]).strip().upper()
            if sym and sym not in seen:
                seen.add(sym)
                out.append(sym)
    return out

DEFAULT_WATCHLIST = ["AAPL", "MSFT", "TSLA", "AMZN", "GOOGL", "META", "NVDA", "NFLX", "AMD", "SPY", "QQQ"]

def load_watchlist():
    """Load watchlist from file, or use default."""
    if os.path.exists(WATCHLIST_FILE):
        try:
            with open(WATCHLIST_FILE, "r") as f:
                data = json.load(f)
                if isinstance(data, list) and len(data) > 0:
                    return data
        except Exception:
            pass
    # Fallback to repo root watchlist.json
    base_file = os.path.join(os.path.dirname(__file__), "watchlist.json")
    if os.path.exists(base_file):
        try:
            with open(base_file, "r") as f:
                data = json.load(f)
                if isinstance(data, list) and len(data) > 0:
                    # Save to SCAN_DATA_DIR for persistence
                    try:
                        with open(WATCHLIST_FILE, "w") as out:
                            json.dump(data, out, indent=2)
                    except Exception:
                        pass
                    return data
        except Exception:
            pass
    return DEFAULT_WATCHLIST[:]

def save_watchlist(tickers):
    """Save watchlist to file."""
    try:
        with open(WATCHLIST_FILE, "w") as f:
            json.dump(tickers, f, indent=2)
    except Exception as e:
        print(f"Failed to save watchlist to {WATCHLIST_FILE}: {e}")

user_watchlist = load_watchlist()

def load_watchlist_bb_config():
    """Load persisted 3-SD Bollinger Band config for Watchlist scans."""
    if os.path.exists(WATCHLIST_BB_CONFIG_FILE):
        try:
            with open(WATCHLIST_BB_CONFIG_FILE, "r") as f:
                data = json.load(f)
            return normalize_bb_config(data)
        except Exception:
            pass
    return normalize_bb_config()

def save_watchlist_bb_config(cfg):
    """Persist normalized 3-SD Bollinger Band config to disk."""
    norm = normalize_bb_config(cfg)
    try:
        os.makedirs(os.path.dirname(WATCHLIST_BB_CONFIG_FILE), exist_ok=True)
        with open(WATCHLIST_BB_CONFIG_FILE, "w") as f:
            json.dump(norm, f, indent=2)
    except Exception as e:
        print(f"Failed to save 3-SD BB config to {WATCHLIST_BB_CONFIG_FILE}: {e}")
    return norm

def load_last_scan(filepath=THREE_SIGMA_RESULTS_FILE):
    """Load the last scan results from file."""
    if not filepath:
        return None
    filename = os.path.basename(filepath)
    # Check the configured path first, then fallbacks for backward compatibility
    paths_to_check = [
        filepath,
        os.path.join(SCAN_DATA_DIR, filename),
        os.path.join(os.path.dirname(__file__), filename),
    ]
    for p in paths_to_check:
        if os.path.exists(p):
            try:
                with open(p, "r") as f:
                    data = json.load(f)
                    if data and isinstance(data, dict) and data.get("ok") and data.get("results") is not None:
                        return data
            except Exception as e:
                print(f"Error loading scan file {p}: {e}")
    return None

def sanitize_for_json(obj):
    """Recursively convert timestamps, numpy types, and non-serializable objects for JSON."""
    if isinstance(obj, (datetime, pd.Timestamp)):
        return obj.isoformat()
    elif isinstance(obj, (np.integer, np.int64, np.int32)):
        return int(obj)
    elif isinstance(obj, (np.floating, np.float64, np.float32)):
        return float(obj)
    elif isinstance(obj, np.ndarray):
        return obj.tolist()
    elif isinstance(obj, dict):
        return {str(k): sanitize_for_json(v) for k, v in obj.items()}
    elif isinstance(obj, (list, tuple)):
        return [sanitize_for_json(x) for x in obj]
    elif pd.isna(obj):
        return None
    return obj

def save_last_scan(data, filepath=THREE_SIGMA_RESULTS_FILE):
    """Save the scan results to file for persistence."""
    data = sanitize_for_json(data)
    try:
        with open(filepath, "w") as f:
            json.dump(data, f, indent=2)
    except Exception as e:
        print(f"Failed to save scan results to {filepath}: {e}")

# Track whether a scan is in progress (using unified system lock)
from reversal_scanner import acquire_scan_lock, release_scan_lock
_scan_lock = threading.Lock()
_scan_running = False

def _acquire_scan(owner="WebApp"):
    global _scan_running
    with _scan_lock:
        if _scan_running or not acquire_scan_lock(owner):
            return False
        _scan_running = True
        return True

def _release_scan():
    global _scan_running
    with _scan_lock:
        _scan_running = False
    release_scan_lock()

# Reset scan state only on clean boot; do not overwrite a recently completed 'done' state
try:
    current_p = scan_progress.read()
    if current_p.get("status") != "done":
        _release_scan()
        _reset_progress("idle")
except Exception:
    _release_scan()
    _reset_progress("idle")

# ── Static files ─────────────────────────────────────────────────────

@app.route("/")
def index():
    return send_from_directory("static", "index.html")



# ── API: Check scan progress ────────────────────────────────────────

@app.route("/api/scan/progress", methods=["GET"])
def scan_full_progress():
    """Return current progress of the scan (reads from shared file)."""
    return jsonify(scan_progress.read())


@app.route("/api/scan/cancel", methods=["POST"])
def scan_cancel():
    """Force-cancel any stuck/zombie scan and reset the lock."""
    _release_scan()
    _reset_progress()
    scan_progress["status"] = "idle"
    return jsonify({"ok": True, "message": "Scan cancelled and lock released"})


# ── API: 3-Sigma Scans (async) ──────────────────────────────────────

def _scan_conflict_response():
    return jsonify({"ok": False, "error": "A scan is already running. Please wait for it to complete."}), 409

@app.route("/api/scan/3sigma", methods=["POST"])
def scan_3sigma():
    """Start a full market 3-sigma scan in the background."""
    if not _acquire_scan("3Sigma-User"):
        return _scan_conflict_response()
    _reset_progress(status="running", mode="3sigma")
    scan_progress["phase_label"] = "Initiating scan..."

    req_data = request.get_json(silent=True) or {}
    extended_hours = req_data.get("extended_hours", False)

    def _run():
        try:
            et_tz = get_ny_timezone()
            df = three_sigma_full_market_scan(extended_hours=extended_hours)
            results_data = {
                "ok": True,
                "mode": "3sigma",
                "timestamp": datetime.now(et_tz).strftime("%b %d, %Y  %I:%M %p"),
                "count": len(df) if not df.empty else 0,
                "results": df.to_dict(orient="records") if not df.empty else [],
            }
            app.config["LAST_3SIGMA_RESULTS"] = results_data
            save_last_scan(results_data, THREE_SIGMA_RESULTS_FILE)
            scan_progress["status"] = "done"
        except Exception as e:
            import traceback
            traceback.print_exc()
            app.config["LAST_3SIGMA_RESULTS"] = {"ok": False, "error": str(e), "traceback": traceback.format_exc()}
            scan_progress["status"] = "error"
            scan_progress["phase_label"] = traceback.format_exc()
        finally:
            _release_scan()

    threading.Thread(target=_run, daemon=False).start()
    return jsonify({"ok": True, "message": "3-Sigma scan started"})

@app.route("/api/scan/3sigma/results", methods=["GET"])
def scan_3sigma_results():
    results = app.config.get("LAST_3SIGMA_RESULTS")
    if results is None:
        results = load_last_scan(THREE_SIGMA_RESULTS_FILE)
        if results:
            app.config["LAST_3SIGMA_RESULTS"] = results
    if results is None:
        return jsonify({"ok": False, "error": "No scan results available"}), 404
    return jsonify(results)

# ── API: Options Extreme Scan (async) ───────────────────────────────

@app.route("/api/scan/options", methods=["POST"])
def scan_options():
    """Start an Options setup scan on custom watchlist tickers in the background."""
    if not _acquire_scan("Options-User"):
        return _scan_conflict_response()
    _reset_progress(status="running", mode="options")
    scan_progress["phase_label"] = "Initiating Watchlist Options scan..."

    req_data = request.get_json(silent=True) or {}
    extended_hours = req_data.get("extended_hours", False)

    def _run():
        try:
            et_tz = get_ny_timezone()
            bot_tickers = load_top50_tickers()
            df = options_watchlist_scan(bot_tickers, extended_hours=extended_hours)
            results_data = {
                "ok": True,
                "mode": "options",
                "timestamp": datetime.now(et_tz).strftime("%b %d, %Y  %I:%M %p"),
                "count": len(df) if not df.empty else 0,
                "tickers_scanned": len(bot_tickers),
                "results": df.to_dict(orient="records") if not df.empty else [],
            }
            app.config["LAST_OPTIONS_RESULTS"] = results_data
            save_last_scan(results_data, OPTIONS_RESULTS_FILE)
            scan_progress["status"] = "done"
        except Exception as e:
            import traceback
            traceback.print_exc()
            app.config["LAST_OPTIONS_RESULTS"] = {"ok": False, "error": str(e), "traceback": traceback.format_exc()}
            scan_progress["status"] = "error"
            scan_progress["phase_label"] = traceback.format_exc()
        finally:
            _release_scan()

    threading.Thread(target=_run, daemon=False).start()
    return jsonify({"ok": True, "message": "Options watchlist scan started"})

@app.route("/api/scan/options/results", methods=["GET"])
def scan_options_results():
    results = app.config.get("LAST_OPTIONS_RESULTS")
    if results is None:
        results = load_last_scan(OPTIONS_RESULTS_FILE)
        if results:
            app.config["LAST_OPTIONS_RESULTS"] = results
    if results is None:
        return jsonify({"ok": False, "error": "No scan results available"}), 404
    return jsonify(results)


@app.route("/api/scan/options/tight_spreads", methods=["POST"])
def scan_options_tight_spreads():
    """Start a Tightest Bid-Ask Spread Options scan in the background."""
    if not _acquire_scan("OptionsSpreads-User"):
        return _scan_conflict_response()
    _reset_progress(status="running", mode="options_spreads")
    scan_progress["phase_label"] = "Initiating Tight Spreads Options scan..."

    req_data = request.get_json(silent=True) or {}
    use_watchlist = req_data.get("use_watchlist", True)

    def _run():
        try:
            et_tz = get_ny_timezone()
            bot_tickers = load_top50_tickers()
            df = tight_spread_options_scan(tickers=bot_tickers)
            if not df.empty and bot_tickers:
                df = df[df["Ticker"].isin(bot_tickers)]
            results_data = {
                "ok": True,
                "mode": "options_spreads",
                "timestamp": datetime.now(et_tz).strftime("%b %d, %Y  %I:%M %p"),
                "count": len(df) if not df.empty else 0,
                "tickers_scanned": len(bot_tickers),
                "results": df.to_dict(orient="records") if not df.empty else [],
            }
            app.config["LAST_OPTIONS_SPREADS_RESULTS"] = results_data
            save_last_scan(results_data, OPTIONS_SPREADS_RESULTS_FILE)
            scan_progress["status"] = "done"
        except Exception as e:
            import traceback
            traceback.print_exc()
            app.config["LAST_OPTIONS_SPREADS_RESULTS"] = {"ok": False, "error": str(e), "traceback": traceback.format_exc()}
            scan_progress["status"] = "error"
            scan_progress["phase_label"] = traceback.format_exc()
        finally:
            _release_scan()

    threading.Thread(target=_run, daemon=False).start()
    return jsonify({"ok": True, "message": "Tight Spreads Options scan started"})


@app.route("/api/scan/options/tight_spreads/results", methods=["GET"])
def scan_options_tight_spreads_results():
    results = app.config.get("LAST_OPTIONS_SPREADS_RESULTS")
    if results is None:
        results = load_last_scan(OPTIONS_SPREADS_RESULTS_FILE)
        if results:
            app.config["LAST_OPTIONS_SPREADS_RESULTS"] = results
    if results is None:
        return jsonify({"ok": False, "error": "No scan results available"}), 404
    return jsonify(results)



# Helper function to get fresh scan results from disk (bypasses multi-worker Gunicorn memory caching)
def get_fresh_scan_results(config_key, filepath):
    disk_data = load_last_scan(filepath)
    if disk_data and isinstance(disk_data, dict) and disk_data.get("ok"):
        app.config[config_key] = disk_data
        return disk_data
    mem_data = app.config.get(config_key)
    if mem_data and isinstance(mem_data, dict):
        return mem_data
    return None

# ── API: 2-Sigma Scans (async) ──────────────────────────────────────

@app.route("/api/scan/2sigma", methods=["POST"])
def scan_2sigma():
    """Start a full market 2-sigma scan in the background."""
    if not _acquire_scan("2Sigma-User"):
        return _scan_conflict_response()
    _reset_progress(status="running", mode="2sigma")
    scan_progress["phase_label"] = "Initiating scan..."

    req_data = request.get_json(silent=True) or {}
    extended_hours = req_data.get("extended_hours", False)

    def _run():
        try:
            et_tz = get_ny_timezone()
            df = two_sigma_full_market_scan(extended_hours=extended_hours)
            results_data = {
                "ok": True,
                "mode": "2sigma",
                "timestamp": datetime.now(et_tz).strftime("%b %d, %Y  %I:%M %p"),
                "count": len(df) if not df.empty else 0,
                "results": df.to_dict(orient="records") if not df.empty else [],
            }
            app.config["LAST_2SIGMA_RESULTS"] = results_data
            save_last_scan(results_data, TWO_SIGMA_RESULTS_FILE)
            scan_progress["status"] = "done"
            scan_progress["mode"] = "2sigma"
        except Exception as e:
            import traceback
            traceback.print_exc()
            app.config["LAST_2SIGMA_RESULTS"] = {"ok": False, "error": str(e), "traceback": traceback.format_exc()}
            scan_progress["status"] = "error"
            scan_progress["phase_label"] = traceback.format_exc()
        finally:
            _release_scan()

    threading.Thread(target=_run, daemon=False).start()
    return jsonify({"ok": True, "message": "2-Sigma scan started"})

@app.route("/api/scan/2sigma/results", methods=["GET"])
def scan_2sigma_results():
    results = get_fresh_scan_results("LAST_2SIGMA_RESULTS", TWO_SIGMA_RESULTS_FILE)
    if results is None:
        return jsonify({"ok": False, "error": "No scan results available"}), 404
    return jsonify(results)

# ── API: 52-Week Reversal Scans (async) ─────────────────────────────

@app.route("/api/scan/52w", methods=["POST"])
def scan_52w():
    """Start a 52-week high/low reversal scan in the background."""
    if not _acquire_scan("52W-User"):
        return _scan_conflict_response()
    _reset_progress(status="running", mode="52w")
    scan_progress["phase_label"] = "Initiating scan..."

    req_data = request.get_json(silent=True) or {}
    extended_hours = req_data.get("extended_hours", False)

    def _run():
        try:
            et_tz = get_ny_timezone()
            df = fifty_two_week_reversal_scan(extended_hours=extended_hours)
            results_data = {
                "ok": True,
                "mode": "52w",
                "timestamp": datetime.now(et_tz).strftime("%b %d, %Y  %I:%M %p"),
                "count": len(df) if not df.empty else 0,
                "results": df.to_dict(orient="records") if not df.empty else [],
            }
            app.config["LAST_52W_RESULTS"] = results_data
            save_last_scan(results_data, FIFTY_TWO_WEEK_RESULTS_FILE)
            scan_progress["status"] = "done"
            scan_progress["mode"] = "52w"
        except Exception as e:
            import traceback
            traceback.print_exc()
            app.config["LAST_52W_RESULTS"] = {"ok": False, "error": str(e), "traceback": traceback.format_exc()}
            scan_progress["status"] = "error"
            scan_progress["phase_label"] = traceback.format_exc()
        finally:
            _release_scan()

    threading.Thread(target=_run, daemon=False).start()
    return jsonify({"ok": True, "message": "52-week reversal scan started"})

@app.route("/api/scan/52w/results", methods=["GET"])
def scan_52w_results():
    results = get_fresh_scan_results("LAST_52W_RESULTS", FIFTY_TWO_WEEK_RESULTS_FILE)
    if results is None:
        return jsonify({"ok": False, "error": "No scan results available"}), 404
    return jsonify(results)

# ── API: RSI Divergence Scans (async) ──────────────────────────────

@app.route("/api/scan/rsidiv", methods=["POST"])
def scan_rsidiv():
    """Start a full market RSI divergence scan in the background."""
    req_data = request.get_json(silent=True) or {}
    force = req_data.get("force", False)

    from reversal_scanner import is_market_hours
    if is_market_hours() and not force:
        return jsonify({
            "ok": False,
            "error": "The RSI Divergence scan is configured to run only after market close (after 4:00 PM ET) using Daily candles."
        }), 400

    if not _acquire_scan("RSIDiv-User"):
        return _scan_conflict_response()
    scan_id = str(int(time.time() * 1000))
    _reset_progress(status="running", mode="rsidiv", scan_id=scan_id)
    scan_progress["phase_label"] = "Initiating Daily RSI Divergence scan..."

    extended_hours = req_data.get("extended_hours", False)
    use_watchlist = req_data.get("use_watchlist", False)

    def _run():
        try:
            et_tz = get_ny_timezone()
            tickers = load_top50_tickers()
            df = rsi_divergence_full_market_scan(tickers=tickers, extended_hours=extended_hours)
            mkt_sentiment = get_market_sentiment(force=True)
            results_data = {
                "ok": True,
                "mode": "rsidiv",
                "scan_id": scan_id,
                "timestamp": datetime.now(et_tz).strftime("%b %d, %Y  %I:%M %p"),
                "count": len(df) if not df.empty else 0,
                "tickers_scanned": len(tickers),
                "market_sentiment": mkt_sentiment,
                "results": df.to_dict(orient="records") if not df.empty else [],
            }
            app.config["LAST_RSIDIV_RESULTS"] = results_data
            save_last_scan(results_data, RSIDIV_RESULTS_FILE)
            scan_progress["status"] = "done"
            scan_progress["mode"] = "rsidiv"
        except Exception as e:
            import traceback
            traceback.print_exc()
            app.config["LAST_RSIDIV_RESULTS"] = {"ok": False, "error": str(e), "traceback": traceback.format_exc()}
            scan_progress["status"] = "error"
            scan_progress["phase_label"] = traceback.format_exc()
        finally:
            _release_scan()

    threading.Thread(target=_run, daemon=False).start()
    return jsonify({"ok": True, "scan_id": scan_id, "message": "RSI divergence scan started"})

@app.route("/api/scan/rsidiv/results", methods=["GET"])
def scan_rsidiv_results():
    results = get_fresh_scan_results("LAST_RSIDIV_RESULTS", RSIDIV_RESULTS_FILE)
    if results is None or not isinstance(results, dict):
        return jsonify({"ok": True, "mode": "rsidiv", "count": 0, "results": [], "timestamp": "Ready", "market_sentiment": get_market_sentiment()}), 200
    results["market_sentiment"] = get_market_sentiment()
    return jsonify(results)

# ── API: Watchlist Scan ─────────────────────────────────────────────

@app.route("/api/watchlist/bb-config", methods=["GET", "POST"])
def watchlist_bb_config():
    """Get or update the configurable 3-SD Bollinger Band parameters for Watchlist scans."""
    if request.method == "GET":
        return jsonify({
            "ok": True,
            "config": load_watchlist_bb_config(),
            "defaults": normalize_bb_config(DEFAULT_BB_3SD_CONFIG),
        })

    data = request.get_json(silent=True) or {}
    if data.get("reset"):
        cfg = save_watchlist_bb_config(DEFAULT_BB_3SD_CONFIG)
    else:
        current = load_watchlist_bb_config()
        merged = dict(current)
        merged.update(data)
        cfg = save_watchlist_bb_config(merged)
    return jsonify({"ok": True, "config": cfg})


@app.route("/api/scan/watchlist", methods=["POST"])
def scan_watchlist():
    """Start a watchlist 3-SD Bollinger Band scan in the background."""
    if not _acquire_scan("Watchlist-User"):
        return _scan_conflict_response()
    scan_id = str(int(time.time() * 1000))
    _reset_progress(status="running", mode="watchlist", scan_id=scan_id)

    data = request.get_json(silent=True) or {}
    extended_hours = data.get("extended_hours", False)
    cfg = load_watchlist_bb_config()
    if isinstance(data.get("bb_config"), dict):
        merged = dict(cfg)
        merged.update(data["bb_config"])
        cfg = normalize_bb_config(merged)

    scan_progress["phase_label"] = (
        f"Initiating Bot List {cfg['mult']:g}-SD Bollinger Band scan ({cfg['length']} SMA ± {cfg['mult']:g}σ, mode={cfg['scan_mode']})..."
    )

    def _run():
        try:
            et_tz = get_ny_timezone()
            bot_tickers = load_top50_tickers()
            with open("/tmp/scan_debug.log", "a") as f:
                f.write(f"[{datetime.now()}] 3-SD BB Scan started for {len(bot_tickers)} bot tickers\n")
            df = watchlist_scan(bot_tickers, extended_hours=extended_hours, bb_config=cfg)
            if not df.empty:
                df = df[df["Ticker"].isin(bot_tickers)]
            raw_records = df.to_dict(orient="records") if not df.empty else []
            clean_records = sanitize_for_json(raw_records)
            mkt_sentiment = get_market_sentiment(force=True)
            results_data = {
                "ok": True,
                "mode": "watchlist",
                "scan_id": scan_id,
                "timestamp": datetime.now(et_tz).strftime("%b %d, %Y  %I:%M %p"),
                "count": len(clean_records),
                "tickers_scanned": len(bot_tickers),
                "bb_config": cfg,
                "market_sentiment": mkt_sentiment,
                "results": clean_records,
            }
            app.config["LAST_WATCHLIST_RESULTS"] = results_data
            save_last_scan(results_data, WATCHLIST_RESULTS_FILE)
            scan_progress["status"] = "done"
            scan_progress["mode"] = "watchlist"
            with open("/tmp/scan_debug.log", "a") as f:
                f.write(f"[{datetime.now()}] 3-SD BB Scan completed with {len(clean_records)} signals\n")
        except BaseException as e:
            import traceback
            tb_str = traceback.format_exc()
            print(f"[Watchlist Scan Error] {e}\n{tb_str}")
            with open("/tmp/scan_debug.log", "a") as f:
                f.write(f"[{datetime.now()}] ERROR: {e}\n{tb_str}\n")
            app.config["LAST_WATCHLIST_RESULTS"] = {"ok": False, "error": str(e), "traceback": tb_str}
            scan_progress["status"] = "error"
            scan_progress["phase_label"] = str(e)
        finally:
            _release_scan()

    threading.Thread(target=_run, daemon=False).start()
    return jsonify({"ok": True, "scan_id": scan_id, "bb_config": cfg, "message": f"Watchlist {cfg['mult']:g}-SD Bollinger Band scan started"})

@app.route("/api/scan/watchlist/log", methods=["GET"])
def get_scan_debug_log():
    if os.path.exists("/tmp/scan_debug.log"):
        with open("/tmp/scan_debug.log", "r") as f:
            return f.read(), 200, {"Content-Type": "text/plain"}
    return "No debug log found", 404

@app.route("/api/scan/watchlist/sync", methods=["GET", "POST"])
def scan_watchlist_sync():
    """Run a synchronous mini bot-list scan for diagnostic testing."""
    try:
        bot_tickers = load_top50_tickers()[:5]
        cfg = load_watchlist_bb_config()
        df = watchlist_scan(bot_tickers, extended_hours=False, bb_config=cfg)
        return jsonify({
            "ok": True,
            "tickers": bot_tickers,
            "bb_config": cfg,
            "count": len(df) if not df.empty else 0,
            "results": df.to_dict(orient="records") if not df.empty else []
        })
    except Exception as e:
        import traceback
        return jsonify({
            "ok": False,
            "error": str(e),
            "traceback": traceback.format_exc()
        }), 500

@app.route("/api/debug-watchlist-scan", methods=["GET"])
def debug_watchlist_scan():
    """Diagnostic route: run 3-SD BB scan synchronously on Bot Tickers."""
    try:
        bot_tickers = load_top50_tickers()
        cfg = load_watchlist_bb_config()
        df = watchlist_scan(bot_tickers[:10], extended_hours=False, bb_config=cfg)
        raw_records = df.to_dict(orient="records") if not df.empty else []
        clean_records = sanitize_for_json(raw_records)
        return jsonify({
            "ok": True,
            "tickers_count": len(bot_tickers[:10]),
            "signals_count": len(clean_records),
            "results": clean_records
        })
    except Exception as e:
        import traceback
        return jsonify({
            "ok": False,
            "error": str(e),
            "traceback": traceback.format_exc()
        }), 500

@app.route("/api/debug-files", methods=["GET"])
def debug_files():
    app_dir = os.path.dirname(__file__)
    files = os.listdir(app_dir) if os.path.exists(app_dir) else []
    tmp_files = os.listdir("/tmp") if os.path.exists("/tmp") else []
    return jsonify({
        "app_dir": app_dir,
        "cwd": os.getcwd(),
        "has_watchlist_json": "last_watchlist_scan.json" in files,
        "app_dir_files": [f for f in files if f.endswith(".json")],
        "tmp_files": [f for f in tmp_files if f.endswith(".json")]
    })

@app.route("/api/scan/watchlist/results", methods=["GET"])
def scan_watchlist_results():
    results = get_fresh_scan_results("LAST_WATCHLIST_RESULTS", WATCHLIST_RESULTS_FILE)
    if not results or not isinstance(results, dict):
        return jsonify({"ok": True, "mode": "watchlist", "count": 0, "results": [], "timestamp": "Ready", "market_sentiment": get_market_sentiment()}), 200
    results["market_sentiment"] = get_market_sentiment()
    return jsonify(results)

@app.route("/api/market-sentiment", methods=["GET"])
@app.route("/api/market_sentiment", methods=["GET"])
def api_market_sentiment():
    """Returns real-time broad market sentiment (SPY, QQQ, VIX)."""
    try:
        force = request.args.get("force", "true").lower() in ("true", "1", "yes")
        sentiment = get_market_sentiment(max_age_seconds=15, force=force)
        return jsonify({"ok": True, "sentiment": sentiment})
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 500

# ── API: Top 50 Stocks Scan ─────────────────────────────────────────

@app.route("/api/scan/top50", methods=["POST"])
def scan_top50():
    """Start a reversal scan for the Top 50 tickers in the background."""
    if not _acquire_scan("Top50-User"):
        return _scan_conflict_response()
    scan_id = str(int(time.time() * 1000))
    _reset_progress(status="running", mode="top50", scan_id=scan_id)
    scan_progress["phase_label"] = "Initiating Top 50 Premarket Breakout scan..."

    data = request.get_json(silent=True) or {}
    extended_hours = data.get("extended_hours", False)

    def _run():
        try:
            et_tz = get_ny_timezone()
            tickers = load_top50_tickers()
            with open("/tmp/scan_debug.log", "a") as f:
                f.write(f"[{datetime.now()}] Top 50 scan started for {len(tickers)} tickers\n")
            df = watchlist_scan(tickers, extended_hours=extended_hours, mode="top50")
            if not df.empty:
                df = df[df["Ticker"].isin(tickers)]
            raw_records = df.to_dict(orient="records") if not df.empty else []
            clean_records = sanitize_for_json(raw_records)
            mkt_sentiment = get_market_sentiment(force=True)
            results_data = {
                "ok": True,
                "mode": "top50",
                "scan_id": scan_id,
                "timestamp": datetime.now(et_tz).strftime("%b %d, %Y  %I:%M %p"),
                "count": len(clean_records),
                "tickers_scanned": len(tickers),
                "market_sentiment": mkt_sentiment,
                "results": clean_records,
            }
            app.config["LAST_TOP50_RESULTS"] = results_data
            save_last_scan(results_data, TOP_50_RESULTS_FILE)
            scan_progress["status"] = "done"
            scan_progress["mode"] = "top50"
            with open("/tmp/scan_debug.log", "a") as f:
                f.write(f"[{datetime.now()}] Top 50 scan completed with {len(clean_records)} signals\n")
        except BaseException as e:
            import traceback
            tb_str = traceback.format_exc()
            print(f"[Top 50 Scan Error] {e}\n{tb_str}")
            with open("/tmp/scan_debug.log", "a") as f:
                f.write(f"[{datetime.now()}] ERROR: {e}\n{tb_str}\n")
            app.config["LAST_TOP50_RESULTS"] = {"ok": False, "error": str(e), "traceback": tb_str}
            scan_progress["status"] = "error"
            scan_progress["phase_label"] = str(e)
        finally:
            _release_scan()

    threading.Thread(target=_run, daemon=False).start()
    return jsonify({"ok": True, "scan_id": scan_id, "message": "Top 50 scan started (all criteria)"})

@app.route("/api/scan/top50/results", methods=["GET"])
def scan_top50_results():
    results = get_fresh_scan_results("LAST_TOP50_RESULTS", TOP_50_RESULTS_FILE)
    if not results or not isinstance(results, dict):
        return jsonify({"ok": True, "mode": "top50", "count": 0, "results": [], "timestamp": "Ready", "market_sentiment": get_market_sentiment()}), 200
    results["market_sentiment"] = get_market_sentiment()
    return jsonify(results)


# ── API: Intraday 15m 2.5-SD Bollinger Band Scan ────────────────────

@app.route("/api/scan/intraday-retest", methods=["POST"])
def scan_intraday_retest():
    """Start an intraday 15m 2.5-SD Bollinger Band scan on Bot Tickers."""
    if not _acquire_scan("IntradayBB15m-User"):
        return _scan_conflict_response()
    cfg = load_watchlist_bb_config()
    scan_id = str(int(time.time() * 1000))
    _reset_progress(status="running", mode="intraday_retest", scan_id=scan_id)
    scan_progress["phase_label"] = (
        f"Initiating 15m {cfg['mult']:g}-SD Bollinger Band scan ({cfg['length']} SMA ± {cfg['mult']:g}σ, mode={cfg['scan_mode']})..."
    )

    def _run():
        try:
            et_tz = get_ny_timezone()
            top50_tickers = load_top50_tickers()

            with open("/tmp/scan_debug.log", "a") as f:
                f.write(f"[{datetime.now()}] 15m {cfg['mult']:g}-SD BB scan started for {len(top50_tickers)} bot tickers\n")

            df = intraday_retest_scan(
                top50_tickers,
                watchlist_set=set(),
                top50_set=set(top50_tickers),
                bb_config=cfg,
            )
            raw_records = df.to_dict(orient="records") if not df.empty else []
            clean_records = sanitize_for_json(raw_records)
            mkt_sentiment = get_market_sentiment(force=True)
            results_data = {
                "ok": True,
                "mode": "intraday_retest",
                "scan_id": scan_id,
                "timestamp": datetime.now(et_tz).strftime("%b %d, %Y  %I:%M %p"),
                "count": len(clean_records),
                "tickers_scanned": len(top50_tickers),
                "bb_config": cfg,
                "market_sentiment": mkt_sentiment,
                "results": clean_records,
            }
            app.config["LAST_INTRADAY_RETEST_RESULTS"] = results_data
            save_last_scan(results_data, INTRADAY_RETEST_RESULTS_FILE)
            scan_progress["status"] = "done"
            scan_progress["mode"] = "intraday_retest"
            with open("/tmp/scan_debug.log", "a") as f:
                f.write(f"[{datetime.now()}] 15m {cfg['mult']:g}-SD BB scan completed with {len(clean_records)} signals\n")
        except BaseException as e:
            tb_str = traceback.format_exc()
            print(f"[Intraday 15m BB Scan Error] {e}\n{tb_str}")
            with open("/tmp/scan_debug.log", "a") as f:
                f.write(f"[{datetime.now()}] ERROR: {e}\n{tb_str}\n")
            app.config["LAST_INTRADAY_RETEST_RESULTS"] = {"ok": False, "error": str(e), "traceback": tb_str}
            scan_progress["status"] = "error"
            scan_progress["phase_label"] = str(e)
        finally:
            _release_scan()

    threading.Thread(target=_run, daemon=False).start()
    return jsonify({"ok": True, "scan_id": scan_id, "bb_config": cfg, "message": f"Intraday 15m {cfg['mult']:g}-SD Bollinger Band scan started"})


@app.route("/api/scan/intraday-retest/results", methods=["GET"])
def scan_intraday_retest_results():
    results = get_fresh_scan_results("LAST_INTRADAY_RETEST_RESULTS", INTRADAY_RETEST_RESULTS_FILE)
    if not results or not isinstance(results, dict):
        return jsonify({
            "ok": True,
            "mode": "intraday_retest",
            "count": 0,
            "results": [],
            "timestamp": "Ready",
            "market_sentiment": get_market_sentiment(),
        }), 200
    results["market_sentiment"] = get_market_sentiment()
    return jsonify(results)

@app.route("/api/top50/tickers", methods=["GET"])
def get_top50_tickers():
    stocks = load_top50_stocks()
    return jsonify({
        "ok": True,
        "count": len(stocks),
        "stocks": stocks,
        "tickers": [s["ticker"] for s in stocks if isinstance(s, dict) and "ticker" in s]
    })

@app.route("/api/top50/add", methods=["POST"])
def top50_add():
    """Add a ticker to Bot Tickers list."""
    data = request.get_json(silent=True) or {}
    ticker = data.get("ticker", "").strip().upper().replace(" ", "")
    name = data.get("name", "").strip()
    if not ticker or not ticker.isalpha() or len(ticker) > 5:
        return jsonify({"ok": False, "error": "Invalid ticker symbol"}), 400
    
    stocks = load_top50_stocks()
    existing = [s["ticker"].upper() for s in stocks if isinstance(s, dict) and "ticker" in s]
    if ticker in existing:
        return jsonify({"ok": False, "error": f"{ticker} is already in Bot Tickers"}), 409
    
    if not name:
        try:
            from premarket_movers import COMPANY_NAMES
            name = COMPANY_NAMES.get(ticker, f"{ticker} Inc")
        except Exception:
            name = f"{ticker} Inc"

    new_stock = {
        "rank": len(stocks) + 1,
        "ticker": ticker,
        "name": name
    }
    stocks.append(new_stock)
    save_top50_stocks(stocks)
    return jsonify({
        "ok": True,
        "stocks": stocks,
        "count": len(stocks),
        "tickers": [s["ticker"] for s in stocks if isinstance(s, dict) and "ticker" in s]
    })

@app.route("/api/top50/remove", methods=["POST"])
def top50_remove():
    """Remove a ticker from Bot Tickers list."""
    data = request.get_json(silent=True) or {}
    ticker = data.get("ticker", "").strip().upper().replace(" ", "")
    if not ticker:
        return jsonify({"ok": False, "error": "Missing ticker symbol"}), 400
    
    stocks = load_top50_stocks()
    updated = [s for s in stocks if isinstance(s, dict) and s.get("ticker", "").upper() != ticker]
    if len(updated) == len(stocks):
        return jsonify({"ok": False, "error": f"{ticker} not found in Bot Tickers"}), 404
    
    for i, s in enumerate(updated, start=1):
        s["rank"] = i
    
    save_top50_stocks(updated)
    return jsonify({
        "ok": True,
        "stocks": updated,
        "count": len(updated),
        "tickers": [s["ticker"] for s in updated if isinstance(s, dict) and "ticker" in s]
    })

@app.route("/api/scan/options/watchlist", methods=["POST"])
def scan_options_watchlist():
    """Start an options watchlist scan in the background."""
    global _scan_running
    with _scan_lock:
        if _scan_running:
            return jsonify({"ok": False, "error": "A scan is already running"}), 409
        _scan_running = True

    data = request.get_json(silent=True) or {}
    extended_hours = data.get("extended_hours", False)

    def _run():
        global _scan_running
        try:
            et_tz = get_ny_timezone()
            bot_tickers = load_top50_tickers()
            df = options_watchlist_scan(bot_tickers, extended_hours=extended_hours)
            results_data = {
                "ok": True,
                "mode": "options_watchlist",
                "timestamp": datetime.now(et_tz).strftime("%b %d, %Y  %I:%M %p"),
                "count": len(df) if not df.empty else 0,
                "tickers_scanned": len(bot_tickers),
                "results": df.to_dict(orient="records") if not df.empty else [],
            }
            app.config["LAST_OPTIONS_WATCHLIST_RESULTS"] = results_data
            save_last_scan(results_data, OPTIONS_WATCHLIST_RESULTS_FILE)
            scan_progress["status"] = "done"
        except Exception as e:
            import traceback
            traceback.print_exc()
            app.config["LAST_OPTIONS_WATCHLIST_RESULTS"] = {"ok": False, "error": str(e), "traceback": traceback.format_exc()}
            scan_progress["status"] = "error"
            scan_progress["phase_label"] = str(e)
        finally:
            with _scan_lock:
                _scan_running = False

    threading.Thread(target=_run, daemon=False).start()
    return jsonify({"ok": True, "message": "Options watchlist scan started"})

@app.route("/api/scan/options/watchlist/results", methods=["GET"])
def scan_options_watchlist_results():
    results = app.config.get("LAST_OPTIONS_WATCHLIST_RESULTS")
    if results is None:
        results = load_last_scan(OPTIONS_WATCHLIST_RESULTS_FILE)
        if results:
            app.config["LAST_OPTIONS_WATCHLIST_RESULTS"] = results
    if results is None:
        return jsonify({"ok": False, "error": "No scan results available"}), 404
    return jsonify(results)

# ── API: Unusual Options Flow Scan (async) ──────────────────────────

@app.route("/api/scan/unusual-options", methods=["POST"])
def scan_unusual_options():
    """Start a full market unusual options flow scan in the background."""
    if not _acquire_scan("UnusualOpts-User"):
        return _scan_conflict_response()
    scan_id = str(int(time.time() * 1000))
    _reset_progress(status="running", mode="unusual_options", scan_id=scan_id)
    scan_progress["phase_label"] = "Initiating unusual options flow scan..."

    req_data = request.get_json(silent=True) or {}
    extended_hours = req_data.get("extended_hours", False)

    def _run():
        try:
            et_tz = get_ny_timezone()
            tickers = load_top50_tickers()
            df = unusual_options_full_market_scan(tickers=tickers, extended_hours=extended_hours)
            mkt_sentiment = get_market_sentiment(force=True)
            results_data = {
                "ok": True,
                "mode": "unusual_options",
                "scan_id": scan_id,
                "timestamp": datetime.now(et_tz).strftime("%b %d, %Y  %I:%M %p"),
                "count": len(df) if not df.empty else 0,
                "tickers_scanned": len(tickers),
                "market_sentiment": mkt_sentiment,
                "results": df.to_dict(orient="records") if not df.empty else [],
            }
            app.config["LAST_UNUSUAL_OPTIONS_RESULTS"] = results_data
            save_last_scan(results_data, UNUSUAL_OPTIONS_RESULTS_FILE)
            scan_progress["status"] = "done"
            scan_progress["mode"] = "unusual_options"
        except Exception as e:
            import traceback
            traceback.print_exc()
            app.config["LAST_UNUSUAL_OPTIONS_RESULTS"] = {"ok": False, "error": str(e), "traceback": traceback.format_exc()}
            scan_progress["status"] = "error"
            scan_progress["phase_label"] = traceback.format_exc()
        finally:
            _release_scan()

    threading.Thread(target=_run, daemon=False).start()
    return jsonify({"ok": True, "scan_id": scan_id, "message": "Unusual options flow scan started"})

@app.route("/api/scan/unusual-options/results", methods=["GET"])
def scan_unusual_options_results():
    results = get_fresh_scan_results("LAST_UNUSUAL_OPTIONS_RESULTS", UNUSUAL_OPTIONS_RESULTS_FILE)
    if results is None or not isinstance(results, dict):
        return jsonify({"ok": True, "mode": "unusual_options", "count": 0, "results": [], "timestamp": "Ready", "market_sentiment": get_market_sentiment()}), 200
    results["market_sentiment"] = get_market_sentiment()
    return jsonify(results)

# ── API: Watchlist CRUD ─────────────────────────────────────────────

@app.route("/api/watchlist", methods=["GET"])
def watchlist_get():
    """Return current watchlist."""
    return jsonify({"ok": True, "watchlist": user_watchlist})

@app.route("/api/watchlist", methods=["PUT"])
def watchlist_replace():
    """Replace entire watchlist."""
    global user_watchlist
    data = request.get_json(silent=True) or {}
    tickers = data.get("watchlist", [])
    cleaned = []
    for t in tickers:
        sym = t.strip().upper().replace(" ", "")
        if sym and sym.isalpha() and 1 <= len(sym) <= 5:
            if sym not in cleaned:
                cleaned.append(sym)
    user_watchlist = cleaned
    save_watchlist(user_watchlist)
    return jsonify({"ok": True, "watchlist": user_watchlist})

@app.route("/api/watchlist/add", methods=["POST"])
def watchlist_add():
    """Add a ticker to the watchlist."""
    global user_watchlist
    data = request.get_json(silent=True) or {}
    ticker = data.get("ticker", "").strip().upper().replace(" ", "")
    if not ticker or not ticker.isalpha() or len(ticker) > 5:
        return jsonify({"ok": False, "error": "Invalid ticker symbol"}), 400
    if ticker in user_watchlist:
        return jsonify({"ok": False, "error": f"{ticker} is already in watchlist"}), 409
    user_watchlist.append(ticker)
    save_watchlist(user_watchlist)
    return jsonify({"ok": True, "watchlist": user_watchlist})

@app.route("/api/watchlist/remove", methods=["POST"])
def watchlist_remove():
    """Remove a ticker from the watchlist."""
    global user_watchlist
    data = request.get_json(silent=True) or {}
    ticker = data.get("ticker", "").strip().upper().replace(" ", "")
    if ticker in user_watchlist:
        user_watchlist.remove(ticker)
        save_watchlist(user_watchlist)
    return jsonify({"ok": True, "watchlist": user_watchlist})

@app.route("/api/watchlist/import-webull", methods=["POST"])
def watchlist_import_webull():
    """Import all watchlists from Webull account credentials."""
    global user_watchlist
    try:
        from data_fetcher import get_unofficial_client
        wb = get_unofficial_client()
        if not wb:
            return jsonify({"ok": False, "error": "Webull client authentication failed. Check credentials in .env"}), 400
        
        watchlists = wb.get_watchlists()
        if not watchlists:
            return jsonify({"ok": False, "error": "No watchlists found on Webull account"}), 400
        
        imported = set()
        if isinstance(watchlists, list):
            for wl in watchlists:
                ticker_list = wl.get("tickerList", [])
                for tick in ticker_list:
                    sym = tick.get("symbol")
                    if sym:
                        sym_clean = sym.strip().upper().replace(" ", "")
                        if sym_clean and sym_clean.isalpha() and 1 <= len(sym_clean) <= 5:
                            imported.add(sym_clean)
        
        added_count = 0
        for sym in sorted(imported):
            if sym not in user_watchlist:
                user_watchlist.append(sym)
                added_count += 1
        
        if added_count > 0:
            save_watchlist(user_watchlist)
            
        return jsonify({
            "ok": True,
            "watchlist": user_watchlist,
            "added_count": added_count,
            "total_imported": len(imported)
        })
    except Exception as e:
        print(f"Error importing Webull watchlists: {e}")
        traceback.print_exc()
        return jsonify({"ok": False, "error": str(e)}), 500


@app.route("/api/webull/status", methods=["GET"])
def webull_status():
    """Get status of Webull real-time market data and session token."""
    try:
        from data_fetcher import get_market_data_status, is_unofficial_authenticated, get_unofficial_client
        status = get_market_data_status()
        wb = get_unofficial_client()
        token_expire = getattr(wb, "_token_expire", None) if wb else None
        return jsonify({
            "ok": True,
            "status": status,
            "token_expire": token_expire,
            "authenticated": is_unofficial_authenticated()
        })
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 500


@app.route("/api/webull/refresh", methods=["POST"])
def webull_refresh():
    """Trigger an immediate background refresh of the Webull session token."""
    try:
        from data_fetcher import refresh_webull_session_if_needed, get_market_data_status
        success = refresh_webull_session_if_needed(force=True)
        status = get_market_data_status()
        return jsonify({
            "ok": success,
            "message": "Webull session refreshed successfully." if success else "Refresh token invalid or expired. Full login required.",
            "status": status
        }), (200 if success else 400)
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 500


@app.route("/api/webull/login", methods=["POST"])
def webull_login_api():
    """
    Authenticate Webull account via API (email/phone + password + optional MFA).
    Supports two-step login:
      1) POST with email & password -> if MFA needed, requests SMS/email code and returns { "mfa_required": True }
      2) POST with email, password & mfa_code -> verifies MFA, saves tokens to conf/, returns { "ok": True }
    """
    try:
        data = request.get_json() or {}
        username = (data.get("username") or data.get("email") or os.getenv("WEBULL_EMAIL") or "").strip()
        password = (data.get("password") or os.getenv("WEBULL_PASSWORD") or "").strip()
        mfa_code = (data.get("mfa_code") or data.get("code") or "").strip()

        if not username or not password:
            return jsonify({"ok": False, "error": "Username/email and password are required"}), 400

        from webull import webull
        from data_fetcher import get_webull_token_path, _sync_tokens_to_env
        import pickle

        token_path = get_webull_token_path()
        base_dir = os.path.dirname(os.path.abspath(__file__))

        wb = webull()
        persistent_did = None
        for p in (token_path, base_dir):
            f_did = os.path.join(p, "did.bin")
            if os.path.exists(f_did):
                try:
                    with open(f_did, "rb") as df:
                        persistent_did = pickle.load(df)
                        if persistent_did:
                            break
                except Exception:
                    pass
        if not persistent_did and os.getenv("WEBULL_DID"):
            persistent_did = os.getenv("WEBULL_DID").strip()
        if persistent_did:
            wb._did = persistent_did

        # If MFA code provided, complete login with MFA
        if mfa_code:
            res = wb.login(username, password, mfa=mfa_code, save_token=True, token_path=token_path)
        else:
            res = wb.login(username, password, save_token=True, token_path=token_path)

        if "accessToken" in res and wb.is_logged_in():
            if token_path != base_dir:
                try:
                    wb._save_token(res, base_dir)
                except Exception:
                    pass
                try:
                    with open(os.path.join(base_dir, "did.bin"), "wb") as df:
                        pickle.dump(wb._did, df)
                except Exception:
                    pass
            _sync_tokens_to_env(wb._access_token, wb._refresh_token, wb._did)

            try:
                from indicator_bot import send_telegram_notification
                send_telegram_notification(
                    "✅ <b>WEBULL SESSION AUTHENTICATED</b>\n\n"
                    "Fresh Webull session tokens have been verified via Web API.\n"
                    "Real-time option quotes and your account subscription are now <b>ACTIVE</b>."
                )
            except Exception:
                pass

            return jsonify({
                "ok": True,
                "message": "Webull authenticated successfully",
                "account_id": wb._account_id
            })

        if not mfa_code:
            try:
                wb.get_mfa(username)
                return jsonify({
                    "ok": False,
                    "mfa_required": True,
                    "message": "MFA code requested. Please submit your 6-digit verification code with the mfa_code parameter."
                }), 200
            except Exception as mfa_err:
                return jsonify({"ok": False, "error": f"Login failed and could not request MFA: {mfa_err}"}), 400

        return jsonify({"ok": False, "error": f"Login failed: {res}"}), 400
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 500


@app.route("/api/watchlist/screen-criteria", methods=["POST"])
def watchlist_screen_criteria():
    """Re-screen universe against criteria (Base Equity, Options Health, ATR) and update watchlist."""
    global user_watchlist
    try:
        from screen_stocks import run_screener
        results = run_screener()
        tickers = [r["symbol"] for r in results]
        user_watchlist = tickers
        save_watchlist(user_watchlist)
        return jsonify({
            "ok": True,
            "watchlist": user_watchlist,
            "count": len(user_watchlist)
        })
    except Exception as e:
        print(f"Error running criteria screening: {e}")
        traceback.print_exc()
        return jsonify({"ok": False, "error": str(e)}), 500

# ── API: Daily Movers (Market Close Top 10 Gainers & Losers) ────────────

@app.route("/api/movers", methods=["GET"])
def get_daily_movers():
    """Return top 10 gainers and losers for a trading day."""
    target_date = request.args.get("date")
    force = request.args.get("force", "").lower() in ("1", "true", "yes")
    try:
        from daily_movers import get_daily_movers_data
        data = get_daily_movers_data(target_date=target_date, force_refresh=force)
        return jsonify(data)
    except Exception as e:
        traceback.print_exc()
        return jsonify({"ok": False, "error": str(e)}), 500

@app.route("/api/movers/dates", methods=["GET"])
def get_daily_movers_dates():
    """Return list of available historical trading days."""
    try:
        from daily_movers import load_movers_cache, format_display_date
        cache = load_movers_cache()
        dates = cache.get("dates", [])
        latest_date = dates[-1] if dates else None
        res = []
        for d in reversed(dates):
            lbl = format_display_date(d)
            if d == latest_date:
                lbl += " (Latest Market Close)"
            res.append({"date": d, "label": lbl, "is_latest": (d == latest_date)})
        return jsonify({"ok": True, "dates": res})
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 500

@app.route("/api/movers/refresh", methods=["POST"])
def refresh_daily_movers():
    """Trigger background refresh of daily movers."""
    try:
        from daily_movers import refresh_movers_async
        res = refresh_movers_async()
        return jsonify(res)
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 500

@app.route("/api/movers/progress", methods=["GET"])
def daily_movers_progress():
    """Return progress of ongoing movers scan."""
    try:
        from daily_movers import get_refresh_progress
        return jsonify(get_refresh_progress())
    except Exception as e:
        return jsonify({"status": "idle", "error": str(e)}), 500

# ── API: Premarket Movers (Watchlist + Top 50 Universe) ────────────────

@app.route("/api/premarket", methods=["GET"])
def get_premarket_movers():
    """Return premarket gainers, losers, and movers for Watchlist + Top 50."""
    force = request.args.get("force", "").lower() in ("1", "true", "yes")
    try:
        from premarket_movers import get_premarket_movers_data
        data = get_premarket_movers_data(force_refresh=force)
        if not data:
            return jsonify({"ok": False, "error": "Unable to calculate premarket data."}), 500
        return jsonify(data)
    except Exception as e:
        traceback.print_exc()
        return jsonify({"ok": False, "error": str(e)}), 500

@app.route("/api/premarket/refresh", methods=["POST"])
def refresh_premarket_movers():
    """Trigger background refresh of premarket movers."""
    try:
        from premarket_movers import refresh_premarket_async
        res = refresh_premarket_async()
        return jsonify(res)
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 500

@app.route("/api/premarket/progress", methods=["GET"])
def premarket_movers_progress():
    """Return progress of ongoing premarket scan."""
    try:
        from premarket_movers import get_premarket_refresh_progress
        return jsonify(get_premarket_refresh_progress())
    except Exception as e:
        return jsonify({"status": "idle", "error": str(e)}), 500

# ── API: Reset Stuck Scan State ─────────────────────────────────────

@app.route("/api/scan/reset", methods=["POST"])
def scan_reset():
    """Reset the scan running status to idle and release all locks."""
    _release_scan()
    _reset_progress()
    return jsonify({"ok": True, "message": "Scan status reset to idle"})

# ── API: Ping Endpoint ──────────────────────────────────────────────

@app.route("/api/ping", methods=["GET"])
def ping():
    """Lightweight health check endpoint to keep the server awake."""
    return jsonify({"ok": True, "status": "active", "timestamp": datetime.now().isoformat()})

@app.route("/api/check-imports", methods=["GET"])
def check_imports():
    res = {}
    try:
        import curl_cffi
        res["curl_cffi_ok"] = True
        res["curl_cffi_version"] = getattr(curl_cffi, "__version__", "unknown")
    except Exception as e:
        res["curl_cffi_ok"] = False
        res["curl_cffi_error"] = str(e)
    return jsonify(res)


@app.route("/api/debug-scan", methods=["GET"])
def debug_scan():
    """Synchronous mini-scan: fetches 5 tickers and runs 3-sigma analysis. Returns traceback on failure."""
    import traceback
    steps = {}
    try:
        steps["step1_imports"] = "starting"
        from reversal_scanner import (
            get_us_tickers, prefilter_liquid_optionable,
            _analyze_3sigma_setup, check_spy_regime
        )
        from data_fetcher import fetch_batch_concurrent
        steps["step1_imports"] = "ok"

        steps["step2_tickers"] = "starting"
        all_tickers = get_us_tickers()
        steps["step2_tickers"] = f"ok ({len(all_tickers)} tickers)"

        # Only test with 5 tickers
        test_tickers = all_tickers[:5]
        steps["step3_test_tickers"] = test_tickers

        steps["step4_webull_batch"] = "starting"
        daily_data = fetch_batch_concurrent(test_tickers, days=180, interval="1d")
        steps["step4_webull_batch"] = f"ok ({len(daily_data)} fetched)"

        steps["step5_regime"] = "starting"
        is_bullish = check_spy_regime()
        steps["step5_regime"] = f"ok (bullish={is_bullish})"

        steps["step6_analyze"] = "starting"
        results = []
        for sym, df_daily in daily_data.items():
            result = _analyze_3sigma_setup(sym, None, df_daily, is_market_bullish=is_bullish)
            if result:
                results.append(result)
        steps["step6_analyze"] = f"ok ({len(results)} signals)"

        return jsonify({"ok": True, "steps": steps, "results_count": len(results),
                        "results_sample": results[:2] if results else []})
    except Exception as e:
        steps["error"] = str(e)
        steps["traceback"] = traceback.format_exc()
        return jsonify({"ok": False, "steps": steps}), 500


# ── API: Diagnostics ────────────────────────────────────────────────

@app.route("/api/test", methods=["GET"])
def test_api():
    """Diagnostic endpoint: test if the data fetcher works on this server."""
    try:
        from data_fetcher import test_connection
        ticker = request.args.get("ticker", "AAPL")
        diag = test_connection(ticker)
        diag["server_time"] = datetime.now().isoformat()
        return jsonify(diag)
    except Exception as e:
        import traceback
        return jsonify({
            "ok": False,
            "error": str(e),
            "traceback": traceback.format_exc()
        }), 500

@app.route("/api/test-options", methods=["GET"])
def test_options_api():
    """Diagnostic endpoint to test find_best_option on the server with verbose logging."""
    logs = []
    try:
        from data_fetcher import fetch_options_chain, fetch_options_for_expiration
        import time
        from datetime import datetime
        import numpy as np

        ticker = request.args.get("ticker", "AAPL")
        signal_type = request.args.get("type", "bullish")
        price = float(request.args.get("price", 327.0))
        
        logs.append(f"Starting test for {ticker} | Type: {signal_type} | Price: {price}")
        
        # 1. Fetch options chain
        try:
            chain_meta = fetch_options_chain(ticker)
            logs.append(f"fetch_options_chain returned keys: {list(chain_meta.keys()) if chain_meta else 'None'}")
        except Exception as e:
            logs.append(f"fetch_options_chain failed: {e}")
            chain_meta = None
            
        if not chain_meta:
            return jsonify({"ok": True, "logs": logs, "result": None})
            
        now = time.time()
        valid_exps = []
        for exp in chain_meta.get("expirations", []):
            dte = (exp - now) / 86400
            logs.append(f"Exp: {datetime.fromtimestamp(exp).strftime('%Y-%m-%d')} | DTE: {dte:.1f}")
            if 25 <= dte <= 65:
                valid_exps.append(exp)
                
        logs.append(f"Valid expirations in range: {[datetime.fromtimestamp(e).strftime('%Y-%m-%d') for e in valid_exps]}")
        if not valid_exps:
            return jsonify({"ok": True, "logs": logs, "result": None})
            
        best_contract = None
        for exp_ts in valid_exps:
            exp_str = datetime.fromtimestamp(exp_ts).strftime('%Y-%m-%d')
            logs.append(f"Checking exp: {exp_str}")
            
            try:
                chain = fetch_options_for_expiration(ticker, exp_ts)
                logs.append(f"fetch_options_for_expiration returned: {'dict' if isinstance(chain, dict) else 'None'}")
            except Exception as e:
                logs.append(f"fetch_options_for_expiration failed: {e}")
                chain = None
                
            has_data = False
            if chain:
                calls = chain.get("calls", [])
                logs.append(
                    f"Calls count: {len(calls)} (source={chain.get('source', 'Unknown')}, realtime={chain.get('is_realtime', False)})"
                )
                for c in calls[:5]:
                    logs.append(f"  Sample call: strike={c.get('strike')}, bid={c.get('bid')}, ask={c.get('ask')}")
                for c in calls[:10]:
                    if c.get("bid") is not None or c.get("ask") is not None:
                        has_data = True
                        break
                        
            if not chain:
                logs.append("No chain data found on Webull")
                continue
                
            contracts = chain.get("calls" if signal_type == "bullish" else "puts", [])
            logs.append(f"Contracts count to analyze: {len(contracts)}")
            
            for c in contracts:
                strike = c.get("strike")
                vol = c.get("volume") or 0
                oi = c.get("openInterest") or 0
                bid = c.get("bid") or 0
                ask = c.get("ask") or 0
                iv = c.get("impliedVolatility") or 0
                
                mid = (bid + ask) / 2
                spread_pct = ((ask - bid) / mid) * 100 if mid > 0 else 999
                dist_pct = (strike - price) / price
                
                is_valid_strike = False
                if signal_type == "bullish":
                    if -0.05 <= dist_pct <= 0.01:
                        is_valid_strike = True
                else:
                    if -0.01 <= dist_pct <= 0.05:
                        is_valid_strike = True
                        
                # Log a couple of strikes near the spot price
                if abs(dist_pct) < 0.03:
                    logs.append(f"  Contract: strike={strike} | vol={vol} | oi={oi} | bid={bid} | ask={ask} | mid={mid} | spread={spread_pct:.1f}% | dist={dist_pct*100:.1f}% | valid_strike={is_valid_strike}")
                    
                if vol < 50 or oi < 100:
                    continue
                if mid <= 0:
                    continue
                if spread_pct > 12:
                    continue
                if not is_valid_strike:
                    continue
                    
                score = vol + oi
                if not best_contract or score > best_contract["score"]:
                    dte_days = int((exp_ts - now) / 86400)
                    best_contract = {
                        "symbol": c.get("contractSymbol"),
                        "strike": strike,
                        "type": "CALL" if signal_type == "bullish" else "PUT",
                        "exp": datetime.fromtimestamp(exp_ts).strftime("%b %d"),
                        "dte": dte_days,
                        "mid": round(mid, 2),
                        "iv": round(iv * 100, 1),
                        "score": score
                    }
                    logs.append(f"  *** NEW BEST: {best_contract['symbol']} at strike {strike}")
                    
            if best_contract:
                break
                
        return jsonify({
            "ok": True,
            "logs": logs,
            "result": best_contract
        })
    except Exception as e:
        import traceback
        return jsonify({
            "ok": False,
            "logs": logs,
            "error": str(e),
            "traceback": traceback.format_exc()
        }), 500

@app.route("/api/logs", methods=["GET"])
def get_logs():
    """Endpoint to fetch the last 200 lines of the bot log."""
    log_file = os.path.join(os.path.dirname(__file__), "3sigma_bot.log")
    if os.path.exists(log_file):
        try:
            with open(log_file, "r") as f:
                lines = f.readlines()
            return "".join(lines[-200:]), 200, {"Content-Type": "text/plain"}
        except Exception as e:
            return f"Error reading log: {e}", 500
    return "Log file not found", 404

# ── Paper Trading API Endpoints ──────────────────────────────────────

@app.route("/api/paper/status", methods=["GET"])
def paper_status():
    """Get paper trader status, P&L, and risk limits."""
    try:
        from paper_trader import get_paper_trader
        pt = get_paper_trader()
        return jsonify(pt.get_status()), 200
    except Exception as e:
        return jsonify({"error": str(e)}), 500

@app.route("/api/paper/positions", methods=["GET"])
def paper_positions():
    """Get current open paper trading positions."""
    try:
        from paper_trader import get_paper_trader
        pt = get_paper_trader()
        positions = pt.get_open_positions()
        return jsonify({
            "open_positions": [
                {
                    "id": p.get("id"),
                    "ticker": p.get("ticker"),
                    "option_symbol": p.get("option_symbol"),
                    "type": p.get("type"),
                    "strike": p.get("strike"),
                    "expiration": p.get("expiration") or p.get("exp"),
                    "dte": p.get("dte"),
                    "entry_price": p.get("entry_price"),
                    "entry_time": p.get("entry_time"),
                    "vwap_target": p.get("vwap_target"),
                    "vwap_entry": p.get("vwap_entry") or p.get("vwap_target"),
                    "quantity": p.get("quantity"),
                    "signal_type": p.get("signal_type"),
                    "instrument_id": p.get("instrument_id"),
                }
                for p in positions if p.get("status") == "open"
            ]
        }), 200
    except Exception as e:
        return jsonify({"error": str(e)}), 500

@app.route("/api/paper/close-position", methods=["POST"])
def paper_close_position():
    """Manually close an open paper trade position."""
    try:
        from paper_trader import get_paper_trader
        pt = get_paper_trader()
        data = request.get_json(silent=True) or {}
        trade_id = data.get("trade_id")
        if not trade_id:
            return jsonify({"error": "trade_id required"}), 400

        positions = pt.get_open_positions()
        matching = [p for p in positions if str(p.get("id")) == str(trade_id) and p.get("status") == "open"]
        if not matching:
            return jsonify({"error": f"Open trade #{trade_id} not found"}), 404

        exit_px = data.get("exit_price")
        if exit_px is not None:
            try:
                exit_px = float(exit_px)
            except (ValueError, TypeError):
                exit_px = None
        reason = data.get("reason") or "Manual Close (Web App)"

        success = pt.close_position(matching[0], exit_price=exit_px, reason=reason)
        return jsonify({"ok": success, "trade_id": trade_id}), 200
    except Exception as e:
        return jsonify({"error": str(e)}), 500


@app.route("/api/paper/orders", methods=["GET"])
def paper_orders():
    """Get recent paper trading order history from Webull."""
    try:
        from paper_trader import get_paper_trader
        pt = get_paper_trader()
        orders = pt.get_orders(count=50)
        return jsonify({"orders": orders}), 200
    except Exception as e:
        return jsonify({"error": str(e)}), 500

@app.route("/api/paper/trade-log", methods=["GET"])
def paper_trade_log():
    """Get full trade history with P&L from local trade log."""
    try:
        from paper_trader import get_paper_trader
        pt = get_paper_trader()
        log = pt.get_trade_log()
        trades = log.get("trades", [])

        # Compute summary stats
        closed = [t for t in trades if t.get("status") == "closed" and t.get("pnl") is not None]
        total_pnl = sum(t["pnl"] for t in closed)
        wins = len([t for t in closed if t["pnl"] > 0])
        losses = len([t for t in closed if t["pnl"] <= 0])

        return jsonify({
            "trades": trades,
            "summary": {
                "total_trades": len(trades),
                "closed_trades": len(closed),
                "open_trades": len([t for t in trades if t.get("status") == "open"]),
                "total_pnl": round(total_pnl, 2),
                "wins": wins,
                "losses": losses,
                "win_rate": round(wins / max(1, wins + losses) * 100, 1),
            }
        }), 200
    except Exception as e:
        return jsonify({"error": str(e)}), 500

@app.route("/api/paper/toggle", methods=["POST"])
def paper_toggle():
    """Enable or disable paper trading."""
    try:
        from paper_trader import get_paper_trader
        pt = get_paper_trader()
        data = request.get_json(silent=True) or {}
        enabled = data.get("enabled")  # Optional: force a specific state
        new_state = pt.toggle(enabled=enabled)
        return jsonify({"enabled": new_state}), 200
    except Exception as e:
        return jsonify({"error": str(e)}), 500

@app.route("/api/paper/reset", methods=["POST"])
def paper_reset():
    """Reset trade history and start fresh with configured starting balance."""
    try:
        from paper_trader import get_paper_trader
        pt = get_paper_trader()
        pt.reset_trade_log()
        
        # Also clear alerted today cooldown so Monday gets a clean slate
        try:
            from indicator_bot import ALERTED_TODAY_FILE, _save_alerted
            if os.path.exists(ALERTED_TODAY_FILE):
                _save_alerted({})
        except Exception:
            pass

        return jsonify({"ok": True, "message": "Account reset to starting balance and trade history cleared."}), 200
    except Exception as e:
        return jsonify({"error": str(e)}), 500

@app.route("/api/paper/test-trade", methods=["POST"])
def paper_test_trade():
    """Trigger an immediate test paper trade for system verification."""
    try:
        from paper_trader import get_paper_trader
        pt = get_paper_trader()
        data = request.get_json(silent=True) or {}
        ticker = (data.get("ticker") or "SPY").strip().upper()
        signal_type = (data.get("signal_type") or "bullish").strip().lower()

        trade = pt.execute_test_trade(ticker=ticker, signal_type=signal_type)
        if trade:
            return jsonify({
                "ok": True,
                "message": f"Test trade placed successfully for {ticker} ({signal_type.upper()})!",
                "trade": trade
            }), 200
        else:
            return jsonify({
                "ok": False,
                "error": "Failed to place test trade. Check server logs for details."
            }), 500
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 500

# ── Start ────────────────────────────────────────────────────────────

def get_local_ip():
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except:
        return "localhost"

if __name__ == "__main__":
    port = 5050
    local_ip = get_local_ip()
    et_tz = get_ny_timezone()
    startup_time = datetime.now(et_tz).strftime("%Y-%m-%d %I:%M:%S %p ET")
    print("=" * 55)
    print("  📈  STOCK REVERSAL & MOMENTUM SCANNER — WEB SERVER")
    print("=" * 55)
    print(f"  Started:  {startup_time}")
    print(f"  Local  :  http://127.0.0.1:{port}")
    print(f"  Phone  :  http://{local_ip}:{port}")
    print("=" * 55)
    app.run(host="0.0.0.0", port=port, debug=False, threaded=True)

