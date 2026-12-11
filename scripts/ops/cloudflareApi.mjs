import { adminFinalizationWorkflowName, apiWorkerName } from '../../cloud/workers/api/resources.ts';
import { runOperatorCommand } from '../shared/cloudflareCli.ts';

const operations = {
  login: () => ['auth', 'login'],
  whoami: () => ['auth', 'whoami'],
  secrets: () => ['workers', 'secrets', 'list', '--worker', apiWorkerName],
  'set-secret': name => ['workers', 'secrets', 'update', name, '--worker', apiWorkerName, '--type', 'secret_text'],
  'restart-finalization': id => ['workflows', 'instances', 'restart', id, '--workflow-name', adminFinalizationWorkflowName, '--status', 'restart'],
  'create-finalization': (id, dropId, requestId) => ['workflows', 'instances', 'create', adminFinalizationWorkflowName,
    '--body', JSON.stringify({ instance_id: id, params: { version: 1, dropId, requestId } })],
  queues: () => ['queues', 'list'],
  queue: id => ['queues', 'get', id],
  tail: () => ['observability', 'tail', '--worker', apiWorkerName],
};
const [action, ...values] = process.argv.slice(2);
const dryRun = values.at(-1) === '--dry-run';
if (dryRun) values.pop();
if (!Object.hasOwn(operations, action) || values.length !== operations[action].length ||
    (dryRun && !['set-secret', 'restart-finalization', 'create-finalization'].includes(action)) ||
    values.some(value => !value.trim() || value.startsWith('-'))) {
  throw new Error('Invalid Cloudflare API operation or arguments. See scripts/docs/cloudflare_deployment.md and scripts/docs/fulfillment_operations.md.');
}
const args = operations[action](...values);
if (dryRun) args.push('--dry-run');
process.exitCode = runOperatorCommand(args);
