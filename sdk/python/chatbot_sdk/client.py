"""ChatBotAI public API client.

Covers ``GET /v1/models``, ``POST /v1/chat/completions`` (JSON and SSE) and
``POST /v1/tools/execute`` using only the Python standard library.

Example::

    from chatbot_sdk import ChatbotClient

    client = ChatbotClient(api_key="cb_live_...", base_url="https://chat.example.com")
    print(client.models())
    print(client.chat([{"role": "user", "content": "Hello"}])["content"])
    for chunk in client.stream([{"role": "user", "content": "Tell me a story"}]):
        print(chunk["delta"], end="", flush=True)
"""

from __future__ import annotations

import json
import socket
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from typing import Any, Dict, Iterable, Iterator, List, Optional, TypedDict


class ChatMessage(TypedDict, total=False):
    role: str
    content: str


@dataclass
class ModelDescriptor:
    id: str
    name: str
    provider: str
    context_window: int = 0
    capabilities: List[str] = field(default_factory=list)


@dataclass
class ChatCompletionResult:
    id: str
    model: str
    content: str
    finish_reason: str
    usage: Dict[str, int]
    tool_calls: List[Dict[str, Any]] = field(default_factory=list)


@dataclass
class ToolExecutionResult:
    tool: str
    ok: bool
    result: Any
    error: Optional[str] = None


class ChatbotApiError(Exception):
    """A non-2xx response, with the parsed body attached."""

    def __init__(self, status: int, code: str, message: str, body: Any = None) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.body = body


class ChatbotClient:
    def __init__(
        self,
        api_key: str,
        base_url: str = "http://localhost:3000",
        timeout: float = 60.0,
    ) -> None:
        if not api_key or not api_key.strip():
            raise ValueError("api_key is required")
        self.api_key = api_key.strip()
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout

    # ------------------------------------------------------------------ HTTP

    def _open(self, path: str, payload: Optional[Dict[str, Any]] = None, stream: bool = False):
        data = None
        headers = {
            "Authorization": f"Bearer {self.api_key}",
            "Accept": "text/event-stream" if stream else "application/json",
            "User-Agent": "chatbotai-python-sdk/1.0.0",
        }
        if payload is not None:
            data = json.dumps(payload).encode("utf-8")
            headers["Content-Type"] = "application/json"

        request = urllib.request.Request(
            f"{self.base_url}{path}", data=data, headers=headers, method="POST" if data else "GET"
        )
        try:
            return urllib.request.urlopen(request, timeout=self.timeout)
        except urllib.error.HTTPError as error:
            raw = error.read().decode("utf-8", "replace")
            try:
                body = json.loads(raw)
            except ValueError:
                body = raw
            detail = body.get("error", {}) if isinstance(body, dict) else {}
            raise ChatbotApiError(
                error.code,
                detail.get("code", "request_failed"),
                detail.get("message", f"HTTP {error.code}"),
                body,
            ) from None
        except (urllib.error.URLError, socket.timeout) as error:
            raise ChatbotApiError(0, "network_error", str(error)) from None

    def _json(self, path: str, payload: Optional[Dict[str, Any]] = None) -> Any:
        with self._open(path, payload) as response:
            raw = response.read().decode("utf-8")
        return json.loads(raw) if raw else None

    # ----------------------------------------------------------------- routes

    def models(self) -> List[ModelDescriptor]:
        body = self._json("/v1/models")
        return [
            ModelDescriptor(
                id=entry.get("id", ""),
                name=entry.get("name", ""),
                provider=entry.get("provider", ""),
                context_window=int(entry.get("contextWindow", 0) or 0),
                capabilities=list(entry.get("capabilities", [])),
            )
            for entry in body.get("data", [])
        ]

    def chat(
        self,
        messages: Iterable[ChatMessage],
        model: Optional[str] = None,
        parameters: Optional[Dict[str, Any]] = None,
        tools: Optional[List[str]] = None,
        tool_choice: Optional[str] = None,
    ) -> ChatCompletionResult:
        payload: Dict[str, Any] = {"messages": list(messages), "stream": False}
        if model:
            payload["model"] = model
        if parameters:
            payload["parameters"] = parameters
        if tools:
            payload["tools"] = tools
        if tool_choice:
            payload["toolChoice"] = tool_choice

        body = self._json("/v1/chat/completions", payload)
        return ChatCompletionResult(
            id=body.get("id", ""),
            model=body.get("model", ""),
            content=body.get("content", ""),
            finish_reason=body.get("finishReason", ""),
            usage=body.get("usage", {}),
            tool_calls=list(body.get("toolCalls", [])),
        )

    def stream(
        self,
        messages: Iterable[ChatMessage],
        model: Optional[str] = None,
        parameters: Optional[Dict[str, Any]] = None,
    ) -> Iterator[Dict[str, Any]]:
        payload: Dict[str, Any] = {"messages": list(messages), "stream": True}
        if model:
            payload["model"] = model
        if parameters:
            payload["parameters"] = parameters

        response = self._open("/v1/chat/completions", payload, stream=True)
        try:
            event = "message"
            data_lines: List[str] = []
            for raw_line in response:
                line = raw_line.decode("utf-8").rstrip("\r\n")
                if line == "":
                    if data_lines:
                        raw = "\n".join(data_lines)
                        try:
                            data = json.loads(raw)
                        except ValueError:
                            data = raw
                        if event == "delta":
                            yield {"delta": data.get("text", ""), "done": False}
                        elif event == "done":
                            yield {"delta": "", "done": True, "result": data}
                        elif event == "error":
                            raise ChatbotApiError(500, "stream_error", str(data.get("message", data)), data)
                    event = "message"
                    data_lines = []
                elif line.startswith(":"):
                    continue
                elif line.startswith("event:"):
                    event = line[6:].strip()
                elif line.startswith("data:"):
                    data_lines.append(line[5:].lstrip())
        finally:
            response.close()

    def execute_tool(self, name: str, arguments: Optional[Dict[str, Any]] = None) -> ToolExecutionResult:
        body = self._json("/v1/tools/execute", {"name": name, "arguments": arguments or {}})
        return ToolExecutionResult(
            tool=body.get("tool", name),
            ok=bool(body.get("ok")),
            result=body.get("result"),
            error=body.get("error"),
        )
