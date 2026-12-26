import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash, generateKeyPairSync, sign} from 'node:crypto';
import {authenticateManager, isAuthenticatedManager} from '../lib/hall3000-manager-auth.js';
import {isAuthorized, createSessionCookie} from '../api/_wallet-auth.js';

const {publicKey,privateKey} = generateKeyPairSync('ed25519');
const published = publicKey.export({format:'der',type:'spki'}).toString('base64url');
const now = 1794779000000;
function envelope(data, at=now) {
 const payload=Buffer.from(JSON.stringify(data)).toString('base64url');
 const signature=sign(null,Buffer.from('hs18-manager-dispatch-v1\n'+at+'\n'+payload),privateKey).toString('base64url');
 return {method:'POST',headers:{},body:{at,payload,signature}};
}

test('native signed request opens only an internal, unforgeable authorization',()=>{
 const req=envelope({action:'prepare'});
 assert.equal(isAuthorized(req),false);
 const authenticated = authenticateManager(req,published,now);
 assert.equal(isAuthenticatedManager(authenticated),true);
 assert.equal(isAuthorized({...authenticated,body:{action:'create'}}),true);
 assert.equal(isAuthorized(JSON.parse(JSON.stringify(authenticated))),false);
});

import {createEndpoint} from '../api/manager-dispatch.js';

test('standalone owner SMS and readback run only behind authenticated HALL3000 dispatch',async()=>{
 const calls=[];
 const endpoint=createEndpoint({
  plainOwnerSms:(req,res)=>{
   assert.equal(isAuthenticatedManager(req),true);
   calls.push(req.body.action);
   return res.status(200).json({status:'isolated'});
  },
  env:{VERCEL_ENV:'production',HILLSIDE_MANAGER_DISPATCH_PUBLIC_KEY:published}
 });
 const res=()=>({code:0,setHeader(){},status(n){this.code=n;return this;},json(){return this.code;}});
 for (const action of ['owner-plain-sms','owner-plain-sms-status']){
  assert.equal(await endpoint({method:'POST',body:{action}},res()),401);
  assert.equal(await endpoint(envelope({action},Date.now()),res()),200);
 }
 assert.deepEqual(calls,['owner-plain-sms','owner-plain-sms-status']);
});

test('signed endpoint reuses existing preparation, send, history, and cancellation handlers',async()=>{
 const input={alf:'ReservationExample',apt:'2',state:'none',startsAt:'2026-11-16T15:00:00Z',releaseAt:'2026-11-16T15:00:00Z',expiresAt:'2026-11-18T09:00:00Z',reservation:{id:'123',resId:'456',apt:'2',voucher:'fixture',arrival:'2026-11-16',departure:'2026-11-18'}};
 const calls=[];
 const response=()=>({code:0, data:null,setHeader(){},status(n){this.code=n;return this;},json(body){this.data=body;return this;}});
 const handler=(service)=>(req,res)=>{
  assert.equal(isAuthorized(req),true);
  if(req.body.action==='prepare')assert.equal(req.body.releaseAt,'2026-11-16T14:00:00Z');
  calls.push([service,req.method,req.body.action]);
  return res.status(200).json({ok:true});
 };
 const endpoint=createEndpoint({
  dispatch:handler('dispatch'),cancellation:handler('cancellation'),historyRead:handler('history'),
  env:{HILLSIDE_MANAGER_DISPATCH_PUBLIC_KEY:published,VERCEL_GIT_COMMIT_SHA:'local-fixture'},
  reader:{detail:async()=>({...input,...input.reservation,releaseAt:'2026-11-16T14:00:00Z',guestAlf:'GROUP01',guestName:'Fixture',checkinComplete:false,paymentComplete:false})}
 });
 const run=async(body)=>{
  const res=response();
  await endpoint(envelope(body,Date.now()),res);
  return res;
 };
 assert.equal((await run({action:'probe'})).data.deployment,'local-fixture');
 assert.equal((await run({action:'prepare',...input,state:'done'})).code,409);
 assert.equal((await run({action:'prepare',...input})).code,200);
 for(const action of ['send','status','history','cancel','cancellation-status'])assert.equal((await run({action,reservation:input.reservation})).code,200);
 assert.equal((await run({action:'arbitrary-provider-send'})).code,400);
 assert.deepEqual(calls,[
  ['dispatch','POST','prepare'],['dispatch','POST','send'],['dispatch','POST','status'],
  ['history','GET','history'],['cancellation','POST','cancel'],['cancellation','GET','cancellation-status']
 ]);
});
test('signed arrival link preparation works before the manager can confirm payment or check-in',async()=>{
 const reservation={id:'123',resId:'456',apt:'2',voucher:'fixture',arrival:'2026-11-16',departure:'2026-11-18'};
 const terms={startsAt:'2026-11-16T15:00:00Z',releaseAt:'2026-11-16T15:00:00Z',expiresAt:'2026-11-18T09:00:00Z'};
 const storage=new Map();
 const store=async ([cmd,key,num,paymentKey,raw,observedAt])=>{
  if(cmd==='GET')return storage.get(key)??null;
  assert.equal(cmd,'EVAL');assert.equal(num,1);
  const old=storage.get(paymentKey);
  if(!old||JSON.parse(old).observedAt<observedAt)storage.set(paymentKey,raw);
  return 1;
 };
 const handler=createEndpoint({
  linkStore:store, env:{VERCEL_ENV:'production',HILLSIDE_MANAGER_DISPATCH_PUBLIC_KEY:published},
  reader:{detail:async()=>({...reservation,...terms,alf:'ROOM01',guestAlf:'GROUP01',
       checkinComplete:null,paymentComplete:null,accessConfirmed:false})},
  dispatch:(request,response)=>response.status(200).json({prepared:request.body.trigger})
 });
 const out=()=>({setHeader(){},status(code){this.code=code;return this;},json(data){this.data=data;}});
 const run=async(req)=>{const r=out();await handler(envelope(req,Date.now()),r);return r;};
 assert.equal((await run({action:'prepare',trigger:'d2',state:'none',apt:'2',reservation,...terms})).code,200);
 const snapshot={settled:false,dueMinor:130000,currencyId:1,observedAt:'2026-11-16T12:00:01Z'};
 await run({action:'payment-update',reservation,guestPayment:snapshot});
 await run({action:'payment-update',reservation,guestPayment:{...snapshot,settled:true,observedAt:'2026-11-16T12:00:00Z'}});
 const observed=(await run({action:'payment-status',reservation})).data;
 assert.equal(observed.guest_due_minor,130000);
 assert.equal(observed.guest_payment_settled,false);
 assert.equal(observed.payment_source,'previo.accountDetail');
 assert.equal((await run({action:'prepare',state:'done',apt:'2',reservation,...terms,guestPayment:snapshot})).code,409);
 const rejected=out();
 await handler({method:'POST',body:{action:'payment-update',reservation,guestPayment:snapshot}},rejected);
 assert.equal(rejected.code,401);
});
test('changed payload, changed time, wrong key, stale or future are rejected',()=>{
 const req=envelope({action:'prepare'});
 for(const bad of [
  {...req,body:{...req.body,payload:envelope({action:'send'}).body.payload}},
  {...req,body:{...req.body,at:now+1}},
  envelope({action:'prepare'},now-60001),
  envelope({action:'prepare'},now+60001)
 ]) assert.equal(authenticateManager(bad,published,now),null);
 assert.equal(authenticateManager(req,generateKeyPairSync('ed25519').publicKey.export({format:'der',type:'spki'}).toString('base64url'),now),null);
});
test('GET, unsigned and malformed envelopes do not acquire authorization',()=>{
 const req=envelope({action:'cancel'});
 for(const bad of [{...req,method:'GET'},{method:'POST',headers:{},body:{authenticatedManager:true}},envelope([]),{...req,body:{...req.body,extra:true}}])
  assert.equal(authenticateManager(bad,published,now),null);
 assert.equal(authenticateManager(req,'',now),null);
});
test('existing browser session still works independently',()=>{
 process.env.HILLSIDE_WALLET_SESSION_SECRET='only-a-fixture';
 try {
  const headers={cookie:createSessionCookie().split(';')[0]};
  assert.equal(isAuthorized({headers}),true);
  assert.equal(isAuthorized({headers:{cookie:'hillside_wallet_session=nope'}}),false);
 } finally {
  delete process.env.HILLSIDE_WALLET_SESSION_SECRET;
 }
});

