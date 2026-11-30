"""ChatBotAI Python SDK (zero dependencies)."""

from .client import (
    ChatbotApiError,
    ChatbotClient,
    ChatCompletionResult,
    ChatMessage,
    ModelDescriptor,
    ToolExecutionResult,
)

__all__ = [
    "ChatbotApiError",
    "ChatbotClient",
    "ChatCompletionResult",
    "ChatMessage",
    "ModelDescriptor",
    "ToolExecutionResult",
]

__version__ = "1.0.0"
