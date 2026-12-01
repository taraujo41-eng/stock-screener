import os
import tempfile
import unittest
from unittest.mock import patch

import numpy as np
import pandas as pd

import bb_3sd_scanner
import reversal_scanner
import app as scanner_app


def _make_df(closes, highs=None, lows=None, volumes=None):
    n = len(closes)
    dates = pd.date_range("2026-10-01", periods=n, freq="B")
    closes = [float(c) for c in closes]
    highs = [float(h) for h in highs] if highs is not None else [c + 0.5 for c in closes]
    lows = [float(l) for l in lows] if lows is not None else [c - 0.5 for c in closes]
    volumes = [int(v) for v in volumes] if volumes is not None else [1_000_000] * n
    return pd.DataFrame(
        {
            "Open": closes,
            "High": highs,
            "Low": lows,
            "Close": closes,
            "Volume": volumes,
        },
        index=dates,
    )


class TestBB3SDScanner(unittest.TestCase):
    def test_core_band_calculations(self):
        # 19 bars oscillating around 100 so dev > 0, then 1 final bar
        closes = [99.0 if i % 2 == 0 else 101.0 for i in range(19)] + [100.0]
        df = _make_df(closes)
        ind = bb_3sd_scanner.compute_bb_3sd_indicators(df, length=20, mult=3.0, rsi_length=14)
        last = ind.iloc[-1]

        expected_basis = float(pd.Series(closes).mean())
        expected_dev = float(pd.Series(closes).std(ddof=0))
        self.assertAlmostEqual(float(last["bb_basis"]), expected_basis, places=6)
        self.assertAlmostEqual(float(last["bb_dev"]), expected_dev, places=6)
        self.assertAlmostEqual(float(last["bb_upper"]), expected_basis + 3.0 * expected_dev, places=6)
        self.assertAlmostEqual(float(last["bb_lower"]), expected_basis - 3.0 * expected_dev, places=6)

    def test_lower_and_upper_triggers_and_scan_mode(self):
        base_closes = [100.0 + (1.0 if i % 2 == 0 else -1.0) for i in range(24)]

        # Lower pierce: last close drops sharply below lower 3-SD band
        low_closes = base_closes + [85.0]
        df_low = _make_df(low_closes, highs=[c + 0.3 for c in low_closes], lows=[c - 0.5 for c in low_closes])
        hit_low = bb_3sd_scanner.analyze_3sd_bollinger_band("NVDA", df_low, {"scan_mode": "both"})
        self.assertIsNotNone(hit_low)
        self.assertEqual(hit_low["band_side"], "lower")
        self.assertEqual(hit_low["Direction"], "Bullish")
        self.assertIn("Pierce", hit_low["triggered_condition"])
        self.assertIsNone(bb_3sd_scanner.analyze_3sd_bollinger_band("NVDA", df_low, {"scan_mode": "upper"}))

        # Lower touch with close back inside (require_close_inside=True)
        # Keep close at 100 (inside bands) but wick low down to 85 (below lower band)
        touch_closes = base_closes + [100.0]
        touch_lows = [c - 0.2 for c in base_closes] + [85.0]
        df_touch = _make_df(touch_closes, highs=[c + 0.2 for c in touch_closes], lows=touch_lows)
        hit_inside = bb_3sd_scanner.analyze_3sd_bollinger_band(
            "AAPL", df_touch, {"scan_mode": "lower", "require_close_inside": True}
        )
        self.assertIsNotNone(hit_inside)
        self.assertIn("Rejection", hit_inside["triggered_condition"])
        # Meanwhile pierce fails require_close_inside=True
        self.assertIsNone(
            bb_3sd_scanner.analyze_3sd_bollinger_band(
                "NVDA", df_low, {"scan_mode": "lower", "require_close_inside": True}
            )
        )

        # Upper pierce: last close spikes above upper 3-SD band
        high_closes = base_closes + [115.0]
        df_high = _make_df(high_closes, highs=[c + 0.5 for c in high_closes], lows=[c - 0.3 for c in high_closes])
        hit_high = bb_3sd_scanner.analyze_3sd_bollinger_band("TSLA", df_high, {"scan_mode": "both"})
        self.assertIsNotNone(hit_high)
        self.assertEqual(hit_high["band_side"], "upper")
        self.assertEqual(hit_high["Direction"], "Bearish")
        self.assertIn("Pierce", hit_high["triggered_condition"])
        self.assertIsNone(bb_3sd_scanner.analyze_3sd_bollinger_band("TSLA", df_high, {"scan_mode": "lower"}))

    def test_liquidity_volume_spike_and_rsi_filters(self):
        base_closes = [100.0 + (1.0 if i % 2 == 0 else -1.0) for i in range(24)]
        low_closes = base_closes + [85.0]

        # Min price filter
        penny_closes = [2.0 + (0.1 if i % 2 == 0 else -0.1) for i in range(24)] + [1.0]
        df_penny = _make_df(penny_closes, highs=[c + 0.05 for c in penny_closes], lows=[c - 0.05 for c in penny_closes])
        self.assertIsNone(bb_3sd_scanner.analyze_3sd_bollinger_band("PENY", df_penny, {"min_price": 5.0}))

        # Min avg volume filter
        df_illiquid = _make_df(low_closes, volumes=[100_000] * 25)
        self.assertIsNone(bb_3sd_scanner.analyze_3sd_bollinger_band("ILLQ", df_illiquid, {"min_avg_volume": 500_000}))

        # Optional volume spike filter
        df_nospike = _make_df(low_closes, volumes=[1_000_000] * 24 + [1_000_000])
        self.assertIsNone(
            bb_3sd_scanner.analyze_3sd_bollinger_band(
                "MSFT", df_nospike, {"use_volume_spike": True, "vol_multiplier": 1.5}
            )
        )
        df_spike = _make_df(low_closes, volumes=[1_000_000] * 24 + [2_000_000])
        self.assertIsNotNone(
            bb_3sd_scanner.analyze_3sd_bollinger_band(
                "MSFT", df_spike, {"use_volume_spike": True, "vol_multiplier": 1.5}
            )
        )

        # Optional RSI filter
        # Strong prior uptrend then sharp drop -> lower 3-SD pierce with RSI > 10
        uptrend = [100.0 + i * 2.0 for i in range(20)] + [140.0, 142.0, 144.0, 146.0, 75.0]
        df_uptrend_drop = _make_df(uptrend, highs=[c + 0.5 for c in uptrend], lows=[c - 0.5 for c in uptrend])
        res_no_rsi = bb_3sd_scanner.analyze_3sd_bollinger_band("META", df_uptrend_drop, {"use_rsi_filter": False})
        self.assertIsNotNone(res_no_rsi)
        # Strict RSI oversold threshold (10.0) blocks it when RSI > 10
        res_strict_rsi = bb_3sd_scanner.analyze_3sd_bollinger_band(
            "META", df_uptrend_drop, {"use_rsi_filter": True, "rsi_oversold": 10.0}
        )
        self.assertIsNone(res_strict_rsi)
        # Sustained selloff gives RSI <= 30
        selloff = [120.0 - i * 0.5 for i in range(24)] + [85.0]
        df_selloff = _make_df(selloff, highs=[c + 0.2 for c in selloff], lows=[c - 0.2 for c in selloff])
        res_rsi_ok = bb_3sd_scanner.analyze_3sd_bollinger_band(
            "AMD", df_selloff, {"use_rsi_filter": True, "rsi_length": 14, "rsi_oversold": 30.0}
        )
        self.assertIsNotNone(res_rsi_ok)
        self.assertLessEqual(res_rsi_ok["rsi"], 30.0)

    def test_watchlist_scan_integration(self):
        base_closes = [100.0 + (1.0 if i % 2 == 0 else -1.0) for i in range(24)]
        df_hit = _make_df(base_closes + [85.0])
        df_flat = _make_df(base_closes + [100.0])

        with patch.object(reversal_scanner, "fetch_batch_concurrent", return_value={"AAPL": df_hit, "MSFT": df_flat}), \
             patch.object(reversal_scanner, "get_market_sentiment", return_value={"sentiment": "Bullish", "is_bullish": True}):
            df_out = reversal_scanner.watchlist_scan(["AAPL", "MSFT"], mode="watchlist", bb_config={"scan_mode": "both"})

        self.assertFalse(df_out.empty)
        self.assertEqual(list(df_out["Ticker"]), ["AAPL"])
        self.assertTrue(bool(df_out.iloc[0]["Is_3SD_BB"]))
        self.assertEqual(df_out.attrs.get("bb_config", {}).get("scan_mode"), "both")

    def test_flask_bb_config_endpoints(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg_path = os.path.join(tmpdir, "watchlist_bb_config.json")
            with patch.object(scanner_app, "WATCHLIST_BB_CONFIG_FILE", cfg_path):
                client = scanner_app.app.test_client()

                r_get = client.get("/api/watchlist/bb-config")
                self.assertEqual(r_get.status_code, 200)
                data_get = r_get.get_json()
                self.assertTrue(data_get["ok"])
                self.assertEqual(data_get["config"]["length"], 20)
                self.assertEqual(data_get["config"]["mult"], 3.0)

                r_post = client.post("/api/watchlist/bb-config", json={
                    "length": 25,
                    "mult": 2.8,
                    "scan_mode": "lower",
                    "use_volume_spike": True,
                    "vol_multiplier": 1.8,
                    "use_rsi_filter": True,
                })
                self.assertEqual(r_post.status_code, 200)
                data_post = r_post.get_json()
                self.assertEqual(data_post["config"]["length"], 25)
                self.assertEqual(data_post["config"]["mult"], 2.8)
                self.assertEqual(data_post["config"]["scan_mode"], "lower")
                self.assertTrue(data_post["config"]["use_volume_spike"])
                self.assertTrue(data_post["config"]["use_rsi_filter"])

                r_reset = client.post("/api/watchlist/bb-config", json={"reset": True})
                self.assertEqual(r_reset.status_code, 200)
                data_reset = r_reset.get_json()
                self.assertEqual(data_reset["config"]["length"], 20)
                self.assertEqual(data_reset["config"]["mult"], 3.0)
                self.assertEqual(data_reset["config"]["scan_mode"], "both")


if __name__ == "__main__":
    unittest.main()
