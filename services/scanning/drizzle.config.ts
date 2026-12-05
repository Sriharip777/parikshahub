import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './services/scanning/schema.ts',
  out: './services/scanning/migrations',
});
