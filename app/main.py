"""
FastAPI Server & REST API.
Serves interactive dashboard, H3 hexagon analysis endpoints, and standalone exports.
Supports single-execution query caching, day-level filtering, and API key tile configuration.
"""
import json
import math
import os
import time
from typing import Optional, List, Dict, Any, Tuple
import h3
import numpy as np
import pandas as pd
from fastapi import FastAPI, Request, Query, UploadFile, File, HTTPException
from fastapi.responses import HTMLResponse, Response
from fastapi.staticfiles import StaticFiles
from collections import OrderedDict
from fastapi.templating import Jinja2Templates

from app.config import settings
from app.cities import get_popular_cities, get_city_info
from app.data_source import (
    fetch_orders,
    parse_csv_orders,
    get_dates_between,
    compute_daily_breakdown,
    DAY_CACHE,
    QUERIED_DATES,
)
from app.engine import analyze_city_orders
from app.export_biker_csv import generate_biker_rides_csv, compute_biker_boundary_rides
from app.export_hexagons import generate_hexagons_csv, generate_hexagons_txt, resolve_hexagons_by_resolution
from app.export_html import build_standalone_html
from app.export_kml import build_kml_boundaries, build_kml_outer_boundary
from app.incentive_eval import (
    evaluate_incentive_plan,
    parse_hexagons_csv,
    parse_bikers_csv,
    generate_incentive_eval_csv,
)
from app.shifts import (
    get_shift_info,
    normalize_shift_id,
    normalize_shifts,
    get_available_shifts,
    filter_orders_by_shift,
    PRICING_SHIFTS,
)
from app.file_cache import (
    save_df_to_file,
    load_df_from_file,
    clear_file_cache,
    save_analysis_to_file,
    load_analysis_from_file,
)

app = FastAPI(
    title="Fleet HexMap Analytics",
    description="H3 Hexagon Map & HA30 SLA Performance Engine",
    version="2.2.0",
)


@app.middleware("http")
async def add_no_cache_header(request: Request, call_next):
    response = await call_next(request)
    if request.url.path.startswith("/static/") or request.url.path.startswith("/api/incentive-plan"):
        response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
        response.headers["Pragma"] = "no-cache"
        response.headers["Expires"] = "0"
    return response

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
app.mount("/static", StaticFiles(directory=os.path.join(BASE_DIR, "static")), name="static")
templates = Jinja2Templates(directory=os.path.join(BASE_DIR, "templates"))

# Per-day fallback in-memory partition cache: (city_key, date_str) -> pd.DataFrame
FALLBACK_DAY_CACHE: Dict[Tuple[str, str], pd.DataFrame] = {}

# Server-side LRU cache for multi-resolution H3 analysis responses (JSON strings)
# Key: (city_key, status, customer_id, threshold, min_orders, res_min, res_max, dates_tuple)
ANALYSIS_JSON_CACHE: OrderedDict = OrderedDict()
MAX_ANALYSIS_CACHE_SIZE = 128


