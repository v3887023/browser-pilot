export const MSG_TYPES = {
  HELLO: 'hello',
  PING: 'ping',
  PONG: 'pong',
  REQUEST: 'request',
  RESPONSE: 'response',
};

/**
 * Only allow local extension origins (or absent Origin for non-browser local clients/tests).
 * Reject web page origins (http://, https://) to block CSWSH attacks.
 */
export function isAllowedWsOrigin(origin) {
  if (!origin) return true;
  const normalized = String(origin).trim().toLowerCase();
  return (
    normalized.startsWith('chrome-extension://') ||
    normalized.startsWith('extension://') ||
    normalized.startsWith('moz-extension://')
  );
}

export function formatErrorMessage(err) {
  if (!err) return 'Unknown error';
  if (typeof err === 'string') return err;
  return err.message || String(err);
}
