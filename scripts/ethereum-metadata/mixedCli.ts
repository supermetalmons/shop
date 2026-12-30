import { parseArgs } from 'node:util';
import { reserveCliStdout } from '../shared/cliOutput.ts';
import { MIXED_SOURCE_FAMILIES } from '../shared/ethereumMixedSourceFamilies.ts';

const usage = `Usage: npm run ethereum:mixed-allocation -- COMMAND [options]

  run --bundle DIR --source FILE... --policy FILE [--gif-receipt FILE...] [--predecessor-source FILE] [--template-file FILE]
  run --bundle DIR --write --definition-sha256 HASH --package-sha256 HASH --expected-revision N [--deployment-id ID] [--journal FILE]
  run --bundle DIR [--write [--deployment-id ID]]

  inspect  --source FILE... --policy FILE [--gif-receipt FILE...] [--predecessor-source FILE]
  prepare  --source FILE... --policy FILE --bundle DIR [--gif-receipt FILE...] [--predecessor-source FILE]
  rehearse --bundle DIR
  promote  --bundle DIR --definition-sha256 HASH [--package-sha256 HASH] [--template-file FILE] --write

  status   --batch-id ID [--deployment-id ID] [--expected-revision N] [--journal FILE] [--package-sha256 HASH]
  apply | verify | refresh-scan | refresh-activation | cancel
           --batch-id ID [--deployment-id ID] [--expected-revision N] [--journal FILE] [--package-sha256 HASH] --write

Supply a full 111k.json or repeat --source once per family (${MIXED_SOURCE_FAMILIES.map(family => family + '.json').join(', ')}).
Repeat --gif-receipt for new GIF batches whose exports list only posters.
Run without --write to read the active predecessor, freeze the inputs, rehearse locally and review catalogChanges and both digests.
The first review needs the private maintenance binding. Interrupted rehearsals reuse the saved predecessor.
Run with --write to promote, check, stage, apply and record the verified release. Resume using the same bundle.
Mainnet requires an explicit deployment ID. See scripts/docs/111k_reveal_ops.md#mixed-allocation.`;

async function run([command, ...args]: string[]) {
  if (command === '--help' || command === 'help') return usage;
  if (!command) throw new Error(usage);
  if (command === 'run') {
    const { runMixedRelease } = await import('./mixedReleaseRun.ts');
    return runMixedRelease(args);
  }
  if (command === 'inspect' || command === 'prepare' || command === 'promote') {
    const { mixedReleaseFileCommand } = await import('./promoteMixedRelease.ts');
    return mixedReleaseFileCommand(command, args);
  }
  if (command === 'rehearse') {
    const { values } = parseArgs({ args, options: { bundle: { type: 'string' } } });
    if (!values.bundle) throw new Error('Usage: ethereum:mixed-allocation rehearse --bundle DIR');
    const { rehearseMixedBundle } = await import('./rehearseMixedAllocation.ts');
    return rehearseMixedBundle(values.bundle);
  }
  const { mixedAllocationControlMain } = await import('../ops/ethereumMixedAllocationControl.ts');
  return mixedAllocationControlMain([command, ...args], {
    onProgress: result => process.stderr.write(JSON.stringify(result) + '\n'),
    onMediaPreflight: mediaPreflight => process.stderr.write(JSON.stringify({ mediaPreflight }) + '\n'),
  });
}

const output = reserveCliStdout();
run(process.argv.slice(2)).then(output).catch(error => {
  process.stderr.write(`Mixed allocation failed: ${error instanceof Error ? error.message : 'unknown error'}\n`);
  process.exitCode = 1;
});
