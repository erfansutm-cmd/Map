"""
Unit and integration tests for Tehran Pricing Shifts and Date/Shift Selection.
Verifies all 7 shifts, time boundary edge cases, DataFrame filtering,
API endpoint parameters, and caching isolation.
"""
import unittest
from unittest.mock import patch
import pandas as pd
from fastapi.testclient import TestClient

from app.main import app, ANALYSIS_JSON_CACHE
from app.data_source import DAY_CACHE, QUERIED_DATES
from tests.test_engine import make_sample_orders_df
from app.shifts import (
    PRICING_SHIFTS,
    SHIFT_LIST,
    normalize_shift_id,
    get_shift_info,
    get_available_shifts,
    filter_orders_by_shift,
)


class TestPricingShifts(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(app)

    def test_pricing_shifts_definitions(self):
        """Verify the 7 pricing shifts cover 24 hours without gaps."""
        self.assertEqual(len(PRICING_SHIFTS), 8)  # 7 shifts + 'all'
        self.assertIn("all", PRICING_SHIFTS)

        expected_shifts = [
            ("shift_1", "00:00:00", "08:59:59", 9),
            ("shift_2", "09:00:00", "11:59:59", 3),
            ("shift_3", "12:00:00", "14:59:59", 3),
            ("shift_4", "15:00:00", "16:59:59", 2),
            ("shift_5", "17:00:00", "18:59:59", 2),
            ("shift_6", "19:00:00", "21:59:59", 3),
            ("shift_7", "22:00:00", "23:59:59", 2),
        ]

        total_hours = 0
        for s_id, start, end, dur in expected_shifts:
            self.assertIn(s_id, PRICING_SHIFTS)
            info = PRICING_SHIFTS[s_id]
            self.assertEqual(info["start"], start)
            self.assertEqual(info["end"], end)
            self.assertEqual(info["duration_hours"], dur)
            total_hours += dur

        self.assertEqual(total_hours, 24)

    def test_normalize_shift_id(self):
        """Verify normalization of various shift string representations."""
        self.assertEqual(normalize_shift_id("all"), "all")
        self.assertEqual(normalize_shift_id(None), "all")
        self.assertEqual(normalize_shift_id(""), "all")
        self.assertEqual(normalize_shift_id("0"), "all")
        self.assertEqual(normalize_shift_id("all_day"), "all")

        for i in range(1, 8):
            self.assertEqual(normalize_shift_id(f"shift_{i}"), f"shift_{i}")
            self.assertEqual(normalize_shift_id(str(i)), f"shift_{i}")
            self.assertEqual(normalize_shift_id(f"shift {i}"), f"shift_{i}")
            self.assertEqual(normalize_shift_id(f"Shift_{i}"), f"shift_{i}")

        self.assertEqual(normalize_shift_id("invalid_shift"), "all")

    def test_shift_boundary_filtering(self):
        """Test timestamp boundary conditions for filtering."""
        df = pd.DataFrame({
            "order_id": [1, 2, 3, 4, 5, 6, 7, 8],
            "created_at": [
                "2026-11-05 08:59:59",  # Shift 1 end
                "2026-11-05 09:00:00",  # Shift 2 start
                "2026-11-05 11:59:59",  # Shift 2 end
                "2026-11-05 12:00:00",  # Shift 3 start
                "2026-11-05 14:59:59",  # Shift 3 end
                "2026-11-05 15:00:00",  # Shift 4 start
                "2026-11-05 21:59:59",  # Shift 6 end
                "2026-11-05 22:00:00",  # Shift 7 start
            ]
        })

        f1 = filter_orders_by_shift(df, "shift_1")
        self.assertEqual(f1["order_id"].tolist(), [1])

        f2 = filter_orders_by_shift(df, "shift_2")
        self.assertEqual(f2["order_id"].tolist(), [2, 3])

        f3 = filter_orders_by_shift(df, "shift_3")
        self.assertEqual(f3["order_id"].tolist(), [4, 5])

        f4 = filter_orders_by_shift(df, "shift_4")
        self.assertEqual(f4["order_id"].tolist(), [6])

        f6 = filter_orders_by_shift(df, "shift_6")
        self.assertEqual(f6["order_id"].tolist(), [7])

        f7 = filter_orders_by_shift(df, "shift_7")
        self.assertEqual(f7["order_id"].tolist(), [8])

    def test_api_data_shift_parameter_and_cache(self):
        """Test GET /api/data with shift parameter and isolated cache keys."""
        ANALYSIS_JSON_CACHE.clear()
        df_sample = make_sample_orders_df("isfahan", n_orders=50)
        df_sample["created_date"] = "2026-11-05"
        DAY_CACHE[("isfahan", "DELIVERED", 2, "2026-11-05")] = df_sample
        QUERIED_DATES.add(("isfahan", "DELIVERED", 2, "2026-11-05"))

        # Request shift_3
        res3 = self.client.get("/api/data?city=isfahan&start_date=2026-11-05&end_date=2026-11-05&shift=shift_3")
        self.assertEqual(res3.status_code, 200)
        d3 = res3.json()
        self.assertEqual(d3["shift"]["id"], "shift_3")
        self.assertIn("12:00", d3["shift"]["label"])

        # Request shift_6
        res6 = self.client.get("/api/data?city=isfahan&start_date=2026-11-05&end_date=2026-11-05&shift=shift_6")
        self.assertEqual(res6.status_code, 200)
        d6 = res6.json()
        self.assertEqual(d6["shift"]["id"], "shift_6")
        self.assertIn("19:00", d6["shift"]["label"])

        # Verify separate cache entries exist
        self.assertGreaterEqual(len(ANALYSIS_JSON_CACHE), 2)

    @patch("app.main.fetch_orders")
    def test_incentive_plan_evaluation_shift(self, mock_fetch):
        """Test POST /api/incentive-plan/evaluate with shift filter."""
        sample_df = make_sample_orders_df("isfahan", n_orders=50)
        sample_df["created_date"] = "2026-11-05"
        mock_fetch.return_value = (sample_df, "Mock Live Orders", [], ["2026-11-05"])

        csv_hex = "hex_id,resolution\n882c1664cbfffff,8\n"
        csv_bikers = "biker_id\n1001\n1002\n"

        payload = {
            "city": "isfahan",
            "date": "2026-11-05",
            "hexagons_csv": csv_hex,
            "experiment_bikers_csv": csv_bikers,
            "shift": "shift_3",
        }

        res = self.client.post("/api/incentive-plan/evaluate", json=payload)
        self.assertEqual(res.status_code, 200)
        data = res.json()
        self.assertEqual(data["status"], "success")
        self.assertEqual(data["shift"]["id"], "shift_3")
        self.assertIn("Shift 3", data["filters"]["shift"])

        # Test CSV export contains shift label
        res_csv = self.client.post("/api/incentive-plan/export-csv", json=data)
        self.assertEqual(res_csv.status_code, 200)
        csv_text = res_csv.text
        self.assertIn("Shift 3", csv_text)

    def test_normalize_shifts_multi(self):
        """Test multi-shift parsing, normalization, and deduplication."""
        from app.shifts import normalize_shifts
        self.assertEqual(normalize_shifts("all"), ["all"])
        self.assertEqual(normalize_shifts("shift_3,shift_6"), ["shift_3", "shift_6"])
        self.assertEqual(normalize_shifts("6,3,3"), ["shift_3", "shift_6"])
        self.assertEqual(normalize_shifts(["shift_6", "shift_1"]), ["shift_1", "shift_6"])
        # All 7 shifts normalized should return ['all']
        all_7 = ["shift_1", "shift_2", "shift_3", "shift_4", "shift_5", "shift_6", "shift_7"]
        self.assertEqual(normalize_shifts(all_7), ["all"])

    def test_composite_shift_info(self):
        """Test composite shift info generation for combined shifts."""
        from app.shifts import get_shift_info
        info_combo = get_shift_info("shift_3,shift_6")
        self.assertEqual(info_combo["duration_hours"], 6)  # 3h + 3h
        self.assertIn("2 Shifts", info_combo["badge"])
        self.assertIn("12:00", info_combo["label"])
        self.assertIn("19:00", info_combo["label"])

    def test_multi_shift_filtering(self):
        """Verify DataFrame filtering matches orders in any of the selected shifts."""
        from app.shifts import filter_orders_by_shift
        df = pd.DataFrame({
            "order_id": [1, 2, 3, 4],
            "created_at": [
                "2026-11-05 08:30:00",  # Shift 1
                "2026-11-05 13:00:00",  # Shift 3
                "2026-11-05 16:00:00",  # Shift 4
                "2026-11-05 20:00:00",  # Shift 6
            ]
        })
        # Select Shift 1 and Shift 6
        res = filter_orders_by_shift(df, ["shift_1", "shift_6"])
        self.assertEqual(res["order_id"].tolist(), [1, 4])

    def test_bottom_slicer_dom_and_css(self):
        """Verify bottom expandable slicer elements and Power BI multi-select controls exist."""
        with open("app/templates/index.html", "r", encoding="utf-8") as f:
            html = f.read()
        self.assertIn('id="bottomSlicerDrawer"', html)
        self.assertIn('id="slicerDrawerHandle"', html)
        self.assertIn('id="slicerDrawerContent"', html)
        self.assertIn('id="slicerShiftsRow"', html)
        self.assertIn('id="slicerDaysRow"', html)
        self.assertIn('id="btnShiftSelectAll"', html)
        self.assertNotIn('id="btnShiftDeselectAll"', html)
        self.assertIn('id="btnDaySelectAll"', html)
        self.assertNotIn('id="btnDayDeselectAll"', html)

        with open("app/static/css/app.css", "r", encoding="utf-8") as f:
            css = f.read()
        self.assertIn(".bottom-slicer-drawer", css)
        self.assertIn(".slicer-drawer-handle", css)
        self.assertIn(".slicer-card", css)
        self.assertIn(".slicer-day-card", css)
        # Verify uniform sizing for shift cards
        self.assertIn("flex: 0 0 136px;", css)
        self.assertIn("height: 86px;", css)
        # Verify custom sleek scrollbar
        self.assertIn(".slicer-cards-row::-webkit-scrollbar", css)
        self.assertIn(".slicer-days-scroll-row::-webkit-scrollbar", css)

        with open("app/static/js/app.js", "r", encoding="utf-8") as f:
            js = f.read()
        self.assertIn("setupBottomSlicerDrawer", js)
        self.assertIn("onShiftCardClick", js)
        self.assertIn("onDayCardClick", js)
        self.assertIn("e.shiftKey", js)

    def test_prewarm_slices_cache_populates_all_shifts(self):
        """Verify prewarm_slices_cache precomputes all 7 shifts and individual days into ANALYSIS_JSON_CACHE."""
        ANALYSIS_JSON_CACHE.clear()
        city = "isfahan"
        dates = ["2026-11-01", "2026-11-02", "2026-11-03"]

        # Populate DAY_CACHE with sample data
        df = make_sample_orders_df(city, n_orders=200)
        df["created_at"] = pd.date_range("2026-11-01 00:00:00", periods=len(df), freq="15min")
        df["created_date"] = df["created_at"].dt.strftime("%Y-%m-%d")

        for d in dates:
            sub = df[df["created_date"] == d].copy()
            DAY_CACHE[(city, "DELIVERED", 2, d)] = sub
            QUERIED_DATES.add((city, "DELIVERED", 2, d))

        # Query initial all-shifts endpoint
        res = self.client.get(f"/api/data?city={city}&start_date=2026-11-01&end_date=2026-11-03&shift=all")
        self.assertEqual(res.status_code, 200)
        data = res.json()
        self.assertIn("prewarmed_shifts", data)
        self.assertIn("shift_1", data["prewarmed_shifts"])
        self.assertIn("shift_7", data["prewarmed_shifts"])

        # Verify that all 7 shifts are pre-warmed in ANALYSIS_JSON_CACHE
        for s in ["shift_1", "shift_2", "shift_3", "shift_4", "shift_5", "shift_6", "shift_7"]:
            cache_key = (
                city,
                "DELIVERED",
                2,
                30,
                5,
                6,
                10,
                tuple(dates),
                s,
            )
            self.assertIn(cache_key, ANALYSIS_JSON_CACHE, f"Shift {s} was not pre-warmed in ANALYSIS_JSON_CACHE")

        # Now query shift_1: it must be served straight from cache instantly!
        res_shift1 = self.client.get(f"/api/data?city={city}&start_date=2026-11-01&end_date=2026-11-03&shift=shift_1")
        self.assertEqual(res_shift1.status_code, 200)
        shift1_data = res_shift1.json()
        self.assertEqual(shift1_data["shift"]["id"], "shift_1")


if __name__ == "__main__":
    unittest.main()
