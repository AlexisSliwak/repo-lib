import {availableParallelism} from 'node:os';
import {defineConfig} from 'vitest/config';

// Integration tests spawn real Git processes, SQLite vaults, and TypeScript
// builds. Capping Windows worker fan-out prevents process-creation and
// filesystem contention on high-core hosts from inflating test latency.
const windowsWorkers = process.platform === 'win32' ? {maxWorkers: Math.min(availableParallelism(), 8)} : {};

export default defineConfig({
	test: {
		environment: 'node',
		setupFiles: ['tests/setup.ts'],
		include: ['tests/**/*.test.{ts,tsx,mjs}'],
		...windowsWorkers,
		testTimeout: 60_000,
		hookTimeout: 60_000,
		coverage: {
			provider: 'v8',
			include: ['src/core/**/*.{ts,tsx}'],
			exclude: ['src/core/types.ts'],
			reporter: ['text', 'json-summary'],
			thresholds: {
				lines: 90,
				functions: 90,
				statements: 90,
				branches: 85,
			},
		},
	},
});
