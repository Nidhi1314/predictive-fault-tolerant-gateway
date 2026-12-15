#!/usr/bin/env bash
# macOS without Homebrew: XGBoost needs libomp.dylib. Preferred fix is `brew install libomp`.
# This script instead borrows the libomp.dylib that ships inside scikit-learn's wheel and
# points the venv's libxgboost.dylib at it (then ad-hoc re-signs it for Apple Silicon).
set -euo pipefail
cd "$(dirname "$0")/.."
PY=.venv/bin/python
if $PY -c "import xgboost" 2>/dev/null; then echo "[libomp] xgboost already loads fine"; exit 0; fi
.venv/bin/pip install -q scikit-learn
SITE=$($PY -c "import sysconfig; print(sysconfig.get_paths()['purelib'])")
OMP="$SITE/sklearn/.dylibs/libomp.dylib"
LIB="$SITE/xgboost/lib/libxgboost.dylib"
[[ -f "$OMP" ]] || { echo "libomp not found in sklearn wheel; run: brew install libomp"; exit 1; }
cp "$OMP" "$SITE/xgboost/lib/libomp.dylib"
install_name_tool -change @rpath/libomp.dylib @loader_path/libomp.dylib "$LIB"
codesign --force -s - "$LIB"
codesign --force -s - "$SITE/xgboost/lib/libomp.dylib"
$PY -c "import xgboost; print('[libomp] xgboost', xgboost.__version__, 'loads OK')"
