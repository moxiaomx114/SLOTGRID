"""Deterministic schedule import, free-window analysis, and weekly diagnosis."""

import csv
import base64
from datetime import date, datetime, timedelta
from io import BytesIO
import json
import os
import re
from io import StringIO
from math import inf
from xml.etree import ElementTree
from zipfile import BadZipFile, ZipFile

from intent import redact_secrets, request_chat_json
from mobility import effective_edges
from routes import _shortest_walks


TIMETABLE_TEMPLATES = {
    "jlu_standard": {
        "id": "jlu_standard", "name": "吉林大学 11 节统一作息",
        "periods": {1: (480, 530), 2: (530, 580), 3: (600, 650), 4: (650, 700),
                    5: (810, 860), 6: (860, 910), 7: (930, 980), 8: (980, 1030),
                    9: (1110, 1160), 10: (1160, 1210), 11: (1210, 1265)},
    },
    "thu_standard": {
        "id": "thu_standard", "name": "清华大学 6 大节作息",
        "periods": {1: (480, 575), 2: (585, 680), 3: (810, 905),
                    4: (915, 1010), 5: (1080, 1175), 6: (1185, 1280)},
    },
    "generic_cn": {
        "id": "generic_cn", "name": "高校通用 12 节作息",
        "periods": {1: (480, 525), 2: (530, 575), 3: (600, 645), 4: (650, 695),
                    5: (810, 855), 6: (860, 905), 7: (930, 975), 8: (980, 1025),
                    9: (1080, 1125), 10: (1130, 1175), 11: (1200, 1245), 12: (1250, 1295)},
    },
}

SCHEDULE_IMPORT_PROMPT = """你是高校课表解析器。把用户提供的非结构化课表文本转换为课程数组。
只抽取原文有依据的信息，时间为当天零点起的整数分钟。星期使用 ISO 1 至 7，单双周使用 all、odd、even。
若原文使用节次（如“1-2节”“5-6节”），必须严格按输入中的 template_periods 映射对应的 start/end 分钟数，严禁自行猜测上课时刻；place 优先对齐到输入中的 known_places 节点名称，具体教室号放入 room。
严格 JSON 契约：仅输出 {\"courses\":[{\"weekdays\":[1],\"time\":480,\"end_time\":580,\"title\":\"课程名\",\"place\":\"楼栋或地点\",\"room\":\"教室\",\"week_parity\":\"all\"}]}。
未知字段不得猜测，缺失字段省略。不得在 JSON 外输出说明、Markdown 或代码围栏。"""

SCHEDULE_DIAGNOSIS_PROMPT = """你是高校课表周度体检助手。输入包含确定性统计和课表事实。
不得编造课程、分钟数、开放时段或地点，不得修改任何输入数字。建议必须能由输入事实支持。
严格 JSON 契约：仅输出 {\"headline\":\"简短标题\",\"heavy_days\":[1],\"off_peak_tips\":[\"错峰建议\"],\"study_anchors\":[{\"date\":\"YYYY-MM-DD\",\"time_range\":[480,540],\"minutes\":50,\"place\":\"地点\"}],\"pending_strategy\":[\"待办安排建议\"],\"summary\":\"中文简报\",\"highlights\":[\"事实依据明确的中文建议\"]}。
不得在 JSON 外输出说明、Markdown 或代码围栏。"""

SCHEDULE_DIAGNOSIS_PROMPT += " 同时逐条简明提醒 room_switch_alerts 中的换教室与线上/线下切换，说明涉及的本周与下周课程地点。"

_WEEKDAYS = {
    "周一": 1, "星期一": 1, "礼拜一": 1, "monday": 1, "mon": 1,
    "周二": 2, "星期二": 2, "礼拜二": 2, "tuesday": 2, "tue": 2,
    "周三": 3, "星期三": 3, "礼拜三": 3, "wednesday": 3, "wed": 3,
    "周四": 4, "星期四": 4, "礼拜四": 4, "thursday": 4, "thu": 4,
    "周五": 5, "星期五": 5, "礼拜五": 5, "friday": 5, "fri": 5,
    "周六": 6, "星期六": 6, "礼拜六": 6, "saturday": 6, "sat": 6,
    "周日": 7, "周天": 7, "星期日": 7, "星期天": 7, "sunday": 7, "sun": 7,
}
_ICS_DAYS = {"MO": 1, "TU": 2, "WE": 3, "TH": 4, "FR": 5, "SA": 6, "SU": 7}
_TIERS = ((8, "tight", "赶课紧绷窗"), (25, "quick", "顺路快办窗"),
          (91, "golden", "黄金顺路窗"), (inf, "deep", "整块深学窗"))


def list_timetable_templates():
    return [{"id": row["id"], "name": row["name"], "period_count": len(row["periods"])}
            for row in TIMETABLE_TEMPLATES.values()]


def _minutes(value):
    if type(value) is int and 0 <= value <= 1440:
        return value
    match = re.fullmatch(r"\s*(\d{1,2}):(\d{2})\s*", str(value))
    if not match or int(match.group(1)) > 24 or int(match.group(2)) > 59:
        raise ValueError(f"无效课时：{value}")
    result = int(match.group(1)) * 60 + int(match.group(2))
    if result > 1440:
        raise ValueError(f"无效课时：{value}")
    return result


def _weekday_values(value):
    if isinstance(value, list):
        values = value
    else:
        text = str(value).strip().lower()
        values = [number for key, number in _WEEKDAYS.items() if key in text]
        if not values:
            values = [int(number) for number in re.findall(r"(?<!\d)[1-7](?!\d)", text)]
    values = sorted(set(values))
    if not values or any(type(item) is not int or not 1 <= item <= 7 for item in values):
        raise ValueError(f"无法识别星期：{value}")
    return values


