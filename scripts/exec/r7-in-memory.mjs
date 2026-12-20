// Only the isolated A/B runner uses this preloader. It gets compiled sources over stdin.
import {registerHooks} from 'node:module';
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
assert.equal(process.env.IS_DISPOSABLE_TEST_DB,'true');
assert.equal(process.env.AI_MODE,'simulated');
const modules=JSON.parse(readFileSync(0,'utf8')),seen=new Set();
const root=pathToFileURL(process.cwd()+'/').href;
for(const url of Object.keys(modules)){
 assert.ok(url.startsWith(root)&&url.includes('/dist/')&&url.endsWith('.js'));
}
registerHooks({load(url,context,nextLoad){
 if(!Object.hasOwn(modules,url))return nextLoad(url,context);
 seen.add(url);
 return {format:'module',shortCircuit:true,source:modules[url]};
}});
process.on('exit',()=>{
 if(!seen.size||!Array.from(seen).some(s=>s.endsWith('/draft-service.js')))process.exitCode=1;
 console.log('R7_MODULES',JSON.stringify(Array.from(seen).map(url=>url.slice(root.length))));
});
