// Локальная PostgreSQL для разработки и тестов. Слушает только 127.0.0.1.
import { spawn, type ChildProcess } from 'node:child_process';
import { cpSync, existsSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import pg from 'pg';

const exe = process.platform === 'win32' ? '.exe' : '';

function binDir(): string {
  // Копия в коротком пути: PostgreSQL в Windows не работает с путями длиннее 260 знаков.
  const target = resolve('.pg');
  if (!existsSync(join(target, 'bin', `postgres${exe}`))) {
    const os = process.platform === 'win32' ? 'windows' : process.platform;
    cpSync(resolve('node_modules', '@embedded-postgres', `${os}-${process.arch}`, 'native'), target, { recursive: true });
  }
  return join(target, 'bin');
}

const run = (file: string, args: string[]) => new Promise<void>((ok, fail) => {
  const p = spawn(file, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  p.stderr.on('data', (d) => { err += d; });
  p.on('error', fail);
  p.on('exit', (code) => (code === 0 ? ok() : fail(new Error(`${file}: ${err}`))));
});

export const freePort = () => new Promise<number>((ok, fail) => {
  const s = createServer();
  s.on('error', fail);
  s.listen(0, '127.0.0.1', () => {
    const { port } = s.address() as { port: number };
    s.close(() => ok(port));
  });
});

export async function startPostgres(dataDir: string, opts: { temporary?: boolean } = {}) {
  const bin = binDir();
  const data = resolve(dataDir);
  // После жёсткой остановки прошлый сервер этой же папки мог остаться запущенным.
  if (existsSync(join(data, 'postmaster.pid'))) {
    await run(join(bin, `pg_ctl${exe}`), ['stop', '-D', data, '-m', 'fast', '-w']).catch(() => {});
  }
  if (opts.temporary) rmSync(data, { recursive: true, force: true });
  if (!existsSync(join(data, 'PG_VERSION'))) {
    await run(join(bin, `initdb${exe}`), ['-D', data, '-U', 'postgres', '-A', 'trust', '-E', 'UTF8', '--locale=C', ...(opts.temporary ? ['--no-sync'] : [])]);
  }
  const port = await freePort();
  const args = ['-D', data, '-p', String(port), '-c', 'listen_addresses=127.0.0.1', '-c', 'timezone=UTC', '-c', 'log_min_messages=fatal'];
  if (process.platform !== 'win32') args.push('-c', 'unix_socket_directories=');
  if (opts.temporary) args.push('-c', 'fsync=off');
  const proc: ChildProcess = spawn(join(bin, `postgres${exe}`), args, { stdio: 'ignore' });
  let exited = false;
  proc.on('exit', () => { exited = true; });
  const base = `postgres://postgres@127.0.0.1:${port}`;

  for (let i = 0; ; i++) {
    const c = new pg.Client(`${base}/postgres`);
    try {
      await c.connect();
      await c.end();
      break;
    } catch (e) {
      if (exited || i > 150) throw new Error('PostgreSQL не запустилась', { cause: e });
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  return {
    url: (db: string) => `${base}/${db}`,
    async createDatabase(name: string) {
      const c = new pg.Client(`${base}/postgres`);
      await c.connect();
      const { rowCount } = await c.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
      if (!rowCount) await c.query(`CREATE DATABASE "${name}"`);
      await c.end();
      return `${base}/${name}`;
    },
    async stop() {
      if (!exited) await run(join(bin, `pg_ctl${exe}`), ['stop', '-D', data, '-m', 'fast', '-w']);
      if (opts.temporary) rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}
