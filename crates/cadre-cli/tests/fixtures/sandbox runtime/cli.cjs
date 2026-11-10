// A process-only fixture: never imports the sandbox runtime or changes this machine.
console.log(JSON.stringify(process.argv.slice(2)));
process.exit(Number(process.env.CADRE_TEST_SANDBOX_EXIT ?? 0));
