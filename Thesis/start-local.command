#!/bin/bash
set -e
cd -- "$(dirname -- "$0")"
if command -v node >/dev/null 2>&1; then
  exec node scripts/start-local.cjs
elif [ -x .runtime/node/bin/node ]; then
  exec .runtime/node/bin/node scripts/start-local.cjs
else
  echo 'Cần Node.js 24 LTS. Cài Node rồi chạy lại file này.'
  read -r -p 'Nhấn Enter để đóng...'
  exit 1
fi
