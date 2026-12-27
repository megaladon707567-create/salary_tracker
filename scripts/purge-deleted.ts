// Запускать после восстановления базы из копии: повторно удаляет удалённые аккаунты по списку ID.
import { contextFromEnv, purgeDeleted } from '../src/server/context.ts';

const ctx = contextFromEnv();
console.log(`Удалено аккаунтов: ${await purgeDeleted(ctx)}`);
await ctx.pool.end();
