// The harness reads who started it from the environment, so a run from inside
// a session pios started would be taken for one of its own.
for (const name of Object.keys(process.env)) {
  if (name.startsWith("PIOS_")) delete process.env[name];
}