def _period_bounds(value, template_id):
    match = re.search(r"(\d+)\s*(?:-|－|—|至|到)\s*(\d+)", str(value))
    if match:
        first, last = int(match.group(1)), int(match.group(2))
    else:
        match = re.search(r"第?\s*(\d+)\s*节?", str(value))
        if not match:
            raise ValueError(f"无法识别节次：{value}")
        first = last = int(match.group(1))
    periods = TIMETABLE_TEMPLATES[template_id]["periods"]
    if first not in periods or last not in periods or last < first:
        raise ValueError(f"节次超出作息模板范围：{value}")
    return periods[first][0], periods[last][1]


def _normalize_place(value, catalog):
    value = str(value or "").strip()
    if not value:
        return "", None
    if any(marker in value.lower() for marker in ("线上", "网课", "在线", "online")):
        return "线上教学", None
    nodes = sorted({place for left, right, _ in catalog.get("edges", []) for place in (left, right)})
    if value in nodes:
        return value, None
    compact = re.sub(r"[\s·_-]", "", value).lower()
    for node in nodes:
        candidate = re.sub(r"[\s·_-]", "", node).lower()
        if compact and (candidate.startswith(compact) or compact.startswith(candidate)):
            return node, None
    aliases = (("经信", "经信教学楼"), ("敬信", "敬信教学楼"),
               ("逸夫", "逸夫教学楼"), ("李四光实验", "李四光实验楼"),
               ("403实验室", "李四光实验楼"), ("地质学基础实验室", "李四光实验楼"),
               ("李四光", "李四光楼"), ("第三教学楼", "第三教学楼"),
               ("体育场", "体育场"), ("鼎新", "鼎新图书馆"), ("莘子园", "莘子园食堂"))
    for keyword, node in aliases:
        if keyword in value and node in nodes:
            return node, None
    for node in nodes:
        compact_node = re.sub(r"[\s·_-]", "", node).lower()
        if compact_node and compact_node in compact:
            return node, None
    return value, value


def _parse_ics(content):
    unfolded = re.sub(r"\r?\n[ \t]", "", content)
    events = []
    current = None
    for line in unfolded.splitlines():
        if line.strip().upper() == "BEGIN:VEVENT":
            current = {}
        elif line.strip().upper() == "END:VEVENT" and current is not None:
            events.append(current)
            current = None
        elif current is not None and ":" in line:
            key, value = line.split(":", 1)
            current[key.upper()] = value.strip()
    result = []
    for event in events:
        start_text = next((value for key, value in event.items() if key.startswith("DTSTART")), "")
        end_text = next((value for key, value in event.items() if key.startswith("DTEND")), "")
        start = _ics_datetime(start_text)
        end = _ics_datetime(end_text)
        rule = event.get("RRULE", "")
        byday = re.search(r"(?:^|;)BYDAY=([^;]+)", rule.upper())
        weekdays = ([_ICS_DAYS[token] for token in byday.group(1).split(",") if token in _ICS_DAYS]
                    if byday else [start.isoweekday()])
        row = {"weekdays": weekdays, "time": start.hour * 60 + start.minute,
               "end_time": end.hour * 60 + end.minute, "title": event.get("SUMMARY", ""),
               "place": event.get("LOCATION", ""), "room": event.get("LOCATION", ""),
               "_valid_from": start.date().isoformat()}
        if not rule:
            row["_valid_to"] = start.date().isoformat()
        description = event.get("DESCRIPTION", "")
        for label, field in (("教师", "teacher"), ("老师", "teacher"),
                             ("周次", "weeks_label"), ("课程号", "course_code")):
            match = re.search(rf"{label}\s*[：:]\s*([^;；\\n]+)", description)
            if match:
                row[field] = match.group(1).strip()
        result.append(row)
    return result


def _ics_datetime(value):
    match = re.fullmatch(r"(\d{8})T(\d{4})(\d{2})?Z?", value)
    if not match:
        raise ValueError(f"ICS DTSTART/DTEND 格式不支持：{value}")
    return datetime.strptime("".join((match.group(1), match.group(2), match.group(3) or "00")), "%Y%m%d%H%M%S")


