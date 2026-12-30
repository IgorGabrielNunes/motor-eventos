import { defineConfig } from 'prisma/config';

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  // `prisma generate` roda no build, sem banco; so o migrate precisa da URL.
  datasource: { url: process.env['DATABASE_URL'] ?? '' },
});
