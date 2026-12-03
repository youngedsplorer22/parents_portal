// One-time sign-in for the Google account that will keep the registration PDFs.
//
//   npm run drive:authorize
//
// Needs GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET and GOOGLE_DRIVE_ACCOUNT in apps/api/.env (see
// GOOGLE_DRIVE_SETUP.md at the project root). It opens Google's sign-in page; sign in as the DESTINATION account and
// choose Allow. The tool checks it really is that account, then saves the new refresh token straight into apps/api/.env
// (replacing any GOOGLE_DRIVE_REFRESH_TOKEN line there). The token is never printed, logged or shown on screen.
// It refuses to run unless .env is ignored by git, and it keeps the file readable by its owner only.
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { OAuthError, runAuthorization } from "../src/modules/pdf-storage/oauth.js";

const { GOOGLE_OAUTH_CLIENT_ID: clientId, GOOGLE_OAUTH_CLIENT_SECRET: clientSecret, GOOGLE_DRIVE_ACCOUNT: account } = process.env;
const ENV_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", ".env");
const KEY = "GOOGLE_DRIVE_REFRESH_TOKEN";

class LocalError extends Error {}

/** git must ignore the file, so the token can never be committed by accident. */
function assertIgnoredByGit() {
  const r = spawnSync("git", ["check-ignore", "-q", ENV_PATH], { cwd: dirname(ENV_PATH), stdio: "ignore" });
  if (r.status !== 0) throw new LocalError("apps/api/.env is not ignored by git (or git is unavailable), so nothing was authorised or saved. Fix that first.");
}

/** Replaces (or adds) the one line and nothing else. Written to a private temporary file, then moved into place. */
function saveToken(token) {
  const text = existsSync(ENV_PATH) ? readFileSync(ENV_PATH, "utf8") : "";
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const kept = lines.filter((l) => !new RegExp(`^\\s*${KEY}\\s*=`).test(l));
  kept.push(`${KEY}=${token}`);
  const tmp = `${ENV_PATH}.tmp-${process.pid}`;
  writeFileSync(tmp, `${kept.join("\n")}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, ENV_PATH);
  chmodSync(ENV_PATH, 0o600);
}

try {
  assertIgnoredByGit();
  const { refreshToken, email } = await runAuthorization({
    clientId,
    clientSecret,
    account,
    log: (line) => console.log(line),
    openUrl: (url) => {
      console.log(`\nOpen this address in your browser (it should open by itself), sign in as ${account}, and choose Allow:\n\n${url}\n`);
      if (process.platform === "darwin") spawn("open", [url], { stdio: "ignore", detached: true }).unref();
    },
  });
  saveToken(refreshToken);
  console.log(`\nAuthorised as ${email}. That is the destination account.\n`);
  console.log(`The new refresh token was saved to apps/api/.env as ${KEY} (not shown here, owner-only file permissions).`);
  console.log("Nothing was sent anywhere else. To use it in production, set the same variable in Railway yourself.");
  console.log("To test it locally, make sure PDF_STORAGE=google-drive is set, then run:  npm run drive:check\n");
} catch (err) {
  console.error(`\n${err instanceof OAuthError || err instanceof LocalError ? err.message : "The authorisation did not complete. Run the command again."}\n`);
  process.exit(1);
}
