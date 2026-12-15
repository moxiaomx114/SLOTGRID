"""将个人一句话转换为待确认草稿，不写入记忆。仅依赖 Python 标准库。

默认规则识别在本机运行。显式设置 CAMPUS_LLM_URL 与 CAMPUS_LLM_MODEL 可改用已启动的
本机 OpenAI-compatible 服务，或 DeepSeek 官方 HTTPS API。可选 CAMPUS_LLM_API_KEY 用于认证。
模型请求只发送本次输入与候选事项的编号、名称。
"""

import http.client
import ipaddress
import json
import os
import re
from time import monotonic, perf_counter
from urllib.parse import urlsplit


_SECRET_PATTERNS = (re.compile(r"sk-[A-Za-z0-9_-]+"), re.compile(r"(?i)Bearer\s+[A-Za-z0-9._~+/-]+=*"))


def redact_secrets(obj):
    if isinstance(obj, str):
        for pattern in _SECRET_PATTERNS:
            obj = pattern.sub("[REDACTED]", obj)
        return obj
    if isinstance(obj, dict):
        return {redact_secrets(key): redact_secrets(value) for key, value in obj.items()}
    if isinstance(obj, list):
        return [redact_secrets(item) for item in obj]
    if isinstance(obj, tuple):
        return tuple(redact_secrets(item) for item in obj)
    return obj


def request_chat_json(system_prompt, user_payload, *, timeout=12, max_tokens=384, cancel_token=None):
    """Call an allow-listed OpenAI-compatible endpoint and return parsed JSON plus safe usage."""
    if cancel_token is not None:
        cancel_token.throw_if_cancelled()
    url = os.getenv("CAMPUS_LLM_URL", "").strip()
    model = os.getenv("CAMPUS_LLM_MODEL", "").strip()
    api_key = os.getenv("CAMPUS_LLM_API_KEY", "").strip()
    if not url and not model and api_key:
        url, model = "https://api.deepseek.com/chat/completions", "deepseek-chat"
    if not url or not model:
        raise ValueError("model endpoint and model must be configured")
    started = perf_counter()
    payload = {"model": model, "temperature": 0, "max_tokens": max_tokens, "stream": False,
        "response_format": {"type": "json_object"}, "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": json.dumps(user_payload, ensure_ascii=False)}]}
    try:
        target = urlsplit(url)
        host, port = target.hostname, target.port
    except ValueError:
        raise ValueError("invalid model endpoint") from None
    try:
        loopback = host == "localhost" or ipaddress.ip_address(host or "").is_loopback
    except ValueError:
        loopback = False
    if not ((loopback and target.scheme in ("http", "https")) or
            (host == "api.deepseek.com" and target.scheme == "https" and port in (None, 443))):
        raise ValueError("model endpoint is not allow-listed")
    if target.username or target.password or target.query or target.fragment or not target.path.endswith("/chat/completions"):
        raise ValueError("invalid model endpoint path")
    remaining = timeout
    if cancel_token is not None and getattr(cancel_token, "deadline", None) is not None:
        remaining = min(remaining, cancel_token.deadline - monotonic())
    if remaining <= 0:
        raise ValueError("model request deadline exceeded")
    connection = (http.client.HTTPSConnection if target.scheme == "https" else http.client.HTTPConnection)(
        host, port=port, timeout=remaining)
    headers = {"Content-Type": "application/json"}
    if api_key:
        headers["Authorization"] = "Bearer " + api_key
    try:
        connection.request("POST", target.path, json.dumps(payload, ensure_ascii=False).encode("utf-8"), headers)
        response = connection.getresponse()
        if response.status != 200:
            raise ValueError(f"model service returned HTTP {response.status}")
        body = response.read(65537)
        if len(body) > 65536:
            raise ValueError("model response too large")
        decoded = json.loads(body)
        content = decoded["choices"][0]["message"]["content"]
        if not isinstance(content, str):
            raise ValueError("model returned invalid JSON content")
        content = re.sub(r"^\s*```(?:json)?\s*|\s*```\s*$", "", content, flags=re.I)
        result = json.loads(content)
        if not isinstance(result, dict):
            raise ValueError("model response must be a JSON object")
        usage = decoded.get("usage") or {}
        prompt_tokens = usage.get("prompt_tokens") if type(usage.get("prompt_tokens")) is int else 0
        completion_tokens = usage.get("completion_tokens") if type(usage.get("completion_tokens")) is int else 0
        metadata = {"model": model, "latency_ms": round((perf_counter() - started) * 1000, 2),
            "prompt_tokens": prompt_tokens, "completion_tokens": completion_tokens,
            "cost_usd": round(prompt_tokens * .27 / 1_000_000 + completion_tokens * 1.10 / 1_000_000, 6)}
        return result, redact_secrets(metadata)
    except (OSError, http.client.HTTPException, UnicodeError, json.JSONDecodeError, KeyError, IndexError, TypeError) as exc:
        raise ValueError(redact_secrets(f"model request failed: {type(exc).__name__}")) from None
    finally:
        connection.close()


