#!/usr/bin/env python3
"""
Check that docs/traceability.md's assertion key matches scripts/verify-e2e.sh,
and that no reference in the document points past the end of the key.

WHY THIS EXISTS

The traceability matrix maps each requirement in the brief to the code that
implements it and the assertion that proves it, using labels E1, E2 and so on.
Those numbers are positional, so inserting one assertion renumbers every later
one. That is exactly what went wrong once: the key was regenerated from the
script after two assertions had been inserted, but the references in the
sections below were not moved with it, so everything from E12 up pointed two
assertions too low. A reader checking "revoking a key takes effect at once" was
sent to the environment-dumping refusal instead.

Nothing failed. The suite passed, the charts rendered, every test was green, and
the document was confidently wrong, which is the worst way for a document to be
wrong because the reader has no reason to doubt it.

WHAT IT CHECKS

1. The key has one row per `ok "..."` in the script, in the same order, with the
   same text. A mismatch means the key is stale.
2. No reference anywhere in the document exceeds the number of assertions.

WHAT IT CANNOT CHECK

Whether a reference points at the RIGHT assertion. E15 and E17 are both valid
numbers; only a human can say which one proves "a revoked key fails on its next
call". So this catches staleness and dangling numbers, not misattribution. After
inserting an assertion, re-read the rows whose numbers moved.

Usage:
    python3 scripts/check-traceability.py          # exits non-zero on a mismatch
    python3 scripts/check-traceability.py --list   # print the key the script implies
"""

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / 'scripts' / 'verify-e2e.sh'
DOC = ROOT / 'docs' / 'traceability.md'

OK_CALL = re.compile(r'^\s*ok\s+"((?:[^"\\]|\\.)*)"')
KEY_ROW = re.compile(r'^\|\s*E(\d+)\s*\|\s*(.*?)\s*\|\s*$')
REF = re.compile(r'\bE(\d+)\b')


def script_labels():
    """The ok() labels, in the order the script prints them."""
    out = []
    for line in SCRIPT.read_text(encoding='utf-8').splitlines():
        m = OK_CALL.match(line)
        if m:
            out.append(m.group(1).replace('\\"', '"'))
    return out


def main() -> int:
    labels = script_labels()
    if not labels:
        print('FAIL: parsed no ok() labels from %s' % SCRIPT.name)
        return 1

    if '--list' in sys.argv:
        print('| | Assertion label |')
        print('|---|---|')
        for i, label in enumerate(labels, 1):
            print('| E%d | %s |' % (i, label.replace('|', '\\|')))
        return 0

    doc = DOC.read_text(encoding='utf-8')
    doc_lines = doc.splitlines()

    problems = []

    # ---- 1. the key must mirror the script, row for row -------------------
    key = {}
    for line in doc_lines:
        m = KEY_ROW.match(line)
        if m:
            key[int(m.group(1))] = m.group(2)

    if len(key) != len(labels):
        problems.append(
            'the key has %d rows but the script makes %d assertions'
            % (len(key), len(labels))
        )

    for i, want in enumerate(labels, 1):
        got = key.get(i)
        if got is None:
            problems.append('E%d is missing from the key (script: %r)' % (i, want[:60]))
        elif got.replace('\\|', '|') != want:
            problems.append(
                'E%d does not match the script\n      key:    %r\n      script: %r'
                % (i, got[:70], want[:70])
            )

    # ---- 2. no reference may point past the end --------------------------
    for n, line in enumerate(doc_lines, 1):
        if KEY_ROW.match(line):
            continue
        for ref in REF.findall(line):
            if int(ref) > len(labels):
                problems.append(
                    'line %d references E%s but there are only %d assertions'
                    % (n, ref, len(labels))
                )

    # ---- 3. the stated count in the heading ------------------------------
    m = re.search(r'## Key to the (\d+) assertions', doc)
    if m and int(m.group(1)) != len(labels):
        problems.append(
            'the heading says %s assertions; the script makes %d'
            % (m.group(1), len(labels))
        )

    if problems:
        print('traceability check FAILED (%d problem(s)):' % len(problems))
        for p in problems:
            print('  - %s' % p)
        print()
        print('Regenerate the key with:')
        print('  python3 scripts/check-traceability.py --list')
        print('then re-read every row whose number moved, because this script')
        print('cannot tell a wrong reference from a right one.')
        return 1

    print('traceability OK: %d assertions, key matches the script, no dangling '
          'references' % len(labels))
    return 0


if __name__ == '__main__':
    sys.exit(main())
