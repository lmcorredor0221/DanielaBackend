import crypto from 'node:crypto';

export type IdPrefix =
  | 'usr'
  | 'tnt'
  | 'sub'
  | 'sec'
  | 'enr'
  | 'cmp'
  | 'wks'
  | 'asg'
  | 'ses'
  | 'evd'
  | 'fev'
  | 'grd'
  | 'prf'
  | 'src'
  | 'chk'
  | 'idt'
  | 'ses_auth'
  | 'aic'
  | 'evr'
  | 'msg'
  | 'fil'
  | 'dft'
  | 'ntf'
  | 'csn'
  | 'req';

/**
 * Generador de IDs deterministas y de colisión prácticamente nula (newId).
 * Formato: `<prefix>_<timestamp36>_<randomHex>`
 */
export function newId(prefix: IdPrefix | string = 'id'): string {
  const ts = Date.now().toString(36);
  const rand = crypto.randomBytes(8).toString('hex');
  return `${prefix}_${ts}_${rand}`;
}
