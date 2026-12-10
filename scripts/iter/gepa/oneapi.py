"""OneAPI(OpenAI 兼容)最小客户端:原生 GEPA / DGM 与 iter 两侧共用,保证"同一个模型、同样的请求格式"。

只用标准库;key 读 ONEAPI_API_KEY,地址读 ONEAPI_BASE_URL(缺省 http://127.0.0.1:8000/v1)。
"""
import json
import os
import time
import urllib.error
import urllib.request

BASE = os.environ.get("ONEAPI_BASE_URL", "http://127.0.0.1:8000/v1").rstrip("/")


def chat(messages, model, temperature=0.0, max_tokens=2048, timeout=180, retries=3):
    """返回 assistant 文本。网关/超时类错误按 retries 重试(这是稳定性层,不改语义)。"""
    key = os.environ.get("ONEAPI_API_KEY", "")
    body = json.dumps({"model": model, "messages": list(messages), "temperature": temperature,
                       "max_tokens": max_tokens}).encode()
    last = None
    for k in range(retries):
        req = urllib.request.Request(f"{BASE}/chat/completions", data=body, method="POST",
                                     headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                d = json.loads(r.read().decode())
            return d["choices"][0]["message"].get("content") or ""
        except (urllib.error.URLError, TimeoutError, KeyError, json.JSONDecodeError) as e:
            last = e
            time.sleep(2 * (k + 1))
    raise RuntimeError(f"oneapi chat failed after {retries} tries: {last}")
