"""
Tehran Pricing Shifts Definition and DataFrame Filtering Utilities.

7 Shifts covering the full 24-hour cycle:
- Shift 1: 00:00:00 - 08:59:59 (Night / Early Morning)
- Shift 2: 09:00:00 - 11:59:59 (Morning)
- Shift 3: 12:00:00 - 14:59:59 (Lunch Peak)
- Shift 4: 15:00:00 - 16:59:59 (Afternoon)
- Shift 5: 17:00:00 - 18:59:59 (Evening)
- Shift 6: 19:00:00 - 21:59:59 (Dinner Peak)
- Shift 7: 22:00:00 - 23:59:59 (Late Night)
- All Day: 00:00:00 - 23:59:59 (24 Hours)
"""

from typing import Any, Dict, List, Optional
import pandas as pd

PRICING_SHIFTS: Dict[str, Dict[str, Any]] = {
    "all": {
        "id": "all",
        "number": 0,
        "name": "All Day (All Shifts)",
        "start": "00:00:00",
        "end": "23:59:59",
        "label": "All Day (00:00 - 23:59)",
        "badge": "24 Hours",
        "duration_hours": 24,
        "description": "Full 24-hour period (00:00:00 - 23:59:59)",
    },
    "shift_1": {
        "id": "shift_1",
        "number": 1,
        "name": "Shift 1: Night / Early Morning",
        "start": "00:00:00",
        "end": "08:59:59",
        "label": "Shift 1 (00:00 - 08:59)",
        "badge": "00:00 - 08:59",
        "duration_hours": 9,
        "description": "00:00:00 - 08:59:59 (9 hrs)",
    },
    "shift_2": {
        "id": "shift_2",
        "number": 2,
        "name": "Shift 2: Morning",
        "start": "09:00:00",
        "end": "11:59:59",
        "label": "Shift 2 (09:00 - 11:59)",
        "badge": "09:00 - 11:59",
        "duration_hours": 3,
        "description": "09:00:00 - 11:59:59 (3 hrs)",
    },
    "shift_3": {
        "id": "shift_3",
        "number": 3,
        "name": "Shift 3: Lunch Peak",
        "start": "12:00:00",
        "end": "14:59:59",
        "label": "Shift 3 (12:00 - 14:59)",
        "badge": "12:00 - 14:59",
        "duration_hours": 3,
        "description": "12:00:00 - 14:59:59 (3 hrs)",
    },
    "shift_4": {
        "id": "shift_4",
        "number": 4,
        "name": "Shift 4: Afternoon",
        "start": "15:00:00",
        "end": "16:59:59",
        "label": "Shift 4 (15:00 - 16:59)",
        "badge": "15:00 - 16:59",
        "duration_hours": 2,
        "description": "15:00:00 - 16:59:59 (2 hrs)",
    },
    "shift_5": {
        "id": "shift_5",
        "number": 5,
        "name": "Shift 5: Evening",
        "start": "17:00:00",
        "end": "18:59:59",
        "label": "Shift 5 (17:00 - 18:59)",
        "badge": "17:00 - 18:59",
        "duration_hours": 2,
        "description": "17:00:00 - 18:59:59 (2 hrs)",
    },
    "shift_6": {
        "id": "shift_6",
        "number": 6,
        "name": "Shift 6: Dinner Peak",
        "start": "19:00:00",
        "end": "21:59:59",
        "label": "Shift 6 (19:00 - 21:59)",
        "badge": "19:00 - 21:59",
        "duration_hours": 3,
        "description": "19:00:00 - 21:59:59 (3 hrs)",
    },
    "shift_7": {
        "id": "shift_7",
        "number": 7,
        "name": "Shift 7: Late Night",
        "start": "22:00:00",
        "end": "23:59:59",
        "label": "Shift 7 (22:00 - 23:59)",
        "badge": "22:00 - 23:59",
        "duration_hours": 2,
        "description": "22:00:00 - 23:59:59 (2 hrs)",
    },
}

SHIFT_LIST: List[Dict[str, Any]] = [
    PRICING_SHIFTS["all"],
    PRICING_SHIFTS["shift_1"],
    PRICING_SHIFTS["shift_2"],
    PRICING_SHIFTS["shift_3"],
    PRICING_SHIFTS["shift_4"],
    PRICING_SHIFTS["shift_5"],
    PRICING_SHIFTS["shift_6"],
    PRICING_SHIFTS["shift_7"],
]


def normalize_shift_id(shift: Optional[Any]) -> str:
    """Normalize user input to canonical shift key ('all', 'shift_1'..'shift_7')."""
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


def get_shift_info(shift: Optional[Any]) -> Dict[str, Any]:
    """Retrieve shift metadata dictionary for a given shift id."""
    canonical = normalize_shift_id(shift)
    return PRICING_SHIFTS.get(canonical, PRICING_SHIFTS["all"])


def get_available_shifts() -> List[Dict[str, Any]]:
    """Return ordered list of all shift metadata dicts."""
    return SHIFT_LIST


def filter_orders_by_shift(df: pd.DataFrame, shift: Optional[Any]) -> pd.DataFrame:
    """
    Filter DataFrame orders by their created_at timestamp based on Tehran time.
    Orders whose time-of-day falls within [shift.start, shift.end] inclusive are retained.
    """
    if df is None or len(df) == 0:
        return df

    canonical = normalize_shift_id(shift)
    if canonical == "all":
        return df

    shift_info = PRICING_SHIFTS[canonical]
    start_time = shift_info["start"]
    end_time = shift_info["end"]

    # Locate timestamp column
    time_col = None
    for col in ["created_at", "timestamp", "datetime", "order_created_at", "create_time"]:
        if col in df.columns:
            time_col = col
            break

    if not time_col:
        return df

    # Extract HH:MM:SS format
    raw_str = df[time_col].astype(str)
    times = raw_str.str.extract(r"(\d{2}:\d{2}:\d{2})")[0]
    fallback_times = raw_str.str.extract(r"(\d{2}:\d{2})")[0] + ":00"
    times = times.fillna(fallback_times)

    mask = (times >= start_time) & (times <= end_time)
    filtered = df[mask].copy()

    # Preserve DataFrame attrs
    for k, v in getattr(df, "attrs", {}).items():
        filtered.attrs[k] = v
    filtered.attrs["active_shift"] = canonical
    filtered.attrs["shift_filter_applied"] = True
    filtered.attrs["original_order_count"] = len(df)
    filtered.attrs["shift_order_count"] = len(filtered)

    return filtered
