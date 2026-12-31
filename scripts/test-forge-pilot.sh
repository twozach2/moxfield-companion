#!/bin/sh
# Focal Forge pilot qualification runner (single qualification entry).
#
# Engine pin: Forge 2.0.17-SNAPSHOT-12.28, build stamp 2026-12-28 18:15:08.
# Earlier pins are historical in ADR-0008; results from different engine
# builds must not be pooled.
#
# Fixture suites (default, stock-first, recast) emit machine-readable results:
# one PILOT_SUITE_RESULT line on stdout and, when FORGE_PILOT_RESULTS points at
# a file, the same JSON document there. Suite statuses are "passed" (exit 0),
# "failed" (harness-marked launcher assertion failure: exit 1 with a
# PILOT_ASSERTION_ABORT line on the captured stderr) and "blocked" (missing/
# wrong engine, compile failure, staging failure, digest failure, launcher
# infrastructure abort (JVM exit 3: initialization, resource I/O or the
# launcher's internal suite deadline), an unmarked JVM exit 1 (startup
# failure before the harness could classify anything) or watchdog expiry,
# exit 2). Fixtures the launcher never reported stay "unverified"; a block or
# assertion failure is never reported as a pass, and after an assertion abort
# only the fixture the launcher was running is failed — later cases never
# executed and stay unverified. Each result row carries "terminal": true only
# when the frozen launcher's assertions actually require a Forge-credited
# focal win for that fixture (the finite terminal_for mapping below); bounded
# progress and negative controls stay nonterminal, never inferred from
# win/draw prose. Expected observations come from the frozen catalog below,
# which mirrors the launcher's own assertion messages in
# tools/forge-pilot/PilotFixtures.java; packages/simulation's catalog-drift
# test keeps them in step. Nothing here fabricates engine results.
#
# --game/--competitive/--check-decks/--check-recipes dispatch PilotMatch directly
# (no suite timeout, plain output, exit code passthrough) and never emit a
# suite result. Provenance digests iterate portable POSIX newline reads (no
# Bash `read -d`) and propagate every hashing failure, so damaged fixture or
# recipe content can never silently collapse into an empty-stream digest.
#
# The runner compiles the frozen launcher sources for every invocation and
# stages its own resources copy/link; on Windows the Git shell resolves the
# POSIX link request to a private copy, so no directory-symlink privilege is
# needed and the shared target is never modified or retargeted. Deleting the
# scratch directory removes only the private copy.
set -eu

root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
pin_label='2.0.17-SNAPSHOT-12.28'
build_stamp='2026-12-28 18:15:08'
launcher_freeze_date='2026-12-28T18:15:10Z'
suite_watchdog_seconds=240

if [ "$#" -eq 0 ] || { [ "$#" -eq 2 ] && [ "$1" = "--fixtures" ] && { [ "$2" = "stock-first" ] || [ "$2" = "recast" ]; }; }; then
  entry=companion.forgepilot.PilotFixtures
  group=all
  if [ "$#" -eq 2 ]; then group=$2; fi
  set -- "$root/fixtures/synthetic/forge-pilot" ${2+"$2"}
elif [ "$#" -eq 2 ] && [ "$1" = "--build-launcher" ]; then
  entry=build
  group=
  case "$2" in
    /*) output=$2 ;;
    *) printf '%s\n' 'Use an absolute path for the launcher jar' >&2; exit 2 ;;
  esac
elif { [ "$#" -eq 7 ] || [ "$#" -eq 8 ]; } && [ "$1" = "--game" ]; then
  entry=companion.forgepilot.PilotMatch
  group=
  shift
  # The JVM runs in a temporary directory; keep deck argument resolution unambiguous.
  for file in "$3" "$4" "$5" "$6" "${7-/}"; do
    case "$file" in
      /*) ;;
      *) printf '%s\n' 'Use absolute paths for deck and recipe files' >&2; exit 2 ;;
    esac
  done
elif [ "$#" -eq 17 ] && [ "$1" = "--competitive" ]; then
  entry=companion.forgepilot.PilotMatch
  group=
elif [ "$#" -ge 2 ] && [ "$1" = "--check-decks" ]; then
  entry=companion.forgepilot.PilotMatch
  group=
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
  group=
  shift
  for file do
    case "$file" in
      /*) ;;
      *) printf '%s\n' 'Use absolute paths for deck files' >&2; exit 2 ;;
    esac
  done
  set -- --check-recipes "$@"
else
  printf '%s\n' 'Usage: test-forge-pilot.sh [--fixtures stock-first|recast | --game stock|custom FOCAL_SEAT DECK1 DECK2 DECK3 DECK4 [RECIPE_TSV] | --competitive (DECK stock|custom POLICY RECIPE_OR_EMPTY) x 4 | --check-decks DECK ... | --check-recipes RECIPE_TSV DECK ... | --build-launcher /absolute/path.jar]' >&2
  exit 2
fi

suite_mode=no
[ "$entry" = companion.forgepilot.PilotFixtures ] && suite_mode=yes
results_path=
if [ "$suite_mode" = yes ]; then
  results_path=${FORGE_PILOT_RESULTS:-}
fi
scratch=
tab=$(printf '\t')

json_escape() { # $1 = raw text -> JSON string body (ASCII-safe summary)
  printf '%s' "$1" | LC_ALL=C sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' | LC_ALL=C tr -d '\000-\010\013\014\016-\037' | LC_ALL=C sed 's/[^ -~]/?/g'
}
sha256_of() { # $1 = file -> hex digest; fails when the digest cannot be computed
  digest_line=$(sha256sum -- "$1") || return 1
  printf '%s\n' "$digest_line" | LC_ALL=C sed 's/ .*//'
}
first_line() { # [$1 = file] first line of the named file, or of stdin when called in a pipe
  if [ "$#" -ge 1 ]; then
    LC_ALL=C sed -n '1p' "$1" 2>/dev/null || :
  else
    LC_ALL=C sed -n '1p' 2>/dev/null || :
  fi
}
# POSIX sh has no Bash `read -d ''` (dash rejects it) and no pipefail, so the
# old piped digest loops could fail silently and publish an empty-stream
# digest for whatever content. Digest through explicit intermediate files,
# refuse empty listings and propagate every failure instead.
tree_digest() { # $1 = directory -> digest over sorted relative names + file digests
  tree_dir=$1
  LC_ALL=C find "$tree_dir" -type f -print >"$scratch/digest.names" || return 1
  [ -s "$scratch/digest.names" ] || return 1
  LC_ALL=C sort "$scratch/digest.names" >"$scratch/digest.sorted" || return 1
  : >"$scratch/digest.lines"
  while IFS= read -r file; do
    [ -n "$file" ] || continue
    file_digest=$(sha256_of "$file") || return 1
    printf '%s\t%s\n' "${file#"$tree_dir"/}" "$file_digest" >>"$scratch/digest.lines" || return 1
  done <"$scratch/digest.sorted"
  [ -s "$scratch/digest.lines" ] || return 1
  sha256_of "$scratch/digest.lines"
}
recipes_digest_of() { # $1 = fixture directory -> digest over sorted recipe basenames + file digests
  recipe_dir=$1
  LC_ALL=C find "$recipe_dir" -type f -name '*.tsv' -print >"$scratch/recipe.names" || return 1
  [ -s "$scratch/recipe.names" ] || return 1
  LC_ALL=C sort "$scratch/recipe.names" >"$scratch/recipe.sorted" || return 1
  : >"$scratch/recipe.lines"
  while IFS= read -r file; do
    [ -n "$file" ] || continue
    file_digest=$(sha256_of "$file") || return 1
    printf '%s\t%s\n' "${file##*/}" "$file_digest" >>"$scratch/recipe.lines" || return 1
  done <"$scratch/recipe.sorted"
  [ -s "$scratch/recipe.lines" ] || return 1
  sha256_of "$scratch/recipe.lines"
}

# Fail closed. In suite mode a blocked run still emits its machine-readable
# result; everywhere else the plain message and exit 2 remain.
blocked_exit() { # stage reason
  stage=$1
  reason=$2
  printf '%s\n' "INFRASTRUCTURE_BLOCKED [$stage]: $reason" >&2
  if [ "$suite_mode" = yes ]; then
    report=$(printf '{"schemaVersion":1,"command":"forge-pilot-fixtures","group":"%s","status":"blocked","ok":false,"exitCode":2,"stage":"%s","reason":"%s","startedAt":null,"finishedAt":null,"wallMs":null,"jvm":null,"java":null,"engine":null,"launcher":null,"fixtures":null,"counts":null,"warnings":[],"results":[]}' \
      "$(json_escape "$group")" "$(json_escape "$stage")" "$(json_escape "$reason")")
    printf 'PILOT_SUITE_RESULT %s\n' "$report"
    if [ -n "$results_path" ]; then
      results_dir=$(dirname -- "$results_path")
      [ -d "$results_dir" ] || mkdir -p -- "$results_dir"
      printf '%s\n' "$report" >"$results_path"
    fi
  fi
  exit 2
}

forge_home=${FORGE_HOME:-}
[ -n "$forge_home" ] || blocked_exit pin "set FORGE_HOME to the pinned ${pin_label} installation"
forge_home=$(CDPATH='' cd -- "$forge_home" && pwd) || blocked_exit pin "cannot enter FORGE_HOME: $forge_home"
jar="$forge_home/forge-gui-desktop-2.0.17-SNAPSHOT-jar-with-dependencies.jar"
if [ ! -f "$jar" ] || [ ! -f "$forge_home/res/cardsfolder/cardsfolder.zip" ] \
  || [ ! -f "$forge_home/build.txt" ]; then
  blocked_exit pin 'Forge jar, build stamp, or card database missing from FORGE_HOME'
fi
build=
IFS= read -r build < "$forge_home/build.txt" || :
if [ "$build" != "$build_stamp" ]; then
  blocked_exit pin "FORGE_HOME is not the pinned ${pin_label} build"
fi

