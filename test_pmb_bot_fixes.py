import os
import unittest
from unittest.mock import patch
import pandas as pd

import indicator_bot


def _build_a4_df(
    last_rth_time="10:15",
    direction="long",
    zero_vol_halfday=False,
    outlier_open_vol=False,
    touch_ema8=True,
    deep_below_vwap=False,
    weak_close_pos=False,
    break_trend_stack=False,
):
    """Build deterministic 5m OHLCV DataFrame (America/New_York) for A4 PMH/PML Trend Pullback tests."""
    tz = "America/New_York"
    rows = []

    # Prior day RTH bars (14:45 - 15:55): normal vol=100k, optional zero-vol half-day bars
    prev_times = pd.date_range("2026-12-01 14:45", "2026-12-01 15:55", freq="5min", tz=tz)
    for idx, ts in enumerate(prev_times):
        vol = 0 if (zero_vol_halfday and idx >= 8) else 100_000
        base = 103.0 if direction == "long" else 102.0
        rows.append((ts, base, base + 0.6, base - 0.6, base + 0.1, vol))

    # Premarket bars on target day: PMH=105.0, PML=100.0
    pm_times = pd.date_range("2026-12-02 08:00", "2026-12-02 09:25", freq="5min", tz=tz)
    for ts in pm_times:
        rows.append((ts, 102.0, 105.0, 100.0, 102.5, 5_000))

    # Target day RTH bars up to last_rth_time
    rth_times = pd.date_range("2026-12-02 09:30", f"2026-12-02 {last_rth_time}", freq="5min", tz=tz)
    for idx, ts in enumerate(rth_times):
        is_last = (idx == len(rth_times) - 1)
        if not is_last:
            if outlier_open_vol and idx <= 1:
                vol = 2_500_000
            elif idx == 0:
                vol = 1_500_000  # High opening print anchors VWAP near open
            else:
                vol = 100_000
            if direction == "long":
                if break_trend_stack:
                    # Keep later bars dropping so 8 EMA < 21 EMA
                    px = 112.0 - idx * 0.5
                else:
                    # Steady uptrend establishing 8 EMA > 21 EMA > VWAP above PMH=105
                    px = 105.5 + idx * 0.45
                rows.append((ts, px - 0.2, px + 0.3, px - 0.3, px, vol))
            else:
                px = 99.5 - idx * 0.45
                rows.append((ts, px + 0.2, px + 0.3, px - 0.3, px, vol))
        else:
            # Pullback bounce/rejection bar at last_rth_time
            vol = 120_000  # 1.2x non-zero median (100k); passes RVOL >= 1.0
            prev_c = rows[-1][4]
            prev_h = rows[-1][2]
            prev_l = rows[-1][3]
            if direction == "long":
                if deep_below_vwap:
                    low_px = 103.5  # Way below VWAP
                    open_px = 104.2
                    high_px = prev_h + 0.7
                    close_px = prev_h + 0.6
                elif not touch_ema8:
                    low_px = prev_c + 0.05  # Stays strictly above 8 EMA (no pullback)
                    open_px = prev_c + 0.1
                    high_px = prev_h + 0.8
                    close_px = prev_h + 0.7
                elif weak_close_pos:
                    low_px = prev_c - 0.95  # Touches 8 EMA
                    open_px = prev_c - 0.4
                    high_px = prev_h + 2.5  # Big upper wick -> close_pos < 0.70
                    close_px = prev_h + 0.2
                else:
                    low_px = prev_c - 0.95  # Dips to touch 8 EMA while staying near/above VWAP
                    open_px = prev_c - 0.5
                    high_px = prev_h + 0.6
                    close_px = prev_h + 0.5  # Strong green close > prev_high, close_pos > 70%
                rows.append((ts, open_px, high_px, low_px, close_px, vol))
            else:
                high_px = prev_c + 0.95  # Rallies to touch 8 EMA while staying near/below VWAP
                open_px = prev_c + 0.5
                low_px = prev_l - 0.6
                close_px = prev_l - 0.5  # Strong red close < prev_low, close_pos > 70%
                rows.append((ts, open_px, high_px, low_px, close_px, vol))

    df = pd.DataFrame(rows, columns=["ts", "Open", "High", "Low", "Close", "Volume"]).set_index("ts")
    return df


