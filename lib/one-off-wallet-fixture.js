import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {getWalletObject,putWalletObject,walletConfig} from './google-wallet.js';
import {effectiveAccessTerm,localArrivalParts,pinReleaseAt} from './previo-reservations.js';
import {applyOwnerArrivalInstruction} from './owner-arrival-command.js';
import {savedOwnerArrival} from './owner-arrival-decisions.js';
import {redis,passKey,stayKey} from './wallet-store.js';
import {releaseMember,releaseQueue,scheduledWalletRelease} from './wallet-release.js';
import {bindGuestReference,guestReference} from './live-guest-link.js';
import domains from './guest-domains.cjs';
import {pinNoticeContext,readPinNotice,registerDeliveredLink,summarizePinNotice,createPinNoticeSender} from './pin-release-sms.js';

import {sendSmsConnect} from '../api/send-sms.js';

const namespace='hs18:one-off-owner-immediate-pin-proof:20261226:';
const fixtureKey=namespace+'fixture';
const linkKey=id=>'hs18:guest-link:'+id;
const hash=value=>createHash('sha256').update(value).digest('hex');
const marker='TEST ONLY';
const localDay=instant=>new Intl.DateTimeFormat('sv-SE',{
 timeZone:'Europe/Prague',year:'numeric',month:'2-digit',day:'2-digit'
}).format(instant);
const label='Hillside 18 — AUTOMATICKÝ TEST';
const localValue=value=>({defaultValue:{language:'en',value}});

const testStore=(command)=>{
 const [op,key,...args]=command;
 if(op!=='EVAL')return redis([op,namespace+key,...args]);
 const [count,...values]=args;
 return redis([op,key,count,...values.slice(0,count).map(k=>namespace+k),...values.slice(count)]);
};
const stored=async()=>JSON.parse(await redis(['GET',fixtureKey])||'null');
const save=fixture=>redis(['SET',fixtureKey,JSON.stringify(fixture),'EX',1800]);
const fixtureId=(record,config)=>config.issuerId+'.'+record.passId;
const numericFixtureCode=()=>String(10**3);
async function fixtureStay(fixture,submitted){
 const saved=submitted??await savedOwnerArrival(fixture.reference,testStore);
 const term=effectiveAccessTerm(fixture.original,fixture.reference,new Date(),saved?[saved]:[]);
 const ready=fixture.stay.checkinComplete&&fixture.stay.paymentComplete&&fixture.stay.cardsVerified;
 return {...fixture.stay,...term,accessCode:ready?numericFixtureCode():'',accessConfirmed:ready};
}
function readerOf(fixture){
 return {
  ownerArrivalCandidate:async (apt,day)=>fixture.cancelled?{status:'cancelled'}:
    apt===fixture.reference.apt&&day===fixture.reference.arrival?{status:'found',reservation:fixture.reference}:{status:'missing'},
  smsRecipient:async()=>({phone:fixture.phone,alf:fixture.stay.alf}),
  detail:async (reference,{ownerArrival}={})=>{
   if(fixture.cancelled||releaseMember(reference)!==releaseMember(fixture.reference))throw Error('Fixture unavailable');
   return fixtureStay(fixture,ownerArrival);
  }
 };
}
const codePresent=object=>object?.header?.defaultValue?.value===marker&&
 object.textModulesData?.some(field=>field.id==='door'&&field.body===marker);

function handler(createWalletHandler,fixture){
 // The numeric stand-in stays in process. Only the non-keypad marker enters the issuer object.
 const code=numericFixtureCode();
 const target=String(fixture.stay.alf);
 const verifyObject=object=>{
  if(!object?.textModulesData?.some(field=>field.id==='alfred'&&field.body.endsWith('/'+target)))
   throw Error('Fixture object mismatch');
 };
 return createWalletHandler({
  store:testStore,
  reader:readerOf(fixture),
  putObject:async(object,config,unused,options)=>{
   verifyObject(object);
   const ready=object.textModulesData.some(field=>field.id==='door');
   await putWalletObject({...object,cardTitle:localValue(label),
    header:ready?localValue(marker):object.header,
    textModulesData:object.textModulesData.map(field=>field.id==='door'?{...field,body:marker}:field)},config,undefined,options);
  },
  getObject:async(id,config)=>{
   const object=await getWalletObject(id,config);
   verifyObject(object);
   if(object.cardTitle?.defaultValue?.value!==label)throw Error('Fixture label mismatch');
   return {...object,cardTitle:localValue('Hillside 18'),
    header:codePresent(object)?localValue(code):object.header,
    textModulesData:object.textModulesData.map(field=>field.id==='door'&&field.body===marker?{...field,body:code}:field)};
  },
  notice:createPinNoticeSender({store:testStore,send:(numbers,text)=>sendSmsConnect(numbers,'TEST Hillside18. '+text)}),
  makeSaveUrl:()=>''
 });
}
export const result=()=>({code:200,body:null,setHeader(){},status(code){this.code=code;return this;},
 json(body){this.body=body;return this;},end(){return this;}});

