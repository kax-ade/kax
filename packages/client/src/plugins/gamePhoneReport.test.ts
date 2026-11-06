import { describe,expect,it } from "vitest";
import { phoneReport,phoneReportSchema,phoneReportText } from "./gamePhoneReport.js";
const answer = () => ({ok:true,value:{capture:{revision:"a".repeat(64),directory:"dist",entry:"index.html",files:2,bytes:300},phone:{url:"http://192.168.1.2:1234/secret",qrSvg:"<svg>secret</svg>",state:"running",expiresAt:100,phones:[],measurement:"browser-reported; unverified device identity; no heat or battery measurement"}}});
describe("retained phone reports",()=>{
  it("omits live bearer link and QR from saved data and unsent agent text",()=>{
    const report=phoneReport(answer(),10); expect(report.savedAt).toBe(10); expect(JSON.stringify(report)).not.toContain("secret");
    const text=phoneReportText(report);expect(text).toContain("not verified");expect(text).toContain("not presentation timestamps");expect(text).not.toContain("secret");
  });
  it("refuses malformed source and over-budget or misleading metric payloads",()=>{
    const value=answer();value.value.capture.revision="bad";expect(()=>phoneReport(value,10)).toThrow();
    expect(()=>phoneReportSchema.parse({...phoneReport(answer(),10),measurement:"real phone certified"})).toThrow();
  });
});