class TestA4TrendPullbackBot(unittest.TestCase):
    def setUp(self):
        self._orig_earliest = os.environ.pop("EARLIEST_TRADE_TIME_MINS", None)
        self._orig_latest = os.environ.pop("LATEST_TRADE_TIME_MINS", None)

    def tearDown(self):
        if self._orig_earliest is not None:
            os.environ["EARLIEST_TRADE_TIME_MINS"] = self._orig_earliest
        else:
            os.environ.pop("EARLIEST_TRADE_TIME_MINS", None)
        if self._orig_latest is not None:
            os.environ["LATEST_TRADE_TIME_MINS"] = self._orig_latest
        else:
            os.environ.pop("LATEST_TRADE_TIME_MINS", None)

    @patch("reversal_scanner.find_best_option", return_value={"symbol": "TEST_CALL", "strike": 110, "type": "CALL", "exp": "Dec 11", "dte": 9, "mid": 1.8})
    @patch("indicator_bot.get_market_index_alignment", return_value={"spy_above_vwap": True, "qqq_above_vwap": True, "long_aligned": True, "short_aligned": False, "summary": "SPY/QQQ Above VWAP"})
    def test_0950_locked_out_and_0955_long_pullback_allowed(self, _mock_mkt, _mock_opt):
        df_0950 = _build_a4_df(last_rth_time="09:50", direction="long")
        self.assertIsNone(indicator_bot.evaluate_ticker_process("TEST", df_0950))

        df_0955 = _build_a4_df(last_rth_time="09:55", direction="long")
        res = indicator_bot.evaluate_ticker_process("TEST", df_0955)
        self.assertIsNotNone(res)
        self.assertEqual(res["action"], "BUY")
        self.assertEqual(res["grade"], "A+")
        self.assertEqual(res["strategy"], "PMH_PML_TREND_PULLBACK")
        self.assertGreater(res["ema8"], res["ema21"])
        self.assertGreater(res["ema21"], res["vwap"])

    @patch("reversal_scanner.find_best_option", return_value={"symbol": "TEST_CALL", "strike": 110, "type": "CALL", "exp": "Dec 11", "dte": 9, "mid": 1.8})
    @patch("indicator_bot.get_market_index_alignment", return_value={"spy_above_vwap": True, "qqq_above_vwap": True, "long_aligned": True, "short_aligned": False, "summary": "SPY/QQQ Above VWAP"})
    def test_nonzero_median_volume_and_tight_pullback_stop(self, _mock_mkt, _mock_opt):
        df = _build_a4_df(
            last_rth_time="10:15",
            direction="long",
            zero_vol_halfday=True,
            outlier_open_vol=True,
        )
        res = indicator_bot.evaluate_ticker_process("TEST", df)
        self.assertIsNotNone(res)
        # Non-zero median stays 100k despite 0-vol bars & 2.5M spike, so 120k => RVOL=1.2x
        self.assertAlmostEqual(res["rvol"], 1.2, places=1)
        self.assertEqual(res["grade"], "A+")
        self.assertLess(res["stop_loss"], res["price"])
        self.assertGreater(res["target_2"], res["price"])

    @patch("reversal_scanner.find_best_option", return_value={"symbol": "TEST_PUT", "strike": 95, "type": "PUT", "exp": "Dec 11", "dte": 9, "mid": 1.8})
    @patch("indicator_bot.get_market_index_alignment", return_value={"spy_above_vwap": False, "qqq_above_vwap": False, "long_aligned": False, "short_aligned": True, "summary": "SPY/QQQ Below VWAP"})
    def test_short_pullback_rejection(self, _mock_mkt, _mock_opt):
        df = _build_a4_df(last_rth_time="10:15", direction="short")
        res = indicator_bot.evaluate_ticker_process("TEST", df)
        self.assertIsNotNone(res)
        self.assertEqual(res["action"], "SELL")
        self.assertEqual(res["grade"], "A+")
        self.assertLess(res["ema8"], res["ema21"])
        self.assertLess(res["ema21"], res["vwap"])
        self.assertGreater(res["stop_loss"], res["price"])
        self.assertLess(res["target_2"], res["price"])

    @patch("reversal_scanner.find_best_option", return_value={"symbol": "TEST_CALL", "strike": 110, "type": "CALL", "exp": "Dec 11", "dte": 9, "mid": 1.8})
    def test_rejects_partial_index_or_failed_pullback_conditions(self, _mock_opt):
        df_ok = _build_a4_df(last_rth_time="10:15", direction="long")

        # Only 1 index above VWAP -> must reject
        with patch("indicator_bot.get_market_index_alignment", return_value={"spy_above_vwap": True, "qqq_above_vwap": False, "long_aligned": True, "short_aligned": True, "summary": "Mixed"}):
            self.assertIsNone(indicator_bot.evaluate_ticker_process("TEST", df_ok))

        with patch("indicator_bot.get_market_index_alignment", return_value={"spy_above_vwap": True, "qqq_above_vwap": True, "long_aligned": True, "short_aligned": False, "summary": "Aligned"}):
            # Did not touch 8 EMA
            self.assertIsNone(indicator_bot.evaluate_ticker_process("TEST", _build_a4_df(last_rth_time="10:15", touch_ema8=False)))
            # Dipped far below VWAP
            self.assertIsNone(indicator_bot.evaluate_ticker_process("TEST", _build_a4_df(last_rth_time="10:15", deep_below_vwap=True)))
            # Weak close position (< 70%)
            self.assertIsNone(indicator_bot.evaluate_ticker_process("TEST", _build_a4_df(last_rth_time="10:15", weak_close_pos=True)))
            # Broken EMA trend stack (8 EMA <= 21 EMA)
            self.assertIsNone(indicator_bot.evaluate_ticker_process("TEST", _build_a4_df(last_rth_time="10:15", break_trend_stack=True)))


