# Injected bug verification

These are opt-in backend fault modes controlled by `BUG`. They are off when `BUG` is empty. The runtime behavior has not been exercised in the Docker/browser verifier here; do not treat any mode as detected until `scripts/run-all.ps1` records its actual report.

Run `powershell -ExecutionPolicy Bypass -File scripts/run-all.ps1` from the repository. The script writes the real process exit code, verifier status, failing requirement IDs, and archived report path for each run below. It runs the verifier with `BUG` removed from its environment.

| Mode | Expected requirement | Outcome | Report |
|---|---|---|---|
| Clean baseline 1–5 | all requirements pass | UNTESTED | — |
| `double-join` | VER-006 | UNTESTED | — |
| `fake-live` | VER-015 | UNTESTED | — |
| `wrong-drone` | VER-008 | UNTESTED | — |
| `replay-dupe` | VER-014 | UNTESTED | — |
| `leak` | VER-011 | UNTESTED | — |

`DETECTED` means the matching requirement ID failed. `MISSED` means the verifier reported healthy despite the selected bug. `OTHER_VIOLATIONS` means the run failed, but not at the expected requirement. A missing or malformed report is recorded separately.
