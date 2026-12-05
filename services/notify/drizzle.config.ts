import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './services/notify/schema.ts',
  out: './services/notify/migrations',
});
