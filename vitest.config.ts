import { defineConfig } from 'vitest/config';

export default defineConfig({
    test: {
        include: ['tests/**/*.test.ts', 'tests/**/*.test.tsx'],
        environment: 'node',
        globals: true,
        pool: 'threads',
        maxWorkers: 2,
    },
});
