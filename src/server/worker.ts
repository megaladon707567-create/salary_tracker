import { contextFromEnv, logError } from './context.ts';
import { runJob, type JobName } from './jobs.ts';

const ctx = contextFromEnv();
const lastRun = new Map<JobName, string>();
let busy = false;

async function tick(): Promise<void> {
  if (busy) return;
  busy = true;
  const stamp = ctx.now().toISOString();
  // Ключ периода меняется раз в сутки или раз в час; пропущенный из-за перезапуска период выполнится сразу.
  const due: [JobName, string][] = [
    ['extend', stamp.slice(0, 10)],
    ['cleanup', stamp.slice(0, 10)],
    ['reminders', stamp.slice(0, 13)],
  ];
  for (const [name, period] of due) {
    if (lastRun.get(name) === period) continue;
    try {
      await runJob(ctx, name);
      lastRun.set(name, period);
    } catch (e) {
      logError(`job:${name}`, e);
    }
  }
  busy = false;
}

const timer = setInterval(() => void tick(), 30_000);
void tick();

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    clearInterval(timer);
    void ctx.pool.end().finally(() => process.exit(0));
  });
}
