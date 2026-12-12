id: T2PR-4
# "Read first" flags files that are not risky

The PR description tells the reviewer which files to read first. On this repo's own PR #1 it listed `README.md` and `src/review.ts` as "cryptography or secrets". Neither has anything to do with cryptography. The patterns in `readingOrder` (`src/evidence.ts`) match parts of words and prose, so `sign` matches "design" and "assign", `hash` matches any mention, and documentation counts as code. A list that is often wrong teaches reviewers to skip it.

- [ ] Documentation files (`.md`, `.mdx`, `.txt`, `.rst`) are never listed
- [ ] Words match as whole words or as parts of identifiers (`signToken`, `session_id`, `refundTotal`), not inside other words ("design", "assign", "author", "display")
- [ ] Comments alone do not make a file risky
- [ ] Real cases are still listed: `src/auth.js`, a file that calls `jwt.sign(`, a file that computes a `refund`, and a `.sql` migration
- [ ] Deleted files and large changes are still listed
- [ ] The tests cover the false positives named above
