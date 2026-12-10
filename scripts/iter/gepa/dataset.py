"""GEPA 等价实验用的小数据集:数随机字符串里某个字母出现几次。

选这个任务是因为:默认 prompt 下模型会数错,"逐个字母列出再数"这类指令能明显提分,GEPA 有东西可进化;
答案是一个整数,contains-answer 判分足够;完全离线、按 seed 生成,可复现。
"""
import json
import random
import sys


def make(n, seed, length=(90, 130), alphabet="abcd"):
    rng = random.Random(seed)
    out = []
    for _ in range(n):
        L = rng.randint(*length)
        target = rng.choice(alphabet)
        s = "".join(rng.choice(alphabet) for _ in range(L))
        out.append({"input": f"How many times does the letter '{target}' appear in the string \"{s}\"? "
                             f"Give the final answer as: Answer: <number>",
                    "additional_context": {},
                    "answer": f"Answer: {s.count(target)}"})
    return out


if __name__ == "__main__":
    path = sys.argv[1] if len(sys.argv) > 1 else "count.json"
    data = {"train": make(12, 1), "val": make(12, 2), "test": make(24, 3)}
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=1)
    print(path, {k: len(v) for k, v in data.items()})
