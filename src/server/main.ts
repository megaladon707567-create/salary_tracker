import { buildApp } from './app.ts';
import { contextFromEnv, migrate } from './context.ts';

const ctx = contextFromEnv();
await migrate(ctx.pool);
const app = buildApp(ctx, { staticDir: 'dist', trustProxy: process.env.TRUST_PROXY === '1' });
await app.listen({ port: Number(process.env.PORT ?? 3000), host: process.env.HOST ?? '127.0.0.1' });

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => void app.close().then(() => ctx.pool.end()).finally(() => process.exit(0)));
}
