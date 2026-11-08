#!/usr/bin/env bash
# Downloads Inter Tight 500 and 700 (latin, SIL Open Font License) into ./fonts. The wordmark is
# converted to outlines from these files, so the SVGs need no installed font.
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p fonts
UA="Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36"
for weight in 500 700; do
  url=$(curl -fsS -A "$UA" "https://fonts.googleapis.com/css2?family=Inter+Tight:wght@${weight}" | awk '/\/\* latin \*\//{f=1} f && /url\(/{print; exit}' | grep -o "https://[^)]*")
  curl -fsS -o "fonts/InterTight-${weight}.ttf" "$url"
done
echo "fonts ready"
