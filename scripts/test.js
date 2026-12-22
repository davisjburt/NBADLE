// `npm test -- search` runs the tests with "search" in their name.
import { spawnSync } from "node:child_process";

const names = process.argv.slice(2).flatMap((n) => ["--test-name-pattern", n]);
const { status } = spawnSync(process.execPath, ["--test", ...names, "test/browser.test.js"], { stdio: "inherit" });
process.exit(status ?? 1);
