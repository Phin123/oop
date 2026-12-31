/** Says what is wrong with DATABASE_URL. Logs are public, so messages must never include any part of it. */
export function databaseUrlProblem(value: string): string | null {
  if (!value.trim()) return "It is empty. Add DATABASE_URL to the staging environment's secrets (docs/STAGING.md, step 2)";
  if (/^\s*DATABASE_URL\s*=/i.test(value)) return 'It starts with "DATABASE_URL=". Save only what comes after the equals sign';
  if (/^\s*psql\s/i.test(value)) return 'It starts with "psql". Save only the part from postgresql:// onwards, without quotes';
  if (/^\s*["'`<]|["'`>]\s*$/.test(value)) return 'It has quotation marks or brackets around it. Remove them';
  if (/YOUR-PASSWORD/i.test(value)) return 'It still contains [YOUR-PASSWORD]. Replace that, including the square brackets, with the database password';
  if (/^\s*https?:/i.test(value)) return 'It is a web address (https://). That belongs in SUPABASE_URL. DATABASE_URL starts with postgresql://';
  if (/^\s*(sb_|eyJ)/.test(value)) return 'It is an API key. That belongs in SUPABASE_SERVICE_KEY. DATABASE_URL starts with postgresql://';
  if (/^\s*jdbc:/i.test(value)) return 'It is the JDBC form. In Supabase, choose the URI form, which starts with postgresql://';
  if (/\n\s*\S/.test(value.trim())) return 'It has more than one line. Save only the single line that starts with postgresql://';
  if (!/^\s*postgres(ql)?:\/\//.test(value)) return 'It does not start with postgresql://. Copy the whole Session pooler address, not only the password or the host';
  if (/\s/.test(value)) return 'It contains a space or a line break. Remove it';
  const password = /^[^:]+:\/\/[^:@/]*:(.*)@[^@]*$/.exec(value)?.[1];
  if (!password) return 'It has no password in it. It should look like postgresql://postgres.PROJECT:PASSWORD@HOST:5432/postgres';
  if (/^\[.*\]$/.test(password)) return 'The password still has square brackets around it. Remove the [ and the ]';
  if (/[^A-Za-z0-9._~%!$&'()*+,;=-]/.test(password) || /%(?![0-9A-Fa-f]{2})/.test(password) || !URL.canParse(value)) return 'The password contains a symbol that breaks the address. In Supabase, reset the database password to letters and numbers only, then save the address again';
  const url = new URL(value);
  if (url.port === '6543') return 'It is the Transaction pooler address (6543). Use the Session pooler, which contains :5432';
  if (/^db\..*\.supabase\.co$/.test(url.hostname)) return 'It is the Direct connection address, which GitHub cannot reach. Use the Session pooler, whose host ends in pooler.supabase.com';
  if (!url.hostname.endsWith('.pooler.supabase.com')) return 'Its host is not a Supabase Session pooler, which ends in pooler.supabase.com';
  return null;
}

if (process.argv[1] === import.meta.filename) {
  const problem = databaseUrlProblem(process.env.DATABASE_URL ?? '');
  console.log(problem ? `::error title=DATABASE_URL needs correcting::${problem}` : 'DATABASE_URL has the right form');
  process.exitCode = problem ? 1 : 0;
}
