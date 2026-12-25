import { format } from 'winston';
import { redactStellarSecrets } from '../utils/log-redactor';

/** Key under which winston stores the final serialised log line. */
const MESSAGE = Symbol.for('message');

/**
 * #1513 – Scrub Stellar secret seeds from the fully serialised log line.
 *
 * Must be the LAST format in the chain: running after `json()` / `printf()`
 * covers the message, stack trace and all metadata, whichever call site
 * produced them.
 */
export const redactSecretsFormat = format((info) => {
  const line = info[MESSAGE];
  if (typeof line === 'string') {
    info[MESSAGE] = redactStellarSecrets(line);
  }
  return info;
});
