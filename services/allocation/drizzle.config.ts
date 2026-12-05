import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './services/allocation/schema.ts',
  out: './services/allocation/migrations',
});
