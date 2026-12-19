import assert from "node:assert/strict";
import test from "node:test";

import {
  abortAllAwgScanLeases,
  abortAwgScanLeasesForHost,
  abortAwgScanLeasesForIp,
  abortRemovedAwgScanLeases,
  getActiveAwgScanIpsForHosts,
  registerAwgScanLease,
} from "@/lib/awg/scan-leases";

test("AWG scan leases track active IPs and abort cleanly by host, IP, reconcile diff, or tunnel teardown", () => {
  abortAllAwgScanLeases("cleanup");

  const leaseA = registerAwgScanLease({
    id: "scan-1",
    serverId: "srv-1",
    host: "Alpha.Example",
    ip: "10.8.0.10",
  });
  const leaseB = registerAwgScanLease({
    id: "scan-2",
    serverId: "srv-2",
    host: "beta.example",
    ip: "10.8.0.20",
  });

  assert.deepEqual([...getActiveAwgScanIpsForHosts(["alpha.example"])], ["10.8.0.10"]);

  assert.equal(abortAwgScanLeasesForHost("ALPHA.EXAMPLE", "host removed"), 1);
  assert.equal(leaseA.signal.aborted, true);
  assert.equal(leaseA.signal.reason, "host removed");
  assert.equal(leaseB.signal.aborted, false);

  assert.equal(abortAwgScanLeasesForIp("10.8.0.20", "ip removed"), 1);
  assert.equal(leaseB.signal.aborted, true);
  assert.equal(leaseB.signal.reason, "ip removed");

  const leaseC = registerAwgScanLease({
    id: "scan-3",
    serverId: "srv-3",
    host: "gamma.example",
    ip: "10.8.0.30",
  });
  const leaseD = registerAwgScanLease({
    id: "scan-4",
    serverId: "srv-4",
    host: "delta.example",
    ip: "10.8.0.40",
  });

  assert.equal(
    abortRemovedAwgScanLeases(["gamma.example"], new Set(["10.8.0.30"]), "route removed"),
    1,
  );
  assert.equal(leaseC.signal.aborted, false);
  assert.equal(leaseD.signal.aborted, true);

  assert.equal(abortAllAwgScanLeases("tunnel down"), 1);
  assert.equal(leaseC.signal.aborted, true);
  assert.equal(leaseC.signal.reason, "tunnel down");

  leaseA.release();
  leaseB.release();
  leaseC.release();
  leaseD.release();
});