def _csv_rows(content, template_id):
    reader = csv.DictReader(StringIO(content.lstrip("\ufeff")))
    if not reader.fieldnames:
        raise ValueError("CSV 缺少表头")
    aliases = {
        "weekday": ("weekday", "weekdays", "星期", "周几", "上课星期"),
        "period": ("period", "section", "sections", "节次", "上课节次"),
        "start_section": ("开始节", "起始节", "start_section"),
        "end_section": ("结束节", "end_section"),
        "title": ("title", "course", "course_name", "课程", "课程名称"),
        "place": ("place", "location", "building", "地点", "教学楼", "楼栋"),
        "room": ("room", "教室", "上课教室"),
        "parity": ("parity", "week_parity", "单双周"),
        "weeks": ("weeks", "周次", "上课周次"),
        "time": ("time", "start_time", "开始时间", "上课时间"),
        "end_time": ("end_time", "结束时间", "下课时间"),
        "teacher": ("teacher", "教师", "任课教师"),
        "course_code": ("course_code", "课程号", "课程编号"),
        "adjustment_note": ("adjustment_note", "调课说明", "调课标记", "备注"),
    }
    names = {str(name).strip().lower(): name for name in reader.fieldnames}
    cols = {key: next((names[item.lower()] for item in options if item.lower() in names), None)
            for key, options in aliases.items()}
    if not cols["weekday"] or not (cols["period"] or cols["start_section"] or cols["time"]) or not cols["place"]:
        raise ValueError("CSV 表头须包含星期、节次或上课时间，以及地点")
    rows = []
    for row in reader:
        weekday = _weekday_values(row[cols["weekday"]])
        if cols["start_section"] and cols["end_section"]:
            start, end = _period_bounds(
                f"{row[cols['start_section']]}-{row[cols['end_section']]}", template_id)
        elif cols["period"]:
            start, end = _period_bounds(row[cols["period"]], template_id)
        else:
            start = _minutes(row[cols["time"]])
            end = _minutes(row[cols["end_time"]]) if cols["end_time"] else min(1440, start + 100)
        item = {"weekdays": weekday, "time": start, "end_time": end,
                "place": row[cols["place"]], "title": row[cols["title"]] if cols["title"] else ""}
        if cols["room"] and row[cols["room"]]:
            item["room"] = row[cols["room"]]
        if cols["parity"]:
            item["week_parity"] = _parity(row[cols["parity"]])
        if cols["weeks"] and row[cols["weeks"]]:
            item["weeks_label"] = row[cols["weeks"]].strip()
        for key in ("teacher", "course_code", "adjustment_note"):
            if cols[key] and row[cols[key]]:
                item[key] = row[cols[key]].strip()
        rows.append(item)
    return rows


def _parity(value):
    text = str(value or "").strip().lower()
    if not text or text in {"all", "every", "每周", "全周"}:
        return "all"
    if "单" in text or text in {"odd", "1"}:
        return "odd"
    if "双" in text or text in {"even", "2"}:
        return "even"
    raise ValueError(f"无法识别单双周：{value}")


def _json_rows(content):
    value = json.loads(content)
    if isinstance(value, dict):
        value = value.get("courses", value.get("schedule", []))
    if not isinstance(value, list) or any(not isinstance(row, dict) for row in value):
        raise ValueError("JSON 课表须为课程对象数组或包含 courses 数组")
    return value


def _text_rows(content, template_id):
    rows = []
    for line in content.splitlines():
        line = line.strip()
        if not line:
            continue
        weekday_values = _weekday_values(line)
        period_match = re.search(r"第?\s*(\d+)\s*(?:-|－|—|至|到)\s*(\d+)\s*节", line)
        if not period_match:
            period_match = re.search(r"第?\s*(\d+)\s*节", line)
        if not period_match:
            continue
        title = line[period_match.end():].strip(" ：:-")
        start, end = _period_bounds(period_match.group(0), template_id)
        place = ""
        # A known building alias is usually the final token or phrase in a registrar row.
        for token in re.findall(r"[\u3400-\u9fffA-Za-z0-9()（）·_-]+", title):
            if any(word in token for word in ("经信", "敬信", "逸夫", "李四光", "鼎新")):
                place = token
        if not place:
            # Split on whitespace first to preserve course titles containing punctuation.
            tokens = title.split()
            if len(tokens) > 1:
                place = tokens[-1]
                title = " ".join(tokens[:-1])
            else:
                title = title.strip()
        elif title.endswith(place):
            title = title[:-len(place)].strip()
        parity = "all"
        if "单周" in line:
            parity = "odd"
        elif "双周" in line:
            parity = "even"
        rows.append({"weekdays": weekday_values, "time": start, "end_time": end,
                     "title": title, "place": place, "week_parity": parity,
                     "source": line})
    return rows


def _llm_configured():
    return bool(os.getenv("CAMPUS_LLM_MODEL", "").strip() and
                os.getenv("CAMPUS_LLM_URL", "").strip())


def _week_periods(label, term_start, default_parity="all"):
    periods = []
    for segment in re.split(r"[,，]", str(label)):
        match = re.fullmatch(r"\s*(?:第\s*)?(\d+)(?:\s*[-－—至到]\s*(\d+))?\s*(?:周)?\s*(?:\((单|双|odd|even)\))?\s*", segment, re.I)
        if not match:
            raise ValueError(f"无法识别周次：{label}")
        first = int(match.group(1))
        last = int(match.group(2) or first)
        if first < 1 or last < first:
            raise ValueError(f"周次范围无效：{segment}")
        parity_text = (match.group(3) or "").lower()
        parity = ("odd" if parity_text in {"单", "odd"} else
                  "even" if parity_text in {"双", "even"} else default_parity)
        start_week = first if parity == "all" or (first % 2 == (1 if parity == "odd" else 0)) else first + 1
        end_week = last if parity == "all" or (last % 2 == (1 if parity == "odd" else 0)) else last - 1
        if start_week > end_week:
            continue
        start = term_start + timedelta(weeks=start_week - 1)
        end = term_start + timedelta(weeks=end_week - 1, days=6)
        periods.append((start.isoformat(), end.isoformat(), parity))
    return periods


