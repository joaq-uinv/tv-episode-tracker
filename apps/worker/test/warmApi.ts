// The Worker imports the HTTP API on its first request (src/index.ts,
// architecture §8), so without this the first API call in each test file pays
// for loading it: about 2 s locally, near the 5 s test timeout on CI runners.
// Loading it here, before the tests, keeps that cost out of every test.
await import('../src/http/api');

export {};
