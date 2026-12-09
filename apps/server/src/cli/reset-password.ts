// Sets a new random password for an account and signs it out everywhere.
// On the server:  docker compose exec server node dist/cli/reset-password.js you@example.com
import { createDb } from "../db/index.js";
import { hashPassword, randomToken } from "../lib/auth.js";

const email = process.argv[2]?.trim().toLowerCase();
if (!email || !process.env.DATABASE_URL) {
  console.error("Usage: node dist/cli/reset-password.js you@example.com");
  process.exit(1);
}
const sql = createDb(process.env.DATABASE_URL);
try {
  const password = randomToken(12);
  const rows = await sql<{ id: string }[]>`update users set password_hash = ${await hashPassword(password)} where email = ${email} returning id`;
  if (!rows[0]) {
    console.error(`No account with the email ${email}.`);
    process.exitCode = 1;
  } else {
    await sql`delete from refresh_tokens where user_id = ${rows[0].id}`;
    console.log(`New password for ${email}: ${password}\nSign in with it, then change it.`);
  }
} finally {
  await sql.end();
}
