/**
 * Binds nothing and sleeps. Stands in for a lock holder whose pid is alive but which answers no
 * `daemon.info` — the §7.5 force-kill fallback, and the §7.6 pid-reuse false-positive guard.
 */
setTimeout(() => process.exit(0), 60_000);
