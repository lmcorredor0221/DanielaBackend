import selfsigned from 'selfsigned';

let materialPromise;

/** Creates one process-local localhost certificate; no private key is persisted. */
export function authSmtpTlsMaterial() {
  if (!materialPromise) {
    materialPromise = selfsigned.generate(
      [{ name: 'commonName', value: 'localhost' }],
      {
        notBeforeDate: new Date(Date.now() - 60_000),
        notAfterDate: new Date(Date.now() + 24 * 60 * 60_000),
        extensions: [
          {
            name: 'subjectAltName',
            altNames: [
              { type: 2, value: 'localhost' },
              { type: 7, ip: '127.0.0.1' }
            ]
          }
        ]
      }
    ).then(({ private: key, cert }) => ({ key, cert }));
  }
  return materialPromise;
}
