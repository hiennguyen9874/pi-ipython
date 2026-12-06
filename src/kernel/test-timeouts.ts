/**
 * A Kernel timeout, shortened by the test suite through `PI_IPYTHON_TEST_<NAME>_MS` (see vitest.config.ts);
 * pi never sets these, so users get `ms`.
 */
export function kernelTimeout(name: string, ms: number): number {
	const override = Number(process.env[`PI_IPYTHON_TEST_${name}_MS`]);
	return Number.isFinite(override) && override > 0 ? override : ms;
}