ALIASES = {
    "吃午饭": ("午饭", "午餐", "吃饭"),
    "打印材料": ("打印", "印材料", "材料下午交", "材料今天交"),
    "取快递": ("快递", "取件", "取包裹", "拿包裹"),
}
OPTIONAL = re.compile(r"可选|有空|有时间|来得及|顺便|顺路就|能去就|不着急|不急|不一定要|可以推迟|可以延后|可推迟")
EXCLUDE = re.compile(r"不[必用需]|别[去拿取吃打]|不要|先不|不[去拿取吃打印办做用]|取消|跳过|放弃|去掉|不用了|不想|已[经办取吃打]|改天|明天再")
UNCLEAR = re.compile(r"要不要|要么|或者|还是|二选一|除了|除非|如果|并非|不.{0,3}不|不确定|可能|[？?]")
SPLIT = re.compile(r"[，,。；;！!\n]+|但是|不过|然后|接着|随后")
FILLER = re.compile(r"今天|中午|上午|下午|下课|课间|我|必须|一定|务必|需要|可以|先|再|要|想|吃|去|拿|取|办|交|做|的|和|与|都|也|并|了|吧|一下|再说|好了|\s+")
SYSTEM_PROMPT = """你是校园待办受理员。根据本次输入，只从给定项目中选择今天要办的事。
明确要做的列入 required，有时间才做的列入 optional。明确不做、已完成的事项排除。
如果有未知事项、矛盾、二选一或确需澄清的条件，请生成简短追问，避免替用户决定。
输出一个 JSON 对象，且只含 required、optional（编号数组）、clarification（无疑问时为空字符串）。
保持用户的否定与修饰语所作用的事项范围。本轮只制作待用户确认的草稿。"""


def _metadata(mode, model=None, usage=None):
    usage = usage if isinstance(usage, dict) else {}
    def count(key):
        value = usage.get(key)
        return value if type(value) is int and value >= 0 else None
    return {"mode": mode, "model": model, "calls": int(mode == "llm"),
            "prompt_tokens": count("prompt_tokens") if mode == "llm" else 0,
            "completion_tokens": count("completion_tokens") if mode == "llm" else 0,
            "needs_confirmation": True}


def _rules(text, items):
    selected = {}
    for clause in (part.strip() for part in SPLIT.split(text) if part.strip()):
        matches = []
        found = set()
        for item in items:
            label = item["label"]
            terms = (label,) + ALIASES.get(label, ())
            if any(term in clause for term in terms):
                matches.append(item["id"])
                found.update(term for term in terms if term in clause)
        if not matches or UNCLEAR.search(clause):
            raise ValueError(f"请确认“{clause}”指哪件事，以及是否必办。")
        optional = bool(OPTIONAL.search(clause))
        # 先移除“不急”等完整偏好词，再检查真正的排除词。
        remainder = OPTIONAL.sub("", clause)
        excluded = bool(EXCLUDE.search(remainder))
        if optional and excluded:
            raise ValueError(f"请说明“{clause}”是有空再办，还是本次跳过。")
        if "不" in remainder and not excluded:
            raise ValueError(f"“{clause}”包含未能确定作用范围的否定，请按事项说明。")
        if len(matches) > 1 and (optional or excluded or "必" in clause or "要" in clause):
            raise ValueError(f"“{clause}”涉及多件事，请用逗号分开说明各自是否必办。")
        # 允许熟悉的连接词；同句还出现未识别事项时必须追问，避免静默遗漏。
        residual = clause
        for term in sorted(found, key=len, reverse=True):
            residual = residual.replace(term, "")
        residual = OPTIONAL.sub("", residual)
        residual = EXCLUDE.sub("", residual)
        if excluded:
            residual = residual.replace("不", "")
        if FILLER.sub("", residual).strip():
            raise ValueError(f"请确认“{clause}”的完整意思，或用逗号分项说明。")
        kind = "excluded" if excluded else ("optional" if optional else "required")
        for task_id in matches:
            previous = selected.get(task_id)
            if previous and previous != kind:
                raise ValueError(f"同一事项有不同的要求，请确认“{clause}”。")
            selected[task_id] = kind
    if not selected:
        raise ValueError("请描述今天想办的事项。")
    return {"required": [k for k, v in selected.items() if v == "required"],
            "optional": [k for k, v in selected.items() if v == "optional"],
            "metadata": _metadata("rules")}


