import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

// Tests share one Kernel venv that survives between runs.
process.env.PI_IPYTHON_VENV_DIR ??= resolve("node_modules/.cache/pi-ipython/kernel-venv");

// One BLAS thread per Kernel: otherwise every Kernel start spins up a thread per core, and parallel test files
// starve each other (about 2 s of CPU per Kernel on 16 cores).
for (const name of ["OPENBLAS_NUM_THREADS", "OMP_NUM_THREADS", "MKL_NUM_THREADS"]) process.env[name] ??= "1";

export default defineConfig(({ mode }) => {
	// Shorter Kernel timeouts (src/kernel/test-timeouts.ts), so busy and stuck-Kernel tests do not wait out the
	// production values. `--mode real-timeouts` (npm run test:ts:real-timeouts) keeps the production values.
	if (mode !== "real-timeouts") {
		process.env.PI_IPYTHON_TEST_BUSY_WAIT_MS ??= "1000";
		process.env.PI_IPYTHON_TEST_SHUTDOWN_MS ??= "500";
		process.env.PI_IPYTHON_TEST_ABORT_GRACE_MS ??= "300";
		process.env.PI_IPYTHON_TEST_STATE_LISTING_MS ??= "1000";
	}
	return {
		test: {
			include: ["test/**/*.test.ts"],
			globalSetup: ["test/global-setup.ts"],
			testTimeout: 30_000,
		},
	};
});
