"""Course-term coverage helpers shared by the desktop matrix and planner."""

from __future__ import annotations

from datetime import date, timedelta


_OPEN_ENDED_DATE = "9999-12-31"


def course_term_info(courses, start_date: str) -> dict:
    """Return the finite course end date and a bounded planning suggestion."""
    start = date.fromisoformat(start_date)
    finite_dates = []
    for course in courses if isinstance(courses, list) else []:
        if not isinstance(course, dict):
            continue
        value = course.get("valid_to", course.get("validTo"))
        if not isinstance(value, str) or value == _OPEN_ENDED_DATE:
            continue
        try:
            parsed = date.fromisoformat(value)
        except ValueError:
            continue
        if parsed.isoformat() == value:
            finite_dates.append(parsed)

    latest = max(finite_dates, default=None)
    if latest is not None and latest >= start:
        end = latest
        source = "course_max_valid_to"
    else:
        end = start + timedelta(days=139)
        source = "default_term_140d"

    suggested_days = min(365, max(1, (end - start).days + 1))
    return {"courseTermEndDate": end.isoformat(), "courseTermSource": source,
            "suggestedTermDays": suggested_days}
