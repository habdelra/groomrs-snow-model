import type { FastifyBaseLogger } from 'fastify';
import { BlockedError } from '../errors.ts';
import type { SnowModel } from './model.ts';
import { claimNext, finishJob, renewLease } from './queue.ts';

const LEASE_SECONDS = 60;

// Polls Postgres for runnable jobs and runs up to `concurrency` of them at
// once, each slot one job at a time; claimNext keeps two jobs of one resort
// from running together. A job's lease is renewed while it runs; if this
// process dies, the lease lapses and the job is claimed again (resuming from
// the checkpoints it already saved).
export class Worker {
  readonly #model: SnowModel;
  readonly #log: FastifyBaseLogger;
  readonly #pollMs: number;
  readonly #concurrency: number;
  #stopped = false;
  #loops: Promise<void>[] | undefined;
  readonly #wakes = new Set<() => void>();
  // Resorts a slot of this worker is running, which claimNext skips.
  readonly #running = new Set<string>();

  constructor(
    model: SnowModel,
    log: FastifyBaseLogger,
    pollMs: number,
    concurrency = 1,
  ) {
    this.#model = model;
    this.#log = log;
    this.#pollMs = pollMs;
    this.#concurrency = Math.max(1, concurrency);
  }

  start(): void {
    this.#loops ??= Array.from({ length: this.#concurrency }, () =>
      this.#run(),
    );
  }

  // Skip the rest of the current poll interval in every idle slot, e.g. right
  // after a job is created.
  nudge(): void {
    for (const wake of [...this.#wakes]) wake();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.nudge();
    await Promise.all(this.#loops ?? []);
  }

  async #run(): Promise<void> {
    while (!this.#stopped) {
      let worked = false;
      try {
        worked = await this.#runOne();
      } catch (err) {
        this.#log.error({ err }, 'worker poll failed');
      }
      if (!worked && !this.#stopped) {
        await new Promise<void>((resolve) => {
          const wake = () => {
            clearTimeout(timer);
            this.#wakes.delete(wake);
            resolve();
          };
          const timer = setTimeout(wake, this.#pollMs);
          this.#wakes.add(wake);
        });
      }
    }
  }

  async #runOne(): Promise<boolean> {
    const job = await claimNext(LEASE_SECONDS, [...this.#running]);
    if (!job) return false;
    this.#running.add(job.resortId);
    const log = this.#log.child({
      jobId: job.id,
      kind: job.kind,
      resort: job.resortId,
    });
    log.info({ attempt: job.attempts }, 'job started');
    const heartbeat = setInterval(
      () => {
        renewLease(job.id, LEASE_SECONDS).catch((err) =>
          log.warn({ err }, 'lease renewal failed'),
        );
      },
      (LEASE_SECONDS * 1000) / 4,
    );
    try {
      const { resultId } = await this.#model.run(job);
      await finishJob(job.id, 'complete', { resultId });
      log.info({ resultId }, 'job complete');
    } catch (err) {
      if (err instanceof BlockedError) {
        await finishJob(job.id, 'blocked', {
          error: {
            reason: err.reason,
            message: err.message,
            details: err.details,
          },
        });
        log.warn({ reason: err.reason }, err.message);
      } else {
        const message = err instanceof Error ? err.message : String(err);
        await finishJob(job.id, 'failed', {
          error: { reason: 'error', message },
        });
        log.error({ err }, 'job failed');
      }
    } finally {
      clearInterval(heartbeat);
      this.#running.delete(job.resortId);
    }
    return true;
  }
}
