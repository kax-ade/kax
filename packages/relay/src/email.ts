import { createTransport, type Transporter } from "nodemailer";

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

export interface EmailTransport {
  send(message: EmailMessage): Promise<void>;
}

export class ConsoleEmailTransport implements EmailTransport {
  constructor(private readonly log: (line: string) => void = (line) => console.log(line)) {}
  async send(message: EmailMessage): Promise<void> {
    this.log(`[email:console] to=${message.to} subject=${JSON.stringify(message.subject)} text=${JSON.stringify(message.text)}`);
  }
}

export interface SmtpConfig { url?: string; from: string; }

export class SmtpEmailTransport implements EmailTransport {
  private readonly transporter: Transporter;
  constructor(private readonly config: SmtpConfig, factory: (url?: string) => Transporter = (url) => createTransport(url)) {
    this.transporter = factory(config.url);
  }
  async send(message: EmailMessage): Promise<void> {
    await this.transporter.sendMail({
      from: this.config.from, to: message.to, subject: message.subject,
      text: message.text, ...(message.html ? { html: message.html } : {}),
    });
  }
}