def _normalize_rows(rows, catalog, template_id, valid_from, valid_to, term_start):
    courses, unmapped = [], []
    today = date.today()
    default_from = valid_from or today.isoformat()
    default_to = valid_to or (today + timedelta(days=180)).isoformat()
    for raw in rows:
        if not isinstance(raw, dict):
            continue
        weekdays = _weekday_values(raw.get("weekdays", raw.get("weekday", [])))
        if "time" in raw:
            start = _minutes(raw["time"])
            end = _minutes(raw["end_time"]) if raw.get("end_time") is not None else min(1440, start + 100)
        else:
            start, end = _period_bounds(raw.get("period", raw.get("section", "")), template_id)
        if end <= start:
            raise ValueError("下课时间须晚于上课时间")
        original_place = raw.get("place", raw.get("location", raw.get("building", "")))
        place, missing = _normalize_place(original_place, catalog)
        delivery = "online" if place == "线上教学" else raw.get("delivery", "offline")
        if not isinstance(delivery, str) or delivery not in {"offline", "online"}:
            raise ValueError("课程 delivery 须为 offline 或 online")
        if delivery == "online":
            place, missing = "线上教学", None
        if missing and missing not in unmapped:
            unmapped.append(missing)
        if raw.get("weeks_label") and term_start and not raw.get("_valid_from"):
            parity = _parity(raw.get("week_parity", raw.get("parity", "all")))
            date_periods = _week_periods(raw["weeks_label"], term_start, parity)
        else:
            date_periods = [(raw.get("valid_from", raw.get("_valid_from", default_from)),
                             raw.get("valid_to", raw.get("_valid_to", default_to)),
                             _parity(raw.get("week_parity", raw.get("parity", "all"))))]
        for course_from, course_to, parity in date_periods:
            try:
                from_date, to_date = date.fromisoformat(course_from), date.fromisoformat(course_to)
            except (ValueError, TypeError):
                raise ValueError("课表生效日期须使用 YYYY-MM-DD") from None
            if from_date.isoformat() != course_from or to_date.isoformat() != course_to or from_date > to_date:
                raise ValueError("课表生效区间无效")
            course = {"weekdays": weekdays, "valid_from": course_from,
                      "valid_to": course_to, "time": start,
                      "end_time": end, "place": place,
                      "title": str(raw.get("title", raw.get("course", raw.get("course_name", ""))) or ""),
                      "week_parity": parity, "delivery": delivery}
            if term_start is not None and raw.get("weeks_label"):
                course["term_start"] = term_start.isoformat()
            raw_room = raw.get("room")
            if not isinstance(raw_room, str) or not raw_room.strip():
                location = str(original_place)
                room_match = re.search(
                    r"(?:^|[-－])([A-Za-z]?\d{2,4})实验室|"
                    r"(?:实验室|楼|教学楼|体育场)[-－]?(?:[A-Z]区)?([A-Za-z]?\d{2,4})|"
                    r"[-－](第一阶梯|篮球场)", location, re.I)
                raw_room = next((value for value in room_match.groups() if value), "") if room_match else ""
            if isinstance(raw_room, str):
                course["room"] = raw_room
            for field in ("teacher", "course_code", "adjustment_note", "weeks_label", "source"):
                if field in raw and not isinstance(raw[field], str):
                    raise ValueError(f"课程{field}项须为文本")
                if isinstance(raw.get(field), str):
                    course[field] = raw[field]
            courses.append(course)
    return courses, unmapped


def _conflicts(courses, known_places):
    result = []
    for index, left in enumerate(courses):
        for other_index in range(index + 1, len(courses)):
            right = courses[other_index]
            if left.get("place") not in known_places or right.get("place") not in known_places:
                continue
            common_days = sorted(set(left["weekdays"]) & set(right["weekdays"]))
            if not common_days or left["valid_from"] > right["valid_to"] or right["valid_from"] > left["valid_to"]:
                continue
            if left["week_parity"] != "all" and right["week_parity"] != "all" and left["week_parity"] != right["week_parity"]:
                continue
            overlap = min(left["end_time"], right["end_time"]) - max(left["time"], right["time"])
            if overlap > 0:
                result.append({"course_indexes": [index, other_index], "weekdays": common_days,
                               "overlap_minutes": overlap, "first_title": left["title"],
                               "second_title": right["title"]})
    return result


def evaluate_schedule_trust(parsed_result, *, term_start_inferred=False):
    courses = parsed_result.get("draft_courses", parsed_result.get("schedule", []))
    unmapped = list(parsed_result.get("unmapped_places", []))
    conflicts = list(parsed_result.get("conflicts", []))
    adjustments = sorted({course.get("adjustment_note", "").strip() for course in courses
                          if isinstance(course.get("adjustment_note"), str)
                          and course["adjustment_note"].strip()})
    online_count = sum(course.get("delivery", "offline") == "online" for course in courses)
    actions = []
    if unmapped:
        actions.append("核对未匹配的教学地点")
    if conflicts:
        actions.append("核对存在时间重叠的课程")
    if adjustments:
        actions.append("确认教务调课标记与最新安排")
    if term_start_inferred:
        actions.append("核对学期第 1 周周一日期")
    return {"trust_level": "review_required" if actions else "high",
            "unmapped_places": unmapped, "conflicts": conflicts,
            "adjustment_notes": adjustments, "term_start_inferred": term_start_inferred,
            "online_course_count": online_count, "action_items": actions}


