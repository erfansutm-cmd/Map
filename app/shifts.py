"""
Tehran Pricing Shifts Definition and DataFrame Filtering Utilities.

7 Shifts covering the full 24-hour cycle:
- Shift 1: 00:00:00 - 08:59:59 (Night / Early Morning, 9 hrs)
- Shift 2: 09:00:00 - 11:59:59 (Morning, 3 hrs)
- Shift 3: 12:00:00 - 14:59:59 (Lunch Peak, 3 hrs)
- Shift 4: 15:00:00 - 16:59:59 (Afternoon, 2 hrs)
- Shift 5: 17:00:00 - 18:59:59 (Evening, 2 hrs)
- Shift 6: 19:00:00 - 21:59:59 (Dinner Peak, 3 hrs)
- Shift 7: 22:00:00 - 23:59:59 (Late Night, 2 hrs)
- All Day: 00:00:00 - 23:59:59 (24 Hours)

Supports selecting single shifts, multiple combined shifts (e.g. Shift 3 + Shift 6),
or all shifts together.
"""

from typing import Any, Dict, List, Optional, Union
import numpy as np
import pandas as pd

PRICING_SHIFTS: Dict[str, Dict[str, Any]] = {
    "all": {
        "id": "all",
        "number": 0,
        "name": "All Day (All Shifts)",
        "start": "00:00:00",
        "end": "23:59:59",
        "label": "All Day (00:00 - 23:59)",
        "badge": "24h (All)",
        "duration_hours": 24,
        "is_peak": False,
        "description": "Full 24-hour period (00:00:00 - 23:59:59)",
    },
    "shift_1": {
        "id": "shift_1",
        "number": 1,
        "name": "Shift 1: Night / Early Morning",
        "short_name": "Shift 1",
        "start": "00:00:00",
        "end": "08:59:59",
        "label": "Shift 1 (00:00 - 08:59)",
        "badge": "00:00 - 08:59",
        "duration_hours": 9,
        "is_peak": False,
        "period_type": "night",
        "description": "00:00:00 - 08:59:59 (9 hrs)",
    },
    "shift_2": {
        "id": "shift_2",
        "number": 2,
        "name": "Shift 2: Morning",
        "short_name": "Shift 2",
        "start": "09:00:00",
        "end": "11:59:59",
        "label": "Shift 2 (09:00 - 11:59)",
        "badge": "09:00 - 11:59",
        "duration_hours": 3,
        "is_peak": False,
        "period_type": "daytime",
        "description": "09:00:00 - 11:59:59 (3 hrs)",
    },
    "shift_3": {
        "id": "shift_3",
        "number": 3,
        "name": "Shift 3: Lunch Peak",
        "short_name": "Shift 3",
        "start": "12:00:00",
        "end": "14:59:59",
        "label": "Shift 3 (12:00 - 14:59)",
        "badge": "12:00 - 14:59",
        "duration_hours": 3,
        "is_peak": True,
        "period_type": "peak",
        "description": "12:00:00 - 14:59:59 (3 hrs)",
    },
    "shift_4": {
        "id": "shift_4",
        "number": 4,
        "name": "Shift 4: Afternoon",
        "short_name": "Shift 4",
        "start": "15:00:00",
        "end": "16:59:59",
        "label": "Shift 4 (15:00 - 16:59)",
        "badge": "15:00 - 16:59",
        "duration_hours": 2,
        "is_peak": False,
        "period_type": "daytime",
        "description": "15:00:00 - 16:59:59 (2 hrs)",
    },
    "shift_5": {
        "id": "shift_5",
        "number": 5,
        "name": "Shift 5: Evening",
        "short_name": "Shift 5",
        "start": "17:00:00",
        "end": "18:59:59",
        "label": "Shift 5 (17:00 - 18:59)",
        "badge": "17:00 - 18:59",
        "duration_hours": 2,
        "is_peak": False,
        "period_type": "daytime",
        "description": "17:00:00 - 18:59:59 (2 hrs)",
    },
    "shift_6": {
        "id": "shift_6",
        "number": 6,
        "name": "Shift 6: Dinner Peak",
        "short_name": "Shift 6",
        "start": "19:00:00",
        "end": "21:59:59",
        "label": "Shift 6 (19:00 - 21:59)",
        "badge": "19:00 - 21:59",
        "duration_hours": 3,
        "is_peak": True,
        "period_type": "peak",
        "description": "19:00:00 - 21:59:59 (3 hrs)",
    },
    "shift_7": {
        "id": "shift_7",
        "number": 7,
        "name": "Shift 7: Late Night",
        "short_name": "Shift 7",
        "start": "22:00:00",
        "end": "23:59:59",
        "label": "Shift 7 (22:00 - 23:59)",
        "badge": "22:00 - 23:59",
        "duration_hours": 2,
        "is_peak": False,
        "period_type": "night",
        "description": "22:00:00 - 23:59:59 (2 hrs)",
    },
}

