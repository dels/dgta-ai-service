import nodemailer from 'nodemailer';
import type { Transporter } from 'nodemailer';
import type { AppEnv } from '../../config/env.js';

export interface MailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
}

export interface Mailer {
  // Declared as a property of function type (`send: (msg) => ...`), not a
  // method-shorthand signature (`send(msg): ...`) — the latter makes
  // TypeScript treat `send` as a "method" for @typescript-eslint's
  // `unbound-method` rule, which then flags every test's
  // `expect(mailer.send).toHaveBeenCalled...()` (passing the function
  // reference without calling it) as a potential `this`-unbinding bug. A
  // plain function-typed property has no such "method" semantics, and a
  // class can still implement it with an ordinary method body (see
  // `SmtpMailer` below) — only this interface's declaration style changes.
  send: (msg: MailMessage) => Promise<void>;
}

type SmtpMailerEnv = Pick<AppEnv, 'smtpHost' | 'smtpPort' | 'smtpUser' | 'smtpPassword' | 'smtpFrom'>;

/**
 * `nodemailer`-backed `Mailer`, built from this app's `AppEnv` SMTP fields
 * (established in Task 2's env.ts). Works against the Mailpit dev stack
 * (`bin/dev-up` already starts it) with no auth, and against a real SMTP
 * relay in production once `smtpUser`/`smtpPassword` are configured — `auth`
 * is only attached when a username is actually configured, since Mailpit
 * (and some other open relays) reject an AUTH attempt with empty
 * credentials rather than silently ignoring it.
 */
export class SmtpMailer implements Mailer {
  private readonly transporter: Transporter;
  private readonly from: string;

  constructor(env: SmtpMailerEnv) {
    this.from = env.smtpFrom;
    this.transporter = nodemailer.createTransport({
      host: env.smtpHost,
      port: env.smtpPort,
      secure: false,
      ...(env.smtpUser ? { auth: { user: env.smtpUser, pass: env.smtpPassword ?? '' } } : {}),
    });
  }

  async send(msg: MailMessage): Promise<void> {
    await this.transporter.sendMail({
      from: this.from,
      to: msg.to,
      subject: msg.subject,
      html: msg.html,
      text: msg.text,
    });
  }
}
