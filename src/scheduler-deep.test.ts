import { describe, test, expect, spyOn } from 'bun:test';
import 'reflect-metadata';
import { Container } from '@galaxy-stack/orbit-core';
import { CronParser, CronExpressions } from './cron/cron-parser';
import { SchedulerService, SchedulerRegistry } from './scheduler/scheduler.service';
import { ScheduleModule, SCHEDULE_OPTIONS } from './schedule.module';
import { Scheduler, Cron, Interval, Timeout } from './decorators/schedule.decorators';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('CronParser edge cases', () => {
  test('getNextRun handles seconds-only increments and exact seconds', () => {
    const from = new Date(2026, 8, 21, 10, 15, 30);
    const next = CronParser.getNextRun('45 15 10 * * *', from);
    expect(next.getHours()).toBe(10);
    expect(next.getMinutes()).toBe(15);
    expect(next.getSeconds()).toBe(45);
  });

  test('single-value step ranges and comma lists with steps', () => {
    const d = (second: number) => new Date(2026, 8, 21, 10, 0, second);
    // '5/10' -> starts at 5, runs to max (59) stepping 10
    const cron = CronParser.parse('5/10 * * * * *');
    expect(CronParser.matches(cron, d(5))).toBe(true);
    expect(CronParser.matches(cron, d(15))).toBe(true);
    expect(CronParser.matches(cron, d(20))).toBe(false);

    // */5,30,45 style list of steps/literals
    const mixed = CronParser.parse('*/30,45 * * * * *');
    expect(CronParser.matches(mixed, d(0))).toBe(true);
    expect(CronParser.matches(mixed, d(30))).toBe(true);
    expect(CronParser.matches(mixed, d(45))).toBe(true);
    expect(CronParser.matches(mixed, d(15))).toBe(false);
  });

  test('getNextNRuns returns consecutive runs and getDelayToNextRun is positive', () => {
    const from = new Date(2026, 8, 21, 10, 0, 0);
    const runs = CronParser.getNextNRuns('* * * * *', 3, from);
    expect(runs).toHaveLength(3);
    expect(runs[0].getMinutes()).toBe(1);
    expect(runs[1].getMinutes()).toBe(2);
    expect(runs[2].getMinutes()).toBe(3);
    expect(CronParser.getDelayToNextRun('* * * * *')).toBeGreaterThan(0);

    const empty = CronParser.getNextNRuns('* * * * *', 0, from);
    expect(empty).toEqual([]);
  });

  test('throws when no matching time exists within the iteration budget', () => {
    // February 31 never exists
    const from = new Date(2026, 0, 1, 0, 0, 0);
    expect(() => CronParser.getNextRun('0 0 0 31 2 *', from)).toThrow('Could not find next run time');
  });

  test('CronExpressions presets parse cleanly', () => {
    for (const [name, expression] of Object.entries(CronExpressions)) {
      const parsed = CronParser.parse(expression);
      expect(parsed.second, name).toBeDefined();
    }
    const weekday = CronParser.parse(CronExpressions.EVERY_WEEKDAY);
    const saturday = new Date(2026, 8, 26, 0, 0, 0);
    const monday = new Date(2026, 8, 21, 0, 0, 0);
    expect(CronParser.matches(weekday, monday)).toBe(true);
    expect(CronParser.matches(weekday, saturday)).toBe(false);
  });
});