SHIFT_LIST: List[Dict[str, Any]] = [
    PRICING_SHIFTS["shift_1"],
    PRICING_SHIFTS["shift_2"],
    PRICING_SHIFTS["shift_3"],
    PRICING_SHIFTS["shift_4"],
    PRICING_SHIFTS["shift_5"],
    PRICING_SHIFTS["shift_6"],
    PRICING_SHIFTS["shift_7"],
]


def normalize_shift_id(shift: Optional[Any]) -> str:
    """Normalize single shift identifier ('1', 'shift_1', etc.) to canonical 'shift_1'..'shift_7' or 'all'."""
    if shift is None:
        return "all"
    s = str(shift).strip().lower()
    if not s or s in ("all", "all_day", "none", "0"):
        return "all"
    if s in PRICING_SHIFTS:
        return s
    if s in ("1", "2", "3", "4", "5", "6", "7"):
        return f"shift_{s}"
    if "shift" in s:
        digits = "".join(filter(str.isdigit, s))
        if digits in ("1", "2", "3", "4", "5", "6", "7"):
            return f"shift_{digits}"
    return "all"


def normalize_shifts(shift_input: Optional[Union[str, List[str], Any]]) -> List[str]:
    """
    Normalize shift input (single string, comma-separated string, or list)
    into a sorted list of unique canonical shift IDs ('shift_1'..'shift_7' or ['all']).
    """
    if not shift_input:
        return ["all"]

    if isinstance(shift_input, str):
        if "," in shift_input:
            items = [s.strip() for s in shift_input.split(",") if s.strip()]
        else:
            items = [shift_input.strip()]
    elif isinstance(shift_input, (list, tuple, set)):
        items = [str(s).strip() for s in shift_input if str(s).strip()]
    else:
        items = [str(shift_input).strip()]

    canonical: List[str] = []
    for item in items:
        norm = normalize_shift_id(item)
        if norm == "all":
            continue
        if norm in PRICING_SHIFTS and norm not in canonical:
            canonical.append(norm)

    if not canonical or len(canonical) >= 7:
        return ["all"]

    # Sort in numerical order shift_1 .. shift_7
    return sorted(canonical, key=lambda s: PRICING_SHIFTS[s]["number"])


def get_shift_info(shift_input: Optional[Union[str, List[str], Any]]) -> Dict[str, Any]:
    """
    Retrieve shift metadata dictionary for single or multiple combined shifts.
    When multiple shifts are selected, returns a consolidated composite info dict.
    """
    shifts = normalize_shifts(shift_input)
    if not shifts or shifts == ["all"] or len(shifts) >= 7:
        return PRICING_SHIFTS["all"]

    if len(shifts) == 1:
        single_info = dict(PRICING_SHIFTS[shifts[0]])
        single_info["selected_ids"] = shifts
        return single_info

    total_hours = sum(PRICING_SHIFTS[s]["duration_hours"] for s in shifts)
    short_names = [f"Shift {PRICING_SHIFTS[s]['number']}" for s in shifts]
    time_badges = [PRICING_SHIFTS[s]["badge"] for s in shifts]

    return {
        "id": ",".join(shifts),
        "selected_ids": shifts,
        "number": 0,
        "name": " + ".join(short_names),
        "start": PRICING_SHIFTS[shifts[0]]["start"],
        "end": PRICING_SHIFTS[shifts[-1]]["end"],
        "label": f"{len(shifts)} Shifts: " + ", ".join(time_badges),
        "badge": f"{len(shifts)} Shifts ({total_hours}h)",
        "duration_hours": total_hours,
        "is_peak": any(PRICING_SHIFTS[s].get("is_peak", False) for s in shifts),
        "description": f"Combined {len(shifts)} shifts ({total_hours} hours total)",
        "shifts": [PRICING_SHIFTS[s] for s in shifts],
    }