def generate_fallback_orders(
    city: str,
    start_date: str,
    end_date: str,
    threshold: int = 30,
    selected_dates: Optional[List[str]] = None,
    force_refresh: bool = False,
    use_cache: bool = True,
) -> Tuple[pd.DataFrame, str, List[Dict[str, Any]], List[str]]:
    """
    Generate high-fidelity realistic orders when ClickHouse connection is unavailable.
    When use_cache=True, caches data per day in memory & disk cache.
    When use_cache=False, performs fresh uncached generation and never reads from or writes to cache.
    """
    city_info = get_city_info(city)
    city_key = city_info["key"]
    lat, lng = city_info["lat"], city_info["lng"]
    radius_km = city_info.get("radius_km", 14)
    all_dates = get_dates_between(start_date, end_date)

    if not use_cache:
        deg_lat_km = 1.0 / 111.0
        deg_lng_km = 1.0 / (111.0 * math.cos(math.radians(lat)))
        generated_dfs = []

        for d_str in all_dates:
            seed_str = f"{city_key}_{d_str}_{time.time_ns()}"
            seed = sum(ord(c) * (i + 1) for i, c in enumerate(seed_str)) % (2**32 - 1)
            rng = np.random.default_rng(seed)

            n = int(rng.integers(140, 220))
            s_lats = lat + rng.normal(0, radius_km * 0.28 * deg_lat_km, n)
            s_lngs = lng + rng.normal(0, radius_km * 0.28 * deg_lng_km, n)
            dist_km = rng.gamma(shape=2.2, scale=1.4, size=n)
            angles = rng.uniform(0, 2 * math.pi, n)
            d_lats = s_lats + dist_km * np.sin(angles) * deg_lat_km
            d_lngs = s_lngs + dist_km * np.cos(angles) * deg_lng_km
            dists = np.sqrt(((s_lats - lat)/deg_lat_km)**2 + ((s_lngs - lng)/deg_lng_km)**2)
            slowdown = np.exp(-((dists)/(radius_km * 0.45))**2) * 16.0
            durations = rng.lognormal(mean=np.log(14.0 + slowdown), sigma=0.52, size=n)
            durations = np.clip(durations, 2.0, 180.0)

            num_bikers = int(rng.integers(22, 38))
            biker_ids = [1000 + int(rng.integers(0, num_bikers)) for _ in range(n)]
            num_vendors = int(rng.integers(14, 26))
            vendor_ids = [5000 + int(rng.integers(0, num_vendors)) for _ in range(n)]

            minute_offsets = rng.integers(0, 24 * 60, size=n)
            created_ats = [
                pd.to_datetime(d_str) + pd.Timedelta(minutes=int(m))
                for m in minute_offsets
            ]

            base_fares = np.round(34000.0 + dist_km * 4200.0 + slowdown * 1100.0, -2)
            incentives = np.round(np.where(slowdown > 5.0, (slowdown - 5.0) * 1400.0, 0.0), -2)

            day_df = pd.DataFrame({
                "order_id": [f"ORD-{city[:3].upper()}-{d_str.replace('-', '')}-{i}" for i in range(n)],
                "vendor_id": vendor_ids,
                "biker_id": biker_ids,
                "customer_id": [2] * n,
                "source_latitude": np.round(s_lats, 6),
                "source_longitude": np.round(s_lngs, 6),
                "destination_latitude": np.round(d_lats, 6),
                "destination_longitude": np.round(d_lngs, 6),
                "create_to_accept_contractual": durations,
                "created_date": d_str,
                "created_at": [ts.strftime("%Y-%m-%d %H:%M:%S") for ts in created_ats],
                "final_biker_fare": base_fares,
                "incentive": incentives,
            })
            generated_dfs.append(day_df)

        full_df = pd.concat(generated_dfs, ignore_index=True) if generated_dfs else pd.DataFrame(columns=[
            "order_id", "vendor_id", "biker_id", "customer_id", "source_latitude", "source_longitude",
            "destination_latitude", "destination_longitude",
            "create_to_accept_contractual", "created_date", "created_at",
            "final_biker_fare", "incentive"
        ])
        if "order_id" in full_df.columns:
            full_df = full_df.drop_duplicates(subset=["order_id"]).copy()

        max_created_at = None
        if "created_at" in full_df.columns and len(full_df) > 0:
            m = full_df["created_at"].dropna().max()
            if m is not None and str(m).strip() and str(m).lower() != "nat":
                max_created_at = str(m).strip()

        if max_created_at:
            data_source = f"Simulated Fallback (Latest: {max_created_at})"
        else:
            data_source = f"Simulated Fallback ({len(all_dates)} days • DB unreachable)"

        daily = compute_daily_breakdown(full_df, all_dates, threshold)
        if selected_dates and len(selected_dates) < len(all_dates):
            filtered = full_df[full_df["created_date"].isin(selected_dates)].copy()
        else:
            filtered = full_df

        if max_created_at:
            try:
                filtered.attrs["last_created_at"] = max_created_at
            except Exception:
                pass
        return filtered, data_source, daily, all_dates

    if force_refresh:
        for d in all_dates:
            FALLBACK_DAY_CACHE.pop((city_key, d), None)
            DAY_CACHE.pop((city_key, "DELIVERED", 2, d), None)
            QUERIED_DATES.discard((city_key, "DELIVERED", 2, d))
    else:
        for d in all_dates:
            key = (city_key, d)
            if key in FALLBACK_DAY_CACHE and ("vendor_id" not in FALLBACK_DAY_CACHE[key].columns or "biker_id" not in FALLBACK_DAY_CACHE[key].columns or "created_at" not in FALLBACK_DAY_CACHE[key].columns or "final_biker_fare" not in FALLBACK_DAY_CACHE[key].columns):
                FALLBACK_DAY_CACHE.pop(key, None)
            if key not in FALLBACK_DAY_CACHE:
                # Check if already present in DAY_CACHE
                alt_k = (city_key, "DELIVERED", 2, d)
                if alt_k in DAY_CACHE and len(DAY_CACHE[alt_k]) > 0:
                    FALLBACK_DAY_CACHE[key] = DAY_CACHE[alt_k]
                    continue

                cached_file_df = load_df_from_file("fallback", key)
                if cached_file_df is not None:
                    if "vendor_id" in cached_file_df.columns and "biker_id" in cached_file_df.columns and "created_at" in cached_file_df.columns and "final_biker_fare" in cached_file_df.columns:
                        FALLBACK_DAY_CACHE[key] = cached_file_df
                        DAY_CACHE[(city_key, "DELIVERED", 2, d)] = cached_file_df
                        QUERIED_DATES.add((city_key, "DELIVERED", 2, d))
                    else:
                        try:
                            from app.file_cache import _cache_filename, CACHE_DIR
                            fn = _cache_filename("fallback", key)
                            fp = os.path.join(CACHE_DIR, fn)
                            if os.path.exists(fp):
                                os.remove(fp)
                        except Exception:
                            pass

    missing_dates = [d for d in all_dates if (city_key, d) not in FALLBACK_DAY_CACHE]

    if missing_dates:
        deg_lat_km = 1.0 / 111.0
        deg_lng_km = 1.0 / (111.0 * math.cos(math.radians(lat)))

        for d_str in missing_dates:
            seed_str = f"{city_key}_{d_str}"
            seed = sum(ord(c) * (i + 1) for i, c in enumerate(seed_str)) % (2**32 - 1)
            rng = np.random.default_rng(seed)

            n = int(rng.integers(140, 220))
            s_lats = lat + rng.normal(0, radius_km * 0.28 * deg_lat_km, n)
            s_lngs = lng + rng.normal(0, radius_km * 0.28 * deg_lng_km, n)
            dist_km = rng.gamma(shape=2.2, scale=1.4, size=n)
            angles = rng.uniform(0, 2 * math.pi, n)
            d_lats = s_lats + dist_km * np.sin(angles) * deg_lat_km
            d_lngs = s_lngs + dist_km * np.cos(angles) * deg_lng_km
            dists = np.sqrt(((s_lats - lat)/deg_lat_km)**2 + ((s_lngs - lng)/deg_lng_km)**2)
            slowdown = np.exp(-((dists)/(radius_km * 0.45))**2) * 16.0
            durations = rng.lognormal(mean=np.log(14.0 + slowdown), sigma=0.52, size=n)
            durations = np.clip(durations, 2.0, 180.0)

            num_bikers = int(rng.integers(22, 38))
            biker_ids = [1000 + int(rng.integers(0, num_bikers)) for _ in range(n)]
            num_vendors = int(rng.integers(14, 26))
            vendor_ids = [5000 + int(rng.integers(0, num_vendors)) for _ in range(n)]

            minute_offsets = rng.integers(0, 24 * 60, size=n)
            created_ats = [
                pd.to_datetime(d_str) + pd.Timedelta(minutes=int(m))
                for m in minute_offsets
            ]

            # Realistic final biker fare (32,000 - 85,000 Rial) based on trip distance and surge
            base_fares = np.round(34000.0 + dist_km * 4200.0 + slowdown * 1100.0, -2)
            # Incentive in bottleneck/high delay areas (0 - 20,000 Rial)
            incentives = np.round(np.where(slowdown > 5.0, (slowdown - 5.0) * 1400.0, 0.0), -2)

            day_df = pd.DataFrame({
                "order_id": [f"ORD-{city[:3].upper()}-{d_str.replace('-', '')}-{i}" for i in range(n)],
                "vendor_id": vendor_ids,
                "biker_id": biker_ids,
                "customer_id": [2] * n,
                "source_latitude": np.round(s_lats, 6),
                "source_longitude": np.round(s_lngs, 6),
                "destination_latitude": np.round(d_lats, 6),
                "destination_longitude": np.round(d_lngs, 6),
                "create_to_accept_contractual": durations,
                "created_date": d_str,
                "created_at": [ts.strftime("%Y-%m-%d %H:%M:%S") for ts in created_ats],
                "final_biker_fare": base_fares,
                "incentive": incentives,
            })
            FALLBACK_DAY_CACHE[(city_key, d_str)] = day_df
            DAY_CACHE[(city_key, "DELIVERED", 2, d_str)] = day_df
            QUERIED_DATES.add((city_key, "DELIVERED", 2, d_str))
            save_df_to_file("fallback", (city_key, d_str), day_df)
            save_df_to_file("orders", (city_key, "DELIVERED", 2, d_str), day_df)

    # Assemble all requested dates from cache
    dfs = [FALLBACK_DAY_CACHE[(city_key, d)] for d in all_dates if (city_key, d) in FALLBACK_DAY_CACHE]
    full_df = pd.concat(dfs, ignore_index=True) if dfs else pd.DataFrame(columns=[
        "order_id", "vendor_id", "biker_id", "customer_id", "source_latitude", "source_longitude",
        "destination_latitude", "destination_longitude",
        "create_to_accept_contractual", "created_date", "created_at",
        "final_biker_fare", "incentive"
    ])
    if "order_id" in full_df.columns:
        full_df = full_df.drop_duplicates(subset=["order_id"]).copy()

    cached_count = len(all_dates) - len(missing_dates)
    if force_refresh:
        data_source = f"Simulated Fallback (Refreshed {len(all_dates)} days)"
    elif len(missing_dates) == 0:
        data_source = f"Simulated Fallback ({cached_count} days cached in 0ms)"
    elif cached_count > 0:
        data_source = f"Simulated Fallback ({cached_count} cached, {len(missing_dates)} generated)"
    else:
        data_source = f"Simulated Fallback ({len(all_dates)} days generated • DB unreachable)"

    daily = compute_daily_breakdown(full_df, all_dates, threshold)
    if selected_dates and len(selected_dates) < len(all_dates):
        filtered = full_df[full_df["created_date"].isin(selected_dates)].copy()
    else:
        filtered = full_df
    return filtered, data_source, daily, all_dates


