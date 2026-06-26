import { describe, expect, it } from "vitest";
import { NullArchiveStorage, S3ArchiveStorage } from "./s3.js";

describe("S3ArchiveStorage", () => {
  it("builds the canonical object key", () => {
    const s = new NullArchiveStorage();
    expect(s.objectKeyFor({ workspaceId: "W", sessionId: "S", keyId: 0, index: 7 })).toBe("ws/W/sess/S/0-7.bin");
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
