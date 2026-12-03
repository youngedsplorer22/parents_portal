// Local provisioning for Sales accounts.
// There is deliberately NO HTTP endpoint for this. Run it on the machine that can reach the database:
//
//   npm run staff -- create sales         a Sales account for an exact email address (asks for the email and name)
//   npm run staff -- disable <email>      disable an account and end its sessions
//   npm run staff -- enable <email>
//
// Sales have no password. They sign in on the portal with a one-time code sent to that email address, so nothing
// secret is typed here, shared, or stored. `npm run ops -- sales:allow` does the same with more checks.
// Uses DATABASE_URL from backend/.env (loaded by `npm run staff`); refuses non-local databases.
import { createInterface } from "node:readline";
import pg from "pg";
import { assertLocalDatabaseUrl } from "../src/config.js";
import { ProvisionError, ROLES, createStaff, setStaffDisabled } from "../src/modules/staff/provision.js";

/** Prompts: hidden input on a terminal; otherwise one line per prompt from stdin (for piping). */
export function createPrompter(input = process.stdin, output = process.stdout) {
  const tty = Boolean(input.isTTY);
  let lines = null;
  const nextLine = async () => {
    lines ??= createInterface({ input })[Symbol.asyncIterator]();
    const { value, done } = await lines.next();
    if (done) throw new ProvisionError("Input ended before all answers were given.");
    return value;
  };

  const ask = async (label) => {
    output.write(label);
    if (tty) {
      const rl = createInterface({ input, output, terminal: false });
      return new Promise((resolve) => rl.once("line", (l) => { rl.close(); resolve(l); }));
    }
    return nextLine();
  };

  return { ask };
}

export async function run(argv, { db, prompt = createPrompter(), log = console.log } = {}) {
  const [command, arg, ...rest] = argv;
  switch (command) {
    case "create": {
      const role = arg;
      if (!ROLES.includes(role)) throw new ProvisionError(`Usage: create <${ROLES.join("|")}>`);
      const email = (await prompt.ask("Email: ")).trim();
      const name = await prompt.ask("Name: ");
      const made = await createStaff(db, { email, name, role });
      log(`Created ${made.role} account for ${made.email}. They sign in on the portal with a code sent to that email.`);
      return;
    }
    case "disable":
    case "enable": {
      if (!arg) throw new ProvisionError(`Usage: ${command} <email>`);
      const done = await setStaffDisabled(db, { email: arg, disabled: command === "disable" });
      log(`${done.disabled ? "Disabled" : "Enabled"} ${done.email}.`);
      return;
    }
    default:
      throw new ProvisionError("Commands: create sales, disable <email>, enable <email>");
  }
}

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new ProvisionError("DATABASE_URL is not set (run through `npm run staff`).");
  assertLocalDatabaseUrl(url);
  const db = new pg.Pool({ connectionString: url, max: 2 });
  try {
    await run(process.argv.slice(2), { db });
  } finally {
    await db.end();
  }
}

const invokedDirectly = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (invokedDirectly) {
  main().catch((err) => {
    // Provisioning errors are safe to show. Anything else: the message only (no stack, no values).
    console.error(err instanceof ProvisionError ? err.message : `Failed: ${err?.message ?? err}`);
    process.exit(1);
  });
}
