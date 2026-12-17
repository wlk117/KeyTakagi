#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
pnpm check
pnpm tauri build --bundles deb
printf '\nLinux 安装包：src-tauri/target/release/bundle/deb/\n'
