"""
Data Source abstraction layer.
Directly connects to ClickHouse (fact_ka) with single-execution per-day query caching,
or parses custom uploaded CSV files.
Mock data generation has been completely removed.
"""
import io
import math
import os
import sys
import time
from datetime import datetime, timedelta
from typing import Optional, Tuple, Dict, Any, List, Set
import pandas as pd

from app.config import settings
from app.cities import normalize_city_name
from app.engine import compute_biker_active_vendors_avg
from app.file_cache import save_df_to_file, load_df_from_file, clear_file_cache

# Daily in-memory partition cache: (clean_city, status, customer_id, date_str) -> pd.DataFrame
DAY_CACHE: Dict[Tuple[str, str, int, str], pd.DataFrame] = {}

# Set of dates that have been queried against ClickHouse: (clean_city, status, customer_id, date_str)
QUERIED_DATES: Set[Tuple[str, str, int, str]] = set()

# Daily stats memoization cache: (date_str, threshold, row_count) -> info_dict
DAILY_BREAKDOWN_CACHE: Dict[Tuple[str, int, int], Dict[str, Any]] = {}

def clear_day_cache():
    """Clear both in-memory cache and disk file cache."""
    DAY_CACHE.clear()
    QUERIED_DATES.clear()
    DAILY_BREAKDOWN_CACHE.clear()
    clear_file_cache()


def try_get_clickhouse_client(force_refresh: bool = False):
    """Try to obtain a ClickHouse client from connect.py or environment settings."""
    # 1. Try connect.py if present in workspace or home directories
    search_paths = [
        os.getcwd(),
        os.path.dirname(__file__),
        os.path.abspath(os.path.join(os.path.dirname(__file__), "..")),
        os.path.expanduser("~"),
        "/home/user/Map",
        "/home/user",
    ]
    for path in search_paths:
        c_file = os.path.join(path, "connect.py")
        if os.path.exists(c_file):
            if path not in sys.path:
                sys.path.insert(0, path)
            try:
                import connect  # type: ignore
                client = connect.get_client() if hasattr(connect, "get_client") else getattr(connect, "client", None)
                if client is not None:
                    return client, "connect.py"
            except Exception as e:
                print(f"Failed to load connect.py from {path}: {e}")

    # 2. Try clickhouse-connect using environment settings
    if settings.CLICKHOUSE_HOST:
        timeout_sec = getattr(settings, "CLICKHOUSE_CONNECT_TIMEOUT", 20)
        try:
            import clickhouse_connect
            client = clickhouse_connect.get_client(
                host=settings.CLICKHOUSE_HOST,
                port=settings.CLICKHOUSE_PORT,
                username=settings.CLICKHOUSE_USER,
                password=settings.CLICKHOUSE_PASSWORD,
                database=settings.CLICKHOUSE_DATABASE,
                secure=settings.CLICKHOUSE_SECURE,
                connect_timeout=timeout_sec,
                send_receive_timeout=300,
            )
            return client, "clickhouse_connect"
        except Exception as e:
            print(f"ClickHouse connection failed ({settings.CLICKHOUSE_HOST}:{settings.CLICKHOUSE_PORT}): {e}")
            err_str = str(e)
            if "timed out" in err_str.lower() or "connecttimeouterror" in err_str.lower():
                desc = f"Connection timed out (timeout={timeout_sec}s). Host is an internal corporate endpoint and requires active Snapp VPN"
            elif "authentication" in err_str.lower() or "password" in err_str.lower() or "516" in err_str:
                desc = f"Authentication failed for user '{settings.CLICKHOUSE_USER}'. Please verify CLICKHOUSE_PASSWORD in .env"
            elif "refused" in err_str.lower():
                desc = f"Connection refused on {settings.CLICKHOUSE_HOST}:{settings.CLICKHOUSE_PORT}"
            else:
                desc = err_str.split("\n")[0][:180]
            return None, desc

    return None, "No ClickHouse host configured"


def get_dates_between(start_date: str, end_date: str) -> List[str]:
    """Return list of YYYY-MM-DD date strings inclusive."""
    try:
        s = datetime.strptime(start_date, "%Y-%m-%d")
        e = datetime.strptime(end_date, "%Y-%m-%d")
        if s > e:
            s, e = e, s
        n_days = (e - s).days + 1
        return [(s + timedelta(days=i)).strftime("%Y-%m-%d") for i in range(n_days)]
    except Exception:
        return [start_date]


