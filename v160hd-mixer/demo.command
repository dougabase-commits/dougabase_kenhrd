#!/bin/bash
# 実機なしのデモ（シミュレーター + ミキサー）
cd "$(dirname "$0")"
[ -d node_modules ] || npm install
node mock/demo.js
