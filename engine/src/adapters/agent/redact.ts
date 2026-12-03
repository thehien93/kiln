const SECRET_NAME = /key|token|secret|password|passwd|credential|auth/i;

/**
 * Returns a function that replaces every secret-looking env value in a text. A value counts as secret when its
 * name looks like one (4+ characters) or when it is long (20+, not a path). Used on stderr, events and raw handoff text:
 * keys travel in env only and must never come back out in results.
 */
export function makeRedactor(env: Readonly<Record<string, string>>): (text: string) => string {
  const secrets = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if ((SECRET_NAME.test(name) && value.length >= 4) || (value.length >= 20 && !value.includes("/"))) secrets.add(value);
  }
  const ordered = [...secrets].sort((a, b) => b.length - a.length);
  return (text) => {
    let out = text;
    for (const s of ordered) out = out.split(s).join("[redacted]");
    return out;
  };
}