@app.get("/", response_class=HTMLResponse)
async def index_view(request: Request):
    """Render the primary dashboard view."""
    carto_tile_url = settings.TILE_URL.replace("{key}", settings.MAP_API_KEY)
    return templates.TemplateResponse(
        request=request,
        name="index.html",
        context={
            "default_city": settings.DEFAULT_CITY,
            "default_threshold": settings.DEFAULT_THRESHOLD,
            "map_api_key": settings.MAP_API_KEY,
            "carto_tile_url": carto_tile_url,
        },
    )


@app.get("/api/cities")
async def get_cities_list():
    """Return available popular city presets."""
    return {"cities": get_popular_cities()}


@app.get("/api/data")
def get_city_data(
    city: str = Query(default=settings.DEFAULT_CITY, description="City name to analyze"),
    status: str = Query(default=settings.DEFAULT_STATUS),
    customer_id: int = Query(default=settings.DEFAULT_CUSTOMER_ID),
    start_date: str = Query(default=settings.DEFAULT_START_DATE),
    end_date: str = Query(default=settings.DEFAULT_END_DATE),
    threshold: int = Query(default=settings.DEFAULT_THRESHOLD, ge=1, le=600),
    min_orders: int = Query(default=settings.DEFAULT_MIN_ORDERS, ge=1, le=100),
    res_min: int = Query(default=settings.RES_MIN, ge=4, le=10),
    res_max: int = Query(default=settings.RES_MAX, ge=6, le=12),
    dates: Optional[str] = Query(default=None, description="Comma-separated list of selected dates YYYY-MM-DD"),
    shift: str = Query(default="all", description="Pricing shift ID (all, shift_1..shift_7)"),
    force_refresh: bool = Query(default=False),
):
    """
    Fetch and analyze orders for a given city, selected days, and shift in ONE query.
    Runs synchronously in threadpool so Uvicorn event loop is never blocked.
    """
    try:
        selected_dates = [d.strip() for d in dates.split(",") if d.strip()] if dates else None
        city_info = get_city_info(city)
        city_key = city_info["key"]
        all_req_dates = get_dates_between(start_date, end_date)
        active_dates_tuple = tuple(sorted(selected_dates if selected_dates is not None else all_req_dates))
        canonical_shifts = normalize_shifts(shift)
        canonical_shifts_key = ",".join(canonical_shifts)
        shift_info = get_shift_info(canonical_shifts)

        analysis_cache_key = (
            city_key,
            status,
            customer_id,
            threshold,
            min_orders,
            res_min,
            res_max,
            active_dates_tuple,
            canonical_shifts_key,
        )

        if not force_refresh:
            if analysis_cache_key in ANALYSIS_JSON_CACHE:
                cached_json = ANALYSIS_JSON_CACHE[analysis_cache_key]
                ANALYSIS_JSON_CACHE.move_to_end(analysis_cache_key)
                return Response(content=cached_json, media_type="application/json")

            disk_analysis = load_analysis_from_file(analysis_cache_key)
            if disk_analysis is not None:
                json_str = json.dumps(disk_analysis)
                ANALYSIS_JSON_CACHE[analysis_cache_key] = json_str
                if len(ANALYSIS_JSON_CACHE) > MAX_ANALYSIS_CACHE_SIZE:
                    ANALYSIS_JSON_CACHE.popitem(last=False)
                return Response(content=json_str, media_type="application/json")

        # If data for all requested dates is already in fallback or day cache, serve in 0ms without waiting for ClickHouse timeout
        cached_in_fallback = not force_refresh and all(
            (city_key, d) in FALLBACK_DAY_CACHE
            or (city_key, status, customer_id, d) in DAY_CACHE
            or load_df_from_file("fallback", (city_key, d)) is not None
            for d in all_req_dates
        )

        is_fallback = False
        db_error_msg = None

        if cached_in_fallback:
            is_fallback = True
            db_error_msg = "ClickHouse connection offline / masked credentials. Serving cached simulated dataset."
            df, data_source, daily_breakdown, all_dates = generate_fallback_orders(
                city=city,
                start_date=start_date,
                end_date=end_date,
                threshold=threshold,
                selected_dates=selected_dates,
                force_refresh=False,
            )
        else:
            try:
                df, data_source, daily_breakdown, all_dates = fetch_orders(
                    city=city,
                    status=status,
                    customer_id=customer_id,
                    start_date=start_date,
                    end_date=end_date,
                    threshold=threshold,
                    selected_dates=selected_dates,
                    force_refresh=force_refresh,
                )
            except RuntimeError as e:
                is_fallback = True
                db_error_msg = str(e)
                df, data_source, daily_breakdown, all_dates = generate_fallback_orders(
                    city=city,
                    start_date=start_date,
                    end_date=end_date,
                    threshold=threshold,
                    selected_dates=selected_dates,
                    force_refresh=force_refresh,
                )

        total_orders_all_shifts = len(df)
        if canonical_shifts != ["all"]:
            df = filter_orders_by_shift(df, canonical_shifts)
            daily_breakdown = compute_daily_breakdown(df, all_dates, threshold)
        total_orders_in_shift = len(df)

        analysis = analyze_city_orders(
            df=df,
            threshold=threshold,
            min_orders=min_orders,
            res_min=res_min,
            res_max=res_max,
            res_default=settings.RES_DEFAULT,
            low_q=settings.LOW_Q,
            high_q=settings.HIGH_Q,
        )

        city_meta = get_city_info(city)
        analysis["city"] = city_meta
        analysis["data_source"] = data_source
        analysis["is_fallback"] = is_fallback
        analysis["db_error"] = db_error_msg
        analysis["cache_info"] = {
            "source_label": data_source,
            "is_cached": "Cached" in data_source or "0ms" in data_source,
            "total_days": len(all_dates),
            "refreshed": force_refresh,
        }
        analysis["daily_stats"] = daily_breakdown
        analysis["all_dates"] = all_dates
        analysis["selected_dates"] = selected_dates if selected_dates is not None else all_dates
        analysis["map_api_key"] = settings.MAP_API_KEY
        analysis["tile_url"] = settings.TILE_URL.replace("{key}", settings.MAP_API_KEY)
        analysis["shift"] = shift_info
        analysis["available_shifts"] = get_available_shifts()
        analysis["total_orders_in_shift"] = total_orders_in_shift
        analysis["total_orders_all_shifts"] = total_orders_all_shifts

        # Pre-serialize to fast JSON string and save to memory and disk cache
        json_str = json.dumps(analysis)
        ANALYSIS_JSON_CACHE[analysis_cache_key] = json_str
        if len(ANALYSIS_JSON_CACHE) > MAX_ANALYSIS_CACHE_SIZE:
            ANALYSIS_JSON_CACHE.popitem(last=False)
        save_analysis_to_file(analysis_cache_key, analysis)

        return Response(content=json_str, media_type="application/json")
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.api_route("/api/cache/clear", methods=["GET", "POST"])
def clear_all_caches():
    """Clear ClickHouse query cache, fallback cache, analysis cache, and disk file cache."""
    from app.data_source import clear_day_cache
    clear_day_cache()
    FALLBACK_DAY_CACHE.clear()
    ANALYSIS_JSON_CACHE.clear()
    clear_file_cache()
    return {"status": "ok", "message": "All date caches cleared (memory & disk)"}


