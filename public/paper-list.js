import { api, toast } from './util.js';

const writes = new Map();

export async function loadPaperList(url) {
  // A fast reopen should see the last save from the session that just closed.
  await writes.get(url);
  try {
    const list = await api(url);
    return Array.isArray(list) ? list : null;
  } catch {
    return null;
  }
}

export function trackPaperList(url, label, snapshot) {
  let saved = snapshot();
  let timer;
  let writing;

  async function send(body, keepalive) {
    if (body === saved) return;
    try {
      const response = await fetch(url, {
        method: 'PUT',
        body,
        keepalive: keepalive && new Blob([body]).size <= 64 * 1024,
      });
      if (!response.ok) throw new Error(String(response.status));
      saved = body;
      const result = await response.json().catch(() => null);
      if (result?.warning) toast(result.warning, 6000);
    } catch {
      toast(`Couldn't save ${label}`);
    }
  }

  function flush(keepalive = false) {
    clearTimeout(timer);
    const body = snapshot();
    if (!writing && body === saved) return;
    const operation = (writing ? writing.then(() => send(body, keepalive)) : send(body, keepalive)).finally(() => {
      if (writing === operation) writing = null;
      if (writes.get(url) === operation) writes.delete(url);
    });
    writing = operation;
    writes.set(url, operation);
    return operation;
  }

  function schedule(delay) {
    clearTimeout(timer);
    timer = setTimeout(flush, delay);
  }

  return { flush, schedule };
}