def compute_daily_breakdown(df: pd.DataFrame, all_dates: List[str], threshold: int) -> List[Dict[str, Any]]:
    """Compute daily HA30, orders, duration statistics, and avg active vendors per biker for each date."""
    if len(df) == 0:
        return []

    day_name_map = {0: "Mon", 1: "Tue", 2: "Wed", 3: "Thu", 4: "Fri", 5: "Sat", 6: "Sun"}
    daily_stats = []

    if "created_date" not in df.columns:
        return []

    grouped = df.groupby("created_date")
    agg_dict = {}
    for d_str, g in grouped:
        d_key = str(d_str).split(" ")[0].strip()
        cache_k = (d_key, threshold, len(g))
        if cache_k in DAILY_BREAKDOWN_CACHE:
            agg_dict[d_key] = DAILY_BREAKDOWN_CACHE[cache_k]
            continue

        total = int(g["order_id"].nunique())
        v = g["create_to_accept_contractual"].dropna()
        with_val = int(len(v))
        ha30_count = int((v >= threshold).sum())
        pct = round(ha30_count / with_val * 100, 1) if with_val > 0 else 0.0
        mean = round(float(v.mean()), 1) if with_val > 0 else 0.0
        avg_vendors = compute_biker_active_vendors_avg(g)

        # Mean final biker fare
        fare_col = "final_biker_fare" if "final_biker_fare" in g.columns else None
        if fare_col is None:
            for c in ["biker_fare", "fare"]:
                if c in g.columns:
                    fare_col = c
                    break
        if fare_col:
            fares_num = pd.to_numeric(g[fare_col], errors="coerce").dropna()
            avg_fare = round(float(fares_num.mean()), 0) if len(fares_num) else 0.0
        else:
            avg_fare = 0.0

        # Mean incentive
        inc_col = "incentive" if "incentive" in g.columns else None
        if inc_col is None:
            for c in ["biker_incentive", "incentives", "bonus"]:
                if c in g.columns:
                    inc_col = c
                    break
        if inc_col:
            inc_num = pd.to_numeric(g[inc_col], errors="coerce").dropna()
            avg_inc = round(float(inc_num.mean()), 0) if len(inc_num) else 0.0
        else:
            avg_inc = 0.0

        # Mean surge amount
        surge_col = "surge_amount" if "surge_amount" in g.columns else None
        if surge_col is None:
            for c in ["surge", "biker_surge", "surge_val"]:
                if c in g.columns:
                    surge_col = c
                    break
        if surge_col:
            surge_num = pd.to_numeric(g[surge_col], errors="coerce").dropna()
            avg_surge = round(float(surge_num.mean()), 0) if len(surge_num) else 0.0
        else:
            avg_surge = 0.0

        info_res = {
            "orders": total,
            "ha30_count": ha30_count,
            "with_value": with_val,
            "pct": pct,
            "mean": mean,
            "avg_vendors_per_biker": avg_vendors,
            "avg_fare": avg_fare,
            "avg_incentive": avg_inc,
            "avg_surge": avg_surge,
        }
        DAILY_BREAKDOWN_CACHE[cache_k] = info_res
        agg_dict[d_key] = info_res

    for d_str in all_dates:
        try:
            dt = datetime.strptime(d_str, "%Y-%m-%d")
            day_name = day_name_map.get(dt.weekday(), "")
            short_label = dt.strftime("%b %d")
        except Exception:
            day_name = ""
            short_label = d_str

        info = agg_dict.get(d_str, {
            "orders": 0,
            "ha30_count": 0,
            "with_value": 0,
            "pct": 0.0,
            "mean": 0.0,
            "avg_vendors_per_biker": 0.0,
            "avg_fare": 0.0,
            "avg_incentive": 0.0,
            "avg_surge": 0.0,
        })
        daily_stats.append({
            "date": d_str,
            "day_name": day_name,
            "label": f"{day_name} {short_label}",
            "orders": info["orders"],
            "ha30_count": info["ha30_count"],
            "pct": info["pct"],
            "mean": info["mean"],
            "avg_vendors_per_biker": info.get("avg_vendors_per_biker", 0.0),
            "avg_fare": info.get("avg_fare", 0.0),
            "avg_incentive": info.get("avg_incentive", 0.0),
            "avg_surge": info.get("avg_surge", 0.0),
        })

    return daily_stats


