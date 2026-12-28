#!/bin/sh
set -eu

root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
if [ "$#" -eq 0 ] || { [ "$#" -eq 2 ] && [ "$1" = "--fixtures" ] && { [ "$2" = "stock-first" ] || [ "$2" = "recast" ]; }; }; then
  entry=companion.forgepilot.PilotFixtures
  set -- "$root/fixtures/synthetic/forge-pilot" ${2+"$2"}
elif [ "$#" -eq 2 ] && [ "$1" = "--build-launcher" ]; then
  entry=build
  case "$2" in
    /*) output=$2 ;;
    *) printf '%s\n' 'Use an absolute path for the launcher jar' >&2; exit 2 ;;
  esac
elif { [ "$#" -eq 7 ] || [ "$#" -eq 8 ]; } && [ "$1" = "--game" ]; then
  entry=companion.forgepilot.PilotMatch
  shift
  # The JVM runs in a temporary directory; keep deck argument resolution unambiguous.
  for file in "$3" "$4" "$5" "$6" "${7-/}"; do
    case "$file" in
      /*) ;;
      *) printf '%s\n' 'Use absolute paths for deck and recipe files' >&2; exit 2 ;;
    esac
  done
elif [ "$#" -ge 2 ] && [ "$1" = "--check-decks" ]; then
  entry=companion.forgepilot.PilotMatch
  shift
  for file do
    case "$file" in
      /*) ;;
      *) printf '%s\n' 'Use absolute paths for deck files' >&2; exit 2 ;;
    esac
  done
  set -- --check-decks "$@"
elif [ "$#" -ge 3 ] && [ "$1" = "--check-recipes" ]; then
  entry=companion.forgepilot.PilotMatch
  shift
  for file do
    case "$file" in
      /*) ;;
      *) printf '%s\n' 'Use absolute paths for recipe and deck files' >&2; exit 2 ;;
    esac
  done
  set -- --check-recipes "$@"
else
  printf '%s\n' 'Usage: test-forge-pilot.sh [--fixtures stock-first|recast | --game stock|custom FOCAL_SEAT DECK1 DECK2 DECK3 DECK4 [RECIPE_TSV] | --check-decks DECK ... | --check-recipes RECIPE_TSV DECK ... | --build-launcher /absolute/path.jar]' >&2
  exit 2
fi

forge_home=${FORGE_HOME:?Set FORGE_HOME to the pinned 2.0.17-SNAPSHOT-12.17 installation}
forge_home=$(CDPATH='' cd -- "$forge_home" && pwd)
jar="$forge_home/forge-gui-desktop-2.0.17-SNAPSHOT-jar-with-dependencies.jar"
if [ ! -f "$jar" ] || [ ! -f "$forge_home/res/cardsfolder/cardsfolder.zip" ] \
  || [ ! -f "$forge_home/build.txt" ]; then
  printf '%s\n' 'Forge jar, build stamp, or card database missing from FORGE_HOME' >&2
  exit 2
fi
build=
IFS= read -r build < "$forge_home/build.txt" || :
if [ "$build" != '2026-12-17 18:13:41' ]; then
  printf '%s\n' 'FORGE_HOME is not the pinned 2.0.17-SNAPSHOT-12.17 build' >&2
  exit 2
fi

scratch=$(mktemp -d "${TMPDIR:-/tmp}/companion-forge-pilot.XXXXXXXX")
trap 'rm -r -- "$scratch"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
mkdir "$scratch/classes" "$scratch/home"
ln -s "$forge_home/res" "$scratch/res"

javac --release 17 -cp "$jar" -d "$scratch/classes" "$root"/tools/forge-pilot/*.java
if [ "$entry" = build ]; then
  jar --create --date=2026-12-17T18:13:42Z --file "$scratch/launcher.jar" -C "$scratch/classes" .
  (set -C; dd if="$scratch/launcher.jar" bs=65536 > "$output")
  exit 0
fi
cd "$scratch"
HOME="$scratch/home" XDG_CONFIG_HOME="$scratch/home/config" XDG_DATA_HOME="$scratch/home/data" \
  XDG_CACHE_HOME="$scratch/home/cache" java -Djava.awt.headless=true -Duser.home="$scratch/home" \
  -Djava.io.tmpdir="$scratch" -Xmx2g -XX:ActiveProcessorCount=2 -cp "$scratch/classes:$jar" \
  "$entry" "$@"
