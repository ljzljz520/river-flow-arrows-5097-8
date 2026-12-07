#!/usr/bin/env bash
# 流向箭列项目一键校验：
#   1. Python 独立参照重算并生成 golden（与 JS 不同实现）
#   2. 打包浏览器直接使用的样例/golden 数据（file:// 打开 index.html 也能跑）
#   3. Python 独立断言 + golden 确定性校验
#   4. Node 断言：JS 核心 vs Python golden 逐符/逐回条比对 + 渲染冒烟
#   5. 河运邮戳航程推演：Python 航程 golden + DOM 级制图编辑交接
set -euo pipefail
cd "$(dirname "$0")/.."

echo "== [1/5] 生成 Python 独立参照 golden（箭列 + 航程） =="
python3 -I reference/arrow_reference.py --write fixtures/expected-positions.json
python3 -I reference/voyage_reference.py --write fixtures/voyage-golden.json

echo "== [2/5] 打包浏览器数据包 =="
node scripts/gen-samples.js

echo "== [3/5] Python 独立断言 / golden 稳定性 =="
python3 -I reference/arrow_reference.py --check fixtures/expected-positions.json
python3 -I reference/voyage_reference.py --check fixtures/voyage-golden.json

echo "== [4/5] Node 断言（含 JS↔Python 逐符/逐回条比对、渲染冒烟） =="
node --test tests/*.test.js

echo "== [5/5] 航程 DOM 级制图编辑交接（jsdom） =="
node scripts/voyage-dom-check.js

echo ""
echo "ALL CHECKS PASSED — 图形入口：index.html（可直接双击打开，或 npm run serve后访问 http://localhost:8123/）"
