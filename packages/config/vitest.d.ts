import type { UserConfigFnObject } from 'vitest/config';

export interface ArgosVitestOptions {
  environment?: 'node' | 'jsdom';
}

export declare function argosVitestConfig(options?: ArgosVitestOptions): UserConfigFnObject;
