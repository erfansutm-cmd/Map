"""
Disk / File Cache Service.
Persists partitioned daily DataFrames to disk (data/file_cache)
to ensure 0ms cache hits across server restarts.
"""
import os
import hashlib
import pickle
from typing import Optional, Tuple, Dict, Any
import pandas as pd

CACHE_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data", "file_cache")


def ensure_cache_dir() -> str:
    """Ensure cache directory exists."""
    os.makedirs(CACHE_DIR, exist_ok=True)
    return CACHE_DIR


def _cache_filename(namespace: str, key_tuple: Tuple) -> str:
    """Generate safe, readable filename for cached day DataFrame."""
    safe_parts = [str(p).replace("/", "_").replace("\\", "_").replace(" ", "_").lower() for p in key_tuple]
    key_str = "_".join(safe_parts)
    if len(key_str) > 80:
        h = hashlib.md5(key_str.encode("utf-8")).hexdigest()[:8]
        key_str = f"{key_str[:60]}_{h}"
    return f"{namespace}_{key_str}.pkl"


def save_df_to_file(namespace: str, key_tuple: Tuple, df: pd.DataFrame) -> bool:
    """Save a DataFrame to disk cache atomically."""
    if df is None:
        return False
    try:
        ensure_cache_dir()
        filename = _cache_filename(namespace, key_tuple)
        filepath = os.path.join(CACHE_DIR, filename)
        tmppath = f"{filepath}.tmp_{os.getpid()}"
        df.to_pickle(tmppath)
        os.replace(tmppath, filepath)
        return True
    except Exception:
        return False


def _get_key_candidates(key_tuple: Tuple) -> list[Tuple]:
    """Generate compatible key tuple variants (e.g. 2-tuple vs 4-tuple)."""
    candidates = [key_tuple]
    if len(key_tuple) == 2:
        # (city, date) -> candidate (city, "DELIVERED", 2, date)
        city, date = key_tuple
        candidates.append((city, "DELIVERED", 2, date))
        candidates.append((city, "ALL", 2, date))
    elif len(key_tuple) == 4:
        # (city, status, customer_id, date) -> candidate (city, date)
        city, _, _, date = key_tuple
        candidates.append((city, date))
    return candidates


def load_df_from_file(namespace: str, key_tuple: Tuple) -> Optional[pd.DataFrame]:
    """Load a DataFrame from disk cache if present and valid."""
    candidate_namespaces = [namespace]
    if namespace in ("clickhouse", "fallback", "orders"):
        for ns in ("clickhouse", "fallback", "orders"):
            if ns not in candidate_namespaces:
                candidate_namespaces.append(ns)

    key_candidates = _get_key_candidates(key_tuple) if namespace in ("clickhouse", "fallback", "orders") else [key_tuple]

    for ns in candidate_namespaces:
        for k_tup in key_candidates:
            try:
                filename = _cache_filename(ns, k_tup)
                filepath = os.path.join(CACHE_DIR, filename)
                if os.path.exists(filepath):
                    df = pd.read_pickle(filepath)
                    if namespace in ("clickhouse", "fallback", "orders") and df is not None and len(df) > 0:
                        # Invalidate and remove any legacy cache file lacking vendor_id, biker_id, created_at, or final_biker_fare
                        # but only if it's a real order dataframe (has order_id)
                        req_cols = ("vendor_id", "biker_id", "created_at", "final_biker_fare")
                        if any(c in df.columns for c in req_cols):
                            if "vendor_id" not in df.columns or "biker_id" not in df.columns or "created_at" not in df.columns or "final_biker_fare" not in df.columns:
                                try:
                                    os.remove(filepath)
                                except Exception:
                                    pass
                                continue
                        if "customer_id" in df.columns:
                            df = df[df["customer_id"].astype(str).str.strip() == "2"].copy()
                    return df
            except Exception:
                continue
    return None


def save_analysis_to_file(key_tuple: Tuple, data: Dict[str, Any]) -> bool:
    """Save full analyzed city orders dict to disk cache."""
    if data is None:
        return False
    try:
        ensure_cache_dir()
        filename = _cache_filename("analysis", key_tuple)
        filepath = os.path.join(CACHE_DIR, filename)
        tmppath = f"{filepath}.tmp_{os.getpid()}"
        with open(tmppath, "wb") as f:
            pickle.dump(data, f, protocol=pickle.HIGHEST_PROTOCOL)
        os.replace(tmppath, filepath)
        return True
    except Exception:
        return False


def load_analysis_from_file(key_tuple: Tuple) -> Optional[Dict[str, Any]]:
    """Load full analyzed city orders dict from disk cache."""
    try:
        filename = _cache_filename("analysis", key_tuple)
        filepath = os.path.join(CACHE_DIR, filename)
        if os.path.exists(filepath):
            with open(filepath, "rb") as f:
                data = pickle.load(f)
            return data
    except Exception:
        pass
    return None


def clear_file_cache() -> int:
    """Remove all cached files from disk."""
    count = 0
    if os.path.exists(CACHE_DIR):
        for f in os.listdir(CACHE_DIR):
            if f.endswith(".pkl") or ".tmp_" in f:
                try:
                    os.remove(os.path.join(CACHE_DIR, f))
                    count += 1
                except Exception:
                    pass
    return count


def get_file_cache_stats() -> Dict[str, Any]:
    """Return count and total size of files stored in cache."""
    count = 0
    total_bytes = 0
    if os.path.exists(CACHE_DIR):
        for f in os.listdir(CACHE_DIR):
            if f.endswith(".pkl"):
                count += 1
                try:
                    total_bytes += os.path.getsize(os.path.join(CACHE_DIR, f))
                except OSError:
                    pass
    return {
        "files_count": count,
        "total_mb": round(total_bytes / (1024 * 1024), 2)
    }
