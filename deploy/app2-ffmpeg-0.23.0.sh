#!/usr/bin/env bash
# App2 only. Provide the thumbnail dependency outside the system PATH and
# then execute the original GitHub release. Does not change the API tag.
set -Eeuo pipefail
umask 077
export PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin
cd /
fail() { echo "STOP: $*" >&2; exit 1; }
[[ $EUID == 0 ]] || fail "Run in root Bash on app2"
mountpoint -q /srv/proboxai || fail "Missing app2 volume"
release=57fdd357c6b514239f18029286af471baa9ea752
active=$(cat /srv/proboxai/deploy/current/.deployment-commit)
[[ $active == ca58bf24757e42ab59986cb2808e1098f11c5c6d || $active == "$release" ]] || fail "Unexpected active release"
api_git() { runuser -u proboxai -- env GIT_TERMINAL_PROMPT=0 git -C /srv/proboxai/api "$@"; }
case "$(api_git remote get-url origin)" in
  https://github.com/shaxzodrashid/ProboxAIManagements|https://github.com/shaxzodrashid/ProboxAIManagements.git|git@github.com:shaxzodrashid/ProboxAIManagements.git|ssh://git@github.com/shaxzodrashid/ProboxAIManagements.git) ;;
  *) fail "Check the API GitHub origin" ;;
esac
exec 8>/run/lock/proboxai-app2-cutover.lock
flock -n 8 || fail "Another app2 cutover is active"
api_git fetch -q --no-tags origin refs/tags/v0.23.0:refs/tags/v0.23.0 refs/heads/main:refs/remotes/origin/main
[[ $(api_git cat-file -t refs/tags/v0.23.0) == tag && $(api_git rev-parse 'refs/tags/v0.23.0^{commit}') == "$release" &&
   $(api_git rev-parse origin/main) == "$release" ]] || fail "GitHub release mismatch"
job=$(mktemp /run/proboxai-0230.XXXXXXXX)
stage=
next=
cleanup() {
  rm -f -- "$job"
  if [[ -n $next ]]; then rm -f -- "$next"; fi
  if [[ -n $stage ]]; then rm -rf -- "$stage"; fi
}
trap cleanup EXIT
api_git show "$release:deploy/app2-release-0.23.0.sh" > "$job"
echo "760f3049c304a6bf9acc9c0d1d46aac8d9ee5f9225361c79de7f8c76c449a123  $job" | sha256sum -c -
case "$(uname -m)" in
  x86_64)
    target=linux64
    archive_hash=fc20b995db4c190821fbea978dacd4a72a6e013c1bcf47700fcfb57533d18365
    binary_hash=abd268c86cf66fdb013967e19fe8ade351ec59fdd51388cce4470c19be0e0564 ;;
  aarch64)
    target=linuxarm64
    archive_hash=9b02cd32de116bf727672193fc98a92bd0a99d264937b9ac121517c408edad45
    binary_hash=52ba6356d21d54ca1c81799985afa615e56ab92490be288a97549318277c0b11 ;;
  *) fail "Unsupported server architecture" ;;
esac
pkg=ffmpeg-n8.1.4-54-gc9f829d653-$target-lgpl-8.1
url=https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/autobuild-2026-12-29-12-42
dir=/opt/proboxai-$pkg
bin=$dir/ffmpeg
config=/etc/proboxai/proboxai.env
[[ -f $config && ! -L $config ]] || fail "Check service configuration file"
configured() {
  runuser -u proboxai -- env -i PATH="$PATH" /usr/local/bin/node \
    --env-file="$1" --env-file=/etc/proboxai/database.env --env-file=/etc/proboxai/minio.env \
    --env-file=/etc/proboxai/anthropic.env --env-file=/etc/proboxai/telegram.env \
    -p 'process.env.PROBOXAI_THUMBNAIL_FFMPEG || ""'
}
current=$(configured "$config")
[[ -z $current || $current == "$bin" ]] || fail "Existing thumbnail path needs review"
if [[ ! -e $dir && ! -L $dir ]]; then
  stage=$(mktemp -d /opt/.proboxai-ffmpeg.XXXXXXXX)
  echo "Fetching $pkg from GitHub"
  curl -q -fSL --silent --show-error --proto '=https' --proto-redir '=https' --retry 3 --connect-timeout 15 --max-time 300 \
    "$url/$pkg.tar.xz" -o "$stage/package.tar.xz"
  echo "$archive_hash  $stage/package.tar.xz" | sha256sum -c -
  tar -xJOf "$stage/package.tar.xz" "$pkg/bin/ffmpeg" > "$stage/ffmpeg"
  echo "$binary_hash  $stage/ffmpeg" | sha256sum -c -
  tar -xJOf "$stage/package.tar.xz" "$pkg/LICENSE.txt" > "$stage/LICENSE.txt"
  rm -f -- "$stage/package.tar.xz"
  chmod 0644 "$stage/LICENSE.txt"
  chmod 0755 "$stage/ffmpeg" "$stage"
  mv -T -- "$stage" "$dir"
  stage=
fi
[[ ! -L $dir && ! -L $bin && $(stat -c %u:%a "$dir") == 0:755 && $(stat -c %u:%a "$bin") == 0:755 ]] ||
  fail "Unexpected FFmpeg ownership or permissions"
echo "$binary_hash  $bin" | sha256sum -c -
runuser -u proboxai -- env -i PATH="$PATH" "$bin" -nostdin -loglevel error -f lavfi -i color=size=32x32 \
  -frames:v 1 -c:v libwebp -threads 1 -f image2pipe pipe:1 |
  /usr/local/bin/node -e 'if(require("fs").readFileSync(0).toString("ascii",8,12)!=="WEBP") throw Error("Invalid WebP")'
echo "Verified private FFmpeg and WebP output as proboxai"
if [[ -z $current ]]; then
  before=$(sha256sum "$config")
  next=$(mktemp /etc/proboxai/.proboxai-ffmpeg.XXXXXXXX)
  cp --preserve=all -- "$config" "$next"
  printf '\nPROBOXAI_THUMBNAIL_FFMPEG=%s\n' "$bin" >> "$next"
  [[ $(configured "$next") == "$bin" ]] || fail "Check for a conflicting service setting"
  [[ $(sha256sum "$config") == "$before" ]] || fail "Configuration changed during setup"
  mv -T -- "$next" "$config"
  next=
  echo "Added the verified thumbnail path to the API configuration"
fi
flock -u 8
exec 8>&-
bash "$job" "$release"
