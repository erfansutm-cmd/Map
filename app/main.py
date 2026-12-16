"""
FastAPI Server & REST API.
Serves interactive dashboard, H3 hexagon analysis endpoints, and standalone exports.
Supports single-execution query caching, day-level filtering, and API key tile configuration.
"""
import json
import math
import os
import time
from datetime import datetime, timedelta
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
    assign_shift_column,
    PRICING_SHIFTS,
)
from app.file_cache import (
    save_df_to_file,
    load_df_from_file,
    clear_file_cache,
    purge_simulated_files,
)

# Purge any legacy simulated or analysis files from disk on application startup
try:
    purge_simulated_files()
except Exception:
    pass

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

# Server-side LRU cache for multi-resolution H3 analysis responses (JSON strings)
# Key: (city_key, status, customer_id, threshold, min_orders, res_min, res_max, dates_tuple, canonical_shifts_key)
ANALYSIS_JSON_CACHE: OrderedDict = OrderedDict()
MAX_ANALYSIS_CACHE_SIZE = 512


def prewarm_slices_cache(
    df: pd.DataFrame,
    city_key: str,
    city_meta: Dict[str, Any],
    status: str,
    customer_id: int,
    threshold: int,
    min_orders: int,
    res_min: int,
    res_max: int,
    active_dates_tuple: tuple,
    all_dates: List[str],
    data_source: str,
):
    """
    Precompute and store analysis JSON for individual shifts and dates into ANALYSIS_JSON_CACHE
    so subsequent shift switches and date selections return instantly in 0ms without re-analyzing.
    """
    if df is None or len(df) == 0:
        return

    # Assign shift_id once on the full dataframe
    assign_shift_column(df)
    total_orders_all = len(df)

    # 1. Prewarm all 7 individual shifts + common presets
    target_shifts = [
        "shift_1", "shift_2", "shift_3", "shift_4", "shift_5", "shift_6", "shift_7",
        "shift_3,shift_6", "shift_2,shift_3,shift_4,shift_5", "shift_1,shift_7"
    ]

    for s_input in target_shifts:
        c_shifts = normalize_shifts(s_input)
        c_key = ",".join(c_shifts)
        cache_key = (
            city_key,
            status,
            customer_id,
            threshold,
            min_orders,
            res_min,
            res_max,
            active_dates_tuple,
            c_key,
        )
        if cache_key in ANALYSIS_JSON_CACHE:
            continue

        sub_df = filter_orders_by_shift(df, c_shifts)
        sub_daily = compute_daily_breakdown(sub_df, all_dates, threshold)
        analysis = analyze_city_orders(
            df=sub_df,
            threshold=threshold,
            min_orders=min_orders,
            res_min=res_min,
            res_max=res_max,
            res_default=settings.RES_DEFAULT,
            low_q=settings.LOW_Q,
            high_q=settings.HIGH_Q,
        )
        analysis["city"] = city_meta
        analysis["data_source"] = data_source
        analysis["cache_info"] = {
            "source_label": data_source,
            "is_cached": True,
            "total_days": len(all_dates),
            "refreshed": False,
        }
        analysis["daily_stats"] = sub_daily
        analysis["all_dates"] = all_dates
        analysis["selected_dates"] = list(active_dates_tuple)
        analysis["map_api_key"] = settings.MAP_API_KEY
        analysis["tile_url"] = settings.TILE_URL.replace("{key}", settings.MAP_API_KEY)
        analysis["shift"] = get_shift_info(c_shifts)
        analysis["available_shifts"] = get_available_shifts()
        analysis["total_orders_in_shift"] = len(sub_df)
        analysis["total_orders_all_shifts"] = total_orders_all

        json_str = json.dumps(analysis)
        ANALYSIS_JSON_CACHE[cache_key] = json_str
        if len(ANALYSIS_JSON_CACHE) > MAX_ANALYSIS_CACHE_SIZE:
            ANALYSIS_JSON_CACHE.popitem(last=False)

    # 2. Prewarm single days for the full day range
    if "created_date" in df.columns and len(active_dates_tuple) > 1:
        for d in all_dates:
            d_tuple = (d,)
            day_cache_key = (
                city_key,
                status,
                customer_id,
                threshold,
                min_orders,
                res_min,
                res_max,
                d_tuple,
                "all",
            )
            if day_cache_key in ANALYSIS_JSON_CACHE:
                continue

            day_df = df[df["created_date"] == d].copy()
            if len(day_df) == 0:
                continue

            day_daily = compute_daily_breakdown(day_df, [d], threshold)
            analysis = analyze_city_orders(
                df=day_df,
                threshold=threshold,
                min_orders=min_orders,
                res_min=res_min,
                res_max=res_max,
                res_default=settings.RES_DEFAULT,
                low_q=settings.LOW_Q,
                high_q=settings.HIGH_Q,
            )
            analysis["city"] = city_meta
            analysis["data_source"] = data_source
            analysis["cache_info"] = {
                "source_label": data_source,
                "is_cached": True,
                "total_days": len(all_dates),
                "refreshed": False,
            }
            analysis["daily_stats"] = day_daily
            analysis["all_dates"] = all_dates
            analysis["selected_dates"] = [d]
            analysis["map_api_key"] = settings.MAP_API_KEY
            analysis["tile_url"] = settings.TILE_URL.replace("{key}", settings.MAP_API_KEY)
            analysis["shift"] = get_shift_info("all")
            analysis["available_shifts"] = get_available_shifts()
            analysis["total_orders_in_shift"] = len(day_df)
            analysis["total_orders_all_shifts"] = len(day_df)

            json_str = json.dumps(analysis)
            ANALYSIS_JSON_CACHE[day_cache_key] = json_str
            if len(ANALYSIS_JSON_CACHE) > MAX_ANALYSIS_CACHE_SIZE:
                ANALYSIS_JSON_CACHE.popitem(last=False)


