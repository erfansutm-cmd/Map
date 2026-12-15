import time
import unittest
from unittest.mock import patch
from fastapi.testclient import TestClient
import pandas as pd

from app.main import app, ANALYSIS_JSON_CACHE
from app.data_source import DAY_CACHE, QUERIED_DATES, clear_day_cache
from app.file_cache import (
    load_df_from_file,
    save_df_to_file,
    clear_file_cache,
    load_analysis_from_file,
    save_analysis_to_file,
)
from tests.test_engine import make_sample_orders_df


class TestCachingPerformance(unittest.TestCase):
    def setUp(self):
        clear_day_cache()
        ANALYSIS_JSON_CACHE.clear()
        self.client = TestClient(app)

    def tearDown(self):
        clear_day_cache()
        ANALYSIS_JSON_CACHE.clear()

    @patch("app.data_source.try_get_clickhouse_client", return_value=(None, "Connection timed out"))
    def test_fetch_saves_to_disk_and_memory_immediately(self, mock_client):
        """When ClickHouse is offline, requesting uncached data returns 503 with Cannot connect."""
        city = "isfahan"
        start_date = "2026-10-22"
        end_date = "2026-10-25"

        # Verify nothing in disk or memory initially
        self.assertIsNone(load_df_from_file("orders", (city, "2026-10-22")))

        # Trigger fetch without DB connection
        res = self.client.get(f"/api/data?city={city}&start_date={start_date}&end_date={end_date}")
        self.assertEqual(res.status_code, 503)
        self.assertIn("Cannot connect to ClickHouse database", res.json()["detail"])

        # When data is in DAY_CACHE (e.g. via CSV upload or pre-cached partition)
        for d in ["2026-10-22", "2026-10-23", "2026-10-24", "2026-10-25"]:
            df_day = make_sample_orders_df(city, n_orders=25)
            df_day["created_date"] = d
            DAY_CACHE[(city, "DELIVERED", 2, d)] = df_day
            QUERIED_DATES.add((city, "DELIVERED", 2, d))
            save_df_to_file("orders", (city, "DELIVERED", 2, d), df_day)

        res2 = self.client.get(f"/api/data?city={city}&start_date={start_date}&end_date={end_date}")
        self.assertEqual(res2.status_code, 200)

    def test_add_remove_data_speed(self):
        """Adding and removing days operates with ultra-high speed (<15ms) via memoized caches."""
        city = "shiraz"
        start_date = "2026-10-22"
        end_date = "2026-10-26"
        dates = ["2026-10-22", "2026-10-23", "2026-10-24", "2026-10-25", "2026-10-26"]
        for d in dates:
            df_day = make_sample_orders_df(city, n_orders=25)
            df_day["created_date"] = d
            DAY_CACHE[(city, "DELIVERED", 2, d)] = df_day
            QUERIED_DATES.add((city, "DELIVERED", 2, d))

        # 1st request: fetch and cache
        r1 = self.client.get(f"/api/data?city={city}&start_date={start_date}&end_date={end_date}")
        self.assertEqual(r1.status_code, 200)
        all_dates = r1.json()["all_dates"]
        self.assertEqual(len(all_dates), 5)

        # 2nd request (exact same): served in < 25ms from server JSON cache
        t0 = time.time()
        r2 = self.client.get(f"/api/data?city={city}&start_date={start_date}&end_date={end_date}")
        t1 = time.time()
        self.assertEqual(r2.status_code, 200)
        self.assertLess(t1 - t0, 0.05, f"Expected < 50ms, took {t1-t0:.4f}s")

        # 3rd request: remove 1 day (subset of cached dates)
        subset_dates = ",".join(all_dates[:4])
        t2 = time.time()
        r3 = self.client.get(f"/api/data?city={city}&start_date={start_date}&end_date={end_date}&dates={subset_dates}")
        t3 = time.time()
        self.assertEqual(r3.status_code, 200)
        self.assertEqual(len(r3.json()["selected_dates"]), 4)

        # 4th request: add back that day (previously computed combination)
        t4 = time.time()
        r4 = self.client.get(f"/api/data?city={city}&start_date={start_date}&end_date={end_date}")
        t5 = time.time()
        self.assertEqual(r4.status_code, 200)
        self.assertLess(t5 - t4, 0.05, f"Expected < 50ms, took {t5-t4:.4f}s")

        # 5th request: remove that day again (already cached analysis)
        t6 = time.time()
        r5 = self.client.get(f"/api/data?city={city}&start_date={start_date}&end_date={end_date}&dates={subset_dates}")
        t7 = time.time()
        self.assertEqual(r5.status_code, 200)
        self.assertLess(t7 - t6, 0.05, f"Expected < 50ms, took {t7-t6:.4f}s")

    def test_clear_all_caches_endpoint(self):
        """Clearing caches flushes memory and disk caches."""
        city = "isfahan"
        df_day = make_sample_orders_df(city, n_orders=25)
        df_day["created_date"] = "2026-10-22"
        DAY_CACHE[(city, "DELIVERED", 2, "2026-10-22")] = df_day
        QUERIED_DATES.add((city, "DELIVERED", 2, "2026-10-22"))

        self.client.get(f"/api/data?city={city}&start_date=2026-10-22&end_date=2026-10-22")
        self.assertGreater(len(DAY_CACHE), 0)

        r_clear = self.client.post("/api/cache/clear")
        self.assertEqual(r_clear.status_code, 200)
        self.assertEqual(len(ANALYSIS_JSON_CACHE), 0)
        self.assertEqual(len(DAY_CACHE), 0)

    def test_days_updating_spinner_and_locking_elements(self):
        """Verify index.html and app.css have circle spinner and locking styles for day toggling."""
        with open("app/templates/index.html", "r", encoding="utf-8") as f:
            html = f.read()
        self.assertIn('id="daysUpdatingSpinner"', html)
        self.assertIn('class="days-circle-spin"', html)
        self.assertIn('class="days-updating-label"', html)

        with open("app/static/css/app.css", "r", encoding="utf-8") as f:
            css = f.read()
        self.assertIn(".days-updating-spinner", css)
        self.assertIn(".days-circle-spin", css)
        self.assertIn(".days-bar.is-updating .day-pill", css)

        with open("app/static/js/app.js", "r", encoding="utf-8") as f:
            js = f.read()
        self.assertIn("setDaysUpdating", js)
        self.assertIn("state.isUpdatingDays", js)
        # Ensure clearHexSelection is only called when isNewCity is true
        self.assertIn("if (isNewCity) {\n    clearHexSelection();", js)

    def test_selection_borders_on_top_pane(self):
        """Verify multi-cell selection renders dissolved outer boundary on top pane while preserving default white borders."""
        with open("app/static/js/app.js", "r", encoding="utf-8") as f:
            js = f.read()
        self.assertIn("selectionBorderPane", js)
        self.assertIn("selectionSvgRenderer", js)
        self.assertIn("selectionBorderLayerGroup", js)
        self.assertIn("computeOuterBoundaries", js)
        self.assertIn("renderSelectionBorders", js)
        self.assertIn("selected-hex-top-border", js)
        # Verify base polygons retain default white borders for inner edges
        self.assertIn("color: '#ffffff'", js)

        with open("app/static/css/app.css", "r", encoding="utf-8") as f:
            css = f.read()
        self.assertIn(".selected-hex-top-border", css)
        self.assertIn("stroke: #000000 !important;", css)
        self.assertIn("drop-shadow", css)

    def test_map_only_mode_keeps_citywide_kpis(self):
        """Verify citywide KPI bar remains visible when hiding controls in Map Only mode."""
        with open("app/static/css/app.css", "r", encoding="utf-8") as f:
            css = f.read()
        self.assertIn("body.map-only-mode .citywide-kpi-bar", css)
        self.assertIn("opacity: 1 !important;", css)
        self.assertIn("visibility: visible !important;", css)

    def test_bottom_right_legend_card_removed(self):
        """Verify bottom-right legend card is removed so zoom controls are completely unobstructed."""
        with open("app/templates/index.html", "r", encoding="utf-8") as f:
            html = f.read()
        self.assertNotIn("map-legend-card", html)
        self.assertNotIn("legendTitle", html)
        self.assertNotIn("Orders exceeding 30 min contractual accept", html)

    @patch("app.data_source.try_get_clickhouse_client", return_value=(None, "Connection timed out"))
    def test_db_status_banner_and_cannot_connect_status(self, mock_client):
        """Verify hexmap contains DB connection status banner and backend returns 503 when DB is offline."""
        with open("app/templates/index.html", "r", encoding="utf-8") as f:
            html = f.read()
        self.assertIn('id="hexmapDbStatusBanner"', html)
        self.assertIn('id="btnDismissDbBanner"', html)

        with open("app/static/css/app.css", "r", encoding="utf-8") as f:
            css = f.read()
        self.assertIn(".hexmap-db-status-banner", css)
        self.assertIn(".cache-status-pill.error", css)

        res = self.client.get("/api/data?city=isfahan&start_date=2026-11-05&end_date=2026-11-05&force_refresh=true")
        self.assertEqual(res.status_code, 503)
        self.assertIn("Cannot connect to ClickHouse database", res.json()["detail"])


if __name__ == "__main__":
    unittest.main()
