"""
Zone-Based Incentive Plan Evaluation Service.
Computes performance of Experiment vs Control biker groups within designated H3 hexagons
and across the whole city on a selected single date.
"""
import io
import csv
from typing import Any, Dict, Iterable, List, Optional, Set, Tuple, Union
import numpy as np
import pandas as pd
import h3
from app.shifts import get_shift_info, normalize_shift_id


def parse_hexagons_csv(content: Union[str, bytes], require_column: bool = True) -> List[str]:
    """
    Parse H3 hexagons from CSV content exported by the app or uploaded by user.
    Validates that CSV has a 'hex_id' column (or 'hex', 'hexagon', 'h3_index').
    """
    if isinstance(content, bytes):
        content = content.decode("utf-8", errors="replace")

    content = content.strip()
    if not content:
        return []

    cells = set()
    reader = csv.reader(io.StringIO(content))
    rows = [r for r in reader if r and any(str(c).strip() for c in r)]
    if not rows:
        return []

    first_row = [str(col).strip().lower().replace(" ", "_") for col in rows[0]]
    hex_col_idx = None
    known_hex_headers = {"hex_id", "hex", "hexagon", "h3_index", "h3", "cell", "cell_id"}

    for idx, col in enumerate(first_row):
        if col in known_hex_headers or "hex_id" in col or col.startswith("hex"):
            hex_col_idx = idx
            break

    start_idx = 1
    if hex_col_idx is None:
        first_item = str(rows[0][0]).strip().lower()
        is_raw_hex = False
        try:
            if len(first_item) >= 12 and h3.is_valid_cell(first_item):
                is_raw_hex = True
        except Exception:
            pass

        if is_raw_hex:
            hex_col_idx = 0
            start_idx = 0
        else:
            if require_column:
                raise ValueError("Hexagons CSV must contain a 'hex_id' column")
            hex_col_idx = 0
            start_idx = 1

    for row in rows[start_idx:]:
        if not row:
            continue
        val = ""
        if hex_col_idx < len(row):
            val = str(row[hex_col_idx]).strip().lower()
        elif len(row) > 0:
            val = str(row[0]).strip().lower()

        if val and val not in known_hex_headers:
            try:
                if h3.is_valid_cell(val):
                    cells.add(val)
            except Exception:
                pass

    return sorted(cells)


def normalize_biker_id(val: Any) -> str:
    """
    Standardize biker ID to string representation, stripping any trailing '.0'
    float conversion artifacts resulting from pandas/ClickHouse numeric types.
    """
    if val is None or pd.isna(val):
        return ""
    if isinstance(val, (int, np.integer)):
        return str(val).strip()
    if isinstance(val, (float, np.floating)):
        if np.isnan(val) or np.isinf(val):
            return ""
        if val.is_integer():
            return str(int(val)).strip()
        return str(val).strip()
    s = str(val).strip()
    if s.endswith(".0"):
        part = s[:-2]
        if part.isdigit() or (part.startswith("-") and part[1:].isdigit()):
            return part
    return s


