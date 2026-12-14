// Preload of `bun test scripts/tests` (root bunfig.toml): every run gets its
// owner, its signal teardown, its temp root and the start-of-run sweep
// (scripts/tests/support/run-scope.ts, issue 1868).
import { startRunScope } from "./run-scope.ts";

startRunScope();
