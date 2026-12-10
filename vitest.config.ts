import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Only the factory's own tests; .claude/skills ships tests for Node's built-in runner.
    include: ['src/**/*.test.ts'],
  },
});