def parse_bikers_csv(content: Union[str, bytes], require_column: bool = True) -> List[str]:
    """
    Parse biker IDs from CSV content exported by the app or uploaded by user.
    Validates that CSV contains a 'biker_id' column (or 'biker_request_id', 'biker', 'driver_id', etc.).
    Supports single-column or multi-column CSVs.
    """
    if isinstance(content, bytes):
        content = content.decode("utf-8", errors="replace")

    content = content.strip()
    if not content:
        return []

    reader = csv.reader(io.StringIO(content))
    rows = [r for r in reader if r and any(str(c).strip() for c in r)]
    if not rows:
        return []

    first_row = [str(col).strip().lower().replace(" ", "_") for col in rows[0]]
    biker_col_idx = None
    known_biker_headers = {
        "biker_id", "biker_request_id", "biker", "driver_id", "courier_id",
        "rider_id", "driver", "courier", "rider", "biker_req_id", "request_id",
        "biker_str"
    }

    for idx, col in enumerate(first_row):
        if col in known_biker_headers or "biker_id" in col or "biker" in col:
            biker_col_idx = idx
            break

    start_idx = 1
    if biker_col_idx is None:
        first_item = str(rows[0][0]).strip()
        # Check if first row is pure numeric ID (e.g. raw single column of biker IDs like 5001)
        if first_item.isdigit() and len(first_row) == 1:
            biker_col_idx = 0
            start_idx = 0
        else:
            if require_column:
                raise ValueError("Bikers CSV must contain a 'biker_id' column")
            biker_col_idx = 0
            start_idx = 1

    bikers = set()
    for row in rows[start_idx:]:
        if not row:
            continue
        val = ""
        if biker_col_idx < len(row):
            val = str(row[biker_col_idx]).strip()
        elif len(row) > 0:
            val = str(row[0]).strip()

        if val and val.lower() not in known_biker_headers:
            b_norm = normalize_biker_id(val)
            if b_norm:
                bikers.add(b_norm)

    return sorted(bikers)


