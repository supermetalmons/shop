export function reserveCliStdout() {
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = process.stderr.write.bind(process.stderr);
  return (result: unknown, indent?: number) => write((typeof result === 'string' ? result : JSON.stringify(result, null, indent)) + '\n');
}
