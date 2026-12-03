import os
import unittest
from unittest.mock import patch
import pandas as pd

import indicator_bot


def _build_5m_df(last_rth_time="09:45", direction="long", outlier_open_vol=False,
                 tiny_pm_range=False, first_cross_ext=False, overext_second_bar=False):
    """Build deterministic 5m OHLCV DataFrame (America/New_York) for PMB unit tests."""
    tz = "America/New_York"
    rows = []

    # Prior day 15 RTH bars (14:45 - 15:55) with normal volume=100_000 and normal range=$2.00
    prev_times = pd.date_range("2026-12-01 14:45", "2026-12-01 15:55", freq="5min", tz=tz)
    for idx, ts in enumerate(prev_times):
        vol = 2_000_000 if (outlier_open_vol and idx == 0) else 100_000
        rows.append((ts, 100.0, 102.0, 99.5, 101.0, vol))

    # Premarket bars on target day (08:00 - 09:25): PMH=105.0, PML=100.0
    pm_times = pd.date_range("2026-12-02 08:00", "2026-12-02 09:25", freq="5min", tz=tz)
    for idx, ts in enumerate(pm_times):
        if tiny_pm_range:
            # Tiny 0.05 bars except one bar hitting PMH/PML so pm_range_pct >= 0.25%
            if idx == 0:
                rows.append((ts, 100.0, 105.0, 100.0, 102.5, 5_000))
            else:
                rows.append((ts, 102.50, 102.55, 102.45, 102.50, 2_000))
        else:
            rows.append((ts, 102.0, 105.0, 100.0, 103.0, 5_000))

    # Target day RTH bars up to last_rth_time
    rth_times = pd.date_range("2026-12-02 09:30", f"2026-12-02 {last_rth_time}", freq="5min", tz=tz)
    for idx, ts in enumerate(rth_times):
        is_last = (idx == len(rth_times) - 1)
        if not is_last:
            # Early RTH bars stay inside PM range with huge open spike if outlier_open_vol
            vol = 2_500_000 if (outlier_open_vol and idx <= 1) else 100_000
            if direction == "long":
                rows.append((ts, 102.5, 104.0, 101.0, 103.0, vol))
            else:
                rows.append((ts, 102.5, 104.0, 101.0, 102.0, vol))
        else:
            # Breakout candle
            vol = 180_000  # 1.8x median (100k), whereas outlier mean would be >>180k
            if direction == "long":
                if first_cross_ext:
                    # Starts just below PMH+0.5*ATR and closes > PMH+1.8*ATR (strong ignition)
                    rows.append((ts, 104.5, 111.5, 104.3, 111.0, vol))
                elif overext_second_bar:
                    # Opens way above PMH+0.5*ATR and closes > PMH+1.8*ATR (chasing)
                    rows.append((ts, 108.0, 112.0, 107.8, 111.5, vol))
                else:
                    rows.append((ts, 103.8, 107.0, 103.5, 106.8, vol))
            else:
                if first_cross_ext:
                    rows.append((ts, 100.5, 100.7, 94.0, 94.5, vol))
                else:
                    rows.append((ts, 101.2, 101.5, 98.0, 98.2, vol))

    df = pd.DataFrame(rows, columns=["ts", "Open", "High", "Low", "Close", "Volume"]).set_index("ts")
    return df


class TestPMBBotFixes(unittest.TestCase):
    def setUp(self):
        self._orig_earliest = os.environ.pop("EARLIEST_TRADE_TIME_MINS", None)

    def tearDown(self):
        if self._orig_earliest is not None:
            os.environ["EARLIEST_TRADE_TIME_MINS"] = self._orig_earliest
        else:
            os.environ.pop("EARLIEST_TRADE_TIME_MINS", None)

    @patch("reversal_scanner.find_best_option", return_value={"symbol": "TEST_OPT", "strike": 106, "type": "CALL", "exp": "Dec 11", "dte": 9, "mid": 1.5})
    @patch("indicator_bot.get_market_index_alignment", return_value={"spy_above_vwap": True, "qqq_above_vwap": True, "long_aligned": True, "short_aligned": True, "summary": "SPY/QQQ Aligned"})
    def test_0940_locked_out_and_0945_allowed(self, _mock_mkt, _mock_opt):
        df_0940 = _build_5m_df(last_rth_time="09:40", direction="long")
        self.assertIsNone(indicator_bot.evaluate_ticker_process("TEST", df_0940))

        df_0945 = _build_5m_df(last_rth_time="09:45", direction="long")
        res = indicator_bot.evaluate_ticker_process("TEST", df_0945)
        self.assertIsNotNone(res)
        self.assertEqual(res["action"], "BUY")
        self.assertLess(res["stop_loss"], 105.0)

    @patch("reversal_scanner.find_best_option", return_value={"symbol": "TEST_OPT", "strike": 106, "type": "CALL", "exp": "Dec 11", "dte": 9, "mid": 1.5})
    @patch("indicator_bot.get_market_index_alignment", return_value={"spy_above_vwap": True, "qqq_above_vwap": True, "long_aligned": True, "short_aligned": True, "summary": "SPY/QQQ Aligned"})
    def test_rth_atr_and_median_volume_and_first_cross(self, _mock_mkt, _mock_opt):
        # Tiny premarket bars + outlier volume spikes at open/close should NOT block a valid 09:45 breakout
        df = _build_5m_df(
            last_rth_time="09:45",
            direction="long",
            outlier_open_vol=True,
            tiny_pm_range=True,
            first_cross_ext=True,
        )
        res = indicator_bot.evaluate_ticker_process("TEST", df)
        self.assertIsNotNone(res)
        self.assertGreaterEqual(res["rvol"], 1.5)
        # First-cross candle at 111.00 gets capped at 1.5*ATR max stop distance instead of exceeding risk cap
        self.assertGreater(res["stop_loss"], 105.0)
        self.assertLess(res["stop_loss"], res["price"])

        # True chasing bar (opens far above PMH) must still be rejected
        df_chase = _build_5m_df(
            last_rth_time="09:45",
            direction="long",
            outlier_open_vol=True,
            tiny_pm_range=True,
            overext_second_bar=True,
        )
        self.assertIsNone(indicator_bot.evaluate_ticker_process("TEST", df_chase))

    @patch("reversal_scanner.find_best_option", return_value={"symbol": "TEST_OPT", "strike": 98, "type": "PUT", "exp": "Dec 11", "dte": 9, "mid": 1.5})
    @patch("indicator_bot.get_market_index_alignment", return_value={"spy_above_vwap": False, "qqq_above_vwap": False, "long_aligned": False, "short_aligned": True, "summary": "SPY/QQQ Bearish"})
    def test_short_stop_anchored_above_pml(self, _mock_mkt, _mock_opt):
        df = _build_5m_df(last_rth_time="09:45", direction="short", first_cross_ext=False)
        res = indicator_bot.evaluate_ticker_process("TEST", df)
        self.assertIsNotNone(res)
        self.assertEqual(res["action"], "SELL")
        # Hard stop must be anchored above PML (100.0) when within 1.5*ATR cap
        self.assertGreater(res["stop_loss"], 100.0)


if __name__ == "__main__":
    unittest.main()
