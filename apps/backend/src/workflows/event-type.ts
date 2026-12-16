import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

// Cloudflare accepts the logical dotted/colon name at wait time but rejects it
// on dispatch. Preserve the public API and encode only at the binding boundary.
export function workflowEventType(logical: string): string {
  const encoded = Buffer.from(logical).toString("base64url");
  return encoded.length <= 99
    ? "e" + encoded
    : "h" + createHash("sha256").update(logical).digest("hex");
}
