import { describe, expect, it } from "vitest";
import { NullArchiveStorage, S3ArchiveStorage } from "./s3.js";

describe("S3ArchiveStorage", () => {
  it("builds the canonical object key", () => {
    const s = new NullArchiveStorage();
    expect(s.objectKeyFor({ workspaceId: "W", sessionId: "S", keyId: 0, index: 7 })).toBe("ws/W/sess/S/0-7.bin");
  });

  it("segments the key by fence epoch so two writers for one slot cannot collide", () => {
    const s = new NullArchiveStorage();
    const slot = { workspaceId: "W", sessionId: "S", keyId: 3, index: 0 };
    expect(s.objectKeyFor({ ...slot, fenceEpoch: 1 })).toBe("ws/W/sess/S/3-e1-0.bin");
    expect(s.objectKeyFor({ ...slot, fenceEpoch: 2 })).toBe("ws/W/sess/S/3-e2-0.bin");
    // Same shape from the real client, which must not drift from the null one.
    const real = new S3ArchiveStorage({ region: "us-east-1", accessKeyId: "k", secretAccessKey: "s", bucket: "b", urlTtlSeconds: 60 });
    expect(real.objectKeyFor({ ...slot, fenceEpoch: 2 })).toBe(s.objectKeyFor({ ...slot, fenceEpoch: 2 }));
    expect(real.objectKeyFor(slot)).toBe(s.objectKeyFor(slot));
  });

  it("mints a presigned PUT/GET URL containing the bucket key and an Expires query", async () => {
    const s = new S3ArchiveStorage({
      endpoint: "http://localhost:9000",
      region: "us-east-1",
      accessKeyId: "k",
      secretAccessKey: "s",
      bucket: "b",
      urlTtlSeconds: 60,
    });
    const put = await s.presignPut("ws/W/sess/S/0-0.bin");
    expect(put).toContain("ws/W/sess/S/0-0.bin");
    expect(put).toMatch(/X-Amz-Expires=60/);
    const get = await s.presignGet("ws/W/sess/S/0-0.bin");
    expect(get).toMatch(/X-Amz-Expires=60/);
  });
});
