import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createSessionCookie} from '../api/_wallet-auth.js';
import {createWalletHandler} from '../api/wallet.js';
import {liveDestination} from '../lib/live-guest-link.js';
import {releaseMember,releaseQueue} from '../lib/wallet-release.js';
import {stayKey} from '../lib/wallet-store.js';
import {pinReleaseAt} from '../lib/previo-reservations.js';

test('same saved Wallet card and stay page release a verified PIN at the same time',async t=>{
 const old=process.env.HILLSIDE_WALLET_SESSION_SECRET;
 process.env.HILLSIDE_WALLET_SESSION_SECRET='test-session-only';
 t.after(()=>{if(old===undefined)delete process.env.HILLSIDE_WALLET_SESSION_SECRET;else process.env.HILLSIDE_WALLET_SESSION_SECRET=old;});
 const reference={id:'501',resId:'701',voucher:'EXP-TEST-02',apt:'3',arrival:'2026-12-28',departure:'2027-01-01'};
 const startsAt='2026-12-28T11:00:00.000Z',releaseAt=Date.parse(pinReleaseAt(startsAt)),expiresAt=Date.parse('2027-01-01T10:00:00+01:00'),pin='9'.repeat(4);
 let at=releaseAt-1,objects=new Map(),values=new Map(),schedule=new Map(),writes=0,reads=0,failRead=false;
 const source={...reference,alf:'SYNTH01',guestAlf:'SYNTH01',statusId:'2',lang:'en',checkinComplete:true,
   paymentComplete:true,accessConfirmed:true,accessCode:pin,startsAt,
   releaseAt:new Date(releaseAt).toISOString(),expiresAt:new Date(expiresAt).toISOString()};
 const store=async command=>{
  const [op,key,...args]=command;
  if(op==='GET')return values.get(key)??null;
  if(op==='SET'){if(args.includes('NX')&&values.has(key))return null;values.set(key,args[0]);return 'OK';}
  if(op==='ZADD'){assert.equal(key,releaseQueue);schedule.set(args[1],args[0]);return 1;}
  if(op==='ZRANGEBYSCORE'){
   assert.equal(key,releaseQueue);
   return [...schedule].filter(([,score])=>score<=args[1]).map(([member])=>member);
  }
  assert.equal(op,'EVAL');
  if(key.includes('ZSCORE')){const [,queue,member,cutoff]=args;
   assert.equal(queue,releaseQueue);if(schedule.get(member)<=cutoff){if(args[4])schedule.set(member,args[4]);else schedule.delete(member);}return 1;}
  if(args[0]===3){
   const [,lock,stay,pass,proof,raw]=args;
   assert.equal(values.get(lock),proof);values.set(stay,raw);values.set(pass,raw);return 1;
  }
  const [,lock,proof]=args;if(values.get(lock)===proof)values.delete(lock);return 1;
 };
 const getConfig=()=>({issuerId:'123',classSuffix:'fixture',key:{private_key:'synthetic'}});
 const handler=createWalletHandler({store,clock:()=>at,env:{VERCEL_ENV:'production',CRON_SECRET:'test-cron-only'},
   getConfig,notice:async()=> 'finished',reader:{detail:async r=>{assert.deepEqual(r,reference);return source;},smsRecipient:async()=>({alf:source.alf,phone:''})},
   putObject:async o=>{writes++;objects.set(o.id,o);},
   getObject:async id=>{reads++;if(failRead)throw Error('Temporary Google read error');return objects.get(id);},makeSaveUrl:()=>''});
 async function call(method='POST',auth=true){
  const res={code:200,setHeader(){},status(n){this.code=n;return this;},json(body){this.body=body;return this;},end(){return this;}};
  const headers=method==='POST'?{cookie:createSessionCookie().split(';')[0]}:auth?{authorization:'Bearer test-cron-only'}:{};
  await handler({method,headers,body:{action:'from-reservation',reservation:reference}},res);
  return res;
 }
 const current=()=>JSON.parse(values.get(stayKey(createHash('sha256').update(source.alf).digest('hex'))));
 const hasPin=o=>o.textModulesData.some(v=>v.id==='door')||o.header.defaultValue.value===pin;
 const pagePin=()=>new URL(liveDestination('https://guest.hillside18.cz/?apt=3',source,at)).searchParams.has('door');
 // Seed an existing ready card, then verify the same Google object gets repaired.
 at=releaseAt;
 const original=await call();
 assert.equal(original.body.state,'ready');
 const originalId='123.'+original.body.passId;
 at=releaseAt-1;
 const repaired=await call();
 assert.equal(repaired.body.passId,original.body.passId);
 assert.equal(repaired.body.state,'pending');
 assert.equal(repaired.body.googleReadbackVerified,true);
 assert.equal(hasPin(objects.get(originalId)),false);
 assert.equal(pagePin(),false);
 assert.equal(schedule.get(releaseMember(reference)),releaseAt);
 // Moving the window without changing the displayed pending pass saves the new deadline.
 source.releaseAt=startsAt;
 await call();
 source.releaseAt=pinReleaseAt(startsAt);
 await call();
 assert.equal(current().releaseAt,releaseAt);
 assert.equal(schedule.get(releaseMember(reference)),releaseAt);
 assert.equal(Date.parse(startsAt)-releaseAt,3600000);
 assert.equal((await call('GET',false)).code,401);
 assert.equal((await call('GET')).body.released,0);
 assert.equal(writes,2);
 at=releaseAt;
 assert.equal((await call('GET')).body.released,1);
 assert.equal(current().state,'ready');
 assert.equal(current().verifiedAt,releaseAt);
 assert.equal(current().passId,original.body.passId);
 assert.equal(objects.size,1);
 assert.equal(hasPin(objects.get(originalId)),true);
 assert.equal(pagePin(),true);
 assert.equal(schedule.size,0);
 assert.equal((await call('GET')).body.due,0);
 assert.equal(writes,3);assert.equal(reads,5);
 // Resume the same due update if the provider readback failed after the write.
 at=releaseAt-1;
 await call();
 at=releaseAt;
 failRead=true;
 assert.equal((await call('GET')).body.retry,1);
 assert.equal(schedule.get(releaseMember(reference)),releaseAt+60000);
 failRead=false;
 at+=120000;
 assert.equal((await call('GET')).body.released,1);
 assert.equal(current().passId,original.body.passId);
 assert.equal(current().verifiedAt,at);
 assert.equal(objects.size,1);
 assert.equal(schedule.size,0);
});

