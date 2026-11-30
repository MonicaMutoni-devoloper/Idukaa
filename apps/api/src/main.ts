import "./env";
import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { JwtService } from "@nestjs/jwt";
import helmet from "helmet";
import { json, urlencoded } from "express";
import { Db } from "./db/db.service";
import { attachRealtime } from "./realtime/hub";
import { AppModule } from "./app.module";
import { requestIdMiddleware } from "./common/auth-log";
import { allowedOrigins } from "./common/http";
import { runMigrations } from "./db/migrate";
import { MailService } from "./mail/mail.service";

async function bootstrap() {
  if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) throw new Error("JWT_SECRET (>=32 chars) is required");
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
  // Migrate before the port opens. New code therefore never serves requests against an older
  // schema, and a failed migration stops this instance from starting at all (Render then keeps the
  // previous healthy deploy) instead of accepting writes it cannot store. Serialized across
  // instances by an advisory lock. AUTO_MIGRATE=false hands the job to an external step instead.
  if (process.env.AUTO_MIGRATE !== "false") {
    const { applied, failure } = await runMigrations(process.env.DIRECT_URL ?? process.env.DATABASE_URL);
    if (applied.length) console.log(JSON.stringify({ t: new Date().toISOString(), evt: "db.migrate", applied }));
    if (failure) {
      const e = failure.error as { message?: string; code?: string };
      console.error(JSON.stringify({ t: new Date().toISOString(), evt: "db.migrate.failed", file: failure.file, pgCode: e?.code, message: e?.message?.slice(0, 400) }));
      process.exit(1);
    }
  }
  // A sync push is a batch of up to 100 queued operations, and a purchase with many lines is a few
  // kilobytes on its own. Express's 100 kB default is smaller than a full offline backlog, and an
  // oversized body is not a partial success: every retry sent the same batch and failed the same
  // way, so the queue could never drain and the device only said "the server could not answer".
  // Two megabytes covers the largest batch the client can legally send, with headroom. The default
  // parsers are disabled so there is exactly one JSON parser with this limit, not a 100 kB one in
  // front of it.
  const app = await NestFactory.create(AppModule, { bodyParser: false });
  app.use(json({ limit: "2mb" }));
  app.use(urlencoded({ extended: true, limit: "2mb" }));
  app.use(helmet());
  // Every request gets a correlation id that is echoed back and attached to auth diagnostics.
  app.use(requestIdMiddleware);
  // credentials:true is required for the web HttpOnly refresh cookie. The allow-list stays explicit,
  // so no other origin can send or read authenticated requests.
  app.enableCors({ origin: allowedOrigins(), credentials: true });
  app.getHttpAdapter().getInstance().set("trust proxy", 1);
  // Real-time presence channel. It carries only "this shop changed" nudges: clients answer by
  // running their own authorized incremental pull, so authorization stays in AuthGuard/pull and a
  // dropped message costs one poll interval, never data.
  attachRealtime(app.getHttpServer() as Parameters<typeof attachRealtime>[0], {
    verify: async (token) => {
      let claims: { sub?: string; tv?: number; exp?: number };
      try { claims = await app.get(JwtService).verifyAsync(token); } catch { return null; }
      const [u] = await app.get(Db).query(
        `SELECT u.id, u.role, u.shop_id, u.active, u.account_status, u.token_version, s.status AS shop_status
           FROM users u LEFT JOIN shops s ON s.id = u.shop_id WHERE u.id=$1`, [claims.sub]);
      if (!u || !u.active || u.account_status !== "active" || u.token_version !== claims.tv) return null;
      if (u.shop_id && u.shop_status === "suspended") return null;
      return {
        id: u.id, role: u.role, shopId: u.shop_id,
        expiresAt: typeof claims.exp === "number" ? claims.exp * 1000 : undefined,
      };
    },
    log: (evt, data) => console.log(JSON.stringify({ t: new Date().toISOString(), evt, ...data })),
  });
  await app.listen(Number(process.env.PORT ?? 3000), "0.0.0.0");
  // Two misconfigurations that are invisible until a real user is stuck: links that point at a
  // developer's laptop, and a confirmation e-mail that was never sent. Both are warnings, not
  // refusals — the API is still able to serve every other route.
  // A browser on any network may only call this API if its origin is listed. An empty list is a
  // silent "no site may use it" that looks like a broken network to every user, so say it at boot.
  if (!allowedOrigins().length) {
    console.warn(JSON.stringify({ t: new Date().toISOString(), evt: "cors.origins_missing",
      message: "CORS_ORIGINS is empty: no browser origin is allowed to call this API (native apps are unaffected)" }));
  }
  if (!process.env.APP_WEB_URL && !process.env.PASSWORD_RESET_URL) {
    console.warn(JSON.stringify({ t: new Date().toISOString(), evt: "mail.link_base_missing",
      message: "APP_WEB_URL is unset: confirmation and reset links point at http://localhost:8081" }));
  }
  const mailChannel = process.env.MAIL_GMAIL_REFRESH_TOKEN ? "gmail-api"
    : process.env.MAIL_SMTP_USER && process.env.MAIL_SMTP_PASS ? "smtp" : "none";
  if (mailChannel === "none") {
    console.warn(JSON.stringify({ t: new Date().toISOString(), evt: "mail.not_configured",
      message: "no mail channel (MAIL_GMAIL_* or MAIL_SMTP_USER/PASS): no confirmation or reset e-mail will be sent" }));
  } else {
    console.log(JSON.stringify({ t: new Date().toISOString(), evt: "mail.channel", channel: mailChannel }));
    // Ask Google once now. An expired or revoked grant leaves every variable in place, so the
    // environment cannot answer this question; probe() logs mail.token_invalid when it is dead.
    void app.get(MailService).probe().then((probe) => {
      const gate = (process.env.EMAIL_VERIFICATION_REQUIRED ?? "true").toLowerCase() !== "false";
      if (probe === "invalid" && gate) {
        console.warn(JSON.stringify({ t: new Date().toISOString(), evt: "mail.gate_inactive",
          message: "the Gmail refresh token is invalid, so no confirmation or reset e-mail can be sent: unconfirmed accounts are not refused and password reset answers 503 until it is replaced" }));
      }
    });
  }
  // A free Render instance cannot reach Gmail's SMTP ports; say so at boot instead of at the first
  // reset request, which would otherwise sit for 20 s and fail with ETIMEDOUT in the logs.
  if (mailChannel === "smtp" && !process.env.MAIL_GMAIL_REFRESH_TOKEN) {
    console.warn(JSON.stringify({ t: new Date().toISOString(), evt: "mail.smtp_may_be_blocked",
      message: "SMTP is selected: free Render instances block ports 25/465/587. Use MAIL_GMAIL_* or a paid instance." }));
  }
  // Be explicit about the consequence rather than silently running a shop app that cannot confirm
  // anyone: with no channel the sign-in gate cannot be satisfied, so it stays off until one exists.
  if (mailChannel === "none" && (process.env.EMAIL_VERIFICATION_REQUIRED ?? "true").toLowerCase() !== "false") {
    console.warn(JSON.stringify({ t: new Date().toISOString(), evt: "mail.gate_inactive",
      message: "e-mail verification is required but no sending channel exists: unconfirmed accounts are not refused, and password reset answers 503 mail_not_configured" }));
  }
}
bootstrap();
