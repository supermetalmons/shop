// One coordinator per isolated Worker. Move its clock and native alarm together, leaving persisted leases untouched.
export async function advanceToNextAlarm(storage: DurableObjectStorage) {
  const getAlarm = storage.getAlarm.bind(storage);
  const setAlarm = storage.setAlarm.bind(storage);
  const scheduled = await getAlarm();
  if (scheduled === null) throw new Error('Expected a scheduled alarm after restart.');
  const now = Date.now;
  const elapsed = scheduled - now();
  if (elapsed <= 0) return;
  Date.now = () => now() + elapsed;
  storage.getAlarm = async options => {
    const at = await getAlarm(options);
    return at === null ? null : at + elapsed;
  };
  storage.setAlarm = (at, options) => setAlarm(Number(at) - elapsed, options);
  await storage.setAlarm(scheduled);
}
