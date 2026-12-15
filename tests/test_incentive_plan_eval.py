"""
Unit and Integration Tests for Zone-Based Incentive Plan Results & Evaluation.
Tests CSV parsing, metric calculations (city rides + zone rides for Exp vs Ctrl),
hexagon activity tiering (hot vs cold), per-biker view, and FastAPI endpoints.
"""
import unittest
from unittest.mock import patch
from fastapi.testclient import TestClient
import pandas as pd
import h3

from app.main import app
from app.incentive_eval import (
    parse_hexagons_csv,
    parse_bikers_csv,
    evaluate_incentive_plan,
    generate_incentive_eval_csv,
)
from tests.test_engine import make_sample_orders_df


class TestIncentivePlanEvaluation(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(app)

    def test_parse_hexagons_csv(self):
        """Verify parsing hexagons CSV with standard app export headers."""
        csv_data = """hex_id,resolution,latitude,longitude,city
882c1664cbfffff,8,35.8767,43.8175,isfahan
882c1664c9fffff,8,35.8768,43.8176,isfahan
"""
        hexes = parse_hexagons_csv(csv_data)
        self.assertEqual(len(hexes), 2)
        self.assertIn("882c1664cbfffff", hexes)
        self.assertIn("882c1664c9fffff", hexes)

    def test_parse_bikers_csv(self):
        """Verify parsing biker IDs from app export CSV and custom CSVs with biker_request_id."""
        csv_data = """biker_id,total_rides_in_period,total_rides_in_boundary,percentage_of_rides_in_boundary
5001,20,12,60.0
5002,15,3,20.0
5003,8,0,0.0
"""
        bikers = parse_bikers_csv(csv_data)
        self.assertEqual(len(bikers), 3)
        self.assertEqual(bikers, ["5001", "5002", "5003"])

        # Test biker_request_id header
        csv_biker_req = """order_id,biker_request_id,status
ORD-1,8001,DELIVERED
ORD-2,8002,DELIVERED
ORD-3,8003,DELIVERED
"""
        bikers_req = parse_bikers_csv(csv_biker_req)
        self.assertEqual(len(bikers_req), 3)
        self.assertEqual(bikers_req, ["8001", "8002", "8003"])

        # Test single column biker_request_id
        csv_single = "biker_request_id\n9001\n9002\n"
        self.assertEqual(parse_bikers_csv(csv_single), ["9001", "9002"])

    def test_evaluate_incentive_plan_metrics(self):
        """Verify evaluation correctly computes city rides + zone rides for Exp vs Ctrl groups."""
        hex_zone = ["882c1664cbfffff"]
        exp_bikers = ["101", "102"]
        all_bikers = ["101", "102", "103", "104"]

        # Synthetic orders dataframe
        df = pd.DataFrame({
            "order_id": ["O1", "O2", "O3", "O4", "O5", "O6"],
            "customer_id": [2, 2, 2, 2, 2, 2],
            "status": ["DELIVERED"] * 6,
            "biker_id": ["101", "101", "102", "103", "104", "105"],
            # Orders O1, O2, O4 are in zone (lat/lng inside 882c1664cbfffff)
            "source_latitude": [35.8767, 35.8768, 30.0, 35.8767, 30.0, 30.0],
            "source_longitude": [43.8175, 43.8176, 50.0, 43.8175, 50.0, 50.0],
            "destination_latitude": [35.87, 35.87, 30.0, 35.87, 30.0, 30.0],
            "destination_longitude": [43.81, 43.81, 50.0, 43.81, 50.0, 50.0],
            "final_biker_fare": [50000, 52000, 40000, 45000, 41000, 39000],
            "incentive": [5000, 6000, 0, 0, 0, 0],
            "create_to_accept_contractual": [10.0, 12.0, 8.0, 15.0, 9.0, 7.0],
        })

        results = evaluate_incentive_plan(
            df=df,
            target_hexes=hex_zone,
            experiment_biker_ids=exp_bikers,
            all_biker_ids=all_bikers,
            city="isfahan",
            date="2026-11-10",
        )

        self.assertEqual(results["status"], "success")
        self.assertEqual(results["total_city_orders"], 6)
        self.assertEqual(results["total_zone_orders"], 3)  # O1, O2, O4

        # Experiment group (bikers 101, 102):
        # 101 did O1, O2 (both in zone). 102 did O3 (city, outside zone).
        # Total city rides = 3. Total zone rides = 2.
        exp_stats = results["summary"]["experiment"]
        self.assertEqual(exp_stats["city_total_rides"], 3)
        self.assertEqual(exp_stats["zone_rides"], 2)
        self.assertEqual(exp_stats["active_bikers_count"], 2)

        # Control group (all_bikers - exp = 103, 104):
        # 103 did O4 (in zone). 104 did O5 (city, outside zone).
        # Total city rides = 2. Total zone rides = 1.
        ctrl_stats = results["summary"]["control"]
        self.assertEqual(ctrl_stats["city_total_rides"], 2)
        self.assertEqual(ctrl_stats["zone_rides"], 1)
        self.assertEqual(ctrl_stats["active_bikers_count"], 2)

        # Comparison / Uplift
        comp = results["summary"]["comparison"]
        self.assertEqual(comp["zone_rides_diff"], 1)  # 2 - 1 = +1 ride
        self.assertEqual(comp["zone_rides_uplift_pct"], 100.0)  # +100%

        # Hexagons activity breakdown
        hexagons = results["hexagons"]
        self.assertEqual(len(hexagons), 1)
        self.assertEqual(hexagons[0]["hex_id"], "882c1664cbfffff")
        self.assertEqual(hexagons[0]["total_rides"], 3)
        self.assertEqual(hexagons[0]["experiment_rides"], 2)
        self.assertEqual(hexagons[0]["control_rides"], 1)

        # Per-biker view
        bikers = results["bikers"]
        biker_map = {b["biker_id"]: b for b in bikers}
        self.assertEqual(biker_map["101"]["zone_rides"], 2)
        self.assertEqual(biker_map["101"]["city_total_rides"], 2)
        self.assertEqual(biker_map["101"]["group"], "experiment")
        self.assertEqual(biker_map["103"]["zone_rides"], 1)
        self.assertEqual(biker_map["103"]["group"], "control")

    def test_generate_incentive_eval_csv(self):
        """Verify CSV serialization contains summary, hexagon breakdown, and per-biker records."""
        eval_data = {
            "city": "ISFAHAN",
            "date": "2026-11-10",
            "summary": {
                "experiment": {
                    "total_pool_bikers": 10, "active_bikers_count": 8, "active_rate_pct": 80.0,
                    "zone_active_bikers_count": 6, "zone_penetration_pct": 75.0,
                    "city_total_rides": 50, "zone_rides": 30, "zone_rides_share_pct": 60.0,
                    "avg_zone_rides_per_active_biker": 3.75, "avg_city_rides_per_active_biker": 6.25,
                    "mean_accept_duration": 11.2, "avg_fare": 45000, "avg_incentive": 4000,
                },
                "control": {
                    "total_pool_bikers": 10, "active_bikers_count": 7, "active_rate_pct": 70.0,
                    "zone_active_bikers_count": 3, "zone_penetration_pct": 42.9,
                    "city_total_rides": 42, "zone_rides": 15, "zone_rides_share_pct": 35.7,
                    "avg_zone_rides_per_active_biker": 2.14, "avg_city_rides_per_active_biker": 6.0,
                    "mean_accept_duration": 12.0, "avg_fare": 43000, "avg_incentive": 1000,
                },
                "comparison": {
                    "zone_rides_diff": 15, "zone_rides_uplift_pct": 100.0, "rides_per_biker_uplift_pct": 75.2,
                    "zone_share_delta_pct": 24.3, "experiment_zone_dominance_pct": 66.7,
                },
            },
            "hexagons": [
                {
                    "hex_id": "882c1664cbfffff", "resolution": 8, "total_rides": 30,
                    "experiment_rides": 20, "control_rides": 10, "other_rides": 0,
                    "experiment_share_pct": 66.7, "activity_tier": "high",
                    "mean_accept_duration": 11.0, "avg_fare": 45000, "avg_incentive": 4000,
                }
            ],
            "bikers": [
                {
                    "biker_id": "1001", "group": "experiment", "is_active": True, "has_zone_rides": True,
                    "city_total_rides": 12, "zone_rides": 8, "zone_share_pct": 66.7,
                    "total_fare": 360000, "total_incentive": 32000,
                }
            ],
        }

        csv_text = generate_incentive_eval_csv(eval_data)
        self.assertIn("ZONE INCENTIVE PLAN EVALUATION", csv_text)
        self.assertIn("Rides in Selected Zone,30,15,15 (100.0%)", csv_text)
        self.assertIn("882c1664cbfffff,8,30,20,10,0,66.7,high,11.0,45000,4000", csv_text)
        self.assertIn("1001,experiment,True,True,12,8,66.7,360000,32000", csv_text)

    def test_api_endpoints_incentive_plan(self):
        """Test POST /api/incentive-plan/evaluate and POST /api/incentive-plan/export-csv endpoints."""
        csv_hex = """hex_id,resolution,latitude,longitude,city
882c1664cbfffff,8,35.8767,43.8175,isfahan
"""
        csv_bikers = """biker_id,total_rides_in_period
5001,10
5002,15
"""
        # Test 1: When ClickHouse is not available, returns 503
        payload_db_err = {
            "city": "isfahan",
            "date": "2026-11-05",
            "hexagons_csv": csv_hex,
            "experiment_bikers_csv": csv_bikers,
        }
        with patch("app.main.fetch_orders", side_effect=RuntimeError("Connection timed out")):
            res_db_err = self.client.post("/api/incentive-plan/evaluate", json=payload_db_err)
            self.assertEqual(res_db_err.status_code, 503)
            self.assertIn("Database Connection Error", res_db_err.json()["detail"])

        # Test 2: Validation of hex_id column requirement (missing hex_id returns 400)
        invalid_hex_payload = {
            "city": "isfahan",
            "date": "2026-11-05",
            "hexagons_csv": "invalid_column,resolution\n12345,8",
            "experiment_bikers_csv": csv_bikers,
            "allow_fallback": True,
        }
        res_inv_hex = self.client.post("/api/incentive-plan/evaluate", json=invalid_hex_payload)
        self.assertEqual(res_inv_hex.status_code, 400)
        self.assertIn("hex_id", res_inv_hex.json()["detail"])

        # Test 3: Validation of biker_id column requirement (missing biker_id returns 400)
        invalid_biker_payload = {
            "city": "isfahan",
            "date": "2026-11-05",
            "hexagons_csv": csv_hex,
            "experiment_bikers_csv": "courier_phone,rides\n09120000000,10",
            "allow_fallback": True,
        }
        res_inv_biker = self.client.post("/api/incentive-plan/evaluate", json=invalid_biker_payload)
        self.assertEqual(res_inv_biker.status_code, 400)
        self.assertIn("biker_id", res_inv_biker.json()["detail"])

        # Test 4: Successful evaluation with valid headers (with live orders)
        payload = {
            "city": "isfahan",
            "date": "2026-11-05",
            "hexagons_csv": csv_hex,
            "experiment_bikers_csv": csv_bikers,
        }

        sample_df = make_sample_orders_df("isfahan", n_orders=50)
        sample_df["created_date"] = "2026-11-05"
        sample_df.attrs["last_created_at"] = "2026-11-05 21:00:00"

        with patch("app.main.fetch_orders", return_value=(sample_df, "Mock Live Orders", [], ["2026-11-05"])):
            res = self.client.post("/api/incentive-plan/evaluate", json=payload)
            self.assertEqual(res.status_code, 200)
            data = res.json()
            self.assertEqual(data["status"], "success")
            self.assertIn("summary", data)
            self.assertIn("hexagons", data)
            self.assertIn("bikers", data)
            self.assertIn("data_source", data)
            self.assertIn("last_created_at", data)
            self.assertIsNotNone(data["last_created_at"])

            # Test CSV export
            res_csv = self.client.post("/api/incentive-plan/export-csv", json={"evaluation": data})
            self.assertEqual(res_csv.status_code, 200)
            self.assertIn("ZONE INCENTIVE PLAN EVALUATION", res_csv.text)

    def test_distinct_order_id_enforcement(self):
        """Verify duplicate order_ids are strictly deduplicated for distinct order counts."""
        hex_zone = ["882c1664cbfffff"]
        exp_bikers = ["101"]

        # DataFrame containing duplicate row for order O1
        df_duplicates = pd.DataFrame({
            "order_id": ["O1", "O1", "O2"],
            "customer_id": [2, 2, 2],
            "status": ["DELIVERED", "DELIVERED", "DELIVERED"],
            "biker_id": ["101", "101", "101"],
            "source_latitude": [35.8767, 35.8767, 35.8767],
            "source_longitude": [43.8175, 43.8175, 43.8175],
            "final_biker_fare": [50000, 50000, 45000],
            "incentive": [5000, 5000, 2000],
            "create_to_accept_contractual": [10.0, 10.0, 12.0],
        })

        results = evaluate_incentive_plan(
            df=df_duplicates,
            target_hexes=hex_zone,
            experiment_biker_ids=exp_bikers,
            city="isfahan",
            date="2026-11-10",
        )

        # 3 rows in df, but only 2 distinct order_ids (O1, O2)
        self.assertEqual(results["total_city_orders"], 2)
        self.assertEqual(results["total_zone_orders"], 2)
        self.assertEqual(results["summary"]["experiment"]["zone_rides"], 2)

    def test_rides_strictly_counted_by_source_in_hexagons(self):
        """Verify that rides for each biker are strictly counted based on SOURCE being in the target hexagons."""
        # Define two distinct hexagons
        hex_zone = h3.latlng_to_cell(32.6546, 51.6680, 8)
        hex_outside = h3.latlng_to_cell(32.7500, 51.7500, 8)
        self.assertNotEqual(hex_zone, hex_outside)

        df = pd.DataFrame({
            "order_id": ["O1", "O2", "O3", "O4"],
            "customer_id": [2, 2, 2, 2],
            "status": ["DELIVERED", "DELIVERED", "DELIVERED", "DELIVERED"],
            "biker_id": ["B_SRC_IN", "B_DST_IN", "B_BOTH_IN", "B_OUTSIDE"],
            # O1: Source in zone, Dest outside -> biker B_SRC_IN
            # O2: Source outside, Dest in zone -> biker B_DST_IN
            # O3: Source in zone, Dest in zone -> biker B_BOTH_IN
            # O4: Source outside, Dest outside -> biker B_OUTSIDE
            "source_latitude": [32.6546, 32.7500, 32.6546, 32.7500],
            "source_longitude": [51.6680, 51.7500, 51.6680, 51.7500],
            "destination_latitude": [32.7500, 32.6546, 32.6546, 32.7500],
            "destination_longitude": [51.7500, 51.6680, 51.6680, 51.7500],
            "final_biker_fare": [50000, 50000, 40000, 45000],
            "incentive": [5000, 0, 4000, 0],
            "create_to_accept_contractual": [10.0, 12.0, 8.0, 15.0],
        })

        results = evaluate_incentive_plan(
            df=df,
            target_hexes=[hex_zone],
            experiment_biker_ids=["B_SRC_IN", "B_DST_IN", "B_BOTH_IN", "B_OUTSIDE"],
            city="isfahan",
            date="2026-11-10",
        )

        biker_dict = {b["biker_id"]: b for b in results["bikers"]}

        # B_SRC_IN has SOURCE in zone -> MUST have zone_rides == 1
        self.assertEqual(biker_dict["B_SRC_IN"]["zone_rides"], 1)
        self.assertEqual(biker_dict["B_SRC_IN"]["city_total_rides"], 1)

        # B_DST_IN has SOURCE OUTSIDE zone (only destination in zone) -> MUST have zone_rides == 0
        self.assertEqual(biker_dict["B_DST_IN"]["zone_rides"], 0)
        self.assertEqual(biker_dict["B_DST_IN"]["city_total_rides"], 1)

        # B_BOTH_IN has SOURCE in zone -> MUST have zone_rides == 1
        self.assertEqual(biker_dict["B_BOTH_IN"]["zone_rides"], 1)
        self.assertEqual(biker_dict["B_BOTH_IN"]["city_total_rides"], 1)

        # B_OUTSIDE has SOURCE outside zone -> MUST have zone_rides == 0
        self.assertEqual(biker_dict["B_OUTSIDE"]["zone_rides"], 0)
        self.assertEqual(biker_dict["B_OUTSIDE"]["city_total_rides"], 1)

        # Total zone orders in evaluation must be exactly 2 (O1 and O3)
        self.assertEqual(results["total_zone_orders"], 2)

    def test_single_date_query_and_last_created_at(self):
        """Verify that single-day queries extract and provide last_created_at for cache verification."""
        from datetime import date as dt_date
        today_str = dt_date.today().strftime("%Y-%m-%d")

        sample_df = make_sample_orders_df("isfahan", n_orders=50)
        sample_df["created_date"] = today_str
        sample_df.attrs["last_created_at"] = f"{today_str} 22:00:00"

        payload = {
            "city": "isfahan",
            "date": today_str,
            "hexagons_csv": "882c1664cbfffff\n",
            "experiment_bikers_csv": "5001\n",
        }
        with patch("app.main.fetch_orders", return_value=(sample_df, "Mock Live Orders", [], [today_str])):
            res = self.client.post("/api/incentive-plan/evaluate", json=payload)
            self.assertEqual(res.status_code, 200)
            data = res.json()
            self.assertIn("last_created_at", data)
            self.assertEqual(data["date"], today_str)


if __name__ == "__main__":
    unittest.main()
