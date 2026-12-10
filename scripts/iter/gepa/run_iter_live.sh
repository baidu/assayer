#!/bin/bash
# 本机跑 GEPA iter 真实运行(带可知性隔离)。用法:
#   run_iter_live.sh <seed>                       g0(基线 iter)
#   ITER=<iter 文件> run_iter_live.sh <seed>       派生 iter(如 .iter-eq/gepa-evo/g1c/gepa-v3-g1c.iter.json)
#   BUDGET=8 DATA=<数据集> MODEL=<模型名,缺省取 .env 的 MAIN_MODEL> OUTROOT=<输出根> 可覆盖;EVO_AGENT_ISOLATE=0 关可见性隔离
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"; REPO="$(readlink -f "$HERE/../../..")"
S=${1:?Usage: run_iter_live.sh <seed>}
ITER=${ITER:-}; BUDGET=${BUDGET:-100}; DATA=${DATA:-.iter-eq/gepa/count.json}
NAME=$(basename "${ITER:-gepa-v3}" .iter.json); OUTROOT=${OUTROOT:-.iter-eq/gepa-evo}; OUT=$OUTROOT/$NAME-s$S
cd "$REPO"
set -a; . "$REPO/.env"; set +a
MODEL=${MODEL:-${MAIN_MODEL:?set MODEL, or MAIN_MODEL in .env}}
mkdir -p "$OUT"
. "$HERE/../isolation_env.sh"; iso_env "$OUT" "$REPO"
args=(live --data "$DATA" --budget "$BUDGET" --seed "$S" --model "$MODEL" --out "$OUT")
[ -n "$ITER" ] && args+=(--iter "$ITER")
node node_modules/tsx/dist/cli.mjs scripts/iter/gepa/equiv.ts "${args[@]}"
# held-out test(宿主侧,不隔离:要读测试集)
python3 scripts/iter/gepa/test_eval.py --data "$DATA" --result "$OUT/result.json" --model "$MODEL" > "$OUT/test.json"
echo "[gepa] results: $OUT/result.json  held-out: $OUT/test.json"