def detect_room_switch_alerts(catalog, *, reference_date=None):
    courses = catalog.get("schedule", []) if isinstance(catalog, dict) else catalog
    current_monday = _reference_monday(reference_date)
    next_monday = current_monday + timedelta(days=7)

    def active_courses(week_start):
        result = {}
        for course in courses:
            for weekday in course.get("weekdays", []):
                class_date = week_start + timedelta(days=weekday - 1)
                if not (course.get("valid_from", "0001-01-01") <= class_date.isoformat()
                        <= course.get("valid_to", "9999-12-31")):
                    continue
                if not _week_matches(course, class_date):
                    continue
                key = (course.get("title", ""), weekday, course.get("time"))
                result.setdefault(key, []).append(course)
        return result

    this_week, next_week = active_courses(current_monday), active_courses(next_monday)
    alerts = []
    for key in this_week.keys() & next_week.keys():
        for current in this_week[key]:
            for upcoming in next_week[key]:
                current_delivery = current.get("delivery", "offline")
                upcoming_delivery = upcoming.get("delivery", "offline")
                if (current.get("place"), current.get("room"), current_delivery) == (
                        upcoming.get("place"), upcoming.get("room"), upcoming_delivery):
                    continue
                alerts.append({"title": key[0], "weekday": key[1], "time": key[2],
                               "current_week": current_monday.isoformat(),
                               "next_week": next_monday.isoformat(),
                               "current_place": current.get("place", ""),
                               "current_room": current.get("room", ""),
                               "current_delivery": current_delivery,
                               "next_place": upcoming.get("place", ""),
                               "next_room": upcoming.get("room", ""),
                               "next_delivery": upcoming_delivery})
    return alerts


def _xlsx_shared_strings(archive):
    try:
        root = ElementTree.fromstring(archive.read("xl/sharedStrings.xml"))
    except KeyError:
        return []
    return ["".join(node.text or "" for node in item.iter()
                    if node.tag.rsplit("}", 1)[-1] == "t")
            for item in root if item.tag.rsplit("}", 1)[-1] == "si"]


def _xlsx_sheet_rows(archive, path, shared_strings):
    root = ElementTree.fromstring(archive.read(path))
    rows = []
    for row in root.iter():
        if row.tag.rsplit("}", 1)[-1] != "row":
            continue
        values = []
        for cell in row:
            if cell.tag.rsplit("}", 1)[-1] != "c":
                continue
            reference = cell.attrib.get("r", "")
            letters = re.match(r"[A-Z]+", reference.upper())
            column = 0
            if letters:
                for character in letters.group(0):
                    column = column * 26 + ord(character) - ord("A") + 1
            while len(values) < column:
                values.append("")
            value_node = next((child for child in cell if child.tag.rsplit("}", 1)[-1] == "v"), None)
            value = "" if value_node is None else value_node.text or ""
            if cell.attrib.get("t") == "s" and value:
                value = shared_strings[int(value)]
            elif cell.attrib.get("t") == "inlineStr":
                value = "".join(node.text or "" for node in cell.iter()
                                if node.tag.rsplit("}", 1)[-1] == "t")
            if column:
                values[column - 1] = value
        rows.append(values)
    return rows


def parse_schedule_xlsx_bytes(raw_bytes, *, catalog, template_id="jlu_standard",
                              valid_from=None, valid_to=None, term_start=None, use_llm=False):
    if not isinstance(raw_bytes, (bytes, bytearray)):
        raise ValueError("XLSX 内容须为字节")
    try:
        with ZipFile(BytesIO(raw_bytes)) as archive:
            shared = _xlsx_shared_strings(archive)
            sheets = sorted(path for path in archive.namelist()
                            if re.fullmatch(r"xl/worksheets/sheet\d+\.xml", path))
            for path in sheets:
                rows = _xlsx_sheet_rows(archive, path, shared)
                for index, row in enumerate(rows):
                    headers = [str(value).strip() for value in row]
                    compact = set(headers)
                    if {"课程", "地点", "星期", "开始节", "结束节"} <= compact:
                        output = StringIO()
                        writer = csv.writer(output)
                        writer.writerows([headers, *rows[index + 1:]])
                        result = parse_schedule_draft(
                            output.getvalue(), fmt="csv", catalog=catalog,
                            template_id=template_id, valid_from=valid_from,
                            valid_to=valid_to, term_start=term_start, use_llm=use_llm)
                        result["detected_format"] = "xlsx"
                        return result
    except (BadZipFile, KeyError, ElementTree.ParseError, ValueError, IndexError) as error:
        raise ValueError(f"XLSX 文件无效：{error}") from error
    raise ValueError("XLSX 中未找到包含课程、地点、星期、开始节和结束节的明细表")


