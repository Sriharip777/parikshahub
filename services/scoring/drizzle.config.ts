import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './services/scoring/schema.ts',
  out: './services/scoring/migrations',
});