scratch=$(mktemp -d "${TMPDIR:-/tmp}/companion-forge-pilot.XXXXXXXX") || blocked_exit prepare 'cannot create a scratch directory'
cleanup() { rm -r -- "$scratch"; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
mkdir "$scratch/classes" "$scratch/home"
# Expose the frozen resources without copying them on POSIX systems. Git's
# shell on Windows resolves this to a private copy: no directory-symlink
# privilege is involved and the shared target stays untouched.
ln -s "$forge_home/res" "$scratch/res" || blocked_exit prepare 'cannot stage the frozen resources into the scratch directory'

javac --release 17 -cp "$jar" -d "$scratch/classes" "$root"/tools/forge-pilot/*.java || blocked_exit compile 'the frozen launcher sources failed to compile against the pinned Forge jar'
# The suite freezes the same launcher jar that --build-launcher/--game use, so
# suite provenance and worker provenance share one identity.
jar --create --date="$launcher_freeze_date" --file "$scratch/launcher.jar" -C "$scratch/classes" .
launcher_sha=$(sha256_of "$scratch/launcher.jar") || blocked_exit prepare 'cannot digest the staged launcher jar'
if [ "$entry" = build ]; then
  printf '%s\n' "launcher sha256 $launcher_sha" >&2
  (set -C; dd if="$scratch/launcher.jar" bs=65536 > "$output")
  exit 0
fi

if [ "$entry" = companion.forgepilot.PilotMatch ]; then
  # Non-suite dispatch: run the PilotMatch
  # entry directly with plain output and its own exit code. No suite timeout,
  # no per-fixture catalog and no qualification report: a standalone game or
  # check must never be published as a zero-fixture suite pass.
  cd "$scratch"
  HOME="$scratch/home" XDG_CONFIG_HOME="$scratch/home/config" XDG_DATA_HOME="$scratch/home/data" \
    XDG_CACHE_HOME="$scratch/home/cache" java -Djava.awt.headless=true -Duser.home="$scratch/home" \
    -Djava.io.tmpdir="$scratch" -Xmx2g -XX:ActiveProcessorCount=2 -cp "$scratch/classes:$jar" \
    "$entry" "$@"
  exit 0
fi

# ---------------------------------------------------------------------------
# Fixture suite mode: run the requested group and report structured results.
# ---------------------------------------------------------------------------
java_version=$(java -version 2>&1 | first_line)
java_home=$(java -XshowSettings:properties -version 2>&1 | LC_ALL=C sed -n 's/^ *java.home = //p' | LC_ALL=C sed -n '1p')
engine_jar_sha=$(sha256_of "$jar") || blocked_exit prepare 'cannot digest the pinned engine jar'
fixtures_digest=$(tree_digest "$root/fixtures/synthetic/forge-pilot") || blocked_exit prepare 'cannot digest the frozen fixtures'
recipes_digest=$(recipes_digest_of "$root/fixtures/synthetic/forge-pilot") || blocked_exit prepare 'cannot digest the frozen recipes'

# Expected observation per reported fixture, mirroring the launcher's own
# assertions. Names ending in "*" match by prefix because the launcher appends
# dynamic detail (seat numbers, flags). Catalog order matches launcher order.
expected_for() {
  case "$1" in
      'oracle-consultation (focal seat 1)') printf '%s' 'expected both casts and one name decision:; Forge did not credit the focal pilot with an Oracle win; Consultation did not exile the fixture'\''s eight library cards' ;;
      'oracle-consultation (focal seat 2)') printf '%s' 'expected both casts and one name decision:; Forge did not credit the focal pilot with an Oracle win; Consultation did not exile the fixture'\''s eight library cards' ;;
      'oracle-consultation (focal seat 3)') printf '%s' 'expected both casts and one name decision:; Forge did not credit the focal pilot with an Oracle win; Consultation did not exile the fixture'\''s eight library cards' ;;
      'oracle-consultation (focal seat 4)') printf '%s' 'expected both casts and one name decision:; Forge did not credit the focal pilot with an Oracle win; Consultation did not exile the fixture'\''s eight library cards' ;;
      'missing-piece') printf '%s' 'incorrectly took the combo line:' ;;
      'missing-black-mana') printf '%s' 'incorrectly took the combo line:' ;;
      'wrong-phase') printf '%s' 'incorrectly took the combo line:' ;;
      'spell-limit') printf '%s' 'must prevent Consultation without exiling the library:' ;;
      'trigger-suppressed') printf '%s' 'must prevent Consultation without exiling the library:' ;;
      'stock fallback') printf '%s' 'the custom controller must delegate an ordinary land drop to stock AI:' ;;
      'stock control (Oracle win: false)') printf '%s' 'stock control unexpectedly used the hook' ;;
      'tutor-for-oracle') printf '%s' 'did not find the missing piece and win:' ;;
      'tutor-for-consultation') printf '%s' 'did not find the missing piece and win:' ;;
      'tutor-for-later') printf '%s' 'the tutor must assemble the pieces even without mana to win right now:' ;;
      'tutor-both-pieces') printf '%s' 'the pilot must not use a tutor when the pieces are already in hand:' ;;
      'tutor-neither-piece') printf '%s' 'must not force a tutor or combo:' ;;
      'tutor-no-search') printf '%s' 'must not force a tutor or combo:' ;;
      'tutor-unpayable') printf '%s' 'must not force a tutor or combo:' ;;
      'tutor-wrong-phase') printf '%s' 'must not force a tutor or combo:' ;;
      'tutor-short-library') printf '%s' 'must not force a tutor or combo:' ;;
      'tutor-restricted-search') printf '%s' 'Aven Mindcensor must hide the target while stock AI makes a legal choice:' ;;
      'explicit plan eligibility and three-piece assembly') printf '%s' 'partial recipes must not be enabled; assembly must support a declared third piece and respect its required zone' ;;
      'tutor-painter') printf '%s' 'the shared tutor must assemble Painter and mill only its target:' ;;
      'tutor-competing-combos') printf '%s' 'competing combos must follow the explicit priority order:' ;;
      'painter-protected-opponent') printf '%s' 'a ready line must precede tutoring and skip the protected player:' ;;
      'painter-suppressed') printf '%s' 'Painter without its color effect must not trigger the combo hook:' ;;
      'mana projection cycle cap') printf '%s' 'the cap must allow exactly twelve cycles and a final tap and payoff; a payoff beyond the cap must not start a partial plan' ;;
      'mana-basalt') printf '%s' 'unexpected mana-loop trace:; unexpected draws:; unexpected eliminated seats:; did not skip the protected opponent:' ;;
      'mana-freed') printf '%s' 'unexpected mana-loop trace:; unexpected draws:; unexpected eliminated seats:; did not skip the protected opponent:' ;;
      'mana-pemmin') printf '%s' 'unexpected mana-loop trace:; unexpected draws:; unexpected eliminated seats:; did not skip the protected opponent:' ;;
      'mana-mixed') printf '%s' 'unexpected mana-loop trace:; unexpected draws:; unexpected eliminated seats:; did not skip the protected opponent:' ;;
      'mana-repeat') printf '%s' 'unexpected mana-loop trace:; unexpected draws:; unexpected eliminated seats:; did not skip the protected opponent:' ;;
      'mana-basalt-neutral') printf '%s' 'unexpected mana-loop trace:; unexpected draws:; unexpected eliminated seats:; did not skip the protected opponent:' ;;
      'mana-grim-neutral') printf '%s' 'unexpected mana-loop trace:; unexpected draws:; unexpected eliminated seats:; did not skip the protected opponent:' ;;
      'mana-wrong-color') printf '%s' 'unexpected mana-loop trace:; unexpected draws:; unexpected eliminated seats:; did not skip the protected opponent:' ;;
      'mana-wrong-attachment') printf '%s' 'unexpected mana-loop trace:; unexpected draws:; unexpected eliminated seats:; did not skip the protected opponent:' ;;
      'mana-sick') printf '%s' 'unexpected mana-loop trace:; unexpected draws:; unexpected eliminated seats:; did not skip the protected opponent:' ;;
      'mana-taxed') printf '%s' 'unexpected mana-loop trace:; unexpected draws:; unexpected eliminated seats:; did not skip the protected opponent:' ;;
      'mana-interrupted') printf '%s' 'unexpected mana-loop trace:; unexpected draws:; unexpected eliminated seats:; did not skip the protected opponent:' ;;
      'mana-protected') printf '%s' 'unexpected mana-loop trace:; unexpected draws:; unexpected eliminated seats:; did not skip the protected opponent:' ;;
      'mana-prevented-damage') printf '%s' 'unexpected mana-loop trace:; unexpected draws:; unexpected eliminated seats:; did not skip the protected opponent:' ;;
      'mana-already-payable') printf '%s' 'unexpected mana-loop trace:; unexpected draws:; unexpected eliminated seats:; did not skip the protected opponent:' ;;
      'mana-wrong-phase') printf '%s' 'unexpected mana-loop trace:; unexpected draws:; unexpected eliminated seats:; did not skip the protected opponent:' ;;
      'mana-counter-cast') printf '%s' 'unexpected mana-loop trace:; unexpected draws:; unexpected eliminated seats:; did not skip the protected opponent:' ;;
      'mana-counter-charge') printf '%s' 'unexpected mana-loop trace:; unexpected draws:; unexpected eliminated seats:; did not skip the protected opponent:' ;;
      'mana-counter-disrupted') printf '%s' 'unexpected mana-loop trace:; unexpected draws:; unexpected eliminated seats:; did not skip the protected opponent:' ;;
      'mana-counter-aura') printf '%s' 'unexpected mana-loop trace:; unexpected draws:; unexpected eliminated seats:; did not skip the protected opponent:' ;;
      'mana-counter-forty') printf '%s' 'unexpected mana-loop trace:; unexpected draws:; unexpected eliminated seats:; did not skip the protected opponent:' ;;
      'mana-counter-over-cap') printf '%s' 'unexpected mana-loop trace:; unexpected draws:; unexpected eliminated seats:; did not skip the protected opponent:' ;;
      'mana-counter-no-receive') printf '%s' 'unexpected mana-loop trace:; unexpected draws:; unexpected eliminated seats:; did not skip the protected opponent:' ;;
      'mana-discount-artifact') printf '%s' 'unexpected mana-loop trace:; unexpected draws:; unexpected eliminated seats:; did not skip the protected opponent:' ;;
      'mana-discount-land') printf '%s' 'unexpected mana-loop trace:; unexpected draws:; unexpected eliminated seats:; did not skip the protected opponent:' ;;
      'mana-discount-not-land') printf '%s' 'unexpected mana-loop trace:; unexpected draws:; unexpected eliminated seats:; did not skip the protected opponent:' ;;
      'mana-discount-counter-cast') printf '%s' 'unexpected mana-loop trace:; unexpected draws:; unexpected eliminated seats:; did not skip the protected opponent:' ;;
      'mana-counter-irrelevant-reducer') printf '%s' 'unexpected mana-loop trace:; unexpected draws:; unexpected eliminated seats:; did not skip the protected opponent:' ;;
      'mana-activation-irrelevant-tax') printf '%s' 'unexpected mana-loop trace:; unexpected draws:; unexpected eliminated seats:; did not skip the protected opponent:' ;;
      'mana-counter-thorn') printf '%s' 'unexpected mana-loop trace:; unexpected eliminated seats:' ;;
      'mana-counter-flat-tax') printf '%s' 'unexpected mana-loop trace:; unexpected eliminated seats:' ;;
      'mana-counter-cast-taxed') printf '%s' 'unexpected mana-loop trace:; unexpected draws:; unexpected eliminated seats:; did not skip the protected opponent:' ;;
      'mana-counter-untap-unpayable') printf '%s' 'unexpected mana-loop trace:; unexpected draws:; unexpected eliminated seats:; did not skip the protected opponent:' ;;
      'starting-toph') printf '%s' 'unexpected mana-loop trace:; unexpected draws:; unexpected eliminated seats:; did not skip the protected opponent:' ;;
      'assembly-basalt') printf '%s' 'unexpected assembly trace:; deployment didn'\''t stick:; wrong attachment:; unexpected library size:' ;;
      'assembly-aura') printf '%s' 'unexpected assembly trace:; deployment didn'\''t stick:; wrong attachment:; unexpected library size:' ;;
      'assembly-freed') printf '%s' 'unexpected assembly trace:; deployment didn'\''t stick:; wrong attachment:; unexpected library size:' ;;
      'assembly-tutor') printf '%s' 'unexpected assembly trace:; deployment didn'\''t stick:; wrong attachment:; unexpected library size:' ;;
      'assembly-pre-untap') printf '%s' 'unexpected assembly trace:; deployment didn'\''t stick:; wrong attachment:; unexpected library size:' ;;
      'assembly-illegal-aura') printf '%s' 'unexpected assembly trace:; deployment didn'\''t stick:; wrong attachment:; unexpected library size:' ;;
      'assembly-no-tutor') printf '%s' 'unexpected assembly trace:; deployment didn'\''t stick:; wrong attachment:; unexpected library size:' ;;
      'assembly-unpayable') printf '%s' 'unexpected assembly trace:; deployment didn'\''t stick:; wrong attachment:; unexpected library size:' ;;
      'assembly-rule-of-law') printf '%s' 'unexpected assembly trace:; deployment didn'\''t stick:; wrong attachment:; unexpected library size:' ;;
      'assembly-restricted-tutor') printf '%s' 'unexpected assembly trace:; deployment didn'\''t stick:; wrong attachment:; unexpected library size:' ;;
      'assembly-engine-from-producer') printf '%s' 'Monolith alone must tutor for Gadgeteer rather than Ballista:' ;;
      'assembly-engine-from-reducer') printf '%s' 'Gadgeteer alone must tutor for and deploy Monolith rather than search for Ballista:' ;;
      'assembly-engine-deploy-reducer') printf '%s' 'a castable reducer can advance setup without a producer or payoff:' ;;
      'assembly-engine-unpayable-tutor') printf '%s' 'an eligible engine target must not bypass the tutor'\''s black mana cost:' ;;
      'assembly-engine-multiple-supports') printf '%s' 'an anchored engine can find one of two missing supports before its payoff:' ;;
      'assembly-engine-reviewed-tutor') printf '%s' 'a ready reviewed tutor must beat an early engine search:' ;;
      'assembly-engine-fabricate') printf '%s' 'Fabricate must choose the missing artifact over other artifacts and put it into hand:' ;;
      'assembly-engine-worldly') printf '%s' 'Worldly Tutor must put the missing creature on top, not into hand:' ;;
      'assembly-fabricate-wrong-type') printf '%s' 'Fabricate must not offer to find a nonartifact Aura:' ;;
      'assembly-worldly-wrong-type') printf '%s' 'Worldly Tutor must not offer to find a noncreature artifact:' ;;
      'assembly-fabricate-restricted') printf '%s' 'Fabricate must not select Monolith when Forge excludes it from the search:' ;;
      'assembly-seed-fabricate') printf '%s' 'Fabricate must seed the producer over the artifact payoff:' ;;
      'assembly-seed-worldly') printf '%s' 'Worldly Tutor must seed a creature support when it can'\''t find the producer:' ;;
      'assembly-seed-restricted') printf '%s' 'a restricted search must take an offered seed rather than the unavailable producer:' ;;
      'assembly-engine-payoff-only') printf '%s' 'a payoff in hand must not be cast or prevent seeding the engine:' ;;
      'assembly-seed-no-legal-target') printf '%s' 'a tutor that can only find the payoff must stay stock:' ;;
      'assembly-seed-finish-priority') printf '%s' 'a later recipe that can finish must beat a first-piece search:' ;;
      'assembly-retain-edict') printf '%s' 'the stock player must lose the reducer in the reference position:; the pilot must satisfy the edict without breaking the engine:' ;;
      'assembly-retain-forced') printf '%s' 'a forced loss must still move Gadgeteer and identify the resolving spell:' ;;
      'assembly-retain-contested-attack') printf '%s' 'keep the blockable reducer back but let the flier deal combat damage:' ;;
      'assembly-retain-unblocked-attack') printf '%s' 'leave an unblocked attack by the reducer to stock:' ;;
      'assembly-retain-required-attack') printf '%s' 'obey a forced attack even if the reducer dies in combat:' ;;
      'retention-counter-payoff-in-hand') printf '%s' 'do not expose the counter payoff in an underfunded stock cast:' ;;
      'retention-counter-payoff-on-board') printf '%s' 'do not spend the payoff'\''s last counter on an incidental target:' ;;
      'retention-persist-block') printf '%s' 'take nonlethal damage rather than trading a component in combat:' ;;
      'retention-persist-block-lethal') printf '%s' 'keep a necessary survival block and report the resulting persist-piece exit:' ;;
      'retention-persist-block-forced') printf '%s' 'Lure must still force Giada to block even when the attack is not lethal:' ;;
      'retention-recast-save-top') printf '%s' 'respond to real removal with the free-recast Top'\''s native tuck:' ;;
      'retention-recast-tapped-top') printf '%s' 'a tapped Top cannot respond; report the real recast-piece exit:' ;;
      'assembly-recover-emry') printf '%s' 'must really cast Monolith through Forge'\''s permission:' ;;
      'assembly-recover-silas') printf '%s' 'must really cast Monolith through Forge'\''s permission:' ;;
      'assembly-recover-witness') printf '%s' 'Witness must return the actual engine piece to hand:' ;;
      'assembly-recover-gadgeteer-payoff') printf '%s' 'Witness must recover Gadgeteer, enabling the engine to fund lethal Ballista damage:' ;;
      'assembly-recover-ruins') printf '%s' 'Academy Ruins must put Monolith on top rather than draw or deploy it:' ;;
      'assembly-recover-ruins-upkeep') printf '%s' 'Academy Ruins must recover Monolith in time for the draw that turn:' ;;
      'assembly-recover-ruins-upkeep-unpayable') printf '%s' 'without blue mana the normal draw must still happen and Monolith must stay buried:' ;;
      'assembly-recover-unpayable') printf '%s' 'without blue mana the pilot must neither activate Ruins nor try to tutor for a buried card:' ;;
      'recast-forge') printf '%s' 'unexpected recast trace:; unexpected library size:' ;;
      'recast-forge-cast-triggers') printf '%s' 'unexpected recast trace:; unexpected library size:' ;;
      'recast-forge-triggered-draw') printf '%s' 'unexpected recast trace:; unexpected library size:' ;;
      'recast-future') printf '%s' 'unexpected recast trace:; unexpected library size:' ;;
      'recast-reconfigure') printf '%s' 'unexpected recast trace:; unexpected library size:' ;;
      'recast-immortal-sun') printf '%s' 'unexpected recast trace:; unexpected library size:' ;;
      'recast-mechanaut') printf '%s' 'unexpected recast trace:; unexpected library size:' ;;
      'recast-countered') printf '%s' 'unexpected recast trace:; unexpected library size:' ;;
      'recast-offer-only') printf '%s' 'unexpected recast trace:; unexpected library size:' ;;
      'recast-no-return') printf '%s' 'unexpected recast trace:; unexpected library size:' ;;
      'recast-not-permission') printf '%s' 'unexpected recast trace:; unexpected library size:' ;;
      'recast-no-permission') printf '%s' 'unexpected recast trace:; unexpected library size:' ;;
      'recast-tax') printf '%s' 'unexpected recast trace:; unexpected library size:' ;;
      'recast-rule-of-law') printf '%s' 'unexpected recast trace:; unexpected library size:' ;;
      'recast-short-library') printf '%s' 'unexpected recast trace:; unexpected library size:' ;;
      'starting-jan') printf '%s' 'unexpected recast trace:; unexpected library size:' ;;
      'starting-muad') printf '%s' 'unexpected recast trace:; unexpected library size:' ;;
      'starting-vraska') printf '%s' 'unexpected recast trace:; unexpected library size:' ;;
      'recast-life-payoff') printf '%s' 'six native recasts must fund one resolved opponent elimination:' ;;
      'recast-life-pod') printf '%s' 'sixteen native recasts must fund a Forge-credited pod win:' ;;
      'recast-life-assembly') printf '%s' 'assemble the three cards from hand and finish with a native pod win:' ;;
      'recast-life-no-reserve') printf '%s' 'no guided payment or activation when the line cannot reach its payoff:' ;;
      'recast-life-short-library') printf '%s' 'no guided payment or activation when the line cannot reach its payoff:' ;;
      'recast-life-no-gain') printf '%s' 'no guided payment or activation when the line cannot reach its payoff:' ;;
      'recast-life-no-lethal-target') printf '%s' 'no guided payment or activation when the line cannot reach its payoff:' ;;
      'recast-life-tutor-for-citadel') printf '%s' 'with Top in hand, Grim Tutor must find Citadel and lose three life:' ;;
      'recast-life-tutor-for-top') printf '%s' 'with Citadel in hand, Demonic Tutor must find Top before Reservoir:' ;;
      'recast-life-tutor-reservoir-for-top') printf '%s' 'with Reservoir alone, Demonic Tutor must find Top over Citadel:' ;;
      'recast-life-tutor-to-win') printf '%s' 'tutor for the final piece and convert it into a Forge-credited pod win:' ;;
      'recast-life-tutor-low-life') printf '%s' 'leave the tutor choice to stock without life headroom or a visible piece:' ;;
      'recast-life-tutor-no-anchor') printf '%s' 'leave the tutor choice to stock without life headroom or a visible piece:' ;;
      'recast-life-hold-top') printf '%s' 'stock tucks Top in response to its own look and Orb mills it on untap:; hold Top through the end step and let Citadel complete the Forge-credited pod win:' ;;
      'recast-life-save-top') printf '%s' 'preserve Top with its native ability in response to Disenchant: stock=' ;;
      'recast-life-keep-reservoir') printf '%s' 'stock discards Reservoir at cleanup with Top and Citadel on board:; keeping Reservoir through cleanup must allow the native pod win on the next turn:' ;;
      'recast-life-forced-cleanup') printf '%s' 'keep as many pieces as possible and still discard down to two:' ;;
      'recast-free-top-finds-discount') printf '%s' 'draw the revealed discount for a free recast line at the next draw:' ;;
      'recast-life-top-finds-reservoir') printf '%s' 'draw the piece seen by Top and use Grim Tutor for the other, without tucking Top:' ;;
      'persist-unicorn') printf '%s' 'must recur the same creature and mill the pod without fabricating a win:' ;;
      'persist-giada') printf '%s' 'must recur the same creature and mill the pod without fabricating a win:' ;;
      'persist-ranger') printf '%s' 'must recur the same creature and mill the pod without fabricating a win:' ;;
      'persist-assembly') printf '%s' 'must recur the same creature and mill the pod without fabricating a win:' ;;
      'persist-exile') printf '%s' 'must not attempt a blocked cycle:' ;;
      'persist-no-support') printf '%s' 'must not attempt a blocked cycle:' ;;
      'persist-locked') printf '%s' 'must not attempt a blocked cycle:' ;;
      'persist-giada-unrelated-replacement') printf '%s' 'a replacement that only affects Blightsteel must not block deploying or using Altar:' ;;
      'persist-giada-marked') printf '%s' 'do not spend an assembled creature that cannot persist with a -1/-1 counter:' ;;
      'persist-giada-paragon') printf '%s' 'cast the outlet from the graveyard, deploy Shepherd, and win through native damage:' ;;
      'persist-giada-paragon-blocked') printf '%s' 'a native permission cannot bypass Cage or deploy Shepherd without the outlet:' ;;
      'persist-giada-death-trigger') printf '%s' 'an unrelated death trigger must not stop Giada from milling all three libraries:' ;;
      'persist-giada-stolen-return') printf '%s' 'a real theft effect mills once without proving a persist return:' ;;
      'persist-disrupted') printf '%s' 'losing counter support before persist returns must leave the creature unable to repeat:' ;;
      'persist-enlightened') printf '%s' 'must find the allowed combo piece and put it on top:' ;;
      'persist-worldly') printf '%s' 'must find the allowed combo piece and put it on top:' ;;
      'persist-vampiric') printf '%s' 'must find the allowed combo piece and put it on top:' ;;
      'persist-command') printf '%s' 'must find the allowed combo piece and put it on top:' ;;
      'persist-tutor-wrong-type') printf '%s' 'must not offer a guided search:' ;;
      'persist-tutor-exiled') printf '%s' 'must not offer a guided search:' ;;
      'persist-draw-early') printf '%s' 'with only Giada available, prioritize the Ring before choosing an outlet:' ;;
      'persist-draw-complete-first') printf '%s' 'find a payable, exact finishing target over the draw engine:' ;;
      'persist-draw-covered') printf '%s' 'keep direct searches when payable tutors can cover both missing pieces:' ;;
      'persist-draw-tutor') printf '%s' 'spend the native tutor on draw access, not a second outlet with the same missing creature:' ;;
      'persist-draw-fair') printf '%s' 'pay and sacrifice Fair to put the draw source in hand without an extra outlet search:' ;;
      'persist-draw-no-source') printf '%s' 'do not plan a draw-engine search when the submitted deck lacks that card:' ;;
      'persist-draw-two-pieces') printf '%s' 'draw both outstanding pieces with one native Ring activation, assemble, and win:' ;;
      'persist-draw-win') printf '%s' 'cast Ring, draw Shepherd, and win through native persist damage:' ;;
      'persist-draw-blocked') printf '%s' 'do not try a prohibited draw activation:' ;;
      'persist-draw-miss') printf '%s' 'use the same action before seeing the draw, and do not claim a miss found Shepherd:' ;;
      'persist-draw-exact-tutor') printf '%s' 'prefer a legal exact tutor to a blind draw, then draw the tutored card normally:' ;;
      'assembly-ponder-payoff') printf '%s' 'draw the missing engine with Ponder and resolve lethal Ballista damage in the same main phase:' ;;
      'assembly-scry-recast') printf '%s' 'keep the revealed permission in the native scry, draw and cast it, then resolve a recast:' ;;
      'assembly-passive-draw') printf '%s' 'while missing Shepherd, spend the available mana on repeatable draw rather than Serra:' ;;
      'persist-draw-end-step') printf '%s' 'must use the legal native instant before the draw:' ;;
      'persist-draw-upkeep') printf '%s' 'must use the legal native instant before the draw:' ;;
      'persist-draw-reserved') printf '%s' 'keep the selected top card through the turn change and optional Land Tax search:' ;;
      'persist-draw-other-end') printf '%s' 'do not begin a guided search on an end step with another opponent still to act:' ;;
      'persist-draw-sorcery-upkeep') printf '%s' 'an exact target does not make a sorcery tutor legal at upkeep:' ;;
      'native-search-mana') printf '%s' 'use the native Trophy Mage search to start the mana engine and win:' ;;
      'native-search-recast') printf '%s' 'put the legal Top onto the battlefield with Whir and resolve a recast cycle:' ;;
      'native-search-persist') printf '%s' 'turn an already stacked tutor into a Ring draw, then assemble and win:' ;;
      'native-search-no-zero-payoff') printf '%s' 'do not steer a battlefield search toward an unfunded X-cost payoff:' ;;
      'coordinator-persist-tutor-to-payoff') printf '%s' 'draw the tutored outlet next turn, deploy it, and mill the pod with real persist cycles:' ;;
      'coordinator-switch-after-persist') printf '%s' 'finish resolving disruption, release persist, then tutor and fund a lethal Ballista pod win:' ;;
      'coordinator-legal-persist-tutor') printf '%s' 'resolve the payable persist tutor instead of waiting for two unpayable recast spells:' ;;
      'coordinator-legal-recast-tutor') printf '%s' 'resolve the payable recast tutor when Ruins can'\''t pay for recovery:' ;;
      'coordinator-legal-mana-payoff') printf '%s' 'fund Ballista for all opponents instead of waiting for a tapped Top:' ;;
      'partial-recast-fabricate') printf '%s' 'Fabricate must seed Top, then legally deploy it before either partner is available:' ;;
      'partial-recast-enlightened') printf '%s' 'Enlightened Tutor must advance the recast line without its discount and leave Forge on top:' ;;
      'partial-persist-station') printf '%s' 'must find the outlet before Shepherd and deploy Giada only if she can be paid for:' ;;
      'partial-persist-commander-tax') printf '%s' 'must find the outlet before Shepherd and deploy Giada only if she can be paid for:' ;;
      'persist-inventors-fair') printf '%s' 'Fair must find the outlet only if four other mana can pay for its tap-and-sacrifice ability:' ;;
      'persist-inventors-fair-short') printf '%s' 'Fair must find the outlet only if four other mana can pay for its tap-and-sacrifice ability:' ;;
      'recast-saga-seed') printf '%s' 'the native Saga chapter must seed Top rather than a stock artifact:' ;;
      'coordinator-recover-engine-and-payoff') printf '%s' 'recover both missing cards via distinct legal actions and resolve the native payoff that phase:' ;;
      'mana-counter-untap-mill') printf '%s' 'fund only a safe elimination through real untap triggers, without milling the last card:' ;;
      'coordinator-recover-payoff-witness') printf '%s' 'recover the missing payoff instead of spending priority on the competing tutor:' ;;
      'coordinator-recover-payoff-ruins') printf '%s' 'put the payoff on top at upkeep, draw it and fund lethal damage that turn:' ;;
      'coordinator-recover-payoff-emry') printf '%s' 'cast the payoff from its graveyard with funded X, not zero:' ;;
      'coordinator-recover-payoff-silas') printf '%s' 'cast the payoff from its graveyard with funded X, not zero:' ;;
      'coordinator-recover-payoff-fixed') printf '%s' 'recast a fixed-cost payoff and resolve its native draw:' ;;
      'coordinator-recover-payoff-blocked') printf '%s' 'prefer a legal alternate when a graveyard effect cannot target the payoff:' ;;
      'mana-counter-funded-pod') printf '%s' 'score the native win using existing counters even with the producer tapped:' ;;
      'mana-counter-full-life-pod') printf '%s' 'must fund all three 40-life opponents in one X cast and resolve every shot:' ;;
      'mana-counter-low-yield-pod') printf '%s' 'must fund all three 40-life opponents in one X cast and resolve every shot:' ;;
      'mana-counter-bloom-freed-pod') printf '%s' 'attach Freed from the Real to Bloom Tender, fund a Ballista pod win, and stop if the aura is removed during untap' ;;
      'mana-counter-bloom-pemmin-pod') printf '%s' 'attach Pemmin'\''s Aura to Bloom Tender, fund a Ballista pod win, and stop if the aura is removed during untap' ;;
      'coordinator-mana-tutor-chain') printf '%s' 'two different legal tutors must find engine and payoff in the same main phase:' ;;
      'coordinator-recast-tutor-chain') printf '%s' 'two different legal tutors must assemble recast and resolve its native payoff:' ;;
      'persist-damage-full-pod') printf '%s' 'the persist route must finish a full-life pod in one turn, not stop after one elimination:' ;;
      'recast-free-reservoir-pod') printf '%s' 'tutor for the missing engine piece, deploy Reservoir, and finish a full-life pod:' ;;
      'recast-free-reservoir-missing') printf '%s' 'a missing Reservoir should permit bounded draw, not a payoff claim:' ;;
      'coordinator-mana-execution-chain') printf '%s' 'expected native payoff evidence:; one recipe'\''s attempt must not lock out another legal payoff in the same main phase:' ;;
      'sac-drain-recipe-coverage') printf '%s' 'match all sacrifice-drain pieces from the submitted mainboard only:' ;;
      'sac-drain-assembly') printf '%s' 'assemble from hand, replace sacrificed fodder, and win via native drain:' ;;
      'sac-drain-hapatra') printf '%s' 'replace the fodder twice and stop with one card left:' ;;
      'sac-drain-nest') printf '%s' 'replace the fodder twice and stop with one card left:' ;;
      'sac-drain-defenses') printf '%s' 'replace the fodder twice and stop with one card left:' ;;
      'sac-drain-bastion') printf '%s' 'replace the fodder twice and stop with one card left:' ;;
      'sac-drain-bastion-nest') printf '%s' 'replace the fodder twice and stop with one card left:' ;;
      'sac-drain-bastion-defenses') printf '%s' 'replace the fodder twice and stop with one card left:' ;;
      'sac-drain-auntie') printf '%s' 'replace the fodder twice and stop with one card left:' ;;
      'sac-drain-target-spent') printf '%s' 'stop with a surviving replacement token when no more legal counter targets exist:' ;;
      'sac-drain-disrupted') printf '%s' 'drain from the death, but do not claim a draw or repeat when the target is removed:' ;;
      'sac-drain-no-fodder') printf '%s' 'do not guide a blocked cycle:' ;;
      'sac-drain-illegal-target') printf '%s' 'do not guide a blocked cycle:' ;;
      'sac-drain-no-life') printf '%s' 'do not guide a blocked cycle:' ;;
      'sac-drain-no-gain') printf '%s' 'do not guide a blocked cycle:' ;;
      'sac-drain-graveyard-replacement') printf '%s' 'do not guide a blocked cycle:' ;;
      'native-life-feedback') printf '%s' 'native triggers must produce a Forge win:' ;;
      'native-copy-drain') printf '%s' 'native triggers must produce a Forge win:' ;;
      'native-draw-damage') printf '%s' 'native triggers must produce a Forge win:' ;;
      'native-treasure-win') printf '%s' 'native triggers must produce a Forge win:' ;;
      'native-counter-turn') printf '%s' 'begin-combat counters must fund two successive extra turns:' ;;
      'native-staff-defenders') printf '%s' 'resolve two net-positive Staff cycles, then draw:' ;;
      'native-staff-elves') printf '%s' 'resolve two net-positive Staff cycles, then draw:' ;;
      'native-blink-mana') printf '%s' 'demonstrate net mana and return all pieces twice:' ;;
      'native-flicker-mana') printf '%s' 'demonstrate net mana and return all pieces twice:' ;;
      'native-upkeep-recur') printf '%s' 'native upkeep, paid graveyard return, and land replay must repeat across extra turns:' ;;
      'native-grave-drain') printf '%s' 'spend the generated Treasure to legally recast Gravecrawler, then drain the pod:' ;;
      'native-tap-treasure') printf '%s' 'tap the artifact Dwarf, create a native Treasure, and untap the Dwarf five times:' ;;
      'native-combat-mana') printf '%s' 'successful Sword hits must fund repeated postcombat Assaults and native lethal combat:' ;;
      'native-ripple-combat') printf '%s' 'resolve revealed Ripple casts, then deal real Rat combat damage with Ashcoat'\''s pump:' ;;
      'native-clone-damage') printf '%s' 'both original and copy deal tripled native damage without steering random opponents:' ;;
      'native-token-combat') printf '%s' 'repeat the Twin and exert cycle into lethal native combat:' ;;
      'native-token-mana') printf '%s' 'reinvest Echoes mana in hasty Cadets, then resolve lethal native attack triggers:' ;;
      'native-land-replay') printf '%s' 'sacrifice and replay Chasm on consecutive turns without paying life:' ;;
      'native-escape-storm') printf '%s' 'escape the Petal, refill with self-mill, and empty an opposing library:' ;;
      'native-evolve-drain') printf '%s' 'respond to evolve and the waiting Squirrel triggers, then drain the pod:' ;;
      'native-etb-persist') printf '%s' 'repeat the exact native return sequence without inventing a win:' ;;
      'native-etb-blink') printf '%s' 'repeat the exact native return sequence without inventing a win:' ;;
      'native-copy-twinflame') printf '%s' 'respond to the starter and resolve three or more legal copies:; convert hasty spell-copy tokens into a native combat win:' ;;
      'native-copy-flicker') printf '%s' 'respond to the starter and resolve three or more legal copies:' ;;
      'native-copy-epiphany') printf '%s' 'respond to the starter and resolve three or more legal copies:' ;;
      'native-persist-damage') printf '%s' 'return the Angel, untap Station, and resolve lethal native damage:' ;;
      'native-persist-damage-disrupted') printf '%s' 'do not repeat after Giada is removed before persist returns the Angel:' ;;
      'native-life-blocked') printf '%s' 'do not start if the payoff is blocked:' ;;
      'native-treasure-short') printf '%s' 'do not start if the payoff is blocked:' ;;
      'native-staff-neutral') printf '%s' 'do not start if the payoff is blocked:' ;;
      'native-evolve-one-fodder') printf '%s' 'do not start if the payoff is blocked:' ;;
      'native-copy-short-mana') printf '%s' 'do not start if the payoff is blocked:' ;;
      'native-grave-blocked') printf '%s' 'do not start if the payoff is blocked:' ;;
      'shared recipe coverage and zone eligibility') printf '%s' 'coverage must separate built-ins from matching recipes:; a built-in alone does not admit a supplied TSV; recast pieces must be in the mainboard; coverage must accept a persist support commander; coverage must not accept the recur target in the command zone; coverage must accept a mana support commander' ;;
      'return swing holds back for visible lethality, preserves kills and forced attacks, and values an untapped tax') printf '%s' 'return-swing holdbacks match the injected attack probe expected holdback set' ;;
      'blocker-first casts a funded blocker under a spell cap and preserves stock where it cannot improve survival') printf '%s' 'stock should spend its only spell on removal:; a payable blocker covering multiple swings must resolve before removal:; blocker check must leave the stock play alone for' ;;
      'stock-first Giada leaves speculative setup, development, and attacks to stock') printf '%s' 'stock-first must leave the tutor alone where v45 directs it to the Ring:; Angel development must not be displaced by combo setup:; Giada and the other Angel must attack when the combo isn'\''t in reach:' ;;
      'stock-first Giada executes, checks table lethality, and stops on disruption') printf '%s' 'the assembled damage line must actually win the table:; take a funded single cast into a table win:; don'\''t override deployment if the outlet'\''s activation is prohibited:; don'\''t start shooting when one opponent can'\''t be targeted:; after losing support, verify the interrupted cycle and return to stock:' ;;
      'stock-first Giada re-casts a taxed commander only for a funded, legal finish') printf '%s' 're-cast the taxed commander before spending on the outlet and finish:; two individually payable spells may still compete for mana; leave the Angel play to stock:; do not re-cast the commander for a disabled outlet:' ;;
      'stock-first Giada only guides a funded, exact pre-draw tutor') printf '%s' 'don'\''t redirect a tutor without mana left to deploy the outlet:; follow the exact tutor with the normal draw, real cast, and table win:; if Forge can'\''t reveal the target, fall back instead of choosing a different combo search:' ;;
      'stock-first Giada guides a paid Inventors'\'' Fair search only toward an available finish') printf '%s' 'redirect a paid native search into the available finish, without offering another action:; keep Forge'\''s target when an opponent or the outlet is protected:; keep the Angel target when the paid search leaves too little mana for the taxed commander:' ;;
      'stock-first Vraska delegates draw-only and partial lines, resolves a funded Reservoir finish') printf '%s' 'stock-first must leave a draw-only engine to stock instead of forcing the old loop:; a restriction observation must not offer a recast:; one payable Reservoir cast must lead to three resolved eliminations:; enough cards for one shot is not a table win:; do not start recasting when one opponent can'\''t be shot:; the recast must stop if Forge counters the first Top cast:' ;;
      'standalone Reservoir lets stock answer threats, then finishes on a payable last piece') printf '%s' 'a matching draw-only recipe must keep the mixed play style:; a terminal-only recipe augments stock development without a TSV strategy flag:; leave the payable sweeper to stock and survive the attack:; take over at the last payable cast, without requiring that a tutor found it:; don'\''t offer the last piece when its discounted cost still isn'\''t payable:' ;;
      'recast development guides paid searches for permission before a reachable payoff, respects paid X and native recovery') printf '%s' 'a paid early search must put the permission into play without chasing a premature payoff:; preserve stock'\''s native recovery and cast of the permission:; a paid search may take the payoff when the last support is already held:; guide an already-paid X=4 Whir to the permission without choosing the payoff:; don'\''t take a four-mana permission from a paid X=1 search:' ;;
      'stock-first Vraska converts exact hand and pre-draw searches, leaves partial or disrupted lines to Forge') printf '%s' 'guide, deploy, and finish after tutoring for the last missing; carry the previous-end-step search into the natural draw:; don'\''t guide a search without both payments:; don'\''t search when the remaining draws won'\''t fund the table:; leave a two-piece search to stock:; leave selection to stock if a response breaks the line:' ;;
      'free recast assembles through visible Top, Emry, Sevinne, and Whir with native checks') printf '%s' 'Emry must recover the missing Forge, not a decoy:; Whir must select Top from the legal search choices:; don'\''t play an unseen Top:; don'\''t offer unpayable, untargetable, or tapped Emry recovery:; Sevinne cannot return a four-mana Forge:; if a response breaks the engine, leave Whir'\''s choice to Forge:; Improvise cannot pay Whir'\''s blue pips:; aggressive assembly may create a draw engine; stock-first needs a funded finish:' ;;
      'staged recast funds recovery or Whir before Forge, protects Top, and delegates short or broken finishes') printf '%s' 'must access the reducer before spending the mana on Forge:; must acquire the reducer, not a decoy:; stock-first must leave a route that is short by one mana to Forge:; don'\''t steer the search or cast the queued Forge after the payoff is removed:' ;;
      'free recast promotes a funded payoff after scouting or searches before it, and stops on short or broken finishes') printf '%s' 'must install a funded payoff ahead of further scouting without resetting the turn budget:; expect one native tutor for the payoff before deployment:; a tutor that can'\''t also fund Reservoir must not replace the first draw:; seeing Reservoir isn'\''t a funded finish if the draw budget won'\''t reach lethal:; do not steer or cast the payoff when the engine is removed during the handoff:' ;;
      'stock-first Thrasios delegates speculative tutors and native recovery, resolves funded Ballista and Oracle finishes') printf '%s' 'don'\''t steer tutors from a partial mana engine:; stock-first Ballista must finish all three opponents:; don'\''t spend combo mana for a partial Ballista elimination:; losing the Aura during untap must stop the Ballista takeover:; answer only the paid Oracle'\''s own trigger and confirm the win:; leave interrupted or unfunded Oracle setups to stock:; resolve Witness using stock'\''s chosen target instead of redirecting an unready combo:; allow Silas to attack but let stock choose its native cast permission:' ;;
      'stock-first Thrasios selects funded last pieces and leaves blocked, short, or failed searches to Forge') printf '%s' 'complete an installed engine by tutoring for Ballista and win the table:; don'\''t tutor for a partial Ballista payoff:; delegate a search if Forge does not reveal the exact target:; revalidate the installed engine after interaction while the tutor is on the stack:; pay for the last support separately from the producer, deploy it, and finish:; don'\''t tutor when paying for it would use the producer or leave no way to deploy the target:; follow the exact Worldly Tutor through the natural draw into a win:; search for and legally attach the last missing untap Aura:; tutor for the missing Oracle, cast both spells, and confirm the Forge win:; don'\''t spend the basic mana Oracle and Consultation need on the search itself:' ;;
    *) : ;;
  esac
}

# Terminal capability per fixture, from the frozen launcher's actual
# assertions in tools/forge-pilot/PilotFixtures.java: a fixture claims a
# terminal pod outcome only when its assertions require a Forge-credited
# focal win (Position.focalWin / oracleWin, including via requireRecastFinish
# and the guarded twinflame check). Every other fixture is bounded progress
# or a negative control and stays nonterminal. This finite mapping is kept in
# step with the launcher by packages/simulation's forgePilotRunner tests;
# classification never reads win/draw words out of the expected text.
terminal_for() { # $1 = fixture name -> "yes" only for assertion-backed pod-win claims
  case "$1" in
      'oracle-consultation (focal seat 1)') terminal=yes ;;
      'oracle-consultation (focal seat 2)') terminal=yes ;;
      'oracle-consultation (focal seat 3)') terminal=yes ;;
      'oracle-consultation (focal seat 4)') terminal=yes ;;
      'tutor-for-oracle') terminal=yes ;;
      'tutor-for-consultation') terminal=yes ;;
      'tutor-both-pieces') terminal=yes ;;
      'persist-giada-paragon') terminal=yes ;;
      'persist-draw-two-pieces') terminal=yes ;;
      'persist-draw-win') terminal=yes ;;
      'assembly-ponder-payoff') terminal=yes ;;
      'native-search-mana') terminal=yes ;;
      'native-search-persist') terminal=yes ;;
      'coordinator-switch-after-persist') terminal=yes ;;
      'coordinator-legal-mana-payoff') terminal=yes ;;
      'coordinator-recover-engine-and-payoff') terminal=yes ;;
      'mana-counter-funded-pod') terminal=yes ;;
      'mana-counter-full-life-pod') terminal=yes ;;
      'mana-counter-low-yield-pod') terminal=yes ;;
      'mana-counter-bloom-freed-pod') terminal=yes ;;
      'mana-counter-bloom-pemmin-pod') terminal=yes ;;
      'coordinator-mana-tutor-chain') terminal=yes ;;
      'coordinator-recast-tutor-chain') terminal=yes ;;
      'persist-damage-full-pod') terminal=yes ;;
      'recast-free-reservoir-pod') terminal=yes ;;
      'coordinator-mana-execution-chain') terminal=yes ;;
      'recast-life-pod') terminal=yes ;;
      'recast-life-assembly') terminal=yes ;;
      'recast-life-tutor-to-win') terminal=yes ;;
      'recast-life-hold-top') terminal=yes ;;
      'recast-life-keep-reservoir') terminal=yes ;;
      'sac-drain-assembly') terminal=yes ;;
      'native-life-feedback') terminal=yes ;;
      'native-copy-drain') terminal=yes ;;
      'native-draw-damage') terminal=yes ;;
      'native-treasure-win') terminal=yes ;;
      'native-grave-drain') terminal=yes ;;
      'native-combat-mana') terminal=yes ;;
      'native-token-combat') terminal=yes ;;
      'native-token-mana') terminal=yes ;;
      'native-evolve-drain') terminal=yes ;;
      'native-copy-twinflame') terminal=yes ;;
      'native-persist-damage') terminal=yes ;;
      'stock-first Giada executes, checks table lethality, and stops on disruption') terminal=yes ;;
      'stock-first Giada re-casts a taxed commander only for a funded, legal finish') terminal=yes ;;
      'stock-first Giada only guides a funded, exact pre-draw tutor') terminal=yes ;;
      'stock-first Giada guides a paid Inventors'\'' Fair search only toward an available finish') terminal=yes ;;
      'stock-first Vraska delegates draw-only and partial lines, resolves a funded Reservoir finish') terminal=yes ;;
      'standalone Reservoir lets stock answer threats, then finishes on a payable last piece') terminal=yes ;;
      'recast development guides paid searches for permission before a reachable payoff, respects paid X and native recovery') terminal=yes ;;
      'stock-first Vraska converts exact hand and pre-draw searches, leaves partial or disrupted lines to Forge') terminal=yes ;;
      'free recast assembles through visible Top, Emry, Sevinne, and Whir with native checks') terminal=yes ;;
      'staged recast funds recovery or Whir before Forge, protects Top, and delegates short or broken finishes') terminal=yes ;;
      'free recast promotes a funded payoff after scouting or searches before it, and stops on short or broken finishes') terminal=yes ;;
      'stock-first Thrasios delegates speculative tutors and native recovery, resolves funded Ballista and Oracle finishes') terminal=yes ;;
      'stock-first Thrasios selects funded last pieces and leaves blocked, short, or failed searches to Forge') terminal=yes ;;
      *) terminal=no ;;
  esac
  printf '%s\n' "$terminal"
}

group_catalog() { # $1 = group -> ordered fixture names, one per line
  case "$1" in
    all) cat <<'CATALOG_DEFAULT'
oracle-consultation (focal seat 1)
oracle-consultation (focal seat 2)
oracle-consultation (focal seat 3)
oracle-consultation (focal seat 4)
missing-piece
missing-black-mana
wrong-phase
spell-limit
trigger-suppressed
stock fallback
stock control (Oracle win: false)
tutor-for-oracle
tutor-for-consultation
tutor-for-later
tutor-both-pieces
tutor-neither-piece
tutor-no-search
tutor-unpayable
tutor-wrong-phase
tutor-short-library
tutor-restricted-search
explicit plan eligibility and three-piece assembly
tutor-painter
tutor-competing-combos
painter-protected-opponent
painter-suppressed
mana projection cycle cap
mana-basalt
mana-freed
mana-pemmin
mana-mixed
mana-repeat
mana-basalt-neutral
mana-grim-neutral
mana-wrong-color
mana-wrong-attachment
mana-sick
mana-taxed
mana-interrupted
mana-protected
mana-prevented-damage
mana-already-payable
mana-wrong-phase
mana-counter-cast
mana-counter-charge
mana-counter-disrupted
mana-counter-aura
mana-counter-forty
mana-counter-over-cap
mana-counter-no-receive
mana-discount-artifact
mana-discount-land
mana-discount-not-land
mana-discount-counter-cast
mana-counter-irrelevant-reducer
mana-activation-irrelevant-tax
mana-counter-thorn
mana-counter-flat-tax
mana-counter-cast-taxed
mana-counter-untap-unpayable
starting-toph
assembly-basalt
assembly-aura
assembly-freed
assembly-tutor
assembly-pre-untap
assembly-illegal-aura
assembly-no-tutor
assembly-unpayable
assembly-rule-of-law
assembly-restricted-tutor
assembly-engine-from-producer
assembly-engine-from-reducer
assembly-engine-deploy-reducer
assembly-engine-unpayable-tutor
assembly-engine-multiple-supports
assembly-engine-reviewed-tutor
assembly-engine-fabricate
assembly-engine-worldly
assembly-fabricate-wrong-type
assembly-worldly-wrong-type
assembly-fabricate-restricted
assembly-seed-fabricate
assembly-seed-worldly
assembly-seed-restricted
assembly-engine-payoff-only
assembly-seed-no-legal-target
assembly-seed-finish-priority
assembly-retain-edict
assembly-retain-forced
assembly-retain-contested-attack
assembly-retain-unblocked-attack
assembly-retain-required-attack
retention-counter-payoff-in-hand
retention-counter-payoff-on-board
retention-persist-block
retention-persist-block-lethal
retention-persist-block-forced
retention-recast-save-top
retention-recast-tapped-top
assembly-recover-emry
assembly-recover-silas
assembly-recover-witness
assembly-recover-gadgeteer-payoff
assembly-recover-ruins
assembly-recover-ruins-upkeep
assembly-recover-ruins-upkeep-unpayable
assembly-recover-unpayable
recast-forge
recast-forge-cast-triggers
recast-forge-triggered-draw
recast-future
recast-reconfigure
recast-immortal-sun
recast-mechanaut
recast-countered
recast-offer-only
recast-no-return
recast-not-permission
recast-no-permission
recast-tax
recast-rule-of-law
recast-short-library
starting-jan
starting-muad
starting-vraska
recast-life-payoff
recast-life-pod
recast-life-assembly
recast-life-no-reserve
recast-life-short-library
recast-life-no-gain
recast-life-no-lethal-target
recast-life-tutor-for-citadel
recast-life-tutor-for-top
recast-life-tutor-reservoir-for-top
recast-life-tutor-to-win
recast-life-tutor-low-life
recast-life-tutor-no-anchor
recast-life-hold-top
recast-life-save-top
recast-life-keep-reservoir
recast-life-forced-cleanup
recast-free-top-finds-discount
recast-life-top-finds-reservoir
persist-unicorn
persist-giada
persist-ranger
persist-assembly
persist-exile
persist-no-support
persist-locked
persist-giada-unrelated-replacement
persist-giada-marked
persist-giada-paragon
persist-giada-paragon-blocked
persist-giada-death-trigger
persist-giada-stolen-return
persist-disrupted
persist-enlightened
persist-worldly
persist-vampiric
persist-command
persist-tutor-wrong-type
persist-tutor-exiled
persist-draw-early
persist-draw-complete-first
persist-draw-covered
persist-draw-tutor
persist-draw-fair
persist-draw-no-source
persist-draw-two-pieces
persist-draw-win
persist-draw-blocked
persist-draw-miss
persist-draw-exact-tutor
assembly-ponder-payoff
assembly-scry-recast
assembly-passive-draw
persist-draw-end-step
persist-draw-upkeep
persist-draw-reserved
persist-draw-other-end
persist-draw-sorcery-upkeep
native-search-mana
native-search-recast
native-search-persist
native-search-no-zero-payoff
coordinator-persist-tutor-to-payoff
coordinator-switch-after-persist
coordinator-legal-persist-tutor
coordinator-legal-recast-tutor
coordinator-legal-mana-payoff
partial-recast-fabricate
partial-recast-enlightened
partial-persist-station
partial-persist-commander-tax
persist-inventors-fair
persist-inventors-fair-short
recast-saga-seed
coordinator-recover-engine-and-payoff
mana-counter-untap-mill
coordinator-recover-payoff-witness
coordinator-recover-payoff-ruins
coordinator-recover-payoff-emry
coordinator-recover-payoff-silas
coordinator-recover-payoff-fixed
coordinator-recover-payoff-blocked
mana-counter-funded-pod
mana-counter-full-life-pod
mana-counter-low-yield-pod
mana-counter-bloom-freed-pod
mana-counter-bloom-pemmin-pod
coordinator-mana-tutor-chain
coordinator-recast-tutor-chain
persist-damage-full-pod
recast-free-reservoir-pod
recast-free-reservoir-missing
coordinator-mana-execution-chain
sac-drain-recipe-coverage
sac-drain-assembly
sac-drain-hapatra
sac-drain-nest
sac-drain-defenses
sac-drain-bastion
sac-drain-bastion-nest
sac-drain-bastion-defenses
sac-drain-auntie
sac-drain-target-spent
sac-drain-disrupted
sac-drain-no-fodder
sac-drain-illegal-target
sac-drain-no-life
sac-drain-no-gain
sac-drain-graveyard-replacement
native-life-feedback
native-copy-drain
native-draw-damage
native-treasure-win
native-counter-turn
native-staff-defenders
native-staff-elves
native-blink-mana
native-flicker-mana
native-upkeep-recur
native-grave-drain
native-tap-treasure
native-combat-mana
native-ripple-combat
native-clone-damage
native-token-combat
native-token-mana
native-land-replay
native-escape-storm
native-evolve-drain
native-etb-persist
native-etb-blink
native-copy-twinflame
native-copy-flicker
native-copy-epiphany
native-persist-damage
native-persist-damage-disrupted
native-life-blocked
native-treasure-short
native-staff-neutral
native-evolve-one-fodder
native-copy-short-mana
native-grave-blocked
shared recipe coverage and zone eligibility
return swing holds back for visible lethality, preserves kills and forced attacks, and values an untapped tax
blocker-first casts a funded blocker under a spell cap and preserves stock where it cannot improve survival
stock-first Giada leaves speculative setup, development, and attacks to stock
stock-first Giada executes, checks table lethality, and stops on disruption
stock-first Giada re-casts a taxed commander only for a funded, legal finish
stock-first Giada only guides a funded, exact pre-draw tutor
stock-first Giada guides a paid Inventors' Fair search only toward an available finish
stock-first Vraska delegates draw-only and partial lines, resolves a funded Reservoir finish
standalone Reservoir lets stock answer threats, then finishes on a payable last piece
recast development guides paid searches for permission before a reachable payoff, respects paid X and native recovery
stock-first Vraska converts exact hand and pre-draw searches, leaves partial or disrupted lines to Forge
free recast assembles through visible Top, Emry, Sevinne, and Whir with native checks
staged recast funds recovery or Whir before Forge, protects Top, and delegates short or broken finishes
free recast promotes a funded payoff after scouting or searches before it, and stops on short or broken finishes
stock-first Thrasios delegates speculative tutors and native recovery, resolves funded Ballista and Oracle finishes
stock-first Thrasios selects funded last pieces and leaves blocked, short, or failed searches to Forge
CATALOG_DEFAULT
      ;;
    stock-first) cat <<'CATALOG_STOCK_FIRST'
return swing holds back for visible lethality, preserves kills and forced attacks, and values an untapped tax
blocker-first casts a funded blocker under a spell cap and preserves stock where it cannot improve survival
stock-first Giada leaves speculative setup, development, and attacks to stock
stock-first Giada executes, checks table lethality, and stops on disruption
stock-first Giada re-casts a taxed commander only for a funded, legal finish
stock-first Giada only guides a funded, exact pre-draw tutor
stock-first Giada guides a paid Inventors' Fair search only toward an available finish
stock-first Vraska delegates draw-only and partial lines, resolves a funded Reservoir finish
standalone Reservoir lets stock answer threats, then finishes on a payable last piece
recast development guides paid searches for permission before a reachable payoff, respects paid X and native recovery
stock-first Vraska converts exact hand and pre-draw searches, leaves partial or disrupted lines to Forge
free recast assembles through visible Top, Emry, Sevinne, and Whir with native checks
staged recast funds recovery or Whir before Forge, protects Top, and delegates short or broken finishes
free recast promotes a funded payoff after scouting or searches before it, and stops on short or broken finishes
stock-first Thrasios delegates speculative tutors and native recovery, resolves funded Ballista and Oracle finishes
stock-first Thrasios selects funded last pieces and leaves blocked, short, or failed searches to Forge
CATALOG_STOCK_FIRST
      ;;
    recast) cat <<'CATALOG_RECAST'
stock-first Vraska delegates draw-only and partial lines, resolves a funded Reservoir finish
standalone Reservoir lets stock answer threats, then finishes on a payable last piece
recast development guides paid searches for permission before a reachable payoff, respects paid X and native recovery
stock-first Vraska converts exact hand and pre-draw searches, leaves partial or disrupted lines to Forge
free recast assembles through visible Top, Emry, Sevinne, and Whir with native checks
staged recast funds recovery or Whir before Forge, protects Top, and delegates short or broken finishes
free recast promotes a funded payoff after scouting or searches before it, and stops on short or broken finishes
recast-forge
recast-forge-cast-triggers
recast-forge-triggered-draw
recast-future
recast-reconfigure
recast-immortal-sun
recast-mechanaut
recast-countered
recast-offer-only
recast-no-return
recast-not-permission
recast-no-permission
recast-tax
recast-rule-of-law
recast-short-library
starting-jan
starting-muad
starting-vraska
recast-life-payoff
recast-life-pod
recast-life-assembly
recast-life-no-reserve
recast-life-short-library
recast-life-no-gain
recast-life-no-lethal-target
recast-life-tutor-for-citadel
recast-life-tutor-for-top
recast-life-tutor-reservoir-for-top
recast-life-tutor-to-win
recast-life-tutor-low-life
recast-life-tutor-no-anchor
recast-life-hold-top
recast-life-save-top
recast-life-keep-reservoir
recast-life-forced-cleanup
recast-free-top-finds-discount
recast-life-top-finds-reservoir
native-search-mana
native-search-recast
native-search-persist
native-search-no-zero-payoff
assembly-recover-emry
assembly-recover-silas
assembly-recover-witness
assembly-recover-gadgeteer-payoff
assembly-recover-ruins
assembly-recover-ruins-upkeep
assembly-recover-ruins-upkeep-unpayable
assembly-recover-unpayable
coordinator-recover-payoff-witness
coordinator-recover-payoff-ruins
coordinator-recover-payoff-emry
coordinator-recover-payoff-silas
coordinator-recover-payoff-fixed
coordinator-recover-payoff-blocked
stock-first Thrasios delegates speculative tutors and native recovery, resolves funded Ballista and Oracle finishes
stock-first Thrasios selects funded last pieces and leaves blocked, short, or failed searches to Forge
CATALOG_RECAST
      ;;
  esac
}

started_iso=$(date -u +%Y-%m-%dT%H:%M:%SZ)
started_ms=$(date +%s%3N)

(
  cd "$scratch"
  HOME="$scratch/home"
  XDG_CONFIG_HOME="$scratch/home/config"
  XDG_DATA_HOME="$scratch/home/data"
  XDG_CACHE_HOME="$scratch/home/cache"
  export HOME XDG_CONFIG_HOME XDG_DATA_HOME XDG_CACHE_HOME
  set +e
  timeout "$suite_watchdog_seconds" \
    java -Djava.awt.headless=true -Duser.home="$scratch/home" \
    -Djava.io.tmpdir="$scratch" -Xmx2g -XX:ActiveProcessorCount=2 \
    -cp "$scratch/classes:$jar" "$entry" "$@"
  status=$?
  set -e
  printf 'JVM_EXIT %s\n' "$status"
) 2>"$scratch/stderr" | while IFS= read -r line; do
  case "$line" in
    'JVM_EXIT '*)
      printf '%s\n' "$line" >"$scratch/jvm_exit"
      printf '%s\t%s\n' "$(date +%s%3N)" '__jvm_exit__' >>"$scratch/passes"
      ;;
    'PASS '*)
      ts=$(date +%s%3N)
      printf '%s\t%s\n' "$ts" "${line#PASS }" >>"$scratch/passes"
      printf '%s\n' "$line"
      ;;
    *)
      printf '%s\n' "$line"
      ;;
  esac
done

finished_ms=$(date +%s%3N)
wall_ms=$((finished_ms - started_ms))
finished_iso=$(date -u +%Y-%m-%dT%H:%M:%SZ)
jvm_exit=$(LC_ALL=C sed -n 's/^JVM_EXIT //p' "$scratch/jvm_exit" 2>/dev/null | LC_ALL=C sed -n '1p')
stderr_lines=$(LC_ALL=C wc -l <"$scratch/stderr" | LC_ALL=C tr -d ' ')
stderr_bytes=$(LC_ALL=C wc -c <"$scratch/stderr" | LC_ALL=C tr -d ' ')

launcher_sha=$(sha256_of "$scratch/launcher.jar")
stderr_summary=$(first_line "$scratch/stderr")

suite_status=passed
suite_exit=0
suite_stage=run
suite_reason=''
case "$jvm_exit" in
  0) : ;;
  1)
    # Exit 1 labels a fixture failed only when the launcher itself marked the
    # abort: a PILOT_ASSERTION_ABORT line on the captured stderr (see
    # PilotFixtures.main, which prints it for a thrown AssertionError before
    # exit 1). A JVM or startup failure the harness never classified — an
    # unresolvable main class, an unrecognized option, a pre-main linkage or
    # static-initializer error, a VM crash — also exits 1; calling that a
    # pilot assertion would fabricate a fixture failure. An unmarked exit 1
    # is infrastructure: blocked at stage launcher with every unreported
    # fixture unverified and the captured stderr reason preserved.
    if LC_ALL=C grep -q '^PILOT_ASSERTION_ABORT' "$scratch/stderr" 2>/dev/null; then
      suite_status=failed
      suite_exit=1
      suite_reason=$(printf '%s' "$stderr_summary" | LC_ALL=C cut -c1-300)
      [ -n "$suite_reason" ] || suite_reason='launcher exited with an assertion failure'
    else
      suite_status=blocked
      suite_exit=2
      suite_stage=launcher
      suite_reason=$(printf '%s' "$stderr_summary" | LC_ALL=C cut -c1-300)
      [ -n "$suite_reason" ] || suite_reason='launcher exited 1 without the harness assertion marker (JVM/startup failure before the suite ran)'
    fi
    ;;
  3)
    # The frozen launcher exits 3 for initialization/resource-I/O/internal
    # deadline aborts (PILOT_INFRASTRUCTURE_ABORT on stderr): infrastructure,
    # never a pilot assertion failure.
    suite_status=blocked
    suite_exit=2
    suite_stage=launcher
    suite_reason=$(printf '%s' "$stderr_summary" | LC_ALL=C cut -c1-300)
    [ -n "$suite_reason" ] || suite_reason='the launcher aborted with an infrastructure failure before finishing the suite'
    ;;
  124)
    suite_status=blocked
    suite_exit=2
    suite_reason="suite watchdog expired after ${suite_watchdog_seconds}s (runner-owned JVM stopped)"
    ;;
  '')
    suite_status=blocked
    suite_exit=2
    suite_reason='the launcher JVM produced no exit status'
    ;;
  *)
    suite_status=blocked
    suite_exit=2
    suite_reason="launcher aborted with exit status $jvm_exit"
    ;;
esac

# Per-fixture timing: the reader loop timestamps each PASS line as it arrives
# (sampled at line receipt, one fresh JVM for the whole suite).
jvm_exit_ts=$(LC_ALL=C awk -F'\t' '$2=="__jvm_exit__"{print $1; exit}' "$scratch/passes" 2>/dev/null || :)
last_pass_ts=$(LC_ALL=C awk -F'\t' '$2!="__jvm_exit__"{last=$1} END{if (last != "") print last}' "$scratch/passes" 2>/dev/null || :)
LC_ALL=C awk -F'\t' -v start="$started_ms" '
  $2 == "__jvm_exit__" { next }
  { n++; ts[n] = $1; name[n] = $2 }
  END {
    prev = start
    for (i = 1; i <= n; i++) {
      printf "%s\t%d\t%s\n", name[i], ts[i] - prev, ts[i]
      prev = ts[i]
    }
  }' "$scratch/passes" >"$scratch/observed.tsv" 2>/dev/null || : >"$scratch/observed.tsv"
total_observed=$(LC_ALL=C wc -l <"$scratch/observed.tsv" | LC_ALL=C tr -d ' ')
[ -n "$total_observed" ] || total_observed=0

: >"$scratch/results.jsonl"
emit_result() { # fixture expected status duration reason
  case "$(terminal_for "$1")" in
    yes) terminal_claim=true ;;
    *) terminal_claim=false ;;
  esac
  printf '%s\t%s\t%s\t%s\t%s\t%s\n' \
    "$(json_escape "$1")" "$(json_escape "$2")" "$3" "$4" "$(json_escape "$5")" "$terminal_claim" >>"$scratch/results.jsonl"
}

match_cursor=1
matched_catalog=0
failure_marked=0
group_catalog "$group" >"$scratch/catalog.tsv" || : >"$scratch/catalog.tsv"
while IFS= read -r cat_name; do
  [ -n "$cat_name" ] || continue
  expected=$(expected_for "$cat_name")
  obs_name=''
  obs_duration=''
  matched_duration=''
  if [ "$match_cursor" -le "$total_observed" ]; then
    candidate=$(LC_ALL=C sed -n "${match_cursor}p" "$scratch/observed.tsv")
    obs_name=$(printf '%s' "$candidate" | LC_ALL=C cut -f1)
    obs_duration=$(printf '%s' "$candidate" | LC_ALL=C cut -f2)
    case "$cat_name" in
      *'*')
        prefix=${cat_name%\*}
        case "$obs_name" in
          "$prefix"*) matched_duration=$obs_duration ;;
        esac
        ;;
      *) if [ "$cat_name" = "$obs_name" ]; then matched_duration=$obs_duration; fi ;;
    esac
    if [ -n "$matched_duration" ]; then
      match_cursor=$((match_cursor + 1))
      matched_catalog=$((matched_catalog + 1))
    fi
  fi
  if [ -n "$matched_duration" ]; then
    emit_result "$cat_name" "$expected" passed "$matched_duration" ''
  elif [ "$suite_status" = failed ] && [ "$failure_marked" -eq 0 ]; then
    # The launcher stops at its first thrown assertion: only the case it was
    # running is failed; every later catalog case never executed and stays
    # truthfully unverified.
    failed_duration=0
    if [ -n "$jvm_exit_ts" ] && [ -n "$last_pass_ts" ]; then
      failed_duration=$((jvm_exit_ts - last_pass_ts))
    fi
    emit_result "$cat_name" "$expected" failed "$failed_duration" "$suite_reason"
    failure_marked=1
    suite_stage=failure
  else
    emit_result "$cat_name" "$expected" unverified 0 ''
  fi
done <"$scratch/catalog.tsv"

# Observed passes beyond the matched catalog prefix are real launcher results;
# record them even when the frozen catalog does not name them yet.
while [ "$match_cursor" -le "$total_observed" ]; do
  candidate=$(LC_ALL=C sed -n "${match_cursor}p" "$scratch/observed.tsv")
  obs_name=$(printf '%s' "$candidate" | LC_ALL=C cut -f1)
  obs_duration=$(printf '%s' "$candidate" | LC_ALL=C cut -f2)
  if [ -z "$obs_name" ]; then break; fi
  emit_result "$obs_name" '' passed "$obs_duration" ''
  match_cursor=$((match_cursor + 1))
done

passed_total=$(LC_ALL=C awk -F'\t' '$3=="passed"{n++} END{print n+0}' "$scratch/results.jsonl")
failed_total=$(LC_ALL=C awk -F'\t' '$3=="failed"{n++} END{print n+0}' "$scratch/results.jsonl")
unverified_total=$(LC_ALL=C awk -F'\t' '$3=="unverified"{n++} END{print n+0}' "$scratch/results.jsonl")
catalog_total=$(LC_ALL=C grep -c . "$scratch/catalog.tsv" 2>/dev/null | LC_ALL=C tr -d ' ') || catalog_total=0
[ -n "$catalog_total" ] || catalog_total=0
extra_count=$((total_observed - matched_catalog))
if [ "$extra_count" -lt 0 ]; then extra_count=0; fi

suite_warning=''
if [ "$suite_status" = passed ] && [ "$unverified_total" -gt 0 ]; then
  suite_warning="runner catalog names $unverified_total fixture(s) the launcher did not report; refresh the frozen catalog"
fi
if [ "$suite_status" = passed ] && [ "$extra_count" -gt 0 ]; then
  suite_warning="${suite_warning:+$suite_warning; }launcher reported $extra_count fixture(s) the frozen catalog does not list; refresh the catalog"
fi

results_json_entries=$(LC_ALL=C awk -F'\t' '
  {
    if (NR > 1) printf ","
    reason = ($3 == "failed") ? "\"" $5 "\"" : "null"
    printf "{\"fixture\":\"%s\",\"expected\":\"%s\",\"status\":\"%s\",\"terminal\":%s,\"durationMs\":%s,\"reason\":%s}",
      $1, $2, $3, $6, $4, reason
  }' "$scratch/results.jsonl")

counts_json=$(printf '{"catalog":%d,"passed":%d,"failed":%d,"unverified":%d,"extra":%d}' \
  "$catalog_total" "$passed_total" "$failed_total" "$unverified_total" "$extra_count")
if [ -n "$suite_warning" ]; then
  warnings_json=$(printf '["%s"]' "$(json_escape "$suite_warning")")
else
  warnings_json='[]'
fi
if [ -n "$suite_reason" ] && [ "$suite_status" != passed ]; then
  suite_reason_json=$(printf '"%s"' "$(json_escape "$suite_reason")")
else
  suite_reason_json=null
fi

report=$(printf '{"schemaVersion":1,"command":"forge-pilot-fixtures","group":"%s","status":"%s","ok":%s,"exitCode":%d,"stage":"%s","reason":%s,"startedAt":"%s","finishedAt":"%s","wallMs":%d,"jvm":{"exitCode":%s},"java":{"version":"%s","home":"%s"},"engine":{"home":"%s","jarName":"%s","jarSha256":"%s","buildStamp":"%s"},"launcher":{"jarSha256":"%s","freezeDate":"%s"},"fixtures":{"digest":"%s","recipesDigest":"%s"},"counts":%s,"warnings":%s,"results":[%s]}' \
  "$(json_escape "$group")" "$suite_status" "$([ "$suite_status" = passed ] && echo true || echo false)" "$suite_exit" \
  "$suite_stage" "$suite_reason_json" \
  "$started_iso" "$finished_iso" "$wall_ms" \
  "${jvm_exit:-null}" \
  "$(json_escape "$java_version")" "$(json_escape "$java_home")" \
  "$(json_escape "$forge_home")" "$(basename "$jar")" "$engine_jar_sha" "$build_stamp" \
  "$launcher_sha" "$launcher_freeze_date" \
  "$fixtures_digest" "$recipes_digest" \
  "$counts_json" "$warnings_json" "$results_json_entries")

printf 'PILOT_SUITE_RESULT %s\n' "$report"
if [ -n "$results_path" ]; then
  results_dir=$(dirname -- "$results_path")
  [ -d "$results_dir" ] || mkdir -p -- "$results_dir"
  printf '%s\n' "$report" >"$results_path"
fi
if [ "$stderr_bytes" -gt 0 ]; then
  printf -- '--- launcher stderr (%s lines, %s bytes) ---\n' "$stderr_lines" "$stderr_bytes" >&2
  LC_ALL=C sed -n '1,40p' "$scratch/stderr" >&2
fi
exit "$suite_exit"
