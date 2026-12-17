#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export XDG_SESSION_TYPE=x11 GDK_BACKEND=x11
unset WAYLAND_DISPLAY
export LIBGL_ALWAYS_SOFTWARE=1 WEBKIT_DISABLE_COMPOSITING_MODE=1
mkdir -p linux-smoke
export XDG_CONFIG_HOME="$(mktemp -d)"
export XDG_RUNTIME_DIR="$(mktemp -d)"
chmod 700 "$XDG_RUNTIME_DIR"
pet="$PWD/src-tauri/target/release/KuroCat"
openbox >linux-smoke/window-manager.log 2>&1 &
wm=$!
cleanup() {
  "$pet" --quit || true
  kill "$wm" 2>/dev/null || true
}
trap cleanup EXIT
# The exit entry point must also work when nothing is running.
"$pet" --quit
cargo test --locked --release --manifest-path src-tauri/Cargo.toml --features tauri/custom-protocol --lib -- --ignored
"$pet" --settings >linux-smoke/app.log 2>&1 &
pid=$!
wait_window() {
  local title="$1" window=''
  for _ in $(seq 1 60); do
    kill -0 "$pid"
    window="$(xdotool search --onlyvisible --name "^${title}$" 2>/dev/null | head -n 1 || true)"
    if [[ -n "$window" ]]; then printf '%s' "$window"; return; fi
    sleep .5
  done
  cat linux-smoke/app.log >&2
  return 1
}
main="$(wait_window '高木猫猫')"
settings="$(wait_window '高木猫猫设置')"
# Let WebKit finish painting; smoke images are attached to the build artifact.
sleep 4
xdotool getwindowgeometry --shell "$main" >linux-smoke/pet-geometry.txt
import -window root linux-smoke/desktop.png
import -window "$main" linux-smoke/pet.png
import -window "$settings" linux-smoke/settings.png
# A rendered character must not be clipped by an off-screen startup position.
read -r image_width image_height < <(identify -format '%w %h\n' linux-smoke/pet.png)
if (( image_width < 400 || image_height < 420 )); then
  cat linux-smoke/pet-geometry.txt >&2
  echo 'The pet window is clipped or undersized' >&2
  exit 1
fi
xdotool keydown a
sleep .1
xdotool keyup a
"$pet" --quit
for _ in $(seq 1 40); do
  if ! kill -0 "$pid" 2>/dev/null; then wait "$pid"; "$pet" --quit; exit 0; fi
  sleep .25
done
echo 'The application did not exit after --quit' >&2
exit 1
