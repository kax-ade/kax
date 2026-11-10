# G13 design review

Claude's independent inline plan review stalled and its owned process was terminated after
about two minutes. A fresh inline `codex exec` review completed; it received the entire plan,
no filesystem/tools. Seven findings were triaged against the proposed implementation:

1. **Confirmed**: portable Node component checks cannot prevent concurrent directory swaps on
   reads/opens either. Document all residual path races, bound manifest paths to the game, use
   no-follow file opens and never claim transactional confinement.
2. **Confirmed**: a crashed writer needs recovery. Add explicit verified-dead local PID recovery,
   retain unknown/live/remote owners, and test exited-child and live-process cases.
3. **Confirmed**: ordinary JSON can round unknown integers/drop duplicate keys. Validate the
   complete JSON lexically before parsing; refuse unsafe integers and duplicate keys. Preserve
   submitted values text. Invalid values remain readable for repair. Whitespace/number spelling
   is not promised for manifest edits; semantic unknown fields are retained.
4. **Confirmed clarification**: explicit bounds are 4096 per side and 16M pixels (64MB RGBA per
   decoded static canvas), validated from headers before any browser decode. Refuse animation.
5. **Confirmed**: bound retained upload count (96) and bytes (32MiB), expose explicit reuse, never
   silently delete. User cancellation refers to selecting an upload before explicit Save; a write
   already dispatched can complete and an interrupted manifest update can retain an orphan.
6. **Accepted limitation**: reads are individually current, not a cross-file transaction. State
   that in the tool description, result and user docs; no multi-file save claims atomicity.
7. **Rejected range identity requirement**: title + exact body intentionally permits moving an
   unchanged chapter and unrelated earlier chapter edits. Duplicate headings/rename/body changes
   refuse. Delete/recreate with identical title/body is indistinguishable, explicitly documented;
   positional identity would introduce false conflicts without eliminating ABA histories.
