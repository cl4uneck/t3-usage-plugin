#!/usr/bin/env bash
# Run with bash, or pipe the published script to bash -s -- [options].
set -euo pipefail

repo=cl4uneck/t3-usage-plugin
dir=${T3_USAGE_MONITOR_DIR:-"$HOME/t3code-usage-monitor"}
version=${T3_CODE_VERSION:-}
source_build=false
companion_action=
while (($#)); do
  case "$1" in
    --source-build) source_build=true ;;
    --with-companion|--uninstall-companion)
      [[ -z $companion_action ]] || { echo 'Choose one companion action.' >&2; exit 1; }
      companion_action=$1 ;;
    --dir) dir=${2:?Missing directory}; shift ;;
    --version|--t3-version) version=${2:?Missing version}; shift ;;
    -h|--help) echo 'bash install.sh [--version 0.1.18] [--dir PATH] [--source-build] [--with-companion | --uninstall-companion]'; exit 0 ;;
    -*) echo "Unknown option: $1" >&2; exit 1 ;;
    *) version=$1 ;;
  esac
  shift
done

detect_version() {
  local app file pkg
  if [[ $(uname -s) == Darwin ]]; then
    for app in /Applications/T3\ Code*.app "$HOME"/Applications/T3\ Code*.app; do
      [[ -f "$app/Contents/Info.plist" ]] || continue
      /usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$app/Contents/Info.plist" && return
    done
  else
    for pkg in t3code t3-code t3code-nightly; do
      { dpkg-query -W -f='${Version}\n' "$pkg" || rpm -q --qf '%{VERSION}\n' "$pkg" || pacman -Q "$pkg"; } 2>/dev/null |
        sed 's/_nightly\./-nightly./' | grep -Eo '[0-9]+\.[0-9]+\.[0-9]+(-nightly[.-][0-9]+(\.[0-9]+)?)?' && return
    done
    for file in /opt/[Tt]3*/resources/app/package.json /usr/lib/t3*/resources/app/package.json \
      "$HOME"/.local/share/applications/*[Tt]3*[Cc]ode*.desktop /usr/share/applications/*[Tt]3*[Cc]ode*.desktop; do
      [[ -r "$file" ]] || continue
      grep -E '^(Exec|X-AppImage-Version)=|^[[:space:]]*"version":' "$file" |
        grep -Eo '[0-9]+\.[0-9]+\.[0-9]+(-nightly[.-][0-9]+(\.[0-9]+)?)?' | head -n 1 && return
    done
  fi
  return 1
}

if [[ -n $companion_action ]]; then
  command -v node >/dev/null && node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' ||
    { echo 'The companion requires Node.js 22 or later.' >&2; exit 1; }
  if [[ $companion_action == --uninstall-companion ]]; then
    folder="$dir/companion"
    [[ -e $folder || -L $folder ]] || { echo 'Companion is not installed.'; exit 0; }
    marker="$folder/.t3-usage-monitor"
    [[ -d $folder && ! -L $folder && -f $marker && ! -L $marker &&
       $(cat -- "$marker") == 'T3 Usage Monitor Companion' && ! -L $folder/daemon &&
       -f $folder/daemon/index.js && ! -L $folder/daemon/index.js ]] ||
      { echo 'Refusing to remove an unmanaged companion folder.' >&2; exit 1; }
    (cd -- "$folder" && node daemon/index.js cleanup)
    rm -rf -- "$folder"
    echo 'Companion removed.'
    exit 0
  fi
fi
if [[ -z $version ]]; then version=$(detect_version || true); fi
version=${version#v}
if [[ -n $version && ! $version =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.-]+)?$ ]]; then
  echo 'Invalid T3 Code version. Try --version 0.1.18.' >&2; exit 1
fi
args=(--dir "$dir")
if [[ -n $version ]]; then args+=(--version "$version"); fi
if [[ -n $companion_action ]]; then args+=("$companion_action"); fi
if [[ $companion_action == --with-companion && $source_build == false && -f ${BASH_SOURCE[0]:-} ]]; then
  installer=$(dirname -- "${BASH_SOURCE[0]}")/install.mjs
  if [[ -f $installer ]]; then exec node "$installer" "${args[@]}"; fi
fi
if [[ $source_build == true && -f ${BASH_SOURCE[0]:-} ]]; then
  installer=$(dirname -- "${BASH_SOURCE[0]}")/install.mjs
  if [[ -f $installer ]]; then exec node "$installer" "${args[@]}" --source-build; fi
fi
command -v unzip >/dev/null || { echo 'Install unzip to extract Usage Monitor.' >&2; exit 1; }
mkdir -p -- "$dir"
dir=$(cd -- "$dir" && pwd -P)
stage=$(mktemp -d "$dir/.install-XXXXXXXX")
cleanup() {
  if [[ -d "$stage/previous" ]]; then
    echo "Previous frontend preserved in $stage/previous" >&2
  else
    rm -rf -- "$stage"
  fi
}
trap cleanup EXIT

fetch() { curl --proto '=https' --proto-redir '=https' -fsSL --retry 2 "$1" -o "$2"; }
fetch "https://api.github.com/repos/$repo/releases" "$stage/releases.json"
if command -v python3 >/dev/null; then
  python3 - "$stage/releases.json" > "$stage/assets" <<'PY'
import json, sys
with open(sys.argv[1]) as src:
    for release in json.load(src):
        tag = release["tag_name"]
        if not release["draft"] and (not release["prerelease"] or tag.startswith("v0.")):
            print(tag)
            for item in release["assets"]:
                print(item["name"])
            break
PY
elif command -v node >/dev/null; then
  node -e 'const r=require(process.argv[1]).find(r=>!r.draft&&(!r.prerelease||r.tag_name.startsWith("v0.")))
    if(r) console.log([r.tag_name,...r.assets.map(a=>a.name)].join("\n"))' "$stage/releases.json" > "$stage/assets"
else
  echo 'Install Python 3 or Node.js to read the GitHub release list.' >&2; exit 1
fi
tag=$(head -n 1 "$stage/assets")
[[ $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.-]+)?$ ]] || { echo 'No compatible release.' >&2; exit 1; }
base="https://github.com/$repo/releases/download/$tag"
frontend="t3-usage-monitor-frontend-$tag-t3-$version.zip"
if [[ -z $companion_action && $source_build == false && -n $version ]] && grep -Fxq "$frontend" "$stage/assets"; then
  name=$frontend
else
  name="t3-usage-monitor-module-$tag.zip"
  command -v node >/dev/null || {
    echo 'No matching prebuilt frontend. Check --version 0.1.18 or install Node.js and Git to build from source.' >&2
    exit 1
  }
fi
fetch "$base/SHA256SUMS" "$stage/SHA256SUMS"
expected=$(awk -v name="$name" '{sub(/\r$/, "")} $2 == name && NF == 2 {print $1}' "$stage/SHA256SUMS")
[[ $expected =~ ^[a-f0-9]{64}$ ]] || { echo "Missing or ambiguous checksum for $name" >&2; exit 1; }
echo "Downloading $name"
fetch "$base/$name" "$stage/bundle.zip"
if command -v sha256sum >/dev/null; then
  actual=$(sha256sum < "$stage/bundle.zip")
else
  actual=$(shasum -a 256 < "$stage/bundle.zip")
fi
[[ ${actual%% *} == "$expected" ]] || { echo "SHA-256 mismatch for $name" >&2; exit 1; }
unzip -Z1 "$stage/bundle.zip" > "$stage/paths"
unzip -Z -l "$stage/bundle.zip" > "$stage/modes"
if ! awk '$0 ~ /^\/|[\\:]|(^|\/)\.\.(\/|$)/ {exit 1}' "$stage/paths" ||
   ! awk '/^l/ {exit 1}' "$stage/modes"; then
  echo 'Unsafe path or symbolic link in ZIP archive.' >&2; exit 1
fi
unzip -q "$stage/bundle.zip" -d "$stage/unpacked"
if [[ $name != "$frontend" ]]; then
  if [[ $source_build == true || ( -z $companion_action && -n $version ) ]]; then args+=(--source-build); fi
  node "$stage/unpacked/install.mjs" "${args[@]}"
  exit
fi

dist="$dir/dist"
[[ -f "$stage/unpacked/index.html" ]] || { echo 'Missing frontend index.html' >&2; exit 1; }
touch "$stage/unpacked/.t3-usage-monitor"
if [[ -e $dist || -L $dist ]]; then
  [[ ! -L $dist && -f "$dist/.t3-usage-monitor" ]] || { echo "Refusing to replace $dist" >&2; exit 1; }
  mv "$dist" "$stage/previous"
fi
if ! mv "$stage/unpacked" "$dist"; then
  if [[ -d "$stage/previous" ]]; then mv "$stage/previous" "$dist"; fi
  exit 1
fi
rm -rf -- "$stage/previous"
for tool in pbcopy wl-copy xclip xsel; do
  command -v "$tool" >/dev/null || continue
  case "$tool" in
    xclip) clipboard=(xclip -selection clipboard) ;;
    xsel) clipboard=(xsel --clipboard --input) ;;
    *) clipboard=("$tool") ;;
  esac
  if printf '%s' "$dist" | "${clipboard[@]}" 2>/dev/null; then break; fi
done
echo "Custom Frontend folder: $dist"
echo '1. Open View -> Use Custom Frontend... in T3 Code and paste the folder path.'
echo '2. Choose Trust and Use.'
echo '3. To undo, select View -> Restore Bundled Frontend.'