def parse_schedule_draft(content, *, fmt="auto", catalog, template_id="jlu_standard",
                         valid_from=None, valid_to=None, term_start=None, use_llm=None):
    if not isinstance(content, str) or not content.strip():
        raise ValueError("请提供课表文本")
    if template_id not in TIMETABLE_TEMPLATES:
        raise ValueError("未知作息模板")
    if fmt not in {"auto", "text", "csv", "ics", "json", "xlsx"}:
        raise ValueError("不支持的课表格式")
    detected = fmt
    if fmt == "auto":
        stripped = content.lstrip("\ufeff \r\n")
        detected = ("json" if stripped.startswith(("{", "[")) else
                    "ics" if "BEGIN:VCALENDAR" in stripped.upper() else
                    "csv" if "," in stripped.splitlines()[0] and "\n" in stripped else "text")
    warnings, mode, metadata = [], "rules", None
    if fmt == "xlsx":
        try:
            raw_bytes = base64.b64decode(content, validate=True)
        except (ValueError, base64.binascii.Error) as error:
            raise ValueError("XLSX 内容须为有效的 base64 编码") from error
        return parse_schedule_xlsx_bytes(raw_bytes, catalog=catalog, template_id=template_id,
                                         valid_from=valid_from, valid_to=valid_to,
                                         term_start=term_start, use_llm=use_llm)
    rows = None
    unstructured = detected == "text"
    if use_llm is not False and unstructured and _llm_configured():
        try:
            template = TIMETABLE_TEMPLATES[template_id]
            known_places = sorted({place for edge in catalog.get("edges", []) for place in edge[:2]})
            llm_payload = {
                "content": content,
                "template": template["name"],
                "template_periods": {
                    str(period): {"start": bounds[0], "end": bounds[1],
                                  "clock": f"{_clock(bounds[0])}-{_clock(bounds[1])}"}
                    for period, bounds in template["periods"].items()
                },
                "known_places": known_places,
            }
            response, metadata = request_chat_json(SCHEDULE_IMPORT_PROMPT,
                                                   redact_secrets(llm_payload), max_tokens=1500)
            rows = response.get("courses") if isinstance(response, dict) else None
            if not isinstance(rows, list):
                raise ValueError("模型返回缺少 courses 数组")
            mode = "llm"
        except Exception as error:
            warnings.append(f"LLM 解析失败，已降级为确定性规则解析：{redact_secrets(str(error))}")
            rows = None
    elif use_llm is True and not _llm_configured():
        warnings.append("LLM 未配置，已使用确定性规则解析")
    if rows is None:
        if detected == "json":
            rows = _json_rows(content)
        elif detected == "ics":
            rows = _parse_ics(content)
        elif detected == "csv":
            rows = _csv_rows(content, template_id)
        else:
            rows = _text_rows(content, template_id)
    has_week_labels = any(isinstance(row, dict) and row.get("weeks_label")
                          and not row.get("_valid_from") for row in rows)
    inferred = bool(has_week_labels and term_start is None)
    if inferred:
        if valid_from:
            selected = date.fromisoformat(valid_from)
            term_start = (selected - timedelta(days=selected.isoweekday() - 1)).isoformat()
        else:
            term_start = "2026-09-07"
        warnings.append(f"周次基准日按 {term_start} 推定，请核对学期第 1 周周一日期")
    if term_start:
        try:
            parsed_term_start = date.fromisoformat(term_start)
        except (TypeError, ValueError):
            raise ValueError("term_start 须使用 YYYY-MM-DD") from None
        if parsed_term_start.isoformat() != term_start or parsed_term_start.isoweekday() != 1:
            raise ValueError("term_start 须为学期第 1 周周一")
        term_start = parsed_term_start
    courses, unmapped = _normalize_rows(rows, catalog, template_id, valid_from, valid_to, term_start)
    nodes = {place for edge in catalog.get("edges", []) for place in edge[:2]}
    result = {"draft_courses": courses, "conflicts": _conflicts(courses, nodes),
            "unmapped_places": unmapped, "warnings": warnings,
            "detected_format": detected, "mode": mode,
            "metadata": {"template_id": template_id, "course_count": len(courses),
                         "llm": metadata if mode == "llm" else None}}
    result["trust_check"] = evaluate_schedule_trust(result, term_start_inferred=inferred)
    return result


def _reference_monday(reference_date):
    if reference_date is None:
        selected = date.today()
    elif isinstance(reference_date, datetime):
        selected = reference_date.date()
    elif isinstance(reference_date, date):
        selected = reference_date
    else:
        selected = date.fromisoformat(str(reference_date))
    return selected - timedelta(days=selected.isoweekday() - 1)


def _week_matches(course, selected):
    if course.get("week_parity", "all") == "all":
        return True
    term_start = date.fromisoformat(course.get("term_start", course["valid_from"]))
    course_monday = selected - timedelta(days=selected.isoweekday() - 1)
    week_number = (course_monday - term_start).days // 7 + 1
    parity = "odd" if week_number % 2 else "even"
    return course.get("week_parity") == parity


def _distance_graph(edges):
    graph = {}
    for left, right, minutes in edges:
        graph.setdefault(left, []).append((right, minutes))
        graph.setdefault(right, []).append((left, minutes))
    return graph


def _tier(net):
    for upper, key, label in _TIERS:
        if net < upper:
            return key, label
    return "deep", "整块深学窗"


def _clock(minutes):
    return f"{minutes // 60:02d}:{minutes % 60:02d}"


def _schedule_graph(catalog, mobility):
    settings = catalog.get("mobility", {}) if mobility is None else mobility
    return (_distance_graph(effective_edges(catalog.get("edges", []), **settings)),
            None if settings.get("blocked_edges") else 0)


