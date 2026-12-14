// Retry only explicitly read-only operations. Never replay database mutations.
const TRANSIENT = new Set([0, 408, 502, 503, 504, 520, 521, 522, 523, 524, 525, 526]);
export function isTransientReadFailure(result) {
  return !!result?.error && TRANSIENT.has(result.status);
}
export async function readWithRetry(buildQuery, operation, wait = ms => new Promise(resolve => setTimeout(resolve, ms))) {
  const delays = [400, 1000];
  for (let attempt = 0; ; attempt++) {
    const result = await buildQuery().abortSignal(AbortSignal.timeout(3500));
    if (!isTransientReadFailure(result)) return result;
    console.warn("Supabase read unavailable", { operation, attempt: attempt + 1, status: result.status });
    if (attempt >= delays.length) return result;
    await wait(delays[attempt]);
  }
}