def fetch_orders(
    city: str,
    status: str = "DELIVERED",
    customer_id: int = 2,
    start_date: str = "2026-10-22",
    end_date: str = "2026-11-05",
    threshold: int = 30,
    selected_dates: Optional[List[str]] = None,
    force_refresh: bool = False,
    use_cache: bool = True,
) -> Tuple[pd.DataFrame, str, List[Dict[str, Any]], List[str]]:
    """
    Fetch orders directly from ClickHouse (no mock data).
    When use_cache=True, saves data per day in memory & disk file cache.
    When use_cache=False, performs direct uncached query and never reads from or writes to cache.
    """
    clean_city = normalize_city_name(city)
    all_range_dates = get_dates_between(start_date, end_date)

    if selected_dates:
        all_target_dates = sorted(list(set(all_range_dates + selected_dates)))
    else:
        all_target_dates = all_range_dates

    if not use_cache or force_refresh:
        for d in all_target_dates:
            DAY_CACHE.pop((clean_city, status, customer_id, d), None)
            QUERIED_DATES.discard((clean_city, status, customer_id, d))
        DAILY_BREAKDOWN_CACHE.clear()
        missing_dates = sorted(list(all_target_dates))
    else:
        # Check disk cache for any dates not in memory (must contain vendor_id and biker_id)
        for d in all_target_dates:
            key = (clean_city, status, customer_id, d)
            if key in DAY_CACHE:
                if len(DAY_CACHE[key]) > 0 and ("biker_id" not in DAY_CACHE[key].columns or "vendor_id" not in DAY_CACHE[key].columns):
                    DAY_CACHE.pop(key, None)
                    QUERIED_DATES.discard(key)
            else:
                cached_file_df = load_df_from_file("clickhouse", key)
                if cached_file_df is not None:
                    DAY_CACHE[key] = cached_file_df
                    QUERIED_DATES.add(key)
                else:
                    QUERIED_DATES.discard(key)

        # Identify which of the requested dates do not have data in cache
        missing_dates = [
            d for d in all_target_dates
            if (clean_city, status, customer_id, d) not in QUERIED_DATES
        ]

    data_source_label = ""

    if missing_dates:
        client, client_desc = try_get_clickhouse_client(force_refresh=force_refresh)
        if client is None:
            err_msg = (
                f"Cannot connect to ClickHouse database ({settings.CLICKHOUSE_HOST}:{settings.CLICKHOUSE_PORT}): {client_desc}. "
                f"User: {settings.CLICKHOUSE_USER}. "
                "Please ensure Snapp corporate VPN is active, verify .env credentials, or upload an orders CSV."
            )
            raise RuntimeError(err_msg)

        missing_dates = sorted(missing_dates)
        min_d = missing_dates[0]
        max_d = missing_dates[-1]

        # Contiguous range check - strictly filter single dates without taking rolling 24 hr windows
        contiguous_dates = get_dates_between(min_d, max_d)
        if len(missing_dates) == 1:
            target_d = missing_dates[0]
            if str(target_d).lower() == "today":
                date_clause = "created_date = today()"
            else:
                date_clause = f"created_date = toDate('{target_d}')"
        elif len(contiguous_dates) == len(missing_dates):
            date_clause = f"created_date >= toDate('{min_d}') AND created_date <= toDate('{max_d}')"
        else:
            dates_sql = ", ".join(f"toDate('{d}')" for d in missing_dates)
            date_clause = f"created_date IN ({dates_sql})"

        import uuid
        q_nonce = f"{time.time_ns()}_{uuid.uuid4().hex}"
        sql = f"""
/* uncached_nonce: {q_nonce} */
SELECT
    order_id,
    vendor_id,
    biker_id,
    customer_id,
    source_latitude,
    source_longitude,
    destination_latitude,
    destination_longitude,
    create_to_accept_contractual,
    created_date,
    created_at,
    final_biker_fare,
    incentive,
    surge_amount
FROM dwh_box.fact_ka
WHERE city = '{clean_city}'
  AND status = '{status}'
  AND customer_id = {customer_id}
  AND {date_clause}
LIMIT 1 BY order_id
"""
        print(f"Querying ClickHouse for {clean_city} ({len(missing_dates)} days uncached)...")
        query_settings = {"use_query_cache": 0, "max_execution_time": 60} if not use_cache else {}
        try:
            if hasattr(client, "query_df"):
                try:
                    raw_df = client.query_df(sql, settings=query_settings)
                except Exception:
                    raw_df = client.query_df(sql)
            else:
                try:
                    result = client.query(sql, settings=query_settings)
                except Exception:
                    result = client.query(sql)
                raw_df = pd.DataFrame(result.result_rows, columns=result.column_names)

            if len(raw_df) > 0 and "created_date" in raw_df.columns:
                raw_df["created_date"] = raw_df["created_date"].astype(str).str[:10]
        except Exception as e:
            print(f"ClickHouse query failed with created_date: {e}. Trying fallback exact query...")
            sql_fallback = f"""
/* uncached_nonce: {q_nonce} */
SELECT
    order_id,
    vendor_id,
    biker_id,
    customer_id,
    source_latitude,
    source_longitude,
    destination_latitude,
    destination_longitude,
    create_to_accept_contractual,
    created_date,
    created_at,
    final_biker_fare,
    incentive,
    surge_amount
FROM dwh_box.fact_ka
WHERE city = '{clean_city}'
  AND status = '{status}'
  AND customer_id = {customer_id}
  AND created_date >= toDate('{min_d}')
  AND created_date <= toDate('{max_d}')
LIMIT 1 BY order_id
"""
            if hasattr(client, "query_df"):
                try:
                    raw_df = client.query_df(sql_fallback, settings=query_settings)
                except Exception:
                    raw_df = client.query_df(sql_fallback)
            else:
                try:
                    result = client.query(sql_fallback, settings=query_settings)
                except Exception:
                    result = client.query(sql_fallback)
                raw_df = pd.DataFrame(result.result_rows, columns=result.column_names)

            if len(raw_df) > 0 and "created_date" in raw_df.columns:
                raw_df["created_date"] = max_d

        # Check latest order timestamp directly from dwh_box.fact_ka for cache verification
        last_created_at = None
        try:
            check_sql = f"""
/* check_cache_nonce: {q_nonce} */
SELECT
    max(created_at) AS last_created_at
FROM dwh_box.fact_ka
WHERE city = '{clean_city}'
  AND status = '{status}'
  AND customer_id = {customer_id}
  AND {date_clause}
"""
            if hasattr(client, "query_df"):
                try:
                    chk_df = client.query_df(check_sql, settings=query_settings)
                    if len(chk_df) > 0 and "last_created_at" in chk_df.columns:
                        v = chk_df["last_created_at"].iloc[0]
                        if v is not None and str(v).strip() and str(v).lower() != "nat":
                            last_created_at = str(v).strip()
                except Exception:
                    pass
            else:
                try:
                    chk_res = client.query(check_sql, settings=query_settings)
                    if chk_res and chk_res.result_rows and chk_res.result_rows[0]:
                        v = chk_res.result_rows[0][0]
                        if v is not None and str(v).strip():
                            last_created_at = str(v).strip()
                except Exception:
                    pass
        except Exception:
            pass

        if not last_created_at and len(raw_df) > 0 and "created_at" in raw_df.columns:
            m = raw_df["created_at"].dropna().max()
            if m is not None:
                last_created_at = str(m).strip()

            if len(raw_df) > 0 and "created_date" not in raw_df.columns:
                raw_df["created_date"] = max_d

        # Ensure customer_id column exists and is strictly filtered
        if len(raw_df) > 0:
            if "customer_id" in raw_df.columns:
                raw_df = raw_df[raw_df["customer_id"].astype(str).str.strip() == str(customer_id)].copy()
            else:
                raw_df["customer_id"] = customer_id

        # Ensure final_biker_fare, incentive, and surge_amount columns exist in raw_df
        if len(raw_df) > 0:
            if "final_biker_fare" not in raw_df.columns:
                raw_df["final_biker_fare"] = 0.0
            if "incentive" not in raw_df.columns:
                raw_df["incentive"] = 0.0
            if "surge_amount" not in raw_df.columns:
                raw_df["surge_amount"] = 0.0

        # Partition returned rows into DAY_CACHE and file cache ONLY if use_cache
        if use_cache:
            if len(raw_df) > 0 and "created_date" in raw_df.columns:
                for d_val, grp in raw_df.groupby("created_date"):
                    d_key = str(d_val)[:10]
                    day_copy = grp.copy()
                    DAY_CACHE[(clean_city, status, customer_id, d_key)] = day_copy
                    QUERIED_DATES.add((clean_city, status, customer_id, d_key))
                    save_df_to_file("orders", (clean_city, status, customer_id, d_key), day_copy)
                    save_df_to_file("clickhouse", (clean_city, status, customer_id, d_key), day_copy)

            # Mark missing dates with no orders as queried with empty DataFrame
            for d in missing_dates:
                if (clean_city, status, customer_id, d) not in DAY_CACHE:
                    empty_df = pd.DataFrame(columns=[
                        "order_id", "vendor_id", "biker_id", "customer_id", "source_latitude", "source_longitude",
                        "destination_latitude", "destination_longitude",
                        "create_to_accept_contractual", "created_date", "created_at",
                        "final_biker_fare", "incentive", "surge_amount"
                    ])
                    DAY_CACHE[(clean_city, status, customer_id, d)] = empty_df
                    save_df_to_file("orders", (clean_city, status, customer_id, d), empty_df)
                    save_df_to_file("clickhouse", (clean_city, status, customer_id, d), empty_df)
                QUERIED_DATES.add((clean_city, status, customer_id, d))

        if not use_cache:
            if last_created_at:
                data_source_label = f"ClickHouse Live Uncached ({len(raw_df)} orders | latest: {last_created_at})"
            else:
                data_source_label = f"ClickHouse Live Uncached ({len(raw_df)} orders fetched)"
        elif force_refresh:
            data_source_label = f"ClickHouse Live Refreshed ({len(raw_df)} orders fetched for {len(missing_dates)} days)"
        elif len(missing_dates) < len(all_target_dates):
            cached_count = len(all_target_dates) - len(missing_dates)
            data_source_label = f"ClickHouse Live ({len(raw_df)} orders for {len(missing_dates)} missing days, {cached_count} from cache)"
        else:
            data_source_label = f"ClickHouse Live ({len(raw_df)} orders fetched for {len(missing_dates)} days)"
    else:
        data_source_label = f"⚡ File & Memory Cached ({len(all_target_dates)} days cached)"
        last_created_at = None

    if not use_cache:
        target_full_df = raw_df.copy()
        if "order_id" in target_full_df.columns:
            target_full_df = target_full_df.drop_duplicates(subset=["order_id"]).copy()
    else:
        # Combine all target dates from DAY_CACHE
        day_frames = [
            DAY_CACHE[(clean_city, status, customer_id, d)]
            for d in all_target_dates
            if (clean_city, status, customer_id, d) in DAY_CACHE and len(DAY_CACHE[(clean_city, status, customer_id, d)]) > 0
        ]
        if day_frames:
            target_full_df = pd.concat(day_frames, ignore_index=True)
            if "order_id" in target_full_df.columns:
                target_full_df = target_full_df.drop_duplicates(subset=["order_id"]).copy()
        else:
            target_full_df = pd.DataFrame(columns=[
                "order_id", "vendor_id", "biker_id", "customer_id", "source_latitude", "source_longitude",
                "destination_latitude", "destination_longitude",
                "create_to_accept_contractual", "created_date", "created_at",
                "final_biker_fare", "incentive", "surge_amount"
            ])

    # Compute daily breakdown across all target dates
    daily_breakdown = compute_daily_breakdown(target_full_df, all_target_dates, threshold)

    # Filter for active/selected dates
    if selected_dates and len(selected_dates) > 0 and len(selected_dates) < len(all_target_dates):
        filtered_df = target_full_df[target_full_df["created_date"].isin(selected_dates)].copy()
    else:
        filtered_df = target_full_df

    if not last_created_at and "created_at" in filtered_df.columns and len(filtered_df) > 0:
        try:
            m = filtered_df["created_at"].dropna().max()
            if m is not None and str(m).strip() and str(m).lower() != "nat":
                last_created_at = str(m).strip()
        except Exception:
            pass

    if last_created_at:
        try:
            filtered_df.attrs["last_created_at"] = str(last_created_at)
            target_full_df.attrs["last_created_at"] = str(last_created_at)
        except Exception:
            pass

    return filtered_df, data_source_label, daily_breakdown, all_target_dates