describe('SchedulerRegistry', () => {
  test('add/get/delete for cron, interval and timeout with duplicate guards', () => {
    const registry = new SchedulerRegistry();
    const job = { name: 'j', type: 'cron', expression: '* * * * * *', handler: () => {}, running: false, disabled: false } as any;

    registry.addCronJob('j', job);
    expect(registry.getCronJob('j')).toBe(job);
    expect(registry.getCronJobs().size).toBe(1);
    expect(() => registry.addCronJob('j', job)).toThrow('Cron job "j" already exists');
    job.timerId = setTimeout(() => {}, 10000) as any;
    registry.deleteCronJob('j');
    expect(registry.getCronJob('j')).toBeUndefined();

    const intervalJob = { ...job, name: 'i', type: 'interval', interval: 1000 };
    registry.addInterval('i', intervalJob);
    expect(registry.getInterval('i')).toBe(intervalJob);
    expect(registry.getIntervals().size).toBe(1);
    expect(() => registry.addInterval('i', intervalJob)).toThrow('Interval "i" already exists');
    intervalJob.timerId = setInterval(() => {}, 10000) as any;
    registry.deleteInterval('i');
    expect(registry.getInterval('i')).toBeUndefined();

    const timeoutJob = { ...job, name: 't', type: 'timeout', timeout: 1000 };
    registry.addTimeout('t', timeoutJob);
    expect(registry.getTimeout('t')).toBe(timeoutJob);
    expect(registry.getTimeouts().size).toBe(1);
    expect(() => registry.addTimeout('t', timeoutJob)).toThrow('Timeout "t" already exists');
    timeoutJob.timerId = setTimeout(() => {}, 10000) as any;
    registry.deleteTimeout('t');
    expect(registry.getTimeout('t')).toBeUndefined();

    // deleting a non-existent job does not throw
    registry.deleteCronJob('nope');
    registry.deleteInterval('nope');
    registry.deleteTimeout('nope');
  });

  test('stopAll clears every job type', () => {
    const registry = new SchedulerRegistry();
    registry.addCronJob('c', { name: 'c', type: 'cron', expression: '* * * * * *', handler: () => {}, running: false, disabled: false } as any);
    registry.addInterval('i', { name: 'i', type: 'interval', interval: 1000, handler: () => {}, running: false, disabled: false } as any);
    registry.addTimeout('t', { name: 't', type: 'timeout', timeout: 1000, handler: () => {}, running: false, disabled: false } as any);
    registry.stopAll();
    expect(registry.getCronJobs().size).toBe(0);
    expect(registry.getIntervals().size).toBe(0);
    expect(registry.getTimeouts().size).toBe(0);
  });
});