def analyze_free_windows(catalog, *, reference_date=None, buffer=None, day_start=480, day_end=1290,
                         mobility=None):
    monday = _reference_monday(reference_date)
    margin = catalog.get("default_buffer", 0) if buffer is None else buffer
    if type(margin) is not int or margin < 0:
        raise ValueError("个人提前量须为非负整数")
    if type(day_start) is not int or type(day_end) is not int or not 0 <= day_start < day_end <= 1440:
        raise ValueError("课表分析时段无效")
    graph, unreachable = _schedule_graph(catalog, mobility)
    tasks = catalog.get("tasks", [])
    windows, stats = [], []
    for offset in range(7):
        current = monday + timedelta(days=offset)
        courses = [course for course in catalog.get("schedule", [])
                   if current.isoweekday() in course.get("weekdays", [])
                   and course.get("valid_from", "0001-01-01") <= current.isoformat() <= course.get("valid_to", "9999-12-31")
                   and _week_matches(course, current)]
        courses.sort(key=lambda course: (course["time"], course["end_time"] if "end_time" in course else min(1440, course["time"] + 100)))
        daily_windows = []

        def append_window(start, end, kind, origin, destination, class_time=None, direct_walk=0):
            raw = end - start
            commute = direct_walk
            net = raw - commute - margin if commute is not None else 0
            tier, tier_label = _tier(net)
            if commute is None:
                tier_label = "路网不连通"
            row = {"window_id": f"{current.isoformat()}-{len(windows) + len(daily_windows) + 1}",
                   "date": current.isoformat(), "weekday": current.isoweekday(),
                   "kind": kind, "start": start, "end": end,
                   "start_time": _clock(start), "end_time": _clock(end),
                   "raw_minutes": raw, "commute_minutes": commute,
                   "net_minutes": net, "tier": tier, "tier_label": tier_label,
                   "buffer": margin,
                   "from_place": origin, "to_place": destination,
                   "feasible_task_ids": [],
                   "prefill_trip": {"date": current.isoformat(), "start": origin,
                                    "now": start, "goal": destination,
                                    "class_time": class_time if class_time is not None else end,
                                    "buffer": margin, "recommended_required": [],
                                    "recommended_optional": []}}
            daily_windows.append(row)

        if not courses:
            append_window(day_start, day_end, "full_day_free", "", "", day_end, 0)
        else:
            first = courses[0]
            if first["time"] > day_start:
                append_window(day_start, first["time"], "before_first_class", first["place"],
                              first["place"], first["time"], 0)
            for left, right in zip(courses, courses[1:]):
                left_end = left.get("end_time", min(1440, left["time"] + 100))
                online_adjacent = (left.get("delivery", "offline") == "online"
                                   or right.get("delivery", "offline") == "online")
                direct = (0 if online_adjacent else
                          _shortest_walks(graph, left["place"]).get(right["place"], unreachable))
                append_window(left_end, right["time"], "between_classes", left["place"],
                              right["place"], right["time"], direct)
                if online_adjacent:
                    daily_windows[-1]["online_note"] = "前后含线上课，无需跨楼步行，可就近自习或办妥后回宿舍/图书馆听课"
            last = courses[-1]
            last_end = last.get("end_time", min(1440, last["time"] + 100))
            if last_end < day_end:
                append_window(last_end, day_end, "after_last_class", last["place"],
                              last["place"], day_end, 0)
        for window in daily_windows:
            direct = window["commute_minutes"]
            if window["kind"] == "full_day_free" or direct is None:
                continue
            for task in tasks:
                walk_out = _shortest_walks(graph, window["from_place"]).get(task["place"], unreachable)
                walk_back = _shortest_walks(graph, task["place"]).get(window["to_place"], unreachable)
                if walk_out is None or walk_back is None:
                    continue
                detour = max(0, walk_out + walk_back - direct)
                task_start = max(window["start"] + walk_out, task.get("opens", 0))
                needed = detour + task.get("queue", 0) + task.get("service", 0)
                opening_wait = max(0, task_start - (window["start"] + walk_out))
                if task.get("kind") == "notice" and (
                    (task.get("due_date") and window["date"] > task["due_date"])
                    or task_start + task["queue"] + task["service"] > task["closes"]
                ):
                    continue
                if window["net_minutes"] >= needed + opening_wait:
                    window["feasible_task_ids"].append(task["id"])
        windows.extend(daily_windows)
        classes_minutes = sum(course.get("end_time", min(1440, course["time"] + 100)) - course["time"] for course in courses)
        commute = sum(_shortest_walks(graph, left["place"]).get(right["place"], 0)
                      for left, right in zip(courses, courses[1:]))
        lunch_open = any(window["start"] <= 660 and window["end"] >= 700 and
                         window["net_minutes"] >= 40 for window in daily_windows)
        stats.append({"date": current.isoformat(), "weekday": current.isoweekday(),
                      "class_count": sum(len(course.get("weekdays", [])) > 0 for course in courses),
                      "course_count": len(courses), "class_periods": sum(max(1, (
                          course.get("end_time", min(1440, course["time"] + 100)) - course["time"] + 49
                          ) // 50) for course in courses),
                      "section_count": sum(max(1, (
                          course.get("end_time", min(1440, course["time"] + 100)) - course["time"] + 49
                          ) // 50) for course in courses),
                      "class_minutes": classes_minutes, "walking_minutes": commute,
                      "max_window_minutes": max((window["net_minutes"] for window in daily_windows), default=0),
                      "has_lunch_window": lunch_open})
    return {"week_start": monday.isoformat(), "week_end": (monday + timedelta(days=6)).isoformat(),
            "buffer": margin, "windows": windows, "daily_stats": stats}


def recommend_task_slots(analysis, catalog, pending_items=()):
    graph, unreachable = _schedule_graph(catalog, None)
    tasks = {row["id"]: row for row in catalog.get("tasks", [])}
    pending_map = {item.get("id"): item for item in pending_items if isinstance(item, dict)}
    candidates = []
    for task_id, task in tasks.items():
        pending = pending_map.get(task_id)
        for window in analysis.get("windows", []):
            if window.get("kind") == "full_day_free" or window.get("commute_minutes", 0) is None:
                continue
            if task.get("kind") == "notice" and task.get("due_date") and window["date"] > task["due_date"]:
                continue
            origin, destination = window.get("from_place", ""), window.get("to_place", "")
            to_task = _shortest_walks(graph, origin).get(task["place"], unreachable) if origin else 0
            from_task = _shortest_walks(graph, task["place"]).get(destination, unreachable) if destination else 0
            if to_task is None or from_task is None:
                continue
            direct = _shortest_walks(graph, origin).get(destination, 0) if origin and destination else 0
            detour = max(0, to_task + from_task - direct)
            duration = task.get("queue", 0) + task.get("service", 0)
            task_start = max(window["start"] + to_task, task.get("opens", 0))
            if task_start >= task.get("closes", 1440):
                continue
            if task_start + duration > task.get("closes", 1440):
                continue
            opening_wait = max(0, task_start - (window["start"] + to_task))
            slack = window["net_minutes"] - detour - duration - opening_wait
            if slack < 0:
                continue
            is_pending = pending is not None
            label = pending.get("label", task["label"]) if is_pending else task["label"]
            reason = (f"{label}可在{window['start_time']}–{window['end_time']}空窗办理，"
                      f"绕行增加{detour}分钟，完成后仍有{slack}分钟余量。")
            if window["start"] <= 660 and window["end"] >= 700:
                reason += "该时段可错峰就餐。"
            prefill = dict(window["prefill_trip"])
            prefill["recommended_required"] = [task_id] if is_pending else []
            prefill["recommended_optional"] = [] if is_pending else [task_id]
            candidates.append({"task_id": task_id, "label": label, "place": task["place"],
                               "is_pending": is_pending, "window_id": window["window_id"],
                               "weekday": window["weekday"], "time_range": [window["start"], window["end"]],
                               "detour_minutes": detour, "net_minutes_after": slack,
                               "reason": reason, "prefill_trip": prefill,
                               "_rank": (0 if is_pending else 1 if task.get("kind") == "learning" else 2,
                                         detour, -slack, window["date"], task_start)})
    candidates.sort(key=lambda row: row["_rank"])
    for row in candidates:
        del row["_rank"]
    return candidates


def _rules_diagnosis(analysis, recommendations):
    stats = analysis.get("daily_stats", [])
    heavy = [row for row in stats if row.get("course_count", 0) >= 4 or row.get("class_minutes", 0) >= 300]
    tips = [f"周{row['weekday']}可利用错峰午餐空窗。" for row in stats if row.get("has_lunch_window")]
    if not tips:
        tips = ["本周没有满足 11:00–11:40 且净余量 40 分钟的午餐空窗。"]
    anchors = []
    for row in analysis.get("windows", []):
        if row.get("kind") == "between_classes" and row.get("net_minutes", 0) >= 25:
            anchors.append({"date": row["date"], "time_range": [row["start"], row["end"]],
                            "minutes": row["net_minutes"], "place": row["from_place"]})
    pending = [row for row in recommendations if row.get("is_pending")]
    summary = f"本周分析了 {len(stats)} 天与 {len(analysis.get('windows', []))} 个可用空窗。"
    return {"mode": "rules", "headline": "本周课表体检", "summary": summary,
            "highlights": tips[:5], "metadata": {},
            "heavy_days": [row["weekday"] for row in heavy], "off_peak_tips": tips,
            "study_anchors": anchors[:8],
            "pending_strategy": ([{"task_id": row["task_id"], "date": row["prefill_trip"]["date"],
                                  "reason": row["reason"]} for row in pending[:5]]
                                 or ["暂无积压待办，后续事项可按推荐空窗安排。"])}


def generate_weekly_diagnosis(analysis, recommendations, *, use_llm=None):
    facts = _rules_diagnosis(analysis, recommendations)
    should_use = use_llm is True or use_llm is None and _llm_configured()
    if not should_use:
        return facts
    try:
        response, metadata = request_chat_json(
            SCHEDULE_DIAGNOSIS_PROMPT,
            redact_secrets({"facts": facts, "analysis": analysis}), max_tokens=1000)
        if not isinstance(response, dict):
            raise ValueError("模型诊断 JSON 字段无效")
        summary = response.get("summary", "")
        highlights = response.get("highlights", [])
        if not isinstance(summary, str) or not isinstance(highlights, list) or any(not isinstance(item, str) for item in highlights):
            raise ValueError("模型诊断 JSON 字段无效")
        headline = response.get("headline", summary or "本周课表体检")
        heavy_days = response.get("heavy_days", facts["heavy_days"])
        off_peak_tips = response.get("off_peak_tips", facts["off_peak_tips"])
        study_anchors = response.get("study_anchors", facts["study_anchors"])
        pending_strategy = response.get("pending_strategy", facts["pending_strategy"])
        if (not isinstance(headline, str) or not isinstance(heavy_days, list)
                or heavy_days != facts["heavy_days"] or not isinstance(off_peak_tips, list)
                or any(not isinstance(item, str) for item in off_peak_tips)
                or not isinstance(study_anchors, list)
                or not isinstance(pending_strategy, list)):
            raise ValueError("模型诊断 JSON 字段无效或修改了确定性事实")
        return {"mode": "llm", "headline": headline, "heavy_days": facts["heavy_days"],
                "off_peak_tips": off_peak_tips, "study_anchors": study_anchors,
                "pending_strategy": pending_strategy, "summary": summary,
                "highlights": highlights, "metadata": metadata or {}}
    except Exception as error:
        return {**facts, "warning": f"LLM 诊断失败，已降级为确定性简报：{redact_secrets(str(error))}"}


def build_schedule_overview(store, *, reference_date=None, use_llm=False):
    catalog = store.catalog()
    analysis = analyze_free_windows(catalog, reference_date=reference_date,
                                    buffer=store.get_buffer())
    recommendations = recommend_task_slots(analysis, catalog, store.pending())
    diagnosis = generate_weekly_diagnosis(analysis, recommendations, use_llm=use_llm)
    trust = evaluate_schedule_trust({"draft_courses": catalog.get("schedule", []),
                                    "unmapped_places": [], "conflicts": []})
    return {"analysis": analysis, "recommendations": recommendations,
            "diagnosis": diagnosis, "timetable_templates": list_timetable_templates(),
            "room_switch_alerts": detect_room_switch_alerts(catalog, reference_date=reference_date),
            "trust_check": trust}
