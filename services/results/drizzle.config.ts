import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './services/results/schema.ts',
  out: './services/results/migrations',
});
