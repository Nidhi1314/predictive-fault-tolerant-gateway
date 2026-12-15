#!/usr/bin/env bash
# Downloads the July 1995 KSC-NASA HTTP access log (~20 MB gzipped, ~1.89M requests).
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p data
OUT=data/NASA_access_log_Jul95.gz

if [[ -s "$OUT" ]]; then
  echo "[download] $OUT already exists, skipping."
  exit 0
fi

URLS=(
  "https://ita.ee.lbl.gov/traces/NASA_access_log_Jul95.gz"
  "ftp://ita.ee.lbl.gov/traces/NASA_access_log_Jul95.gz"
  "http://ita.ee.lbl.gov/traces/NASA_access_log_Jul95.gz"
)

for u in "${URLS[@]}"; do
  echo "[download] trying $u"
  if curl -fL --retry 2 --connect-timeout 20 -o "$OUT.part" "$u"; then
    mv "$OUT.part" "$OUT"
    echo "[download] saved $OUT ($(du -h "$OUT" | cut -f1))"
    exit 0
  fi
done

rm -f "$OUT.part"
cat <<'EOF'
[download] All mirrors failed.
Download NASA_access_log_Jul95.gz manually (e.g. from
https://ita.ee.lbl.gov/html/contrib/NASA-HTTP.html or the Kaggle mirror
"NASA HTTP access logs") and place it at predictor/data/NASA_access_log_Jul95.gz
EOF
exit 1
