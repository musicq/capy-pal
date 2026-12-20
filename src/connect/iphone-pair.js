// Only the short-lived browser session keeps a receipt. The upload key lives in page memory until it is copied.
const $ = id => document.getElementById(id);
const dataKeys = ['calendar', 'reminders', 'steps', 'sleep'];
const code = location.hash.slice(1);
const sessionKey = 'capy.phone.setup';
let setup,
  config = '',
  timer,
  checking = false,
  checks = 0;
function persist() {
  try {
    sessionStorage.setItem(sessionKey, JSON.stringify(setup));
  } catch {
    /* Private browsers can disable storage. */
  }
}
function show(step) {
  clearTimeout(timer);
  for (const id of ['intro', 'pair', 'install', 'apps', 'verify']) $(id).hidden = id !== step;
  $('steps').hidden = step === 'intro';
  const progress = [...$('steps').children].filter(li => !li.hidden);
  const index = progress.findIndex(li => li.dataset.step === step);
  progress.forEach((li, i) => {
    if (i === index) li.setAttribute('aria-current', 'step');
    else li.removeAttribute('aria-current');
    li.classList.toggle('past', i < index);
  });
  $('status').textContent = '';
  if (setup && index > 0) {
    setup.step = step;
    persist();
  }
  $(step).querySelector('h1')?.focus({ preventScroll: true });
  window.scrollTo(0, 0);
}
function configure() {
  const o = setup.options;
  $('download').href = o.notifications ? './Capy-Notifications.shortcut' : './Capy-Sync.shortcut';
  $('health').hidden = !(o.sleep || o.steps);
  $('importReminder').hidden = !setup.fromDownload;
  $('afterImport').hidden = $('editApps').hidden = $('noticeState').hidden = !o.notifications;
  $('steps').querySelector('[data-step="apps"]').hidden = !o.notifications;
  $('installed').textContent = o.notifications ? 'Added, next pick apps' : 'Added, check the connection';
  $('schedule').hidden = !dataKeys.some(k => o[k]);
  $('copy').disabled = !config;
  if (!config)
    $('copyState').textContent = 'If you already copied it, just paste it. If not, go back to the chat for a new link.';
  $('dataState').textContent = 'Phone paired · waiting for the first run';
  $('noticeState').textContent = 'App notifications · waiting for the first notification from the chosen apps';
  $('example').textContent =
    'Ask Capy “' +
    (o.calendar
      ? 'What’s coming up on my calendar?'
      : o.reminders
        ? 'What to-dos do I still have?'
        : o.steps
          ? 'How have my steps been this week?'
          : o.sleep
            ? 'How much did I sleep this week?'
            : 'Have my phone notifications come through?') +
    '”.';
}
function selected() {
  return Object.fromEntries([...$('pair').querySelectorAll('input')].map(n => [n.name, n.checked]));
}
$('pair').addEventListener('change', () => {
  const o = selected();
  $('notifyInfo').hidden = $('steps').querySelector('[data-step="apps"]').hidden = !o.notifications;
  $('proactive').hidden = !dataKeys.some(k => o[k]);
  if ($('proactive').hidden) $('pair').elements.notify.checked = false;
});
$('pair').addEventListener('submit', async event => {
  event.preventDefault();
  const options = selected();
  if (![...dataKeys, 'notifications'].some(k => options[k])) {
    $('status').textContent = 'Tick at least one thing to share first.';
    return;
  }
  const button = $('pair').querySelector('button');
  button.disabled = true;
  try {
    const response = await fetch('./shortcut-pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, settings: options }),
    });
    const data = await response.json();
    if (!response.ok) throw Error(data.error || 'Please try again.');
    const flags = Object.fromEntries([...dataKeys, 'notifications'].map(k => [k, options[k] ? 'yes' : 'no']));
    config = JSON.stringify({
      url: new URL('./shortcut-sync', location.href).href,
      token: data.token,
      ...flags,
      checkinOnly: dataKeys.some(k => options[k]) ? 'no' : 'yes',
    });
    setup = { receipt: data.receipt, options, step: 'install' };
    history.replaceState(null, '', location.pathname);
    configure();
    show('install');
  } catch (e) {
    $('status').textContent = e.message || 'Network error, please try again.';
  } finally {
    button.disabled = false;
  }
});
$('copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(config);
    $('copyState').textContent = 'Copied. Now download the shortcut.';
  } catch {
    $('manual').hidden = false;
    $('config').value = config;
    $('config').focus();
    $('config').select();
  }
});
function timestamp(value) {
  return new Date(value).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}
