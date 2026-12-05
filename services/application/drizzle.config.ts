import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './services/application/schema.ts',
  out: './services/application/migrations',
});
