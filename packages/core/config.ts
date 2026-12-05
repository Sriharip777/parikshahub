export function env(key: string, fallback?: string): string {
  const value = process.env[key] ?? fallback;
  if (value === undefined) throw new Error(`Missing required env var ${key}`);
  return value;
}

export function envInt(key: string, fallback?: number): number {
  const raw = process.env[key];
  if (raw === undefined) {
    if (fallback === undefined) throw new Error(`Missing required env var ${key}`);
    return fallback;
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`Env var ${key} is not a number: ${raw}`);
  return n;
}
