/** Release receipt binds the exact tarball hash and disabled-by-default telemetry verification. */
export function verifyReleaseReceipt(receipt, filename, digest) {
  if (receipt.filename !== filename || receipt.sha256 !== digest) {
    throw new Error("The package has no matching verification receipt");
  }
  if (receipt.telemetryMode === "disabled-by-default") {
    if (
      receipt.nodeDisabled !== true ||
      receipt.browserDisabled !== true ||
      receipt.nodeEventId !== undefined ||
      receipt.browserEventId !== undefined
    ) {
      throw new Error("The package has no successful disabled-telemetry verification receipt");
    }
  } else {
    throw new Error("Unknown release telemetry verification mode");
  }
}