def evaluate_incentive_plan(
    df: pd.DataFrame,
    target_hexes: Iterable[str],
    experiment_biker_ids: Iterable[str],
    all_biker_ids: Optional[Iterable[str]] = None,
    city: str = "",
    date: str = "",
    layer: str = "source",
    shift: str = "all",
) -> Dict[str, Any]:
    """
    Evaluate zone-based incentive plan metrics on df (for customer_id=2, status=DELIVERED):
    - Rides in whole city vs rides in selected zone.
    - Experiment Group vs Control Group (all_bikers - experiment_bikers, or other active bikers).
    - Hexagon activity breakdown (hot/peak vs cold/low).
    - Per-biker performance records.
    - Supports filtering by Tehran pricing shifts.
    """
    shift_info = get_shift_info(shift)
    target_hex_set = {str(h).strip().lower() for h in target_hexes if str(h).strip()}
    exp_biker_set = {normalize_biker_id(b) for b in experiment_biker_ids if normalize_biker_id(b)}

    if all_biker_ids is not None:
        all_biker_set = {normalize_biker_id(b) for b in all_biker_ids if normalize_biker_id(b)}
        ctrl_biker_set = all_biker_set - exp_biker_set
    else:
        ctrl_biker_set = None

    # For zone incentive plan evaluation, rides are strictly evaluated based on SOURCE location
    # (i.e. order pickup origin located inside the target incentive zone hexagons)
    lat_col = None
    lng_col = None
    for c in ["source_latitude", "src_lat", "pickup_latitude", "latitude"]:
        if c in df.columns:
            lat_col = c
            break
    for c in ["source_longitude", "src_lon", "src_lng", "pickup_longitude", "longitude"]:
        if c in df.columns:
            lng_col = c
            break

    if not lat_col or not lng_col:
        lat_col = "source_latitude"
        lng_col = "source_longitude"

    # Standardize biker_id column
    biker_col = "biker_id" if "biker_id" in df.columns else None
    if not biker_col:
        for alias in ["courier_id", "driver_id", "rider_id", "biker"]:
            if alias in df.columns:
                biker_col = alias
                break

    # If df is empty or required columns missing
    if len(df) == 0 or not biker_col or lat_col not in df.columns or lng_col not in df.columns:
        return _build_empty_evaluation(city, date, len(target_hex_set), len(exp_biker_set), len(ctrl_biker_set or []), shift=shift)

    # Filter out missing coordinates and null bikers
    valid = df[df[lat_col].notnull() & df[lng_col].notnull() & df[biker_col].notnull()].copy()

    # Ensure coordinates are numeric and non-zero
    valid[lat_col] = pd.to_numeric(valid[lat_col], errors="coerce")
    valid[lng_col] = pd.to_numeric(valid[lng_col], errors="coerce")
    valid = valid[valid[lat_col].notnull() & valid[lng_col].notnull()]
    valid = valid[(valid[lat_col] != 0.0) & (valid[lng_col] != 0.0)]

    # Filter for customer_id = 2 if column exists
    for c in df.columns:
        if c.lower() in ("customer_id", "customer"):
            valid = valid[valid[c].astype(str).str.strip() == "2"]
            break

    # Filter for status == DELIVERED if status column exists
    for sc in df.columns:
        if sc.lower() in ("status", "order_status"):
            valid = valid[valid[sc].astype(str).str.upper() == "DELIVERED"]
            break

    # Filter by date if created_date column exists and date was supplied
    if date and "created_date" in valid.columns:
        date_clean = str(date).strip()[:10]
        valid = valid[valid["created_date"].astype(str).str[:10] == date_clean]

    # Strictly enforce distinct order_id (each unique order is counted once)
    if "order_id" in valid.columns:
        valid = valid.drop_duplicates(subset=["order_id"]).copy()

    valid["biker_str"] = valid[biker_col].map(normalize_biker_id)
    valid = valid[valid["biker_str"] != ""]
    valid = valid.reset_index(drop=True)

    total_city_orders = len(valid)

    # Resolution grouping for fast H3 matching
    res_groups: Dict[int, Set[str]] = {}
    for c in target_hex_set:
        try:
            r = h3.get_resolution(c)
            res_groups.setdefault(r, set()).add(c)
        except Exception:
            continue

    # Map orders to target hexagons strictly by SOURCE coordinates
    valid["in_zone"] = False
    valid["matched_hex"] = ""

    if res_groups and len(valid) > 0:
        lats = valid[lat_col].to_numpy(dtype=float)
        lngs = valid[lng_col].to_numpy(dtype=float)

        for r, r_cells in res_groups.items():
            cell_arr = [h3.latlng_to_cell(lat, lng, r) for lat, lng in zip(lats, lngs)]
            for idx, c_id in enumerate(cell_arr):
                if c_id in r_cells:
                    valid.at[idx, "in_zone"] = True
                    if not valid.at[idx, "matched_hex"]:
                        valid.at[idx, "matched_hex"] = c_id

    # If control bikers were not explicitly supplied, all other active city bikers become control
    city_active_bikers = set(valid["biker_str"].unique())
    if ctrl_biker_set is None:
        ctrl_biker_set = city_active_bikers - exp_biker_set

    # Assign group to orders: 'experiment', 'control', or 'other'
    conditions = [
        valid["biker_str"].isin(exp_biker_set),
        valid["biker_str"].isin(ctrl_biker_set),
    ]
    choices = ["experiment", "control"]
    valid["group"] = np.select(conditions, choices, default="other")

    zone_orders_df = valid[valid["in_zone"]].copy()
    total_zone_orders = len(zone_orders_df)

    # Group metrics helper
    def get_group_stats(group_name: str, target_pool_ids: Set[str]) -> Dict[str, Any]:
        grp_city_df = valid[valid["group"] == group_name]
        grp_zone_df = zone_orders_df[zone_orders_df["group"] == group_name]

        pool_count = len(target_pool_ids) if target_pool_ids else grp_city_df["biker_str"].nunique()
        active_bikers = set(grp_city_df["biker_str"].unique())
        active_count = len(active_bikers)
        active_rate = round((active_count / pool_count * 100.0), 1) if pool_count > 0 else 0.0

        zone_active_bikers = set(grp_zone_df["biker_str"].unique())
        zone_active_count = len(zone_active_bikers)
        zone_penetration_pct = round((zone_active_count / active_count * 100.0), 1) if active_count > 0 else 0.0

        city_rides = len(grp_city_df)
        zone_rides = len(grp_zone_df)

        zone_share = round((zone_rides / city_rides * 100.0), 1) if city_rides > 0 else 0.0
        avg_zone_rides = round((zone_rides / active_count), 2) if active_count > 0 else 0.0
        avg_city_rides = round((city_rides / active_count), 2) if active_count > 0 else 0.0

        # Duration & fare metrics
        dur_col = "create_to_accept_contractual"
        mean_dur = round(float(grp_zone_df[dur_col].mean()), 1) if dur_col in grp_zone_df.columns and len(grp_zone_df) > 0 else 0.0
        avg_fare = round(float(grp_zone_df["final_biker_fare"].mean()), 0) if "final_biker_fare" in grp_zone_df.columns and len(grp_zone_df) > 0 else 0.0
        avg_inc = round(float(grp_zone_df["incentive"].mean()), 0) if "incentive" in grp_zone_df.columns and len(grp_zone_df) > 0 else 0.0

        return {
            "total_pool_bikers": pool_count,
            "active_bikers_count": active_count,
            "active_rate_pct": active_rate,
            "zone_active_bikers_count": zone_active_count,
            "zone_penetration_pct": zone_penetration_pct,
            "city_total_rides": city_rides,
            "zone_rides": zone_rides,
            "zone_rides_share_pct": zone_share,
            "avg_zone_rides_per_active_biker": avg_zone_rides,
            "avg_city_rides_per_active_biker": avg_city_rides,
            "mean_accept_duration": mean_dur,
            "avg_fare": avg_fare,
            "avg_incentive": avg_inc,
        }

    exp_stats = get_group_stats("experiment", exp_biker_set)
    ctrl_stats = get_group_stats("control", ctrl_biker_set)

    # Calculate Uplift / Change
    zone_rides_diff = exp_stats["zone_rides"] - ctrl_stats["zone_rides"]
    ctrl_zone_rides = ctrl_stats["zone_rides"]
    zone_rides_uplift_pct = round(((exp_stats["zone_rides"] - ctrl_zone_rides) / ctrl_zone_rides * 100.0), 1) if ctrl_zone_rides > 0 else (100.0 if exp_stats["zone_rides"] > 0 else 0.0)

    ctrl_avg_rides = ctrl_stats["avg_zone_rides_per_active_biker"]
    rides_per_biker_uplift_pct = round(((exp_stats["avg_zone_rides_per_active_biker"] - ctrl_avg_rides) / ctrl_avg_rides * 100.0), 1) if ctrl_avg_rides > 0 else (100.0 if exp_stats["avg_zone_rides_per_active_biker"] > 0 else 0.0)

    zone_share_delta = round(exp_stats["zone_rides_share_pct"] - ctrl_stats["zone_rides_share_pct"], 1)

    exp_zone_dominance_pct = round((exp_stats["zone_rides"] / total_zone_orders * 100.0), 1) if total_zone_orders > 0 else 0.0

    # -------------------------------------------------------------
    # Hexagon-Level Breakdown (Find More Active and Less Active Hexagons)
    # -------------------------------------------------------------
    hex_stats_list: List[Dict[str, Any]] = []
    zone_hex_order_counts = zone_orders_df["matched_hex"].value_counts().to_dict()

    # Pre-aggregate by matched_hex and group
    hex_grp_agg = zone_orders_df.groupby(["matched_hex", "group"]).size().unstack(fill_value=0)

    # Compute duration and fare averages per hex if present
    hex_dur = zone_orders_df.groupby("matched_hex")["create_to_accept_contractual"].mean().to_dict() if "create_to_accept_contractual" in zone_orders_df.columns else {}
    hex_fare = zone_orders_df.groupby("matched_hex")["final_biker_fare"].mean().to_dict() if "final_biker_fare" in zone_orders_df.columns else {}
    hex_inc = zone_orders_df.groupby("matched_hex")["incentive"].mean().to_dict() if "incentive" in zone_orders_df.columns else {}

    all_target_hexes_sorted = sorted(target_hex_set)
    total_counts_array = [zone_hex_order_counts.get(h, 0) for h in all_target_hexes_sorted]
    p70_threshold = float(np.percentile(total_counts_array, 70)) if total_counts_array else 0
    p30_threshold = float(np.percentile(total_counts_array, 30)) if total_counts_array else 0

    for h_id in all_target_hexes_sorted:
        tot_h_rides = zone_hex_order_counts.get(h_id, 0)
        exp_h_rides = int(hex_grp_agg.loc[h_id, "experiment"]) if h_id in hex_grp_agg.index and "experiment" in hex_grp_agg.columns else 0
        ctrl_h_rides = int(hex_grp_agg.loc[h_id, "control"]) if h_id in hex_grp_agg.index and "control" in hex_grp_agg.columns else 0
        other_h_rides = max(0, tot_h_rides - exp_h_rides - ctrl_h_rides)

        exp_share = round((exp_h_rides / tot_h_rides * 100.0), 1) if tot_h_rides > 0 else 0.0

        # Activity tier determination
        if tot_h_rides >= max(3, p70_threshold):
            tier = "high"
            tier_label = "🔥 High Activity"
        elif tot_h_rides <= min(1, p30_threshold):
            tier = "low"
            tier_label = "❄️ Cold / Low"
        else:
            tier = "medium"
            tier_label = "⚡ Moderate"

        res = None
        try:
            res = h3.get_resolution(h_id)
        except Exception:
            pass

        boundary_coords: List[List[float]] = []
        center_coord: List[float] = [0.0, 0.0]
        try:
            boundary_raw = h3.cell_to_boundary(h_id)
            boundary_coords = [[round(p[0], 6), round(p[1], 6)] for p in boundary_raw]
            c_latlng = h3.cell_to_latlng(h_id)
            center_coord = [round(c_latlng[0], 6), round(c_latlng[1], 6)]
        except Exception:
            pass

        hex_stats_list.append({
            "hex_id": h_id,
            "resolution": res,
            "boundary": boundary_coords,
            "ring": boundary_coords,
            "center": center_coord,
            "total_rides": tot_h_rides,
            "experiment_rides": exp_h_rides,
            "control_rides": ctrl_h_rides,
            "other_rides": other_h_rides,
            "experiment_share_pct": exp_share,
            "activity_tier": tier,
            "activity_label": tier_label,
            "mean_accept_duration": round(float(hex_dur.get(h_id, 0.0)), 1),
            "avg_fare": round(float(hex_fare.get(h_id, 0.0)), 0),
            "avg_incentive": round(float(hex_inc.get(h_id, 0.0)), 0),
        })

    # Sort hexagons by total rides descending
    hex_stats_list.sort(key=lambda x: x["total_rides"], reverse=True)

    # -------------------------------------------------------------
    # Per-Biker Detailed View at the End
    # -------------------------------------------------------------
    all_evaluated_biker_ids = exp_biker_set.union(ctrl_biker_set)

    # Aggregations by biker
    biker_city_counts = valid.groupby("biker_str").size().to_dict()
    biker_zone_counts = zone_orders_df.groupby("biker_str").size().to_dict()
    biker_zone_fares = zone_orders_df.groupby("biker_str")["final_biker_fare"].sum().to_dict() if "final_biker_fare" in zone_orders_df.columns else {}
    biker_zone_incs = zone_orders_df.groupby("biker_str")["incentive"].sum().to_dict() if "incentive" in zone_orders_df.columns else {}
    biker_fares = valid.groupby("biker_str")["final_biker_fare"].sum().to_dict() if "final_biker_fare" in valid.columns else {}
    biker_incs = valid.groupby("biker_str")["incentive"].sum().to_dict() if "incentive" in valid.columns else {}

    bikers_view_list: List[Dict[str, Any]] = []
    for b_id in sorted(all_evaluated_biker_ids):
        group = "experiment" if b_id in exp_biker_set else "control"
        c_rides = biker_city_counts.get(b_id, 0)
        z_rides = biker_zone_counts.get(b_id, 0)
        z_share = round((z_rides / c_rides * 100.0), 1) if c_rides > 0 else 0.0
        z_fare = round(float(biker_zone_fares.get(b_id, 0.0)), 0)
        z_inc = round(float(biker_zone_incs.get(b_id, 0.0)), 0)
        t_fare = round(float(biker_fares.get(b_id, 0.0)), 0)
        t_inc = round(float(biker_incs.get(b_id, 0.0)), 0)

        bikers_view_list.append({
            "biker_id": b_id,
            "group": group,
            "is_active": c_rides > 0,
            "has_zone_rides": z_rides > 0,
            "city_total_rides": c_rides,
            "zone_rides": z_rides,
            "zone_share_pct": z_share,
            "zone_fare": z_fare,
            "zone_incentive": z_inc,
            "total_fare": t_fare,
            "total_incentive": t_inc,
        })

    # Sort bikers: zone rides desc, then total city rides desc
    bikers_view_list.sort(key=lambda x: (x["zone_rides"], x["city_total_rides"]), reverse=True)

    return {
        "status": "success",
        "city": city.upper() if city else "CITY",
        "date": date,
        "layer": "source",
        "shift": shift_info,
        "filters": {
            "customer_id": 2,
            "status": "DELIVERED",
            "shift": shift_info.get("label", "All Day"),
        },
        "target_hex_count": len(target_hex_set),
        "total_city_orders": total_city_orders,
        "total_zone_orders": total_zone_orders,
        "zone_citywide_share_pct": round((total_zone_orders / total_city_orders * 100.0), 1) if total_city_orders > 0 else 0.0,
        "summary": {
            "experiment": exp_stats,
            "control": ctrl_stats,
            "comparison": {
                "zone_rides_diff": zone_rides_diff,
                "zone_rides_uplift_pct": zone_rides_uplift_pct,
                "rides_per_biker_uplift_pct": rides_per_biker_uplift_pct,
                "zone_share_delta_pct": zone_share_delta,
                "experiment_zone_dominance_pct": exp_zone_dominance_pct,
            },
        },
        "hexagons": hex_stats_list,
        "bikers": bikers_view_list,
    }


