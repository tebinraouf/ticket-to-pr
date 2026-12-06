# Ledger engineering standards

- Every amount is an integer number of cents. Never use floating-point dollars.
- Rounding is half up, and only happens at the edge where a fraction appears.
- Invalid input throws: `TypeError` for the wrong type, `RangeError` for an out-of-range value.
- Every behaviour change ships with a test in `test/`, using `node:test` and `node:assert/strict`.
- No new dependencies.
- Keep functions small and exported from `src/money.js`.