async function recordOf(fixture){
 return JSON.parse(await testStore(['GET',stayKey(hash(fixture.stay.alf))])||'null');
}
async function status(fixture,createGuestLinkHandler){
 const record=await recordOf(fixture);
 const cfg=walletConfig();
 const card=record?await getWalletObject(fixtureId(record,cfg),cfg):null;
 if(card&&card.cardTitle?.defaultValue?.value!==label)throw Error('Fixture label mismatch');
 const guestResponse=result();
 await createGuestLinkHandler({store:testStore,reader:{
  historyDetail:async()=>({...fixture.stay,statusId:fixture.cancelled?'7':'2'}),
  detail:async()=>fixtureStay(fixture)
 }})({method:'GET',headers:{origin:domains.GUEST_PORTAL_ORIGIN},query:{id:fixture.linkId,lang:'en',view:'1'}},guestResponse);
 const pagePin=guestResponse.body?.url?new URL(guestResponse.body.url).searchParams.has('door'):false;
 const score=await scheduledWalletRelease(testStore,fixture.reference);
 const receipt=await readPinNotice(testStore,pinNoticeContext(fixture.reference,fixture.stay.alf));
 const count=(await testStore(['HVALS','hs18:registry:v1:events'])).map(JSON.parse).filter(event=>event.stage==='PIN_PUBLISHED_SMS'&&event.stay===hash(fixture.stay.alf)).length;
 const date=value=>value==null?null:new Date(Number(value)).toISOString();
 const term=await fixtureStay(fixture);
 return {ok:true,startsAt:term.startsAt,releaseAt:term.releaseAt,
  checkedAt:new Date().toISOString(),state:record?.state??null,googleState:card?.state?.toUpperCase()??null,pinPresent:Boolean(codePresent(card)),
  pagePin,pageHttp:guestResponse.code,scheduledAt:date(score),updatedAt:date(record?.verifiedAt),pinPublishedAt:date(record?.pinPublishedAt),
  releaseSms:summarizePinNotice(receipt),sendCount:count,originalLink:domains.MESSENGER_ORIGIN+'/s/'+fixture.linkId+'/en',
  sameSmsLink:receipt?.shortPath==='/s/'+fixture.linkId+'/en'&&receipt?.shortOrigin===domains.MESSENGER_ORIGIN,
  fingerprint:card?hash(card.id):null,hasUsers:card?.hasUsers===true,fixtureCancelled:fixture.cancelled===true};
}
async function cancel(fixture){
 fixture.cancelled=true;
 await save(fixture);
 await testStore(['ZREM',releaseQueue,releaseMember(fixture.reference)]);
 const record=await recordOf(fixture);
 if(!record){if(fixture.failedStart){fixture.cleanupVerified=true;await save(fixture);}return;}
 const cfg=walletConfig(),id=fixtureId(record,cfg),card=await getWalletObject(id,cfg);
 if(!card||card.cardTitle?.defaultValue?.value!==label)throw Error('Fixture label mismatch');
 if(card.state?.toUpperCase()!=='EXPIRED'||codePresent(card)){
  const {hasUsers, ...fields}=card;
  await putWalletObject({...fields,state:'EXPIRED',header:localValue('EXPIRED'),
   validTimeInterval:{end:{date:new Date(Date.now()-1000).toISOString()}},
   textModulesData:fields.textModulesData.filter(field=>field.id!=='door')},cfg,undefined,{allowCreate:false});
 }
 const expired=await getWalletObject(id,cfg);
 if(expired?.state?.toUpperCase()!=='EXPIRED'||codePresent(expired)||expired?.textModulesData?.some(f=>f.id==='door'))
  throw Error('Fixture expiration unconfirmed');
 const raw=JSON.stringify({...record,state:'expired'});
 await testStore(['SET',stayKey(hash(fixture.stay.alf)),raw,'EX',1800]);
 await testStore(['SET',passKey(record.passId),raw,'EX',1800]);
 await testStore(['EXPIRE','hs18:guest-link:reference:'+fixture.linkId,1800]);
 fixture.cleanupVerified=true;
 await save(fixture);
}