def _build_empty_evaluation(city: str, date: str, hex_count: int, exp_count: int, ctrl_count: int, shift: str = "all") -> Dict[str, Any]:
    """Return default empty evaluation payload."""
    shift_info = get_shift_info(shift)
    empty_grp = {
        "total_pool_bikers": 0,
        "active_bikers_count": 0,
        "active_rate_pct": 0.0,
        "zone_active_bikers_count": 0,
        "zone_penetration_pct": 0.0,
        "city_total_rides": 0,
        "zone_rides": 0,
        "zone_rides_share_pct": 0.0,
        "avg_zone_rides_per_active_biker": 0.0,
        "avg_city_rides_per_active_biker": 0.0,
        "mean_accept_duration": 0.0,
        "avg_fare": 0.0,
        "avg_incentive": 0.0,
    }
    return {
        "status": "success",
        "city": city.upper() if city else "CITY",
        "date": date,
        "layer": "source",
        "shift": shift_info,
        "filters": {
            "customer_id": 2,
            "status": "DELIVERED",
            "shift": shift_info.get("label", "All Day"),
        },
        "target_hex_count": hex_count,
        "total_city_orders": 0,
        "total_zone_orders": 0,
        "zone_citywide_share_pct": 0.0,
        "summary": {
            "experiment": {**empty_grp, "total_pool_bikers": exp_count},
            "control": {**empty_grp, "total_pool_bikers": ctrl_count},
            "comparison": {
                "zone_rides_diff": 0,
                "zone_rides_uplift_pct": 0.0,
                "rides_per_biker_uplift_pct": 0.0,
                "zone_share_delta_pct": 0.0,
                "experiment_zone_dominance_pct": 0.0,
            },
        },
        "hexagons": [],
        "bikers": [],
    }


