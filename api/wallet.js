import {runFixtureCron,result as captureFixtureCron} from '../lib/one-off-wallet-fixture.js';
import {createHash,randomUUID} from 'node:crypto';
import {isAuthorized} from './_wallet-auth.js';
import {walletConfig,putWalletObject,walletSaveUrl,getWalletObject} from '../lib/google-wallet.js';
import {createPrevioReader} from '../lib/previo-reservations.js';
import {alfredDetails,buildWalletObject} from '../lib/wallet-pass.js';
import {guestToken} from '../lib/wallet-guest-token.js';
import {redis,stayKey,passKey,lockKey} from '../lib/wallet-store.js';
import {queueWalletRelease,releaseDueWallets} from '../lib/wallet-release.js';
import {assertActiveReference} from '../lib/cancellation-guard.js';
import {createPinNoticeSender} from '../lib/pin-release-sms.js';
const commitScript="if redis.call('GET',KEYS[1])~=ARGV[1] then return 0 end redis.call('SET',KEYS[2],ARGV[2]);redis.call('SET',KEYS[3],ARGV[2]);return 1";
const scheduledUpdate=Symbol('wallet scheduled update');
export function createWalletHandler({store=redis,getConfig=walletConfig,putObject=putWalletObject,getObject=getWalletObject,makeSaveUrl=walletSaveUrl,reader=createPrevioReader(),clock=Date.now,env=process.env,notice=createPinNoticeSender({store})}={}){
 async function handle(req,res){
 res.setHeader('Cache-Control','no-store');
 if(req.method==='GET'){
  if(!env.CRON_SECRET||req.headers?.authorization!=='Bearer '+env.CRON_SECRET)return res.status(401).end();
  if(env.VERCEL_ENV!=='production')return res.status(403).end();
  const result=await releaseDueWallets({store,now:clock(),refresh:async reservation=>{
   const reply={status(){return this;},setHeader(){},json(body){this.body=body;return this;}};
   await handle({method:'POST',headers:{},[scheduledUpdate]:true,body:{action:'from-reservation',reservation}},reply);
   return reply.body;
  }});
  return res.status(200).json(result);
 }
 if(!req[scheduledUpdate]&&!isAuthorized(req,res))return res.status(401).json({error:'Přihlaste se ke správě Wallet heslem Falconi Messengeru.'});
 if(req.method!=='POST')return res.status(405).json({error:'Nepovolená metoda.'});
 if(env.VERCEL_ENV&&env.VERCEL_ENV!=='production')return res.status(403).json({error:'Preview nemění karty Wallet.'});
 let hash,claim;
 try{
  const config=getConfig(),now=clock(),automatic=req.body?.action==='from-reservation';
  const reference=automatic?req.body.reservation:req.walletReservation;
  let body=req.body||{},source;
  if(automatic){
   source=await reader.detail(body.reservation||{});
   body={action:'create',operatorConfirmed:true,alfred:source.alf,apartment:source.apt,lang:source.lang,checkinComplete:source.checkinComplete,paymentComplete:source.paymentComplete,accessConfirmed:source.accessConfirmed===true&&/^\d{4}$/.test(source.accessCode||''),doorCode:source.accessCode||'',startsAt:source.startsAt,releaseAt:source.releaseAt,expiresAt:source.expiresAt,...(source.testCode==='TEST'?{testCode:'TEST'}:{})};
   if(typeof body.checkinComplete!=='boolean'||typeof body.paymentComplete!=='boolean')return res.status(409).json({error:'Stav check-inu nebo platby není ověřený. Karta nebyla změněna.'});
  }
  if(body.operatorConfirmed!==true)return res.status(400).json({error:'Potvrďte správnost údajů pobytu.'});
  const alf=alfredDetails(body.alfred);
  if(!/^[1-4]$/.test(body.apartment))return res.status(400).json({error:'Vyberte apartmán 1 až 4.'});
  for(const field of ['checkinComplete','paymentComplete','accessConfirmed'])if(typeof body[field]!=='boolean')return res.status(400).json({error:'Chybí stav pobytu.'});
  if(!automatic&&body.checkinComplete&&body.paymentComplete&&(!body.accessConfirmed||!/^\d{4}$/.test(body.doorCode||'')))return res.status(400).json({error:'Potvrďte správný čtyřmístný kód dveří.'});
  hash=createHash('sha256').update(alf.code).digest('hex');claim=randomUUID();
  if(await store(['SET',lockKey(hash),claim,'NX','PX',120000])!=='OK'){claim=null;return res.status(409).json({error:'Karta se právě aktualizuje. Zkuste to za chvíli.'});}
  await assertActiveReference(store,hash);
  const raw=await store(['GET',stayKey(hash)]),previous=raw?JSON.parse(raw):null;
  const scheduled=req[scheduledUpdate]===true;
  if(scheduled&&!previous)return res.status(404).json({error:'Původní karta už neexistuje.'});
  if(automatic&&previous&&(previous.busyUntil>now||(!scheduled&&!['ready','pending'].includes(previous.state))))return res.status(409).json({error:'Výsledek předchozí aktualizace karty není ověřený. Nevytvářím další pokus.'});
  const existing=body.action==='sync-existing';
  if(existing&&!previous)return res.status(200).json({skipped:true,reason:'no-card'});
  const expiresAt=existing?previous.expiresAt:Date.parse(body.expiresAt),releaseAt=existing?previous.releaseAt:Date.parse(body.releaseAt);
  if(!Number.isFinite(expiresAt)||!Number.isFinite(releaseAt)||releaseAt>=expiresAt||expiresAt<=now||expiresAt>now+366*86400000)return res.status(400).json({error:'Zadejte platný začátek přístupu a konec pobytu v části Wallet.'});
  const startsAt=existing?previous.startsAt:(body.startsAt?Date.parse(body.startsAt):previous?.startsAt);
  if(startsAt!==undefined&&(!Number.isFinite(startsAt)||startsAt>=expiresAt))return res.status(400).json({error:'Neplatný začátek pobytu.'});
  const stay={passId:previous?.passId||randomUUID(),expiresAt,releaseAt,...(startsAt!==undefined?{startsAt}:{})};
  const {object,state}=buildWalletObject(stay,body,config,now);
  const revision=createHash('sha256').update(JSON.stringify(object)).digest('hex');
  const record={...stay,revision,state:null,busyUntil:now+120000,evaluatedAt:now};
  const write=async value=>{if(await store(['EVAL',commitScript,3,lockKey(hash),stayKey(hash),passKey(stay.passId),claim,JSON.stringify(value)])!==1)throw new Error('Kartu současně změnil jiný požadavek. Zkuste to znovu.');};
  const changed=!(automatic&&previous?.revision===revision&&previous.state===state);
  if(changed){await write(record);await putObject(object,config,undefined,{allowCreate:!scheduled});}
  if(automatic){
   const saved=await getObject(object.id,config),value=(v,k)=>v?.[k]?.defaultValue?.value;
   if(!saved||saved.id!==object.id||Date.parse(saved.validTimeInterval?.start?.date)!==startsAt||Date.parse(saved.validTimeInterval?.end?.date)!==expiresAt||value(saved,'header')!==value(object,'header')||value(saved,'cardTitle')!==value(object,'cardTitle')||!object.textModulesData.every(m=>saved.textModulesData?.some(v=>v.id===m.id&&v.body===m.body&&v.header===m.header))||(!object.textModulesData.some(m=>m.id==='door')&&saved.textModulesData?.some(m=>m.id==='door')))throw Error('Google nepotvrdil nezávislé ověření obsahu a platnosti karty.');
  }
  const confirmed=automatic?clock():null;
  const pinPublishedAt=state==='ready'?
   (previous?.pinPublishedAt??(previous?.state==='ready'?previous.verifiedAt:null)??confirmed):null;
  if(changed||previous.releaseAt!==releaseAt||(pinPublishedAt&&previous.pinPublishedAt!==pinPublishedAt))
   await write({...record,state,busyUntil:0,verifiedAt:confirmed,pinPublishedAt});
  if(reference&&!scheduled&&(state==='pending'&&now<releaseAt||state==='ready'))
   await queueWalletRelease(store,reference,releaseAt);
  let noticeStatus;
  if(scheduled&&state==='ready'){
   const recipient=await reader.smsRecipient(reference);
   noticeStatus=await notice({reference,source,recipient,at:clock()});
  }
  return res.status(200).json({state,revision,evaluatedAt:now,passId:stay.passId,guestToken:guestToken(stay.passId,config),saveUrl:makeSaveUrl(object.id,config),...(automatic?{googleReadbackVerified:true,noticeStatus,startsAt:new Date(startsAt).toISOString(),releaseAt:new Date(releaseAt).toISOString(),expiresAt:new Date(expiresAt).toISOString(),checkinComplete:body.checkinComplete,paymentComplete:body.paymentComplete,doorCode:state==='ready'?body.doorCode:'',...(body.testCode==='TEST'?{testCode:'TEST'}:{}),accessPending:body.checkinComplete&&body.paymentComplete&&!body.accessConfirmed}:{})});
 }catch(error){return res.status(503).json({error:/^(Neplatný|Google|Wallet|Chybí)/.test(error.message||'')?error.message:'Kartu se nepodařilo aktualizovat. Zkuste to znovu; zpráva nebyla odeslána.'});}
 finally{if(hash&&claim)try{await store(['EVAL',"if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) end return 0",1,lockKey(hash),claim]);}catch{}}
 }
 return handle;
}
const productionWallet=createWalletHandler();
export default async function wallet(req,res){
 if(req.method!=='GET')return productionWallet(req,res);
 const captured=captureFixtureCron();
 await Promise.all([
  productionWallet(req,captured),
  runFixtureCron(req,createWalletHandler).catch(()=>console.log('Isolated owner-arrival fixture remains queued.'))
 ]);
 if(captured.body===null)return res.status(captured.code).end();
 res.setHeader('Cache-Control','no-store');
 return res.status(captured.code).json(captured.body);
}

