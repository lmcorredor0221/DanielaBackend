import { SMTPServer } from 'smtp-server';
import { authSmtpTlsMaterial } from '../../apps/api/test/fixtures/auth-smtp-tls.js';

const { key: TEST_KEY, cert: TEST_CERT } = await authSmtpTlsMaterial();
export { TEST_CERT };

/** TLS SMTP server bound to loopback; test fixture only, never relay external mail. */
export async function startAuthSmtpLoopback({username,password}={}) {
  if (!username || !password) throw new Error('SMTP fixture credentials are required');
  const received=[];
  const server=new SMTPServer({name:'localhost',secure:false,key:TEST_KEY,cert:TEST_CERT,authOptional:false,
    onAuth(auth,_session,callback){if(auth.username!==username||auth.password!==password){callback(new Error('fixture authentication rejected'));return}callback(null,{user:username})},
    onRcptTo(_address,_session,callback){callback()},
    onData(stream,_session,callback){const chunks=[];stream.on('data',chunk=>chunks.push(Buffer.from(chunk)));stream.on('end',()=>{received.push(Buffer.concat(chunks).toString('utf8'));callback(null,'250 fixture accepted')})}
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve)});
  const address=server.server.address();if(!address||typeof address==='string')throw new Error('SMTP fixture did not bind TCP loopback');
  return {port:address.port,received,close:()=>new Promise(resolve=>server.close(()=>resolve()))};
}