describe('SchedulerService runtime', () => {
  test('registerScheduler ignores non-@Scheduler classes and registerScheduledProviders delegates', () => {
    class Plain {}
    const scheduler = new SchedulerService();
    scheduler.registerScheduler(new Plain());
    expect(scheduler.getRegistry().getCronJobs().size).toBe(0);

    @Scheduler()
    class WithJobs {
      ran = 0;
      @Cron('0 0 0 1 1 *', { name: 'yearly' })
      yearly() { this.ran++; }
    }
    const seen: any[] = [];
    const original = scheduler.registerScheduler.bind(scheduler);
    scheduler.registerScheduler = (instance: any) => { seen.push(instance.constructor.name); original(instance); };
    scheduler.registerScheduledProviders([new Plain(), new WithJobs()]);
    expect(seen).toEqual(['Plain', 'WithJobs']);
    expect(scheduler.getRegistry().getCronJob('yearly')).toBeDefined();
    scheduler.stopAll();
    expect(scheduler.getRegistry().getCronJobs().size).toBe(0);
  });

  test('interval jobs run and skip overlapping executions; errors are logged; runOnInit fires', async () => {
    const scheduler = new SchedulerService();
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      let count = 0;
      scheduler.addInterval('fast', 10, async () => {
        count++;
        if (count === 2) throw new Error('interval boom');
      }, true);
      await sleep(65);
      expect(count).toBeGreaterThanOrEqual(2);
      expect(errorSpy).toHaveBeenCalled();
      const job = scheduler.getRegistry().getInterval('fast')!;
      expect(job.lastRun).toBeInstanceOf(Date);
      scheduler.stopAll();
      const countAfterStop = count;
      await sleep(30);
      expect(count).toBe(countAfterStop);
    } finally {
      errorSpy.mockRestore();
    }
  });

  test('timeout jobs run once and remove themselves from the registry', async () => {
    const scheduler = new SchedulerService();
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      let ok = 0;
      scheduler.addTimeout('once', 10, () => { ok++; });
      scheduler.addTimeout('fails', 10, () => { throw new Error('timeout boom'); });
      await sleep(40);
      expect(ok).toBe(1);
      expect(scheduler.getRegistry().getTimeout('once')).toBeUndefined();
      expect(scheduler.getRegistry().getTimeout('fails')).toBeUndefined();
      expect(errorSpy).toHaveBeenCalled();
      scheduler.stopAll();
    } finally {
      errorSpy.mockRestore();
    }
  });

  test('cron jobs execute via scheduled delay, catch handler errors and support runOnInit', async () => {
    const original = CronParser.getDelayToNextRun;
    CronParser.getDelayToNextRun = () => 10;
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const scheduler = new SchedulerService();
      let scheduledRuns = 0;
      let initRuns = 0;
      scheduler.addCronJob('tick', '* * * * * *', () => {
        scheduledRuns++;
        if (scheduledRuns === 1) throw new Error('cron boom');
      }, false);
      scheduler.addCronJob('init', '* * * * * *', () => { initRuns++; }, true);

      await sleep(35);
      expect(scheduledRuns).toBeGreaterThanOrEqual(2);
      expect(initRuns).toBeGreaterThanOrEqual(1);
      expect(errorSpy).toHaveBeenCalled();
      const job = scheduler.getRegistry().getCronJob('tick')!;
      expect(job.lastRun).toBeInstanceOf(Date);
      expect(job.nextRun).toBeInstanceOf(Date);

      // disabling a job stops rescheduling
      job.disabled = true;
      const runsAtDisable = scheduledRuns;
      scheduler.getRegistry().deleteCronJob('tick');
      await sleep(30);
      expect(scheduledRuns).toBe(runsAtDisable);
      scheduler.stopAll();
    } finally {
      CronParser.getDelayToNextRun = original;
      errorSpy.mockRestore();
    }
  });

  test('registerScheduler wires cron/interval/timeout with custom and default names', async () => {
    const scheduler = new SchedulerService();
    @Scheduler()
    class Named {
      hits: string[] = [];
      @Cron('* * * * * *', { name: 'c1' })
      c1() { this.hits.push('cron'); }
      @Interval(100000)
      i1() { this.hits.push('interval'); }
      @Timeout(100000)
      t1() { this.hits.push('timeout'); }
    }
    const instance = new Named();
    scheduler.registerScheduler(instance);
    expect(scheduler.getRegistry().getCronJob('c1')).toBeDefined();
    expect(scheduler.getRegistry().getInterval('Named.i1')).toBeDefined();
    expect(scheduler.getRegistry().getTimeout('Named.t1')).toBeDefined();
    scheduler.stopAll();
  });
});

describe('ScheduleModule module wiring', () => {
  test('forRoot resolves SchedulerService + SchedulerRegistry from a container', async () => {
    const dm = ScheduleModule.forRoot({});
    const container = new Container();
    container.registerMany(dm.providers as any[]);
    const registry = await container.resolve<SchedulerRegistry>((dm.providers as any[]).find((p: any) => p.provide === Symbol.for('SCHEDULER_REGISTRY'))?.provide ?? (await import('./scheduler/scheduler.service')).SCHEDULER_REGISTRY);
    const service = await container.resolve<SchedulerService>(SchedulerService);
    expect((service as SchedulerService).getRegistry()).toBe(registry);
    expect(await container.resolve<any>(SCHEDULE_OPTIONS as any)).toEqual({});
  });

  test('registerScheduledProviders without an explicit scheduler resolves it from the container', async () => {
    @Scheduler()
    class Boot {
      @Timeout(100000, { name: 'boot-timeout' })
      run() {}
    }
    const dm = ScheduleModule.forRoot({});
    const container = new Container();
    container.registerMany(dm.providers as any[]);
    container.register(Boot);
    await container.resolve(Boot);
    const count = await ScheduleModule.registerScheduledProviders(container);
    expect(count).toBe(1);
    const service = await container.resolve<SchedulerService>(SchedulerService);
    expect((service as SchedulerService).getRegistry().getTimeout('boot-timeout')).toBeDefined();
    service.stopAll();
  });
});