@app.get("/api/export-html")
def export_html(
    city: str = Query(default=settings.DEFAULT_CITY),
    status: str = Query(default=settings.DEFAULT_STATUS),
    customer_id: int = Query(default=settings.DEFAULT_CUSTOMER_ID),
    start_date: str = Query(default=settings.DEFAULT_START_DATE),
    end_date: str = Query(default=settings.DEFAULT_END_DATE),
    threshold: int = Query(default=settings.DEFAULT_THRESHOLD),
    min_orders: int = Query(default=settings.DEFAULT_MIN_ORDERS),
    dates: Optional[str] = Query(default=None),
):
    """Export self-contained standalone HTML hover map with previous file's API key."""
    selected_dates = [d.strip() for d in dates.split(",") if d.strip()] if dates else None
    try:
        df, _, _, _ = fetch_orders(
            city=city,
            status=status,
            customer_id=customer_id,
            start_date=start_date,
            end_date=end_date,
            threshold=threshold,
            selected_dates=selected_dates,
        )
    except RuntimeError:
        df, _, _, _ = generate_fallback_orders(
            city=city,
            start_date=start_date,
            end_date=end_date,
            threshold=threshold,
            selected_dates=selected_dates,
        )

    analysis = analyze_city_orders(
        df=df,
        threshold=threshold,
        min_orders=min_orders,
        res_min=settings.RES_MIN,
        res_max=settings.RES_MAX,
        res_default=settings.RES_DEFAULT,
    )
    html_content = build_standalone_html(
        data=analysis,
        city=city,
        customer_id=customer_id,
        start_date=start_date,
        end_date=end_date,
        threshold=threshold,
        min_orders=min_orders,
    )
    filename = f"{city}_ha{threshold}_{end_date.replace('-', '')}.html"
    return Response(
        content=html_content,
        media_type="text/html",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@app.get("/api/export-kml")
def export_kml_get(
    cells: str = Query(default="", description="Comma-separated list of H3 cell IDs"),
    filename: Optional[str] = Query(default=None, description="Custom filename for KML export"),
    mode: str = Query(default="both", description="Export mode: 'both' (2 layers: per-cell and outer boundary), 'individual', or 'outer'"),
):
    """Export boundaries of selected H3 cells as an OGC KML 2.2 file."""
    cell_list = [c.strip() for c in cells.split(",") if c.strip()]
    if not cell_list:
        raise HTTPException(status_code=400, detail="No cell IDs provided")

    if mode == "outer":
        kml_content = build_kml_outer_boundary(cell_list)
    else:
        kml_content = build_kml_boundaries(cell_list, mode=mode)

    out_filename = filename or f"selected_{len(cell_list)}_cells_boundaries.kml"
    if not out_filename.endswith(".kml"):
        out_filename += ".kml"

    return Response(
        content=kml_content,
        media_type="application/vnd.google-earth.kml+xml; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{out_filename}"'},
    )


@app.post("/api/export-kml")
def export_kml_post(payload: Dict[str, Any]):
    """Export boundaries of selected H3 cells as an OGC KML 2.2 file (POST with JSON)."""
    raw_cells = payload.get("cells", [])
    mode = str(payload.get("mode") or "both").strip().lower()
    if isinstance(raw_cells, str):
        cell_list = [c.strip() for c in raw_cells.split(",") if c.strip()]
    elif isinstance(raw_cells, list):
        cell_list = []
        for c in raw_cells:
            if isinstance(c, dict):
                cell_list.append(c)
            elif str(c).strip():
                cell_list.append(str(c).strip())
    else:
        cell_list = []

    if not cell_list:
        raise HTTPException(status_code=400, detail="No cell IDs provided")

    if mode == "outer":
        kml_content = build_kml_outer_boundary(cell_list)
    else:
        kml_content = build_kml_boundaries(cell_list, mode=mode)

    out_filename = payload.get("filename") or f"selected_{len(cell_list)}_cells_boundaries.kml"
    if not out_filename.endswith(".kml"):
        out_filename += ".kml"

    return Response(
        content=kml_content,
        media_type="application/vnd.google-earth.kml+xml; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{out_filename}"'},
    )


@app.post("/api/export-hexagons")
def export_hexagons_post(payload: Dict[str, Any]):
    """Export list of selected hexagons by resolution as CSV, TXT or JSON."""
    raw_cells = payload.get("cells") or payload.get("hex_ids") or payload.get("hexagons") or []
    if isinstance(raw_cells, str):
        cell_list = [c.strip() for c in raw_cells.split(",") if c.strip()]
    elif isinstance(raw_cells, list):
        cell_list = []
        for c in raw_cells:
            if isinstance(c, dict):
                h = str(c.get("hex") or "").strip().lower()
                if h:
                    cell_list.append(h)
            elif str(c).strip():
                cell_list.append(str(c).strip().lower())
    else:
        cell_list = []

    if not cell_list:
        raise HTTPException(status_code=400, detail="No cell IDs provided")

    city = str(payload.get("city") or "city").strip().lower()
    target_res = str(
        payload.get("target_res")
        or payload.get("target_resolution")
        or payload.get("resolution")
        or "current"
    ).strip().lower()
    export_format = str(payload.get("format") or "csv").strip().lower()

    res_suffix = f"res_{target_res}" if target_res != "current" else "selected_res"

    if export_format == "txt":
        txt_content, count = generate_hexagons_txt(cell_list, target_res=target_res)
        filename = f"hexagons_{city}_{res_suffix}_{count}_cells.txt"
        return Response(
            content=txt_content,
            media_type="text/plain; charset=utf-8",
            headers={
                "Content-Disposition": f'attachment; filename="{filename}"',
                "X-Hexagons-Count": str(count),
            },
        )
    elif export_format == "json":
        items = resolve_hexagons_by_resolution(cell_list, target_res=target_res)
        return {
            "status": "success",
            "city": city,
            "target_resolution": target_res,
            "count": len(items),
            "hexagons": items,
        }
    else:  # default CSV
        csv_content, count = generate_hexagons_csv(cell_list, target_res=target_res, city=city)
        filename = f"hexagons_{city}_{res_suffix}_{count}_cells.csv"
        return Response(
            content=csv_content,
            media_type="text/csv; charset=utf-8",
            headers={
                "Content-Disposition": f'attachment; filename="{filename}"',
                "X-Hexagons-Count": str(count),
            },
        )


@app.post("/api/cells/outer-boundary")
def get_cells_outer_boundary(payload: Dict[str, Any]):
    """Compute dissolved outer boundary GeoJSON Polygon/MultiPolygon for given H3 cell IDs."""
    raw_cells = payload.get("cells", [])
    if isinstance(raw_cells, str):
        cell_ids = [c.strip().lower() for c in raw_cells.split(",") if c.strip()]
    elif isinstance(raw_cells, list):
        cell_ids = []
        for c in raw_cells:
            if isinstance(c, dict):
                h = str(c.get("hex") or "").strip().lower()
                if h:
                    cell_ids.append(h)
            elif str(c).strip():
                cell_ids.append(str(c).strip().lower())
    else:
        cell_ids = []

    if not cell_ids:
        return {"type": "Polygon", "coordinates": []}

    try:
        geo = h3.cells_to_geo(cell_ids)
        return geo
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.post("/api/export-biker-rides-csv")
def export_biker_rides_csv_endpoint(payload: Dict[str, Any]):
    """Filter bikers by ride count and boundary percentage (more or less) and export as CSV."""
    city = str(payload.get("city") or "isfahan").strip().lower()
    start_date = str(payload.get("start_date") or settings.DEFAULT_START_DATE).strip()
    end_date = str(payload.get("end_date") or settings.DEFAULT_END_DATE).strip()
    status = str(payload.get("status") or "DELIVERED").strip()
    customer_id = int(payload.get("customer_id") or settings.DEFAULT_CUSTOMER_ID)
    min_rides = max(0, int(payload.get("min_rides") or 0))
    toggle = str(payload.get("toggle") or "less").strip().lower()
    percentage = float(payload.get("percentage") if payload.get("percentage") is not None else 20.0)
    layer = str(payload.get("layer") or "source").strip().lower()
    raw_cells = payload.get("cells", [])

    if isinstance(raw_cells, str):
        cell_list = [c.strip() for c in raw_cells.split(",") if c.strip()]
    elif isinstance(raw_cells, list):
        cell_list = [str(c.get("hex") if isinstance(c, dict) else c).strip() for c in raw_cells if str(c).strip()]
    else:
        cell_list = []

    if not cell_list:
        raise HTTPException(status_code=400, detail="No boundary cell IDs provided")

    raw_sample = (
        payload.get("sample_size")
        or payload.get("sample")
        or payload.get("limit")
        or payload.get("random_sample")
        or payload.get("random_count")
    )
    sample_size = None
    if raw_sample is not None and str(raw_sample).strip():
        try:
            val = int(raw_sample)
            if val > 0:
                sample_size = val
        except (ValueError, TypeError):
            pass

    shift = str(payload.get("shift") or "all").strip().lower()
    canonical_shifts = normalize_shifts(shift)

    try:
        df, _, _, _ = fetch_orders(
            city=city,
            status=status,
            customer_id=customer_id,
            start_date=start_date,
            end_date=end_date,
            threshold=settings.DEFAULT_THRESHOLD,
        )
    except RuntimeError:
        df, _, _, _ = generate_fallback_orders(
            city=city,
            start_date=start_date,
            end_date=end_date,
            threshold=settings.DEFAULT_THRESHOLD,
        )

    if canonical_shifts != ["all"]:
        df = filter_orders_by_shift(df, canonical_shifts)

    csv_content, count = generate_biker_rides_csv(
        df=df,
        cells=cell_list,
        min_rides=min_rides,
        toggle=toggle,
        percentage=percentage,
        layer=layer,
        sample_size=sample_size,
    )

    if sample_size and count <= sample_size:
        out_filename = f"{city}_bikers_boundary_{toggle}_{int(percentage)}pct_sample_{count}_{start_date}_to_{end_date}.csv"
    else:
        out_filename = f"{city}_bikers_boundary_{toggle}_{int(percentage)}pct_{start_date}_to_{end_date}.csv"

    headers = {
        "Content-Disposition": f'attachment; filename="{out_filename}"',
        "X-Matched-Bikers-Count": str(count),
    }
    if sample_size:
        headers["X-Sample-Size"] = str(sample_size)

    return Response(
        content=csv_content,
        media_type="text/csv; charset=utf-8",
        headers=headers,
    )


@app.post("/api/biker-rides-preview")
def preview_biker_rides_endpoint(payload: Dict[str, Any]):
    """Calculate and return live preview and summary KPIs of filtered bikers within boundary cells."""
    city = str(payload.get("city") or "isfahan").strip().lower()
    start_date = str(payload.get("start_date") or settings.DEFAULT_START_DATE).strip()
    end_date = str(payload.get("end_date") or settings.DEFAULT_END_DATE).strip()
    status = str(payload.get("status") or "DELIVERED").strip()
    customer_id = 2  # strictly customer_id = 2
    min_rides = max(0, int(payload.get("min_rides") or 0))
    toggle = str(payload.get("toggle") or "less").strip().lower()
    percentage = float(payload.get("percentage") if payload.get("percentage") is not None else 20.0)
    layer = str(payload.get("layer") or "source").strip().lower()
    raw_cells = payload.get("cells", [])

    if isinstance(raw_cells, str):
        cell_list = [c.strip() for c in raw_cells.split(",") if c.strip()]
    elif isinstance(raw_cells, list):
        cell_list = [str(c.get("hex") if isinstance(c, dict) else c).strip() for c in raw_cells if str(c).strip()]
    else:
        cell_list = []

    if not cell_list:
        raise HTTPException(status_code=400, detail="No boundary cell IDs provided")

    try:
        df, _, _, _ = fetch_orders(
            city=city,
            status=status,
            customer_id=customer_id,
            start_date=start_date,
            end_date=end_date,
            threshold=settings.DEFAULT_THRESHOLD,
        )
    except RuntimeError:
        df, _, _, _ = generate_fallback_orders(
            city=city,
            start_date=start_date,
            end_date=end_date,
            threshold=settings.DEFAULT_THRESHOLD,
        )

    shift = str(payload.get("shift") or "all").strip().lower()
    canonical_shifts = normalize_shifts(shift)
    if canonical_shifts != ["all"]:
        df = filter_orders_by_shift(df, canonical_shifts)

    raw_sample = (
        payload.get("sample_size")
        or payload.get("sample")
        or payload.get("limit")
        or payload.get("random_sample")
        or payload.get("random_count")
    )
    sample_size = None
    if raw_sample is not None and str(raw_sample).strip():
        try:
            val = int(raw_sample)
            if val > 0:
                sample_size = val
        except (ValueError, TypeError):
            pass

    biker_df = compute_biker_boundary_rides(
        df=df,
        cells=cell_list,
        min_rides=min_rides,
        toggle=toggle,
        percentage=percentage,
        layer=layer,
    )

    matching_count = len(biker_df)
    total_period_rides = int(biker_df["total_rides_in_period"].sum()) if matching_count > 0 else 0
    total_boundary_rides = int(biker_df["total_rides_in_boundary"].sum()) if matching_count > 0 else 0
    avg_boundary_pct = round(float(biker_df["percentage_of_rides_in_boundary"].mean()), 2) if matching_count > 0 else 0.0

    if sample_size is not None and sample_size > 0 and len(biker_df) > sample_size:
        preview_df = biker_df.sample(n=sample_size).reset_index(drop=True)
    else:
        preview_df = biker_df

    preview_records = preview_df.head(100).to_dict(orient="records")

    return {
        "matching_bikers_count": matching_count,
        "sample_size": sample_size,
        "sampled_count": len(preview_df),
        "total_period_rides": total_period_rides,
        "total_boundary_rides": total_boundary_rides,
        "avg_boundary_pct": avg_boundary_pct,
        "bikers": preview_records,
    }


@app.get("/api/export-biker-rides-csv")
def export_biker_rides_csv_get(
    city: str = Query(default="isfahan"),
    start_date: str = Query(default=settings.DEFAULT_START_DATE),
    end_date: str = Query(default=settings.DEFAULT_END_DATE),
    cells: str = Query(default=""),
    min_rides: int = Query(default=0),
    toggle: str = Query(default="less"),
    percentage: float = Query(default=20.0),
    layer: str = Query(default="source"),
    status: str = Query(default="DELIVERED"),
    customer_id: int = Query(default=settings.DEFAULT_CUSTOMER_ID),
    shift: str = Query(default="all"),
    sample_size: Optional[int] = Query(default=None),
):
    """Filter bikers by ride count and boundary percentage (more or less) and export as CSV (GET)."""
    cell_list = [c.strip() for c in cells.split(",") if c.strip()]
    if not cell_list:
        raise HTTPException(status_code=400, detail="No boundary cell IDs provided")

    try:
        df, _, _, _ = fetch_orders(
            city=city,
            status=status,
            customer_id=customer_id,
            start_date=start_date,
            end_date=end_date,
            threshold=settings.DEFAULT_THRESHOLD,
        )
    except RuntimeError:
        df, _, _, _ = generate_fallback_orders(
            city=city,
            start_date=start_date,
            end_date=end_date,
            threshold=settings.DEFAULT_THRESHOLD,
        )

    canonical_shifts = normalize_shifts(shift)
    if canonical_shifts != ["all"]:
        df = filter_orders_by_shift(df, canonical_shifts)

    csv_content, count = generate_biker_rides_csv(
        df=df,
        cells=cell_list,
        min_rides=max(0, int(min_rides)),
        toggle=toggle,
        percentage=percentage,
        layer=layer,
        sample_size=sample_size,
    )

    if sample_size and count <= sample_size:
        out_filename = f"{city}_bikers_boundary_{toggle}_{int(percentage)}pct_sample_{count}_{start_date}_to_{end_date}.csv"
    else:
        out_filename = f"{city}_bikers_boundary_{toggle}_{int(percentage)}pct_{start_date}_to_{end_date}.csv"

    return Response(
        content=csv_content,
        media_type="text/csv; charset=utf-8",
        headers={
            "Content-Disposition": f'attachment; filename="{out_filename}"',
            "X-Matched-Bikers-Count": str(count),
        },
    )


@app.post("/api/upload-csv")
async def upload_csv_data(
    file: UploadFile = File(...),
    threshold: int = Query(default=30),
    min_orders: int = Query(default=5),
):
    """Upload custom orders CSV and compute H3 SLA map."""
    try:
        contents = await file.read()
        df = parse_csv_orders(contents)
        analysis = analyze_city_orders(
            df=df,
            threshold=threshold,
            min_orders=min_orders,
            res_min=settings.RES_MIN,
            res_max=settings.RES_MAX,
            res_default=settings.RES_DEFAULT,
        )
        analysis["city"] = {"name": file.filename, "key": "custom_upload"}
        analysis["data_source"] = f"Custom CSV Upload ({len(df)} orders)"
        analysis["daily_stats"] = []
        analysis["all_dates"] = []
        analysis["selected_dates"] = []
        return analysis
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.post("/api/incentive-plan/evaluate")
def evaluate_incentive_plan_endpoint(payload: Dict[str, Any], response: Response):
    """
    Evaluate zone-based incentive plan performance on a single date.
    Calculates whole-city rides vs selected-zone rides for Experiment vs Control groups,
    identifies hot/cold hexagons, and provides per-biker breakdown.
    Strictly uncached: does not read from or write to server memory or disk caches.
    """
    response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
    response.headers["Pragma"] = "no-cache"
    response.headers["Expires"] = "0"

    city = str(payload.get("city") or settings.DEFAULT_CITY).strip().lower()
    raw_date = str(payload.get("date") or "").strip()
    if not raw_date or raw_date.lower() == "today":
        from datetime import datetime
        raw_date = datetime.now().strftime("%Y-%m-%d")

    target_date = raw_date
    layer = "source"  # Zone incentive evaluation strictly evaluates rides originating (source) in target hexagons
    customer_id = int(payload.get("customer_id") or 2)
    status = str(payload.get("status") or "DELIVERED").strip().upper()

    # Parse hexagons
    raw_hexagons = payload.get("hexagons") or payload.get("hexagons_csv") or []
    if isinstance(raw_hexagons, str):
        try:
            target_hexes = parse_hexagons_csv(raw_hexagons, require_column=True)
        except ValueError as e:
            raise HTTPException(status_code=400, detail=f"Invalid Hexagons CSV: {e}")
    elif isinstance(raw_hexagons, list):
        target_hexes = []
        for h in raw_hexagons:
            if isinstance(h, dict):
                v = str(h.get("hex_id") or h.get("hex") or "").strip().lower()
                if v:
                    target_hexes.append(v)
            elif str(h).strip():
                target_hexes.append(str(h).strip().lower())
    else:
        target_hexes = []

    if not target_hexes:
        raise HTTPException(status_code=400, detail="Invalid Hexagons Input: No valid hexagons provided. CSV must contain a 'hex_id' column.")

    # Parse experiment bikers
    raw_exp = payload.get("experiment_bikers") or payload.get("experiment_bikers_csv") or []
    if isinstance(raw_exp, str):
        try:
            exp_bikers = parse_bikers_csv(raw_exp, require_column=True)
        except ValueError as e:
            raise HTTPException(status_code=400, detail=f"Invalid Bikers CSV: {e}")
    elif isinstance(raw_exp, list):
        exp_bikers = [str(b).strip() for b in raw_exp if str(b).strip()]
    else:
        exp_bikers = []

    if not exp_bikers:
        raise HTTPException(status_code=400, detail="Invalid Bikers Input: No experiment group bikers provided. CSV must contain a 'biker_id' column.")

    # Parse all bikers / control group
    raw_all = payload.get("all_bikers") or payload.get("all_bikers_csv")
    all_bikers = None
    if raw_all is not None:
        if isinstance(raw_all, str) and raw_all.strip():
            try:
                all_bikers = parse_bikers_csv(raw_all, require_column=True)
            except ValueError as e:
                raise HTTPException(status_code=400, detail=f"Invalid Control Bikers CSV: {e}")
        elif isinstance(raw_all, list) and raw_all:
            all_bikers = [str(b).strip() for b in raw_all if str(b).strip()]

    # Invalidate any in-memory and disk cache for target date before querying
    try:
        from app.data_source import DAY_CACHE, QUERIED_DATES, DAILY_BREAKDOWN_CACHE
        clean_city = normalize_city_name(city)
        DAY_CACHE.pop((clean_city, status, customer_id, target_date), None)
        QUERIED_DATES.discard((clean_city, status, customer_id, target_date))
        FALLBACK_DAY_CACHE.pop((clean_city, target_date), None)
        DAILY_BREAKDOWN_CACHE.clear()

        from app.file_cache import _cache_filename, CACHE_DIR
        for ns in ["clickhouse", "orders", "fallback"]:
            fn = _cache_filename(ns, (clean_city, status, customer_id, target_date))
            fp = os.path.join(CACHE_DIR, fn)
            if os.path.exists(fp):
                os.remove(fp)
    except Exception:
        pass

    # Fetch orders for that single date without caching
    allow_fallback = bool(payload.get("allow_fallback", False) or os.getenv("ALLOW_INCENTIVE_FALLBACK", "false").lower() == "true")
    shift = payload.get("shift") or "all"
    canonical_shifts = normalize_shifts(shift)
    canonical_shifts_key = ",".join(canonical_shifts)
    shift_info = get_shift_info(canonical_shifts)

    try:
        df, data_source_label, _, _ = fetch_orders(
            city=city,
            status=status,
            customer_id=customer_id,
            start_date=target_date,
            end_date=target_date,
            force_refresh=True,
            use_cache=False,
        )
    except Exception as e:
        if allow_fallback:
            df, data_source_label, _, _ = generate_fallback_orders(
                city=city,
                start_date=target_date,
                end_date=target_date,
                force_refresh=True,
                use_cache=False,
            )
        else:
            raise HTTPException(
                status_code=503,
                detail=f"Database Connection Error: Unable to query ClickHouse database for {city.upper()} on {target_date}. Please check network connectivity, VPN, and ClickHouse credentials in .env. Details: {e}"
            )

    if canonical_shifts != ["all"]:
        df = filter_orders_by_shift(df, canonical_shifts)

    results = evaluate_incentive_plan(
        df=df,
        target_hexes=target_hexes,
        experiment_biker_ids=exp_bikers,
        all_biker_ids=all_bikers,
        city=city,
        date=target_date,
        layer=layer,
        shift=canonical_shifts_key,
    )

    last_created_at = getattr(df, "attrs", {}).get("last_created_at", None)
    if not last_created_at and "created_at" in df.columns and len(df) > 0:
        try:
            m = df["created_at"].dropna().max()
            if m is not None and str(m).strip() and str(m).lower() != "nat":
                last_created_at = str(m).strip()
        except Exception:
            pass

    # Direct ClickHouse query to verify live table max(created_at) for this exact date and parameters
    try:
        from app.data_source import try_get_clickhouse_client
        ch_client, _ = try_get_clickhouse_client(force_refresh=True)
        if ch_client is not None:
            clean_city = normalize_city_name(city)
            d_clause = "created_date = today()" if target_date.lower() == "today" else f"created_date = toDate('{target_date}')"
            q_nonce = f"{time.time_ns()}"
            verify_sql = f"""
/* verify_cache_nonce: {q_nonce} */
SELECT max(created_at) AS last_created_at
FROM dwh_box.fact_ka
WHERE city = '{clean_city}'
  AND status = '{status}'
  AND customer_id = {customer_id}
  AND {d_clause}
"""
            query_settings = {"use_query_cache": 0}
            if hasattr(ch_client, "query_df"):
                v_df = ch_client.query_df(verify_sql, settings=query_settings)
                if len(v_df) > 0 and "last_created_at" in v_df.columns:
                    val = v_df["last_created_at"].iloc[0]
                    if val is not None and str(val).strip() and str(val).lower() != "nat":
                        last_created_at = str(val).strip()
            else:
                v_res = ch_client.query(verify_sql, settings=query_settings)
                if v_res and v_res.result_rows and v_res.result_rows[0]:
                    val = v_res.result_rows[0][0]
                    if val is not None and str(val).strip():
                        last_created_at = str(val).strip()
    except Exception:
        pass

    results["data_source"] = data_source_label
    results["last_created_at"] = last_created_at
    return results


@app.post("/api/incentive-plan/export-csv")
def export_incentive_plan_csv(payload: Dict[str, Any]):
    """Export incentive plan evaluation summary and per-biker results as CSV."""
    eval_data = payload.get("evaluation") or payload
    if not eval_data or not isinstance(eval_data, dict):
        raise HTTPException(status_code=400, detail="Invalid evaluation data")

    csv_text = generate_incentive_eval_csv(eval_data)
    city = str(eval_data.get("city") or "city").strip().lower()
    date = str(eval_data.get("date") or "date").strip()
    filename = f"incentive_plan_eval_{city}_{date}.csv"

    return Response(
        content=csv_text,
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@app.get("/health")
async def healthcheck():
    """Healthcheck endpoint for Docker / orchestration."""
    return {"status": "ok", "app": "Fleet HexMap", "version": "2.2.0"}