@app.get("/", response_class=HTMLResponse)
async def index_view(request: Request):
    """Render the primary dashboard view."""
    carto_tile_url = settings.TILE_URL.replace("{key}", settings.MAP_API_KEY)

    # Compute dynamic Last Week defaults (7 days ending yesterday)
    today = datetime.now()
    yesterday = today - timedelta(days=1)
    week_ago = yesterday - timedelta(days=6)
    def_start = week_ago.strftime("%Y-%m-%d")
    def_end = yesterday.strftime("%Y-%m-%d")
    month_title = yesterday.strftime("%B %Y")
    badge_text = f"{week_ago.strftime('%b %d')} – {yesterday.strftime('%b %d')} (7 Days)"
    selection_hint = f"Selected: {week_ago.strftime('%b %d')} – {yesterday.strftime('%b %d')}"

    return templates.TemplateResponse(
        request=request,
        name="index.html",
        context={
            "default_city": settings.DEFAULT_CITY,
            "default_threshold": settings.DEFAULT_THRESHOLD,
            "map_api_key": settings.MAP_API_KEY,
            "carto_tile_url": carto_tile_url,
            "def_start": def_start,
            "def_end": def_end,
            "def_month_title": month_title,
            "def_badge": badge_text,
            "def_hint": selection_hint,
            "cache_bust": int(time.time()),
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
            raise HTTPException(
                status_code=503,
                detail=str(e)
            )

        total_orders_all_shifts = len(df)
        full_df = df.copy()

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
        analysis["prewarmed_shifts"] = [
            "shift_1", "shift_2", "shift_3", "shift_4", "shift_5", "shift_6", "shift_7",
            "shift_3,shift_6", "shift_2,shift_3,shift_4,shift_5", "shift_1,shift_7"
        ]

        # Pre-serialize to fast JSON string and save to in-memory LRU cache
        json_str = json.dumps(analysis)
        ANALYSIS_JSON_CACHE[analysis_cache_key] = json_str
        if len(ANALYSIS_JSON_CACHE) > MAX_ANALYSIS_CACHE_SIZE:
            ANALYSIS_JSON_CACHE.popitem(last=False)

        # Prewarm shift and date slices cache for instant 0ms switching during initial load
        if canonical_shifts == ["all"] and len(full_df) > 0:
            prewarm_slices_cache(
                df=full_df,
                city_key=city_key,
                city_meta=city_meta,
                status=status,
                customer_id=customer_id,
                threshold=threshold,
                min_orders=min_orders,
                res_min=res_min,
                res_max=res_max,
                active_dates_tuple=active_dates_tuple,
                all_dates=all_dates,
                data_source=data_source,
            )

        return Response(content=json_str, media_type="application/json")
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.api_route("/api/cache/clear", methods=["GET", "POST"])
def clear_all_caches():
    """Clear ClickHouse query cache, fallback cache, analysis cache, and disk file cache."""
    from app.data_source import clear_day_cache
    clear_day_cache()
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
    except RuntimeError as e:
        raise HTTPException(status_code=503, detail=str(e))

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
    except RuntimeError as e:
        raise HTTPException(status_code=503, detail=str(e))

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
    except RuntimeError as e:
        raise HTTPException(status_code=503, detail=str(e))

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
    except RuntimeError as e:
        raise HTTPException(status_code=503, detail=str(e))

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
        DAILY_BREAKDOWN_CACHE.clear()

        from app.file_cache import _cache_filename, CACHE_DIR
        for ns in ["clickhouse", "orders", "fallback"]:
            fn = _cache_filename(ns, (clean_city, status, customer_id, target_date))
            fp = os.path.join(CACHE_DIR, fn)
            if os.path.exists(fp):
                os.remove(fp)
    except Exception:
        pass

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
