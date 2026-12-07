import { Test, TestingModule } from '@nestjs/testing';
import { WorkerModule } from '../../src/worker.module.js';

/** Boots the real worker (queue consumers included) inside the test process. */
export async function createTestWorker(): Promise<TestingModule> {
  const worker = await Test.createTestingModule({
    imports: [WorkerModule],
  }).compile();
  await worker.init();
  return worker;
}
