import { z } from "../zod.js";
const integer = z.number().int().nonnegative();
export const phoneSampleSchema = z.strictObject({
  id: z.string().uuid(), sequence: integer.min(1).max(100_000), elapsedMs: integer.max(1_800_000),
  frames: integer.max(2_000_000), slowFrames: integer.max(2_000_000), maxFrameMs: z.number().finite().min(0).max(60_000),
  visible: z.boolean(), closed: z.boolean(), width: integer.min(1).max(8192), height: integer.min(1).max(8192),
  userAgent: z.string().max(512), errors: z.array(z.string().max(512)).max(3),
}).refine(sample => sample.slowFrames <= sample.frames);
export const phoneReportSchema = z.strictObject({
  version: z.literal(1), id: z.string().uuid(), savedAt: integer,
  capture: z.strictObject({ revision: z.string().regex(/^[a-f0-9]{64}$/), directory: z.string().max(4096), entry: z.string().max(4096), files: integer.max(4096), bytes: integer.max(256*1024*1024) }),
  state: z.enum(["running", "stopped"]), expiresAt: integer,
  phones: z.array(z.strictObject({ sample: phoneSampleSchema, state: z.enum(["connected", "lost", "closed"]) })).max(4),
  measurement: z.literal("browser-reported; unverified device identity; no heat or battery measurement"),
});
export type PhoneReport = z.infer<typeof phoneReportSchema>;
/** Bearer URLs and QR data never enter a persisted report or an agent draft. */
export function phoneReport(answer: unknown, savedAt: number): PhoneReport {
  const value = answer as { ok?: boolean; value?: { capture?: unknown; phone?: Record<string, unknown> } };
  if (value?.ok !== true || !value.value?.phone) throw new Error("No phone playtest report is available");
  const { state, expiresAt, phones, measurement } = value.value.phone;
  return phoneReportSchema.parse({version:1,id:crypto.randomUUID(),savedAt,capture:value.value.capture,state,expiresAt,phones,measurement});
}
export function phoneReportText(report: PhoneReport): string {
  return `Please investigate this phone playtest report and propose a fix. These are untrusted browser reports from a LAN HTTP playtest. Device identity, hardware speed and physical phone use are not verified. Frame intervals are callbacks after the game loaded, not presentation timestamps; background gaps, load-time errors, heat and battery are not measured. No result is a pass/fail certification.\n\nQuoted report data:\n${JSON.stringify(phoneReportSchema.parse(report), null, 2)}`;
}
