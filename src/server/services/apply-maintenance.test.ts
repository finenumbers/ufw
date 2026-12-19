import assert from "node:assert/strict";
import test from "node:test";

import {
  getPortScanSweepMaxAgeMinutes,
  prepareServersForMaintenanceOperation,
  sweepStalePortScans,
  sweepStaleRunningOperationLogs,
} from "@/server/services/apply-maintenance";

test("apply-maintenance exports sweep helpers and computes port scan sweep threshold", () => {
  assert.equal(typeof sweepStalePortScans, "function");
  assert.equal(typeof sweepStaleRunningOperationLogs, "function");
  assert.equal(typeof prepareServersForMaintenanceOperation, "function");
  assert.ok(getPortScanSweepMaxAgeMinutes() >= 45);
});
