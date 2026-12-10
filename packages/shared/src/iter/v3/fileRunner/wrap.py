"""file: runner 的 Python 包装:载入 argv[1] 指向的文件,调它的 run(inputs, config),结果写一行带标记的 JSON。"""
import importlib.util
import json
import sys
import traceback

MARK = "__EVO_RUNNER_RESULT__"


def main():
    try:
        req = json.loads(sys.stdin.read() or "{}")
        spec = importlib.util.spec_from_file_location("evo_file_runner", sys.argv[1])
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        f = getattr(mod, "run", None)
        if not callable(f):
            raise RuntimeError("runner file does not define run(inputs, config)")
        out = f(req.get("inputs") or {}, req.get("config") or {})
        sys.stdout.write("\n" + MARK + json.dumps({"ok": True, "result": {} if out is None else out}, ensure_ascii=False, default=str) + "\n")
    except Exception as e:  # noqa: BLE001
        sys.stdout.write("\n" + MARK + json.dumps({"ok": False, "error": (traceback.format_exc() or str(e))[-2000:]}, ensure_ascii=False) + "\n")
    sys.stdout.flush()


if __name__ == "__main__":
    main()
