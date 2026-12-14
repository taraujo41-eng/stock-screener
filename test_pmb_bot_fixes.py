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

    def _make_full_pt(self, max_contracts=2, max_risk_per_trade=1400.0, available_funds=3000.0):
        import paper_trader
        pt = self._make_pt()
        pt.enabled = True
        pt.starting_balance = available_funds
        pt.max_contracts = max_contracts
        pt.max_risk_per_trade = max_risk_per_trade
        pt.max_open_positions = 3
        pt.max_daily_trades = 5
        pt.min_entry_interval_secs = 0
        pt.stop_loss_pct = 20.0
        pt.take_profit_vwap = False
        pt.take_profit_pct = 0.0
        pt.use_strategy_vwap_exits = True
        pt.trailing_stop_enabled = False
        pt.breakeven_stop_pct = 0.0
        pt.max_hold_minutes = 0
        pt.earliest_trade_mins = 0
        pt.latest_trade_mins = 0
        pt.close_before_eod = False
        pt.cash_settlement_t1 = False
        pt.allow_delayed_options = True
        pt.get_available_funds = lambda: available_funds
        return pt

    def test_stock_be_locked_ignores_same_candle_wick_bearish(self):
        """CRM #28 regression: locking 1R on 14:05 candle must not stop out on same 14:05 candle's prior high wick."""
        import paper_trader
        tz = "America/New_York"
        pt = self._make_full_pt()
        trade = {
            "id": 28,
            "ticker": "CRM",
            "option_symbol": "CRM261231P00175000",
            "strike": 175.0,
            "type": "PUT",
            "signal_type": "bearish",
            "strategy": "PMH_PML_TREND_PULLBACK",
            "entry_price": 6.20,
            "quantity": 1,
            "initial_quantity": 1,
            "status": "open",
            "is_realtime": True,
            "entry_time": "2026-12-09T12:10:14-05:00",
            "stock_price_at_entry": 177.19,
            "stop_loss": 178.61,
            "tp1_target": 174.35,
            "tp2_target": 174.35,
            "pml": 179.79,
        }
        pt._trade_log["trades"].append(trade)
        pt._open_positions.append(trade)

        # 14:05 closed bar had High=177.36 (>= entry 177.19) before dropping to Low=175.50 (1R=175.77)
        bars_1410 = pd.DataFrame([
            ("2026-12-09 13:50", 177.2, 177.4, 176.8, 177.1, 10000),
            ("2026-12-09 13:55", 177.1, 177.3, 176.8, 177.2, 10000),
            ("2026-12-09 14:00", 177.2, 177.4, 176.8, 177.1, 10000),
            ("2026-12-09 14:05", 177.1, 177.36, 175.50, 175.60, 15000),
            ("2026-12-09 14:10", 175.6, 175.80, 175.40, 175.53, 5000),
        ], columns=["ts", "Open", "High", "Low", "Close", "Volume"])
        bars_1410["ts"] = pd.to_datetime(bars_1410["ts"]).dt.tz_localize(tz)
        bars_1410 = bars_1410.set_index("ts")

        fake_now_1 = pd.Timestamp("2026-12-09 14:10:12", tz=tz).to_pydatetime()
        fake_now_2 = pd.Timestamp("2026-12-09 14:10:43", tz=tz).to_pydatetime()

        real_dt = paper_trader.datetime
        with patch("data_fetcher.fetch_one", return_value=bars_1410), \
             patch.object(pt, "get_trade_option_quote", return_value={"bid": 6.90, "ask": 7.00, "mid": 6.95}), \
             patch.object(paper_trader, "_save_trade_log"), \
             patch.object(pt, "close_position") as mock_close:
            # First poll at 14:10:12 locks 1R BE
            with patch("paper_trader.datetime") as mock_dt:
                mock_dt.now.return_value = fake_now_1
                mock_dt.fromisoformat.side_effect = real_dt.fromisoformat
                pt._check_exits()
            self.assertTrue(trade.get("stock_be_locked"))
            self.assertIsNotNone(trade.get("stock_be_locked_at"))
            mock_close.assert_not_called()

            # Second poll 31s later at 14:10:43 on the SAME 14:05 candle must NOT stop out
            with patch("paper_trader.datetime") as mock_dt:
                mock_dt.now.return_value = fake_now_2
                mock_dt.fromisoformat.side_effect = real_dt.fromisoformat
                pt._check_exits()
            mock_close.assert_not_called()

            # Third poll on a NEW 14:15 candle whose High >= entry DOES stop out
            bars_1420 = pd.DataFrame([
                ("2026-12-09 13:55", 177.1, 177.3, 176.8, 177.2, 10000),
                ("2026-12-09 14:00", 177.2, 177.4, 176.8, 177.1, 10000),
                ("2026-12-09 14:05", 177.1, 177.36, 175.50, 175.60, 15000),
                ("2026-12-09 14:15", 176.5, 177.30, 176.40, 177.10, 12000),
                ("2026-12-09 14:20", 177.1, 177.15, 176.90, 177.05, 5000),
            ], columns=["ts", "Open", "High", "Low", "Close", "Volume"])
            bars_1420["ts"] = pd.to_datetime(bars_1420["ts"]).dt.tz_localize(tz)
            bars_1420 = bars_1420.set_index("ts")
            with patch("data_fetcher.fetch_one", return_value=bars_1420):
                pt._check_exits()
            mock_close.assert_called_once()
            self.assertEqual(mock_close.call_args[1]["reason"], "stock_breakeven_stop")

    def test_stock_be_locked_ignores_same_candle_wick_bullish(self):
        """Bullish mirror: locking 1R on a candle with Low <= entry must not stop out on same candle."""
        import paper_trader
        tz = "America/New_York"
        pt = self._make_full_pt()
        trade = {
            "id": 201,
            "ticker": "META",
            "option_symbol": "META261218C00680000",
            "strike": 680.0,
            "type": "CALL",
            "signal_type": "bullish",
            "strategy": "PMH_PML_TREND_PULLBACK",
            "entry_price": 13.45,
            "quantity": 1,
            "initial_quantity": 1,
            "status": "open",
            "is_realtime": True,
            "entry_time": "2026-12-11T10:26:51-05:00",
            "stock_price_at_entry": 674.78,
            "stop_loss": 668.37,
            "tp1_target": 687.60,
            "tp2_target": 687.60,
            "pmh": 664.52,
        }
        pt._trade_log["trades"].append(trade)
        pt._open_positions.append(trade)

        bars = pd.DataFrame([
            ("2026-12-11 10:50", 674.0, 675.0, 673.5, 674.5, 10000),
            ("2026-12-11 10:55", 674.5, 675.0, 673.5, 674.0, 10000),
            ("2026-12-11 11:00", 674.0, 675.0, 673.5, 674.9, 10000),
            ("2026-12-11 11:05", 674.9, 681.50, 674.50, 681.00, 15000),
            ("2026-12-11 11:10", 681.0, 681.50, 680.50, 681.20, 5000),
        ], columns=["ts", "Open", "High", "Low", "Close", "Volume"])
        bars["ts"] = pd.to_datetime(bars["ts"]).dt.tz_localize(tz)
        bars = bars.set_index("ts")

        fake_now_1 = pd.Timestamp("2026-12-11 11:10:10", tz=tz).to_pydatetime()
        fake_now_2 = pd.Timestamp("2026-12-11 11:10:40", tz=tz).to_pydatetime()

        real_dt = paper_trader.datetime
        with patch("data_fetcher.fetch_one", return_value=bars), \
             patch.object(pt, "get_trade_option_quote", return_value={"bid": 15.0, "ask": 15.2, "mid": 15.1}), \
             patch.object(paper_trader, "_save_trade_log"), \
             patch.object(pt, "close_position") as mock_close:
            with patch("paper_trader.datetime") as mock_dt:
                mock_dt.now.return_value = fake_now_1
                mock_dt.fromisoformat.side_effect = real_dt.fromisoformat
                pt._check_exits()
            self.assertTrue(trade.get("stock_be_locked"))
            mock_close.assert_not_called()

            with patch("paper_trader.datetime") as mock_dt:
                mock_dt.now.return_value = fake_now_2
                mock_dt.fromisoformat.side_effect = real_dt.fromisoformat
                pt._check_exits()
            mock_close.assert_not_called()

    def test_ff_orb15_runner_ignores_same_candle_after_2r_partial(self):
        """FF-ORB15: 2R partial sets tp1_hit_at so same candle cannot immediately trigger runner exit."""
        import paper_trader
        tz = "America/New_York"
        pt = self._make_full_pt()
        trade = {
            "id": 202,
            "ticker": "MSTR",
            "option_symbol": "MSTR261218P00067000",
            "strike": 67.0,
            "type": "PUT",
            "signal_type": "bearish",
            "strategy": "FRESH_FUEL_ORB15_SHORT",
            "entry_price": 4.80,
            "quantity": 2,
            "initial_quantity": 2,
            "status": "open",
            "is_realtime": True,
            "entry_time": "2026-12-10T10:08:28-05:00",
            "stock_price_at_entry": 66.59,
            "stop_loss": 67.77,
            "tp1_target": 64.23,
            "tp2_target": 64.23,
            "tp1_hit": False,
        }
        pt._trade_log["trades"].append(trade)
        pt._open_positions.append(trade)

        bars = pd.DataFrame([
            ("2026-12-10 12:40", 65.2, 65.4, 64.9, 65.1, 10000),
            ("2026-12-10 12:45", 65.1, 65.3, 64.8, 65.0, 10000),
            ("2026-12-10 12:50", 65.0, 65.2, 64.5, 64.6, 10000),
            ("2026-12-10 12:55", 64.6, 67.0, 64.10, 64.20, 15000),
            ("2026-12-10 13:00", 64.2, 64.4, 64.00, 64.25, 5000),
        ], columns=["ts", "Open", "High", "Low", "Close", "Volume"])
        bars["ts"] = pd.to_datetime(bars["ts"]).dt.tz_localize(tz)
        bars = bars.set_index("ts")

        fake_now_1 = pd.Timestamp("2026-12-10 13:00:10", tz=tz).to_pydatetime()
        fake_now_2 = pd.Timestamp("2026-12-10 13:00:40", tz=tz).to_pydatetime()

        real_dt = paper_trader.datetime
        with patch("data_fetcher.fetch_one", return_value=bars), \
             patch.object(pt, "get_trade_option_quote", return_value={"bid": 5.75, "ask": 5.85, "mid": 5.80}), \
             patch.object(paper_trader, "_save_trade_log"), \
             patch.object(pt, "close_position") as mock_close:
            with patch("paper_trader.datetime") as mock_dt:
                mock_dt.now.return_value = fake_now_1
                mock_dt.fromisoformat.side_effect = real_dt.fromisoformat
                pt._check_exits()
            self.assertTrue(trade.get("tp1_hit"))
            self.assertIsNotNone(trade.get("tp1_hit_at"))
            self.assertEqual(mock_close.call_count, 1)
            self.assertEqual(mock_close.call_args[1]["reason"], "profit_target_2r_partial")

            # Simulate partial close reducing quantity to 1
            trade["quantity"] = 1
            mock_close.reset_mock()

            # Second poll on SAME 12:55 candle (High=67.0 >= entry 66.59) must NOT trigger breakeven_runner_stop
            with patch("paper_trader.datetime") as mock_dt:
                mock_dt.now.return_value = fake_now_2
                mock_dt.fromisoformat.side_effect = real_dt.fromisoformat
                pt._check_exits()
            mock_close.assert_not_called()

    def test_position_sizing_caps_contracts_by_max_risk_per_trade(self):
        """Per-trade $1400 cap sizes down $7.25 contracts to 1, keeps $3.75 at 2, and rejects $15.00."""
        import paper_trader
        pt = self._make_full_pt(max_contracts=2, max_risk_per_trade=1400.0, available_funds=3000.0)

        # $15.00 ask -> $1500 > $1400 -> rejected by _check_risk_limits
        ok, reason = pt._check_risk_limits(15.00)
        self.assertFalse(ok)
        self.assertIn("max risk", reason.lower())

        # $7.25 ask -> $725 * 2 = $1450 > $1400 -> sized down to 1 contract
        opt_725 = {
            "symbol": "NVDA261218P00130000",
            "tickerId": "SIM_NVDA",
            "strike": 130.0,
            "type": "PUT",
            "exp": "Dec 18",
            "exp_date": "2026-12-18",
            "dte": 10,
            "bid": 7.15,
            "ask": 7.25,
            "mid": 7.20,
            "spread": 0.10,
            "spread_pct": 1.4,
            "quote_source": "Webull_Authenticated",
            "is_realtime": True,
        }
        with patch("reversal_scanner.find_best_option", return_value=opt_725), \
             patch.object(paper_trader, "_save_trade_log"):
            res1 = pt.place_option_order("NVDA", "bearish", 130.0)
        self.assertIsNotNone(res1)
        self.assertEqual(res1["initial_quantity"], 1)

        # $3.75 ask -> $375 * 2 = $750 <= $1400 -> keeps 2 contracts
        opt_375 = dict(opt_725, symbol="AAPL261218P00267000", tickerId="SIM_AAPL", bid=3.70, ask=3.75, mid=3.72, spread=0.05)
        with patch("reversal_scanner.find_best_option", return_value=opt_375), \
             patch.object(paper_trader, "_save_trade_log"):
            res2 = pt.place_option_order("AAPL", "bearish", 267.0)
        self.assertIsNotNone(res2)
        self.assertEqual(res2["initial_quantity"], 2)

    def test_min_dte_gate_blocks_below_7_dte(self):
        """Defensive DTE gate in place_option_order blocks 0 DTE options under default OPTIONS_MIN_DTE=7."""
        import paper_trader
        pt = self._make_full_pt()
        opt_0dte = {
            "symbol": "MSFT261209P00460000",
            "tickerId": "SIM_MSFT",
            "strike": 460.0,
            "type": "PUT",
            "exp": "Dec 09",
            "exp_date": "2026-12-09",
            "dte": 0,
            "bid": 2.20,
            "ask": 2.26,
            "mid": 2.23,
            "spread": 0.06,
            "spread_pct": 2.7,
            "quote_source": "Webull_Authenticated",
            "is_realtime": True,
        }
        with patch.dict(os.environ, {"OPTIONS_MIN_DTE": "7"}), \
             patch("reversal_scanner.find_best_option", return_value=opt_0dte), \
             patch.object(paper_trader, "_save_trade_log"):
            res = pt.place_option_order("MSFT", "bearish", 460.62)
        self.assertIsNone(res)


if __name__ == "__main__":
    unittest.main()
