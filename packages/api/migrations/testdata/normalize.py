"""Normalize a pg_dump so the committed reference schema is byte-stable.

Two things in a pg_dump 17 header change between runs of an identical database: a
`\restrict <random-token>` line and the pg_dump/server version banner. A reference that
differs every time it is regenerated cannot serve as a drift check, which is the point of
committing it at all.

Line endings are forced to LF and written to a binary stdout: on Windows, Python's text
stdout translates \n to \r\n, which would make the output differ from the committed file on
every line and turn a passing check into a wall of false diffs.

Usage:  pg_dump ... | python normalize.py > prisma-reference.sql
"""
import re
import sys

DROP = (r"\restrict", r"\unrestrict", "-- Dumped from", "-- Dumped by")


def normalize(text: str) -> str:
    kept = [line.rstrip() for line in text.splitlines() if not line.startswith(DROP)]
    return re.sub(r"\n{3,}", "\n\n", "\n".join(kept)).strip() + "\n"


if __name__ == "__main__":
    sys.stdout.buffer.write(normalize(sys.stdin.read()).encode("utf-8"))