def parse_csv_orders(csv_bytes: bytes) -> pd.DataFrame:
    """Parse uploaded custom orders CSV into required DataFrame format."""
    df = pd.read_csv(io.BytesIO(csv_bytes))
    required = ["source_latitude", "source_longitude"]
    for col in required:
        if col not in df.columns:
            raise ValueError(f"Uploaded CSV must contain '{col}' column")

    if "order_id" not in df.columns:
        df["order_id"] = [f"CSV-{i}" for i in range(len(df))]

    if "vendor_id" not in df.columns:
        for alias in ["vendor", "store_id", "shop_id", "merchant_id"]:
            if alias in df.columns:
                df["vendor_id"] = df[alias]
                break

    if "biker_id" not in df.columns:
        for alias in ["courier_id", "driver_id", "rider_id", "biker", "courier"]:
            if alias in df.columns:
                df["biker_id"] = df[alias]
                break

    if "destination_latitude" not in df.columns:
        df["destination_latitude"] = df["source_latitude"]
    if "destination_longitude" not in df.columns:
        df["destination_longitude"] = df["source_longitude"]

    if "create_to_accept_contractual" not in df.columns:
        candidates = ["duration", "create_to_accept", "accept_time", "time_to_accept"]
        found = False
        for c in candidates:
            if c in df.columns:
                df["create_to_accept_contractual"] = df[c]
                found = True
                break
        if not found:
            df["create_to_accept_contractual"] = 15.0

    df["source_latitude"] = pd.to_numeric(df["source_latitude"], errors="coerce")
    df["source_longitude"] = pd.to_numeric(df["source_longitude"], errors="coerce")
    df["create_to_accept_contractual"] = pd.to_numeric(df["create_to_accept_contractual"], errors="coerce")
    df = df.dropna(subset=["source_latitude", "source_longitude"]).copy()

    if "created_date" not in df.columns:
        df["created_date"] = "2026-10-22"

    if "created_at" not in df.columns:
        for alias in ["timestamp", "datetime", "order_created_at", "create_time"]:
            if alias in df.columns:
                df["created_at"] = df[alias]
                break

    if "final_biker_fare" not in df.columns:
        for alias in ["biker_fare", "fare", "courier_fare", "driver_fare"]:
            if alias in df.columns:
                df["final_biker_fare"] = df[alias]
                break
        if "final_biker_fare" not in df.columns:
            df["final_biker_fare"] = 45000.0

    if "incentive" not in df.columns:
        for alias in ["biker_incentive", "incentives", "bonus", "biker_bonus"]:
            if alias in df.columns:
                df["incentive"] = df[alias]
                break
        if "incentive" not in df.columns:
            df["incentive"] = 0.0

    if "surge_amount" not in df.columns:
        for alias in ["surge", "biker_surge", "surge_val"]:
            if alias in df.columns:
                df["surge_amount"] = df[alias]
                break
        if "surge_amount" not in df.columns:
            df["surge_amount"] = 0.0

    if "customer_id" in df.columns:
        df = df[df["customer_id"].astype(str).str.strip() == "2"].copy()
    else:
        df["customer_id"] = 2

    df["final_biker_fare"] = pd.to_numeric(df["final_biker_fare"], errors="coerce").fillna(0.0)
    df["incentive"] = pd.to_numeric(df["incentive"], errors="coerce").fillna(0.0)
    df["surge_amount"] = pd.to_numeric(df["surge_amount"], errors="coerce").fillna(0.0)

    if "order_id" in df.columns:
        df = df.drop_duplicates(subset=["order_id"]).copy()

    return df
