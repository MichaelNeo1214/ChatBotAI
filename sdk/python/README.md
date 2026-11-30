# ChatBotAI Python SDK

Zero-dependency Python client (3.9+) for the ChatBotAI public API (`/v1`).
Uses only `urllib` and `json` from the standard library.

## Install

```bash
pip install -e ./sdk/python
```

## Authenticate

Create a developer key in **Account → Developer Portal**. The plaintext key
(`cb_live_...`) is shown once; keep it in an environment variable.

```python
import os
from chatbot_sdk import ChatbotClient

client = ChatbotClient(
    api_key=os.environ["CHATBOT_API_KEY"],
    base_url="https://chat.example.com",
)
```

## Models

```python
for model in client.models():
    print(model.id, model.provider, model.capabilities)
```

## Chat (JSON)

```python
result = client.chat(
    [{"role": "user", "content": "Explain SQLite WAL mode in one paragraph."}],
    parameters={"temperature": 0.2, "maxTokens": 300},
)
print(result.content)
print(result.usage)
```

## Chat (streaming)

```python
for chunk in client.stream([{"role": "user", "content": "Write a haiku about SQLite."}]):
    if chunk["done"]:
        print("\nfinish:", chunk["result"].get("finishReason"))
    else:
        print(chunk["delta"], end="", flush=True)
```

## Tools

```python
run = client.execute_tool("get_weather", {"city": "Jakarta"})
print(run.ok, run.result)
```

## Errors

Non-2xx responses raise `ChatbotApiError` with `status`, `code`, `message` and
`body`. Transport failures use `status = 0` and `code = "network_error"`.
The SDK does not retry; handle `429` and `5xx` with your own backoff.
