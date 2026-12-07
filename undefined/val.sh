[[ "$TASK" =~ ^:?[A-Za-z0-9_.:-]+$ ]] || { echo "::error::task must be a Gradle task path, got '$TASK'"; exit 2; }
[ -n "$BRANCH" ] || { echo "::error::branch must not be empty"; exit 2; }
[ "$BRANCH" != "$BASE" ] || { echo "::error::branch must not be the branch the run started on ($BASE)"; exit 2; }