async function check() {
  clearTimeout(timer);
  if (checking || $('verify').hidden || document.hidden) return;
  checking = true;
  $('refresh').disabled = true;
  let pending = true;
  try {
    const r = await fetch('./pair-status', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + setup.receipt },
      body: '{}',
    });
    const data = await r.json();
    if ($('verify').hidden) return;
    if (!r.ok) {
      if (r.status === 410) {
        pending = false;
        $('resultTitle').textContent = 'This pairing has ended';
        $('editApps').hidden = true;
        $('dataState').textContent = 'Get a new link in the chat.';
        $('noticeState').hidden = $('completed').hidden = $('instructions').hidden = true;
      }
      throw Error(data.error || 'Can’t check right now.');
    }
    if (data.receivedAt)
      $('dataState').textContent =
        (dataKeys.some(k => setup.options[k]) ? '✓ Phone sync received · ' : '✓ Phone connection verified · ') +
        timestamp(data.receivedAt);
    if (data.notificationAt)
      $('noticeState').textContent = '✓ App notification received · ' + timestamp(data.notificationAt);
    const needManual = dataKeys.some(k => setup.options[k]);
    pending =
      !(data.receivedAt || (!needManual && data.notificationAt)) ||
      (setup.options.notifications && !data.notificationAt);
    $('resultTitle').textContent = !pending
      ? 'Your iPhone is connected'
      : data.receivedAt
        ? 'Synced, waiting for the first notification'
        : 'Have your phone send its first sync';
    $('completed').hidden = pending;
    if (!pending) $('tryChat').textContent = $('example').textContent;
    if (!pending && !$('tips').getAttribute('aria-expanded')) $('instructions').hidden = true;
    if (!needManual && data.notificationAt && !data.receivedAt) $('dataState').textContent = 'Phone paired';
    $('status').textContent = pending ? 'This page checks on its own. You can also ask Capy in the chat later.' : '';
  } catch (e) {
    $('status').textContent = e.message || 'Check failed, please try again.';
  } finally {
    checking = false;
    $('refresh').disabled = false;
    if (pending && !$('verify').hidden && !document.hidden && ++checks < 120) timer = setTimeout(check, 5000);
  }
}
$('refresh').addEventListener('click', () => {
  checks = 0;
  void check();
});
function verify() {
  setup.fromDownload = false;
  $('importReminder').hidden = true;
  show('verify');
  checks = 0;
  void check();
}
$('installed').addEventListener('click', () => {
  setup.fromDownload = false;
  $('importReminder').hidden = true;
  if (setup.options.notifications) show('apps');
  else verify();
});
$('download').addEventListener('click', () => {
  // When the user returns from Files or Shortcuts, land on the next instruction.
  if (setup.options.notifications) {
    setup.fromDownload = true;
    $('importReminder').hidden = false;
    setTimeout(() => show('apps'), 0);
  }
});
$('appsDone').addEventListener('click', verify);
$('editApps').addEventListener('click', () => show('apps'));
$('reinstall').addEventListener('click', () => show('install'));
$('back').addEventListener('click', () => show('install'));
$('tips').addEventListener('click', () => {
  $('instructions').hidden = !$('instructions').hidden;
  $('tips').setAttribute('aria-expanded', String(!$('instructions').hidden));
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) clearTimeout(timer);
  else void check();
});
if (/^[a-f0-9]{64}$/.test(code)) {
  show('pair');
} else if (!code) {
  try {
    setup = JSON.parse(sessionStorage.getItem(sessionKey));
  } catch {
    /* No saved receipt. */
  }
  if (setup?.options && /^[a-f0-9]{64}$/.test(setup.receipt)) {
    configure();
    const resumeApps = setup.step === 'apps' && setup.options.notifications;
    show(resumeApps ? 'apps' : setup.step === 'verify' ? 'verify' : 'install');
    void check();
  }
}
