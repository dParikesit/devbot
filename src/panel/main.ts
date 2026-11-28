import { connectHost } from '@openchamber/sdk';

const host = connectHost();
const form = document.querySelector<HTMLFormElement>('#settings')!;
const gateway = document.querySelector<HTMLInputElement>('#gateway')!;
const instance = document.querySelector<HTMLInputElement>('#instance')!;
const token = document.querySelector<HTMLInputElement>('#token')!;
const save = document.querySelector<HTMLButtonElement>('#save')!;
const confirm = document.querySelector<HTMLButtonElement>('#confirm')!;
const cancel = document.querySelector<HTMLButtonElement>('#cancel')!;
const status = document.querySelector<HTMLElement>('#status')!;
type Selection = { model: string; agent?: string };
type Connection = { gateway: string; instance: string; token: string };
let pending: (Connection & { selection: Selection }) | undefined;
let saving = false;
let ready = false;
const messages: Readonly<Record<string, string>> = {
  'invalid-settings': 'Check the HTTPS gateway origin, instance ID and token format.',
  'gateway-credentials-rejected': 'The gateway rejected those credentials. No settings were saved.',
  'gateway-config-unavailable': 'Could not verify the gateway configuration. No settings were saved.',
  'worker-busy': 'Devbot is polling or completing a turn operation. Re-enter the token and try again shortly.',
  'journal-unavailable': 'Devbot could not safely read the local turn journal. Check the recovery guide.',
  'active-turn-connection-locked': 'The active turn locks the gateway URL and instance ID. Restore its connection or wait for it to finish.',
  'credentials-rejected': 'The gateway rejected the saved credentials. Enter a new token.',
  'route-paused': 'Devbot is paused. Restore the turn’s original route on the gateway.',
  'runtime-approval-required': 'Verify the gateway to review and confirm its model and agent.',
  'unsafe-local-settings': 'Saved settings could not be read. Check the recovery guide.',
  paused: 'Devbot is paused. Check the gateway and recovery guide.',
};
async function readSettings() {
  const response = await host.serviceRequest({ method: 'GET', path: '/config' });
  if (response.status !== 200) throw new Error();
  const saved = JSON.parse(response.body);
  if (saved.scope) {
    gateway.value = saved.scope.gateway;
    instance.value = saved.scope.instance;
  }
  status.textContent = (typeof saved.status === 'string' && Object.hasOwn(messages, saved.status) ? messages[saved.status] : null)
    ?? (saved.configured ? 'Connection saved.' : 'No connection saved.');
}
host.onReady(async () => {
  if (ready) return;
  ready = true;
  try { await readSettings(); }
  catch { status.textContent = 'Could not read Devbot settings. Check that the extension is enabled and approved.'; }
  finally { save.disabled = false; }
});
function updateControls() {
  save.disabled = saving || !!pending;
  gateway.disabled = instance.disabled = token.disabled = save.disabled;
  confirm.hidden = cancel.hidden = !pending;
  confirm.disabled = cancel.disabled = saving;
}
const describe = (selection: Selection) => `model ${selection.model} and agent ${selection.agent ?? '(OpenChamber default)'}`;
cancel.addEventListener('click', () => {
  if (!pending || saving) return;
  pending = undefined;
  updateControls();
  status.textContent = 'Confirmation canceled. No settings were changed.';
});
async function verify(request: Connection & { selection?: Selection }) {
  saving = true;
  updateControls();
  status.textContent = 'Verifying connection…';
  token.value = '';
  try {
    const response = await host.serviceRequest({ method: 'PUT', path: '/config', body: JSON.stringify(request) });
    pending = undefined;
    if (response.status === 200) await readSettings();
    else {
      const { error, selection } = JSON.parse(response.body);
      if (response.status === 409 && error === 'runtime-approval-required' && selection) {
        pending = { ...request, selection };
        status.textContent = `Allow ${describe(selection)} for Devbot on this instance? Confirm only if you intended this selection.`;
      } else if (response.status === 409 && error === 'worker-busy' && request.selection) {
        pending = { ...request, selection: request.selection };
        status.textContent = `Devbot is busy. Wait a moment, then confirm ${describe(request.selection)} again.`;
      } else {
        status.textContent = typeof error === 'string' && Object.hasOwn(messages, error)
          ? messages[error] : 'Could not save settings.';
      }
    }
  } catch {
    pending = undefined;
    try {
      await readSettings();
      status.textContent += ' The save was not confirmed; re-enter the token if needed.';
    } catch { status.textContent = 'Could not confirm the save. Reopen the panel to check saved settings.'; }
  } finally {
    saving = false;
    updateControls();
  }
}
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (save.disabled) return;
  await verify({ gateway: gateway.value.trim(), instance: instance.value.trim(), token: token.value });
});
confirm.addEventListener('click', async () => {
  if (!pending || saving) return;
  await verify(pending);
});