def _model_request(url, payload):
    try:
        target = urlsplit(url)
        host = target.hostname
        port = target.port
    except ValueError:
        raise ValueError("模型地址须为本机回环地址或 HTTPS api.deepseek.com，路径以 /chat/completions 结尾。") from None
    try:
        loopback = host == "localhost" or ipaddress.ip_address(host or "").is_loopback
    except ValueError:
        loopback = False
    local_endpoint = loopback and target.scheme in ("http", "https")
    deepseek_endpoint = host == "api.deepseek.com" and target.scheme == "https" and port in (None, 443)
    if (not (local_endpoint or deepseek_endpoint) or target.username is not None
            or target.password is not None or target.query or target.fragment
            or not target.path.endswith("/chat/completions")):
        raise ValueError("模型地址须为本机回环地址或 HTTPS api.deepseek.com，路径以 /chat/completions 结尾。")
    # 本机服务限于回环地址，远程服务限于 DeepSeek 官方 HTTPS 域名；不跟随跳转。
    connect = http.client.HTTPSConnection if target.scheme == "https" else http.client.HTTPConnection
    connection = connect(host, port=port, timeout=12)
    headers = {"Content-Type": "application/json"}
    api_key = os.getenv("CAMPUS_LLM_API_KEY", "").strip()
    if api_key:
        headers["Authorization"] = "Bearer " + api_key
    try:
        connection.request("POST", target.path, json.dumps(payload, ensure_ascii=False).encode("utf-8"), headers)
        response = connection.getresponse()
        if response.status != 200:
            raise ValueError(f"模型服务返回 HTTP {response.status}，请检查模型名称和认证配置。")
        body = response.read(65537)
        if len(body) > 65536:
            raise ValueError("模型服务返回过长，请缩短输入或使用结构化选项。")
        return json.loads(body)
    except (OSError, http.client.HTTPException, UnicodeError, json.JSONDecodeError) as exc:
        raise ValueError("模型服务无法连接、超时或返回了无效数据，请检查后重试。") from exc
    finally:
        connection.close()


def _model_output(response, items):
    try:
        draft = json.loads(response["choices"][0]["message"]["content"])
    except (KeyError, IndexError, TypeError, ValueError) as exc:
        raise ValueError("模型服务未返回有效待办草稿，请逐项填写。") from exc
    if not isinstance(draft, dict) or set(draft) != {"required", "optional", "clarification"}:
        raise ValueError("模型草稿字段不完整，请逐项填写。")
    question = draft["clarification"]
    if not isinstance(question, str):
        raise ValueError("模型返回的澄清说明格式错误。")
    if question.strip():
        raise ValueError("需要你确认：" + question.strip()[:160])
    ids = {item["id"] for item in items}
    seen = set()
    for kind in ("required", "optional"):
        group = draft[kind]
        if not isinstance(group, list):
            raise ValueError("模型未正确区分必办与可选。")
        for task_id in group:
            if not isinstance(task_id, str) or task_id not in ids or task_id in seen:
                raise ValueError("模型草稿含未知、重复或分类冲突的事项，请逐项确认。")
            seen.add(task_id)
    return {"required": draft["required"], "optional": draft["optional"]}


def interpret(text, catalog):
    """返回 required / optional / metadata，歧义及配置错误以 ValueError 请求用户确认。"""
    if not isinstance(text, str) or not text.strip() or len(text) > 600:
        raise ValueError("请用 1 至 600 个字符描述今天想办的事项。")
    rows = catalog.get("tasks") if isinstance(catalog, dict) else catalog
    if not isinstance(rows, list) or not rows:
        raise ValueError("请先配置校园待办目录。")
    if any(not isinstance(row, dict) or not all(isinstance(row.get(k), str) and row[k].strip()
                                                for k in ("id", "label")) for row in rows):
        raise ValueError("校园待办目录需要有效的编号和名称。")
    items = [{"id": row["id"], "label": row["label"]} for row in rows]
    if len({item["id"] for item in items}) != len(items):
        raise ValueError("校园待办目录编号重复。")
    url, model = (os.getenv(k, "").strip() for k in ("CAMPUS_LLM_URL", "CAMPUS_LLM_MODEL"))
    if not url and not model:
        return _rules(text.strip(), items)
    if not url or not model:
        raise ValueError("本机模型需同时配置 CAMPUS_LLM_URL 和 CAMPUS_LLM_MODEL。")
    payload = {"model": model, "temperature": 0, "max_tokens": 256, "stream": False, "messages": [
        {"role": "system", "content": SYSTEM_PROMPT}, {"role": "user", "content": json.dumps(
            {"候选事项": items, "本次输入": text}, ensure_ascii=False)}]}
    response = _model_request(url, payload)
    draft = _model_output(response, items)
    draft["metadata"] = _metadata("llm", model, response.get("usage"))
    return draft