def get_available_shifts() -> List[Dict[str, Any]]:
    """Return ordered list of individual shift metadata dicts (Shift 1 through Shift 7)."""
    return SHIFT_LIST


def assign_shift_column(df: pd.DataFrame) -> pd.DataFrame:
    """Assign canonical shift_id ('shift_1'..'shift_7') to each order using fast vectorized hour lookup."""
    if df is None or len(df) == 0:
        return df
    if "shift_id" in df.columns:
        return df

    time_col = None
    for col in ["created_at", "timestamp", "datetime", "order_created_at", "create_time"]:
        if col in df.columns:
            time_col = col
            break

    if not time_col:
        return df

    try:
        raw_str = df[time_col].astype(str)
        hours_str = raw_str.str.extract(r"(\d{2}):")[0]
        hours = pd.to_numeric(hours_str, errors="coerce").fillna(0).astype(int)

        conds = [
            hours <= 8,   # shift_1: 00:00 - 08:59
            hours <= 11,  # shift_2: 09:00 - 11:59
            hours <= 14,  # shift_3: 12:00 - 14:59
            hours <= 16,  # shift_4: 15:00 - 16:59
            hours <= 18,  # shift_5: 17:00 - 18:59
            hours <= 21,  # shift_6: 19:00 - 21:59
        ]
        choices = ["shift_1", "shift_2", "shift_3", "shift_4", "shift_5", "shift_6"]
        df["shift_id"] = np.select(conds, choices, default="shift_7")
    except Exception:
        pass
    return df


def filter_orders_by_shift(df: pd.DataFrame, shift_input: Optional[Union[str, List[str], Any]]) -> pd.DataFrame:
    """
    Filter DataFrame orders by their created_at timestamp based on Tehran time.
    Orders whose time-of-day falls within ANY of the selected shifts are retained.
    """
    if df is None or len(df) == 0:
        return df

    shifts = normalize_shifts(shift_input)
    if not shifts or shifts == ["all"] or len(shifts) >= 7:
        return df

    # Use fast vectorized shift_id if available or assignable
    if "shift_id" not in df.columns:
        assign_shift_column(df)

    if "shift_id" in df.columns:
        mask = df["shift_id"].isin(shifts)
    else:
        # Fallback to string time comparison if shift_id column assignment was not possible
        time_col = None
        for col in ["created_at", "timestamp", "datetime", "order_created_at", "create_time"]:
            if col in df.columns:
                time_col = col
                break

        if not time_col:
            return df

        raw_str = df[time_col].astype(str)
        times = raw_str.str.extract(r"(\d{2}:\d{2}:\d{2})")[0]
        fallback_times = raw_str.str.extract(r"(\d{2}:\d{2})")[0] + ":00"
        times = times.fillna(fallback_times)

        mask = pd.Series(False, index=df.index)
        for s_id in shifts:
            s_info = PRICING_SHIFTS[s_id]
            mask |= (times >= s_info["start"]) & (times <= s_info["end"])

    filtered = df[mask].copy()

    # Preserve DataFrame attrs
    for k, v in getattr(df, "attrs", {}).items():
        filtered.attrs[k] = v
    filtered.attrs["active_shifts"] = shifts
    filtered.attrs["shift_filter_applied"] = True
    filtered.attrs["original_order_count"] = len(df)
    filtered.attrs["shift_order_count"] = len(filtered)

    return filtered
