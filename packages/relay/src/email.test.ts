import { describe, it, expect, vi } from "vitest";
import { ConsoleEmailTransport, SmtpEmailTransport } from "./email.js";

describe("ConsoleEmailTransport", () => {
  it("logs envelope details", async () => {
    const log = vi.fn();
    await new ConsoleEmailTransport(log).send({ to: "a@b.co", subject: "Hi", text: "Hello" });
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0][0]).toMatch(/a@b\.co/);
    expect(log.mock.calls[0][0]).toMatch(/Hi/);
  });
});

describe("SmtpEmailTransport", () => {
  it("passes the envelope to nodemailer", async () => {
    const sendMail = vi.fn().mockResolvedValue(undefined);
    const fake = { sendMail } as any;
    const t = new SmtpEmailTransport({ url: "smtp://x", from: "me@b.co" }, () => fake);
    await t.send({ to: "a@b.co", subject: "Verify", text: "Click", html: "<a/>" });
    expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({
      from: "me@b.co", to: "a@b.co", subject: "Verify", text: "Click", html: "<a/>",
    }));
  });
});