class TestPaperTraderExitAndAlertFixes(unittest.TestCase):
    def _make_pt(self):
        import paper_trader
        pt = paper_trader.PaperTrader.__new__(paper_trader.PaperTrader)
        pt._api_client = None
        pt._trade_client = None
        pt._account_id = None
        pt._logged_in = True
        pt._is_real_paper_account = False
        pt._trade_log = {"trades": [], "daily_stats": {}}
        pt._open_positions = []
        pt._monitor_thread = None
        pt._lock = paper_trader.threading.Lock()
        pt.max_daily_loss = 0.0
        return pt

    def test_trailing_stop_not_overridden_on_delayed_quote(self):
        import paper_trader
        pt = self._make_pt()
        trade = {
            "id": 99,
            "ticker": "SPY",
            "option_symbol": "SPY261211C00740000",
            "strike": 740.0,
            "type": "CALL",
            "signal_type": "bullish",
            "entry_price": 5.51,
            "quantity": 1,
            "status": "open",
            "is_realtime": False,
        }
        pt._trade_log["trades"].append(trade)
        pt._open_positions.append(trade)

        with patch.object(paper_trader, "_save_trade_log"), \
             patch("indicator_bot.send_telegram_notification"), \
             patch.object(pt, "estimate_option_exit_price", return_value=4.00) as mock_est:
            ok = pt.close_position(trade, exit_price=6.66, reason="trailing_stop")

        self.assertTrue(ok)
        mock_est.assert_not_called()
        self.assertEqual(trade["exit_price"], 6.66)
        self.assertEqual(trade["pnl"], 115.0)
        self.assertEqual(trade["exit_reason"], "trailing_stop")

    def test_hard_emergency_and_structural_stop_still_guarded_on_delayed_quote(self):
        import paper_trader
        for reason in ("hard_emergency_stop", "structural_stop_vwap"):
            with self.subTest(reason=reason):
                pt = self._make_pt()
                trade = {
                    "id": 100,
                    "ticker": "HOOD",
                    "option_symbol": "HOOD261218C00075000",
                    "strike": 75.0,
                    "type": "CALL",
                    "signal_type": "bullish",
                    "entry_price": 5.51,
                    "quantity": 1,
                    "status": "open",
                    "is_realtime": False,
                }
                pt._trade_log["trades"].append(trade)
                pt._open_positions.append(trade)

                with patch.object(paper_trader, "_save_trade_log"), \
                     patch("indicator_bot.send_telegram_notification"), \
                     patch.object(pt, "estimate_option_exit_price", return_value=4.80) as mock_est:
                    ok = pt.close_position(trade, exit_price=6.00, reason=reason)

                self.assertTrue(ok)
                mock_est.assert_called_once()
                self.assertEqual(trade["exit_price"], 4.80)

    def test_notify_realtime_options_lost_throttles(self):
        orig_ts = indicator_bot._last_delayed_options_alert_time
        indicator_bot._last_delayed_options_alert_time = 0.0
        try:
            with patch("indicator_bot.send_telegram_notification", return_value=True) as mock_tg:
                first = indicator_bot.notify_realtime_options_lost(
                    context="Unit Test",
                    detail="Delayed feed",
                    throttle_secs=14400,
                )
                second = indicator_bot.notify_realtime_options_lost(
                    context="Unit Test",
                    detail="Delayed feed",
                    throttle_secs=14400,
                )
            self.assertTrue(first)
            self.assertFalse(second)
            self.assertEqual(mock_tg.call_count, 1)
        finally:
            indicator_bot._last_delayed_options_alert_time = orig_ts


if __name__ == "__main__":
    unittest.main()
