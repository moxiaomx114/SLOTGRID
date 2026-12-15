"""Desktop-owned OpenAI-compatible LLM configuration and request gateway."""

from __future__ import annotations

import json
import os
import re
import time
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen


_DEFAULT_MODEL = "deepseek-chat"
_DEFAULT_BASE_URL = "https://api.deepseek.com"
_MAX_RESPONSE_BYTES = 256 * 1024


class LLMGatewayError(ValueError):
    """A safe, user-displayable gateway diagnostic."""


class LLMGateway:
    def __init__(self, config_path: str | Path | None = None, *, environ=None):
        self.config_path = Path(config_path) if config_path else Path(
            os.environ.get("SLOTGRID_LLM_CONFIG_PATH", Path.home() / ".slotgrid" / "llm_config.local.json")
        )
        self.environ = os.environ if environ is None else environ

    def _environment_config(self):
        base_url = (self.environ.get("SLOTGRID_LLM_BASE_URL")
                    or self.environ.get("SLOTGRID_LLM_URL")
                    or self.environ.get("CAMPUS_LLM_URL") or "").strip()
        model = (self.environ.get("SLOTGRID_LLM_MODEL")
                 or self.environ.get("CAMPUS_LLM_MODEL") or "").strip()
        api_key = (self.environ.get("SLOTGRID_LLM_API_KEY")
                   or self.environ.get("CAMPUS_LLM_API_KEY")
                   or self.environ.get("DEEPSEEK_API_KEY") or "").strip()
        timeout = (self.environ.get("SLOTGRID_LLM_TIMEOUT_SEC")
                   or self.environ.get("CAMPUS_LLM_TIMEOUT_SEC") or "20")
        if not base_url and api_key:
            base_url = _DEFAULT_BASE_URL
        if not model and api_key and base_url == _DEFAULT_BASE_URL:
            model = _DEFAULT_MODEL
        return {"base_url": base_url, "model": model, "api_key": api_key,
                "timeout_sec": _timeout(timeout)}, "env"

    def _read_config(self):
        try:
            value = json.loads(self.config_path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return self._environment_config()
        except (OSError, json.JSONDecodeError):
            raise LLMGatewayError("本地 LLM 配置文件无法读取或 JSON 格式无效") from None
        if not isinstance(value, dict):
            raise LLMGatewayError("本地 LLM 配置必须是 JSON 对象")
        return _normalize_config(value), "local"

    def status(self):
        try:
            config, source = self._read_config()
            if config["base_url"] and not _chat_url(config["base_url"]):
                raise LLMGatewayError("LLM Base URL 无效")
            configured = bool(config["base_url"] and config["model"] and config["api_key"])
            return {
                "configured": configured,
                "provider": _provider(config["base_url"]),
                "base_url": config["base_url"],
                "model": config["model"],
                "key_masked": _mask_key(config["api_key"]),
                "source": source if any(config[key] for key in ("base_url", "model", "api_key")) else "none",
            }
        except LLMGatewayError:
            return {"configured": False, "provider": "unknown", "base_url": "", "model": "",
                    "key_masked": "", "source": "invalid"}

    def save(self, body):
        if not isinstance(body, dict) or set(body) - {
            "base_url", "model", "api_key", "timeout_sec", "clear",
        }:
            raise LLMGatewayError("LLM 配置字段无效")
        if body.get("clear") is True:
            try:
                self.config_path.unlink(missing_ok=True)
            except OSError:
                raise LLMGatewayError("无法清除本地 LLM 配置") from None
            return self.status()
        if "clear" in body and type(body["clear"]) is not bool:
            raise LLMGatewayError("clear 必须为布尔值")
        config = _normalize_config(body)
        if not config["api_key"]:
            try:
                previous, _source = self._read_config()
                config["api_key"] = previous["api_key"]
            except LLMGatewayError:
                pass
        if config["base_url"] and not _chat_url(config["base_url"]):
            raise LLMGatewayError("Base URL 必须是有效的 HTTP 或 HTTPS OpenAI-compatible 地址")
        if len(config["api_key"]) > 4096 or len(config["model"]) > 256:
            raise LLMGatewayError("Key 或模型名称超过长度限制")
        try:
            self.config_path.parent.mkdir(parents=True, exist_ok=True)
            self.config_path.write_text(json.dumps(config, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            try:
                self.config_path.chmod(0o600)
            except OSError:
                pass
        except OSError:
            raise LLMGatewayError("无法写入本地 LLM 配置文件") from None
        return self.status()

    def call_json(self, system_prompt, user_payload, *, max_tokens=700):
        config, source = self._read_config()
        if not (config["base_url"] and config["model"] and config["api_key"]):
            raise LLMGatewayError("LLM 未配置有效的 Base URL、模型和 Key")
        url = _chat_url(config["base_url"])
        if not url:
            raise LLMGatewayError("Base URL 必须是有效的 HTTP 或 HTTPS OpenAI-compatible 地址")
        payload = {
            "model": config["model"], "temperature": 0, "max_tokens": max_tokens,
            "stream": False, "response_format": {"type": "json_object"},
            "messages": [
                {"role": "system", "content": str(system_prompt)},
                {"role": "user", "content": json.dumps(user_payload, ensure_ascii=False)},
            ],
        }
        request = Request(url, data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
                          headers={"Content-Type": "application/json",
                                   "Authorization": "Bearer " + config["api_key"]}, method="POST")
        started = time.perf_counter()
        try:
            with urlopen(request, timeout=config["timeout_sec"]) as response:
                raw = response.read(_MAX_RESPONSE_BYTES + 1)
                if len(raw) > _MAX_RESPONSE_BYTES:
                    raise LLMGatewayError("LLM 响应超过大小限制")
            decoded = json.loads(raw.decode("utf-8"))
            content = decoded["choices"][0]["message"]["content"]
            if not isinstance(content, str):
                raise LLMGatewayError("LLM 返回内容不是 JSON 文本")
            content = re.sub(r"^\s*```(?:json)?\s*|\s*```\s*$", "", content, flags=re.I)
            result = json.loads(content)
            if not isinstance(result, dict):
                raise LLMGatewayError("LLM 输出必须是 JSON 对象")
            metadata = {"model": config["model"], "source": source,
                        "latency_ms": round((time.perf_counter() - started) * 1000, 2)}
            return result, metadata
        except HTTPError as error:
            raise LLMGatewayError(f"LLM 服务返回 HTTP {error.code}") from None
        except URLError as error:
            reason = "timeout" if isinstance(error.reason, TimeoutError) else "network_error"
            raise LLMGatewayError(f"LLM 请求失败（{reason}）") from None
        except TimeoutError:
            raise LLMGatewayError("LLM 请求超时") from None
        except (OSError, UnicodeError, json.JSONDecodeError, KeyError, IndexError, TypeError):
            raise LLMGatewayError("LLM 响应不可解析或连接失败") from None

    def test(self):
        started = time.perf_counter()
        try:
            result, metadata = self.call_json(
                'Return exactly one JSON object with the key "ok" and boolean value true.',
                {"probe": "connection"}, max_tokens=24,
            )
            if result.get("ok") is not True:
                raise LLMGatewayError("LLM 探测响应未确认连通")
            return {"ok": True, "latency_ms": round((time.perf_counter() - started) * 1000, 2),
                    "model": metadata["model"], "error": ""}
        except LLMGatewayError as error:
            return {"ok": False, "latency_ms": round((time.perf_counter() - started) * 1000, 2),
                    "model": self.status().get("model", ""), "error": str(error)}


def _normalize_config(value):
    base_url = value.get("base_url", value.get("baseUrl", ""))
    model = value.get("model", "")
    api_key = value.get("api_key", value.get("apiKey", ""))
    timeout = value.get("timeout_sec", value.get("timeoutSec", 20))
    if not all(isinstance(item, str) for item in (base_url, model, api_key)):
        raise LLMGatewayError("Base URL、模型和 Key 必须是文本")
    return {"base_url": base_url.strip(), "model": model.strip(), "api_key": api_key.strip(),
            "timeout_sec": _timeout(timeout)}


def _timeout(value):
    if isinstance(value, bool):
        raise LLMGatewayError("timeout_sec 必须是 1 至 120 秒")
    try:
        result = float(value)
    except (TypeError, ValueError):
        raise LLMGatewayError("timeout_sec 必须是 1 至 120 秒") from None
    if not 1 <= result <= 120:
        raise LLMGatewayError("timeout_sec 必须是 1 至 120 秒")
    return result


def _chat_url(base_url):
    try:
        parsed = urlsplit(base_url)
    except ValueError:
        return ""
    if (parsed.scheme not in {"http", "https"} or not parsed.hostname
            or parsed.username or parsed.password or parsed.query or parsed.fragment):
        return ""
    path = parsed.path.rstrip("/")
    if path.endswith("/chat/completions"):
        suffix = ""
    elif path.endswith("/v1"):
        suffix = "/chat/completions"
    else:
        suffix = "/v1/chat/completions"
    return f"{parsed.scheme}://{parsed.netloc}{path}{suffix}"


def _mask_key(value):
    if not value:
        return ""
    return "••••" + value[-4:] if len(value) >= 4 else "••••"


def _provider(base_url):
    try:
        host = urlsplit(base_url).hostname if base_url else None
    except ValueError:
        return "unknown"
    return "deepseek" if host == "api.deepseek.com" else host or "未配置"
