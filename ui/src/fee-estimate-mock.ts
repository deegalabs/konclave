// The fee estimate a screen test mocks in (`useFeeEstimate` needs the wasm and an effect, which a
// static render runs neither of). One copy, held to the device's own rule by fee-estimate.test.ts, so
// a change to the rule turns that test red instead of leaving eleven mocks on the old figure.
export const mockFeeEstimate = (destinations: number): number => 5000 * Math.max(2, Math.max(1, destinations) + 1)
