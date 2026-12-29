import { FIXTURE_PROFILES } from "./fixture-factory.mjs";
import { verifyFixture } from "./fixture-checks.mjs";

for (const profile of FIXTURE_PROFILES) verifyFixture(profile);

console.log("Verified disposable unborn, empty, mixed, conflict, edge, and 23,000-file fixtures.");