export async function executeFixture(action,req,createWalletHandler,createGuestLinkHandler){
 let fixture=await stored();
 if(action==='fixture-start'){
  if(fixture&&!fixture.cleanupVerified)throw Error('Existing fixture');
  const now=Date.now();
  const startsAt=new Date(now+3*3600000).toISOString();
  const end=new Date(now+24*3600000);
  const expiresAt=end.toISOString();
  const phone=String(req.body?.phone||'').replace(/[\s()-]/g,'');
  if(!/^\+\d{8,15}$/.test(phone))throw Error('Explicit approved test recipient required');
  const alf='SYNTH'+randomBytes(8).toString('hex');
  const id=String(800000000+randomBytes(3).readUIntBE(0,3)),resId=String(Number(id)+1);
  const reference={id,resId,voucher:alf,apt:'3',arrival:localDay(new Date(now)),departure:localDay(end)};
  const stay={...reference,alf,guestAlf:alf,apt:'3',lang:'en',checkinComplete:req.body.scenario!=='checkin_missing',
   paymentComplete:true,cardsVerified:true,startsAt,releaseAt:pinReleaseAt(startsAt),expiresAt};
  const pms=localArrivalParts(new Date(startsAt)),checkout=localArrivalParts(end);
  const original={term:{from:pms.day+'T'+pms.clock,to:checkout.day+'T'+checkout.clock}};
  fixture={reference,stay,original,phone,createdAt:now,linkId:'smsTEST_'+randomBytes(12).toString('base64url').slice(0,14),cancelled:false};
  await save(fixture);
  const target=domains.GUEST_PORTAL_ORIGIN+'/?apt=3&alf='+alf;
  await testStore(['SET',linkKey(fixture.linkId),JSON.stringify({en:target}),'EX',1800]);
  await bindGuestReference(testStore,fixture.linkId,guestReference(reference,stay));
  await registerDeliveredLink(testStore,{reservation:reference,url:domains.MESSENGER_ORIGIN+'/s/'+fixture.linkId+'/en',
   evidenceId:'status:'+hash(fixture.linkId),observedAt:new Date().toISOString()});
  const reply=result();
  await handler(createWalletHandler,fixture)({...req,method:'POST',body:{action:'from-reservation',reservation:reference}},reply);
  if(reply.code!==200){fixture.failedStart=true;await cancel(fixture);throw Error('Fixture preparation unconfirmed');}
 }
 if(!fixture)throw Error('Fixture unavailable');
 if(action==='fixture-cancel')await cancel(fixture);
 if(action==='fixture-command'){
  const order={...req.body.order,receivedAt:req.body.receivedAt,threadId:'01a16388-d331-7000-b18e-3ab26aced859',
   humanMessageId:randomUUID(),captureSha256:hash(fixture.linkId)};
  const outcome=await applyOwnerArrivalInstruction(order,{reader:readerOf(fixture),linkStore:testStore});
  const safe={status:outcome.status,startsAt:outcome.startsAt,releaseAt:outcome.releaseAt,checkinComplete:outcome.checkinComplete,
   paymentComplete:outcome.paymentComplete,cardsVerified:outcome.cardsVerified,walletAvailable:outcome.walletAvailable};
  return {...await status(fixture,createGuestLinkHandler),command:safe};
 }
 return status(fixture,createGuestLinkHandler);
}

export async function runFixtureCron(req,createWalletHandler){
 if(!process.env.CRON_SECRET||req.headers?.authorization!=='Bearer '+process.env.CRON_SECRET)return;
 const fixture=await stored();
 if(!fixture||fixture.cleanupVerified)return;
 if(fixture.cancelled||Date.now()>fixture.createdAt+12*60000){await cancel(fixture);return;}
 const reply=result();
 await handler(createWalletHandler,fixture)(req,reply);
 if(reply.body?.released)console.log('Scheduled isolated Wallet fixture updated.');
}

export async function serveFixturePage(req,res,createGuestLinkHandler){
 const candidate=req.query?.id;
 if(typeof candidate!=='string'||!candidate.startsWith('smsTEST_'))return false;
 const fixture=await stored();
 if(!fixture||fixture.linkId!==candidate)return false;
 const r=result();
 await createGuestLinkHandler({store:testStore,reader:{
  historyDetail:async()=>({...fixture.stay,statusId:fixture.cancelled?'7':'2'}),
  detail:async()=>fixtureStay(fixture)
 }})({method:'GET',headers:{origin:domains.GUEST_PORTAL_ORIGIN},query:{id:fixture.linkId,lang:'en',view:'1'}},r);
 const pin=r.body?.url&&new URL(r.body.url).searchParams.has('door');
 res.setHeader('Cache-Control','no-store');
 res.setHeader('X-Robots-Tag','noindex, nofollow');
 res.setHeader('Content-Type','text/html; charset=utf-8');
 res.status(r.code).end('<!doctype html><meta charset="utf-8"><title>Hillside18 test</title><h1>Zkušební pobyt Hillside18</h1><p data-fixture-pin="'+(pin?'present':'absent')+'">'+
  (r.code===410?'Zkušební pobyt je zrušený.':pin?'Zkušební PIN je zveřejněný. Testovací údaj neovládá dveře.':'Zkušební PIN čeká na zveřejnění.')+'</p>');
 return true;
}