test('signed wallet readback and refresh address the same issuer card and report only PIN presence',async()=>{
 const reservation={id:'123',resId:'456',apt:'3',voucher:'fixture',arrival:'2026-12-28',departure:'2027-01-01'};
 const releaseAt=Date.parse('2026-12-28T11:00:00Z');
 const id='123.fixture';
 const roomAlf='ROOM01';
 const roomHash=createHash('sha256').update(roomAlf).digest('hex');
 const pin='9'.repeat(4);
 let state='ready',updates=0;
 const endpoint=createEndpoint({
  env:{VERCEL_ENV:'production',HILLSIDE_MANAGER_DISPATCH_PUBLIC_KEY:published},
  reader:{ownerLinkDetail:async exact=>{assert.deepEqual(exact,reservation);return {alf:roomAlf};}},
  linkStore:async ([command,key])=>{
   if(command==='ZSCORE')return updates?String(releaseAt):null;
   if(command==='GET'&&key.startsWith('hs18:registry:v1:claim:'))return null;
   assert.equal(command,'GET');assert.equal(key,'hs18:wallet:stay:'+roomHash);
   return JSON.stringify({passId:'fixture',state,releaseAt});
  },
  walletSettings:()=>({issuerId:'123'}),
  walletRead:async objectId=>{
   assert.equal(objectId,id);
   return {id,header:{defaultValue:{value:state==='ready'?pin:'3'}},
    textModulesData:state==='ready'?[{id:'door',body:pin}]:[]};
  },
  walletUpdate:(request,response)=>{
   assert.equal(isAuthenticatedManager(request),true);
   assert.deepEqual(request.body,{action:'from-reservation',reservation});
   updates++;state='pending';
   return response.status(200).json({state});
  }
 });
 const run=async (action,signed=true)=>{
  const response={setHeader(){},status(code){this.code=code;return this;},json(data){this.data=data;}};
  const body={action,reservation};
  await endpoint(signed?envelope(body,Date.now()):{method:'POST',body},response);
  return response;
 };
 assert.equal((await run('wallet-refresh',false)).code,401);
 const before=await run('wallet-status');
 assert.equal(before.code,200);assert.equal(before.data.pinPresent,true);assert.equal(updates,0);
 assert.ok(!JSON.stringify(before.data).includes(pin));
 const after=await run('wallet-refresh');
 assert.equal(after.code,200);assert.equal(after.data.state,'pending');
 assert.equal(after.data.pinPresent,false);
 assert.equal(after.data.objectFingerprint,before.data.objectFingerprint);
 assert.equal(after.data.scheduledReleaseAt,new Date(releaseAt).toISOString());
 assert.equal(updates,1);
});
