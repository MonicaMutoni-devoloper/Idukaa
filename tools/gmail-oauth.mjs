#!/usr/bin/env node
/**
 * Mint a Gmail `gmail.send` refresh token for the API's HTTPS mail channel.
 *
 * The API's e-mail goes through Gmail's HTTPS send API because Render's free tier blocks SMTP
 * ports. That needs three values: an OAuth client id, its secret, and a refresh token. This script
 * produces the refresh token; the other two come from the same Google Cloud project.
 *
 *   1. In https://console.cloud.google.com/apis/credentials create an OAuth client of type
 *      "Desktop app", and enable the Gmail API for the project.
 *   2. Export the pair and run:
 *
 *        MAIL_GMAIL_CLIENT_ID=... MAIL_GMAIL_CLIENT_SECRET=... node tools/gmail-oauth.mjs
 *
 *   3. Open the printed URL, sign in as the sending mailbox, approve the scope.
 *   4. Paste the printed refresh token into MAIL_GMAIL_REFRESH_TOKEN on the API host, redeploy,
 *      then check https://<api>/health says "mailToken":"ok".
 *
 * Notes that matter in production:
 *   - While the OAuth consent screen is in "Testing", Google expires refresh tokens after seven
 *     days. That is what silently killed the previous token. Publish the consent screen (or use an
 *     Internal app on a Workspace domain) so the token does not expire.
 *   - The token is a credential: it is printed once, never written to disk by this script, and must
 *     live only in the API host's environment.
 *   - MAIL_FROM must be the same mailbox (Gmail refuses any other From address).
 */
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";

const SCOPE = "https://www.googleapis.com/auth/gmail.send";
const PORT = Number(process.env.OAUTH_PORT ?? 4599);
const REDIRECT = `http://127.0.0.1:${PORT}/oauth2callback`;
const clientId = (process.env.MAIL_GMAIL_CLIENT_ID ?? "").trim();
const clientSecret = (process.env.MAIL_GMAIL_CLIENT_SECRET ?? "").trim();

if (!clientId || !clientSecret) {
  console.error("Set MAIL_GMAIL_CLIENT_ID and MAIL_GMAIL_CLIENT_SECRET (Desktop-app OAuth client).");
  process.exit(1);
}

const b64url = (buf) => buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const verifier = b64url(randomBytes(48));
const challenge = b64url(createHash("sha256").update(verifier).digest());
const state = b64url(randomBytes(16));

const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
authUrl.search = new URLSearchParams({
  client_id: clientId,
  redirect_uri: REDIRECT,
  response_type: "code",
  scope: SCOPE,
  access_type: "offline",
  // Without this Google returns no refresh token when the mailbox has authorised the app before.
  prompt: "consent",
  code_challenge: challenge,
  code_challenge_method: "S256",
  state,
}).toString();

const open = (url) => {
  const cmd = process.platform === "win32" ? ["cmd", ["/c", "start", "", url]]
    : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  execFile(cmd[0], cmd[1], () => {});
};

console.log("\nOpen this URL and approve access for the sending mailbox:\n");
console.log(authUrl.toString());
console.log(`\nWaiting for the callback on ${REDIRECT} …`);
open(authUrl.toString());

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`);
  if (url.pathname !== "/oauth2callback") { res.writeHead(404).end(); return; }
  const err = url.searchParams.get("error");
  const code = url.searchParams.get("code");
  if (err || !code || url.searchParams.get("state") !== state) {
    res.writeHead(400, { "content-type": "text/plain" }).end("authorisation failed or state mismatch; check the terminal");
    server.close(() => process.exit(1));
    return;
  }
  try {
    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId, client_secret: clientSecret, code,
        code_verifier: verifier, grant_type: "authorization_code", redirect_uri: REDIRECT,
      }),
    });
    const body = await tokenRes.json();
    if (!tokenRes.ok || !body.refresh_token) {
      res.writeHead(500, { "content-type": "text/plain" }).end("Google did not return a refresh token; see the terminal");
      console.error("\nToken exchange failed:", body.error ?? tokenRes.status, body.error_description ?? "");
      console.error("If this says no refresh token, remove the app's access at https://myaccount.google.com/permissions and run again.");
      server.close(() => process.exit(1));
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(
      "<h2>Done</h2><p>You can close this tab and return to the terminal.</p>");
    console.log("\n=== MAIL_GMAIL_REFRESH_TOKEN (set this on the API host, keep it secret) ===\n");
    console.log(body.refresh_token);
    console.log("\nThen redeploy and check /health for \"mailToken\":\"ok\".\n");
    console.log("Reminder: publish the OAuth consent screen, or Google expires this token after 7 days.\n");
    server.close(() => process.exit(0));
  } catch (e) {
    res.writeHead(500).end("token exchange failed");
    console.error(e);
    server.close(() => process.exit(1));
  }
});
server.listen(PORT, "127.0.0.1");
