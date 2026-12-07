import { Test, TestingModule, TestingModuleBuilder } from '@nestjs/testing';
import { WorkerModule } from '../../src/worker.module.js';

/** Boots the real worker (queue consumers included) inside the test process. */
export async function createTestWorker(
  customize: (builder: TestingModuleBuilder) => TestingModuleBuilder = (b) => b,
): Promise<TestingModule> {
  const worker = await customize(
    Test.createTestingModule({ imports: [WorkerModule] }),
  ).compile();
  await worker.init();
  return worker;
}