def generate_incentive_eval_csv(data: Dict[str, Any]) -> str:
    """Generate comprehensive CSV export of the incentive plan evaluation."""
    lines: List[str] = []
    city = data.get("city", "CITY")
    date = data.get("date", "")
    shift_info = data.get("shift") or get_shift_info(data.get("filters", {}).get("shift", "all"))
    shift_label = shift_info.get("label", "All Day")
    sum_data = data.get("summary", {})
    exp = sum_data.get("experiment", {})
    ctrl = sum_data.get("control", {})
    comp = sum_data.get("comparison", {})

    lines.append(f"# ZONE INCENTIVE PLAN EVALUATION - {city} ({date}) - Shift: {shift_label}")
    lines.append(f"# Filters: customer_id=2, status=DELIVERED, shift={shift_info.get('id', 'all')}")
    lines.append("")
    lines.append("SUMMARY METRICS,Experiment Group,Control Group,Delta / Uplift")
    lines.append(f"Total Bikers in Pool,{exp.get('total_pool_bikers', 0)},{ctrl.get('total_pool_bikers', 0)},-")
    lines.append(f"Active Bikers on Date,{exp.get('active_bikers_count', 0)},{ctrl.get('active_bikers_count', 0)},-")
    lines.append(f"Active Rate %,{exp.get('active_rate_pct', 0)}%,{ctrl.get('active_rate_pct', 0)}%,-")
    lines.append(f"Zone Active Bikers,{exp.get('zone_active_bikers_count', 0)},{ctrl.get('zone_active_bikers_count', 0)},-")
    lines.append(f"Zone Penetration %,{exp.get('zone_penetration_pct', 0)}%,{ctrl.get('zone_penetration_pct', 0)}%,-")
    lines.append(f"Total City Rides (Whole City),{exp.get('city_total_rides', 0)},{ctrl.get('city_total_rides', 0)},-")
    lines.append(f"Rides in Selected Zone,{exp.get('zone_rides', 0)},{ctrl.get('zone_rides', 0)},{comp.get('zone_rides_diff', 0)} ({comp.get('zone_rides_uplift_pct', 0)}%)")
    lines.append(f"Zone Rides Share %,{exp.get('zone_rides_share_pct', 0)}%,{ctrl.get('zone_rides_share_pct', 0)}%,{comp.get('zone_share_delta_pct', 0)}%")
    lines.append(f"Avg Zone Rides / Active Biker,{exp.get('avg_zone_rides_per_active_biker', 0)},{ctrl.get('avg_zone_rides_per_active_biker', 0)},{comp.get('rides_per_biker_uplift_pct', 0)}%")
    lines.append(f"Avg City Rides / Active Biker,{exp.get('avg_city_rides_per_active_biker', 0)},{ctrl.get('avg_city_rides_per_active_biker', 0)},-")
    lines.append(f"Mean Accept Duration (min),{exp.get('mean_accept_duration', 0)},{ctrl.get('mean_accept_duration', 0)},-")
    lines.append(f"Avg Biker Fare (Rial),{exp.get('avg_fare', 0)},{ctrl.get('avg_fare', 0)},-")
    lines.append(f"Avg Incentive (Rial),{exp.get('avg_incentive', 0)},{ctrl.get('avg_incentive', 0)},-")
    lines.append("")
    lines.append("# HEXAGON LEVEL BREAKDOWN")
    lines.append("hex_id,resolution,total_rides,experiment_rides,control_rides,other_rides,experiment_share_pct,activity_tier,mean_accept_duration,avg_fare,avg_incentive")
    for h in data.get("hexagons", []):
        lines.append(
            f"{h['hex_id']},{h.get('resolution','')},{h['total_rides']},{h['experiment_rides']},{h['control_rides']},"
            f"{h['other_rides']},{h['experiment_share_pct']},{h['activity_tier']},{h['mean_accept_duration']},{h['avg_fare']},{h['avg_incentive']}"
        )
    lines.append("")
    lines.append("# PER BIKER EVALUATION VIEW")
    lines.append("biker_id,group,is_active,has_zone_rides,city_total_rides,zone_rides,zone_share_pct,total_fare,total_incentive")
    for b in data.get("bikers", []):
        lines.append(
            f"{b['biker_id']},{b['group']},{b['is_active']},{b['has_zone_rides']},{b['city_total_rides']},"
            f"{b['zone_rides']},{b['zone_share_pct']},{b['total_fare']},{b['total_incentive']}"
        )

    return "\n".join(lines)
