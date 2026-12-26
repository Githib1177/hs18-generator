import {authenticateManager,isAuthenticatedManager} from '../lib/hall3000-manager-auth.js';
import {createCancellationHandler} from '../lib/cancellation-handler.js';
import {createManagerHistoryHandler} from '../lib/manager-history-handler.js';
import {createPrevioReader,recordGuestPayment,savedGuestPayment} from '../lib/previo-reservations.js';
import {recordOwnerArrival} from '../lib/owner-arrival-decisions.js';
import {applyOwnerArrivalInstruction} from '../lib/owner-arrival-command.js';
import {createHash,randomUUID} from 'node:crypto';
import {guestReference,bindGuestReference,checkedOriginal} from '../lib/live-guest-link.js';
import {isAuthorized} from './_wallet-auth.js';
import wallet from './wallet.js';
import guestLink,{fromManagerPreparation} from './guest-link.js';
import sendSms, {sendArrivalWithExistingLink,sendAuthorizedAttempt,sendOwnerPlain,prepareText,smsLength} from './send-sms.js';
import history from './history.js';
import registry from '../lib/registry.cjs';
import {alfredDetails,walletStateAt} from '../lib/wallet-pass.js';
import {moveScheduledWalletRelease,scheduledWalletRelease} from '../lib/wallet-release.js';
import {walletConfig,getWalletObject} from '../lib/google-wallet.js';
import {pinNoticeContext,readPinNotice,registerDeliveredLink,summarizePinNotice} from '../lib/pin-release-sms.js';
import {redis,stayKey,passKey,lockKey} from '../lib/wallet-store.js';
import {digest,shortId,shortUrls,targets,recoverPreparation} from '../lib/dispatch-preparation.js';
import domains from '../lib/guest-domains.cjs';
const {MESSENGER_ORIGIN,LEGACY_MESSENGER_ORIGIN}=domains;
import {assertActiveReference} from '../lib/cancellation-guard.js';
import {createOwnerLinksHandler} from '../lib/owner-links.js';
import {createOwnerPlainSms} from '../lib/owner-plain-sms.js';
import {smsDelivery} from '../lib/sms-delivery.js';

const prefix='hs18:manager-dispatch:v1:',lifetime=180*86400;
const uuid=id=>typeof id==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id);
const hex=value=>typeof value==='string'&&/^[0-9a-f]{64}$/.test(value);
const fresh=value=>typeof value==='string'&&/(Z|[+-]\d\d:\d\d)$/.test(value)&&Date.now()-Date.parse(value)>=0&&Date.now()-Date.parse(value)<=120000;
const invoke=async(handler,req,grant)=>{
 const res={code:200,setHeader(){},status(n){this.code=n;return this;},json(body){this.body=body;return this;}};
 await handler(req,res,grant);return res;
};
function intended(b){
 const alf=alfredDetails(b.alf),context={alf:alf.code,apt:String(b.apt),state:b.state};
 const c=registry.contextOf({context});
 if(!['cs','en','de'].includes(b.lang))throw Error('Neplatný jazyk.');
 for(const v of [b.releaseAt,b.startsAt,b.expiresAt])if(typeof v!=='string'||!/(Z|[+-]\d\d:\d\d)$/.test(v))throw Error('Časy musí obsahovat pásmo.');
 const releaseAt=Date.parse(b.releaseAt),expiresAt=Date.parse(b.expiresAt),startsAt=Date.parse(b.startsAt);
 if(![releaseAt,expiresAt,startsAt].every(Number.isFinite)||releaseAt>=expiresAt||startsAt>=expiresAt||expiresAt<=Date.now())throw Error('Chybí ověřená platnost pobytu.');
 const done=b.state==='done';if(done&&(b.accessConfirmed!==true||!/^\d{4}$/.test(b.door||'')))throw Error('Chybí ověření připravených přístupů.');
 const walletBody={action:'create',alfred:alf.code,apartment:context.apt,lang:b.lang,checkinComplete:['unpaid','done'].includes(b.state),paymentComplete:['paid','done'].includes(b.state),accessConfirmed:done,operatorConfirmed:true,doorCode:done?b.door:'',releaseAt:b.releaseAt,expiresAt:b.expiresAt,startsAt:b.startsAt};
 const guestName=String(b.guestName||'').slice(0,120);
 return {context,stayHash:c.stay,walletBody,lang:b.lang,requestHash:digest({context,walletBody,guestName}),history:{guestName,alf:alf.code,apt:context.apt,state:b.state,door:done?b.door:'',lang:b.lang,baseUrl:'https://hillside18-guest-portal.vercel.app/'}};
}
export function createManagerDispatchHandler({store=redis,walletHandler=wallet,linkHandler=guestLink,smsHandler=sendSms,authorizedSmsHandler=sendAuthorizedAttempt,historyHandler=history,check=registry.checkContext,getConfig=walletConfig,getObject=getWalletObject}={}){
 return async(req,res)=>{
  res.setHeader('Cache-Control','no-store');
  if(!isAuthorized(req,res))return res.status(401).json({error:'Přihlaste se ke správě Wallet.'});
  if(req.method!=='POST')return res.status(405).json({error:'Method not allowed'});
  if(process.env.VERCEL_ENV&&process.env.VERCEL_ENV!=='production')return res.status(403).json({error:'Preview neprovádí provozní zápisy.'});
  const b=req.body||{},headers={...req.headers,'x-history-key':process.env.HISTORY_ACCESS_KEY};
  if(!headers['x-history-key'])return res.status(503).json({error:'Chybí konfigurace společné historie.'});
  const locks=[];
  async function hold(key){
   const existing=locks.find(x=>x.key===key);if(existing)return existing.claim;
   const claim=randomUUID();if(await store(['SET',key,claim,'NX','PX',120000])!=='OK')throw Object.assign(Error('Operace právě běží.'),{status:409});locks.push({key,claim});return claim;
  }
  const holdWallet=async record=>{record.recoveryLockClaim=await hold(lockKey(record.stayHash||registry.contextOf({context:record.context}).stay));};
  const save=record=>store(['SET',prefix+record.id,JSON.stringify(record),'EX',lifetime]);
  const recover=(record,reconcile=false)=>recoverPreparation(record,{store,getConfig,getObject,reconcile,holdWallet});
  const prepared=r=>({ok:true,status:'prepared',id:r.id,urls:r.urls,walletState:r.walletState,recovery:r.recovery,
   startsAt:r.walletBody?.startsAt,releaseAt:r.walletBody?.releaseAt,expiresAt:r.walletBody?.expiresAt});
  try{
   if(b.action==='prepare'){
    if(b.operatorConfirmed!==true)return res.status(400).json({error:'Chybí potvrzení ověřených podkladů manažerem.'});
    let input;try{input=intended(b);}catch(e){return res.status(400).json({error:e.message});}
    await assertActiveReference(store,input.stayHash);
    const id=b.preparationId===undefined?randomUUID():b.preparationId;if(!uuid(id))return res.status(400).json({error:'Neplatné stabilní ID přípravy.'});
    await hold(prefix+id+':prepare-lock');
     const bind=()=>isAuthenticatedManager(req)&&b.guestReference?bindGuestReference(store,shortId(id),{...b.guestReference,guestName:input.history.guestName,createdAt:record.createdAt,shortOrigin:record.shortOrigin||LEGACY_MESSENGER_ORIGIN}):undefined;
    const oldRaw=await store(['GET',prefix+id]);let record=oldRaw?JSON.parse(oldRaw):null;
    if(record){
     if(record.requestHash!==input.requestHash&&
        (!isAuthenticatedManager(req)||record.requestHash!==intended({...b,releaseAt:record.walletBody.releaseAt}).requestHash))
      return res.status(409).json({error:'Stejné ID přípravy nesmí změnit pobyt ani obsah.'});
     record=await recover(record);
     if(record.phase==='prepared'){await bind();return res.status(200).json(prepared(record));}
     if(Date.now()-record.createdAt>900000&&!fresh(b.sourceCheckedAt))return res.status(409).json({status:'preparation_unknown',id,error:'Starou přípravu dokončete jen po novém ověření aktuálních podkladů.'});
     if(!['wallet_ready'].includes(record.phase)&&record.recovery!=='wallet_not_started')return res.status(202).json({ok:false,status:'preparation_unknown',id,recovery:record.recovery});
     if(record.recovery==='wallet_not_started'&&record.requestHash!==input.requestHash){
      record={...record,walletBody:input.walletBody,requestHash:input.requestHash};
      await save(record);
     }
    }else{
     if((await check(registry.contextOf({context:input.context}))).duplicate)return res.status(409).json({error:'Původní pokus už existuje. Nejprve ověřte jeho výsledek.'});
      record={...input,id,shortId:shortId(id),shortOrigin:MESSENGER_ORIGIN,createdAt:Date.now(),phase:'wallet_pending',contractVersion:b.preparationId?2:1};
     if(await store(['SET',prefix+id,JSON.stringify(record),'EX',lifetime,'NX'])!=='OK')throw Error('Preparation intent not saved');
    }
    if(record.phase!=='wallet_ready'){
     const w=await invoke(walletHandler,{...req,headers:req.headers,body:record.walletBody,walletReservation:isAuthenticatedManager(req)?b.guestReference?.reservation:undefined});
     if(w.code!==200)return res.status(w.code).json({...w.body,id,status:'preparation_unknown'});
     const expected=walletStateAt({releaseAt:Date.parse(record.walletBody.releaseAt),expiresAt:Date.parse(record.walletBody.expiresAt)},
      record.walletBody,w.body.evaluatedAt??Date.now());
     if(!/^[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/.test(w.body.guestToken||'')||w.body.state!==expected||!w.body.revision)throw Error('Google nepotvrdil správný stav karty.');
     record={...record,phase:'wallet_ready',passId:w.body.passId,walletRevision:w.body.revision,walletState:w.body.state,targets:targets(record,w.body.guestToken)};await save(record);
    }
     const link=await invoke(linkHandler,fromManagerPreparation({...req,headers:req.headers,shortLinkOrigin:record.shortOrigin||LEGACY_MESSENGER_ORIGIN,body:{id:record.shortId,urls:record.targets}}));
    if(link.code!==200)return res.status(link.code).json({...link.body,id,status:'preparation_unknown'});
    await bind();record={...record,phase:'prepared',urls:link.body.urls};await save(record);return res.status(200).json(prepared(record));
   }
   if(!['send','retry','owner-send','status','reconcile','reconcile-prepare'].includes(b.action)||!uuid(b.id))return res.status(400).json({error:'Neplatná operace.'});
   const raw=await store(['GET',prefix+b.id]);if(!raw)return res.status(404).json({error:'Příprava nebyla nalezena.'});
   const original=JSON.parse(raw);
   if(['send','retry','owner-send','reconcile-prepare'].includes(b.action))await assertActiveReference(store,registry.contextOf({context:original.context}).stay);
   const reuse=b.reuseForArrival===true;
   const record=reuse?original:await recover(original,b.action==='reconcile-prepare');
   if(b.action==='reconcile-prepare'){
    if(record.phase==='prepared'||record.phase==='wallet_ready'){await save(record);return res.status(200).json(record.phase==='prepared'?prepared(record):{ok:false,status:'wallet_ready_link_missing',id:record.id,recovery:record.recovery});}
    return res.status(202).json({ok:false,status:'preparation_unknown',id:record.id,recovery:record.recovery});
   }
   if(record.walletBody&&record.phase!=='prepared')return res.status(202).json({ok:false,status:'preparation_unknown',id:record.id,recovery:record.recovery});
   const sendContext=reuse?{...record.context,state:'none'}:record.context;
   const context=registry.contextOf({context:sendContext}),originalKey=prefix+b.id,rootReceipt=JSON.parse(await store(['GET',originalKey+':receipt'])||'null');
   const kind=b.action==='retry'?'retry':b.action==='owner-send'?'owner':b.attemptKind;
   if(kind!==undefined&&!['retry','owner'].includes(kind))return res.status(400).json({error:'Neplatný druh pokusu.'});
   const ownerId=kind==='owner'?b.recheck?.grantId||b.grantId:null;
   if(kind==='owner'&&(typeof ownerId!=='string'||ownerId.length<8||ownerId.length>200))return res.status(400).json({error:'Chybí stabilní konkrétní pokyn vlastníka.'});
   const authorizationHash=kind==='owner'?digest(ownerId):null;
   const remoteBase=kind==='retry'?prefix+'retry:'+digest(context.key):kind==='owner'?prefix+'owner:'+digest(context.key)+':'+authorizationHash:reuse?prefix+'arrival:'+digest(context.key):originalKey;
   const attemptKey=remoteBase+':attempt',receiptKey=remoteBase+':receipt';let receipt=JSON.parse(await store(['GET',receiptKey])||'null');
   const sending=['send','retry','owner-send'].includes(b.action);
   if(sending&&!receipt){
    if(await store(['GET',attemptKey]))return res.status(409).json({ok:false,status:'unknown',error:'Pokus již začal. Ověřte bránu, neopakujte send.'});
    if(b.operatorConfirmed!==true||(!kind&&Date.now()-record.createdAt>900000&&!fresh(b.sourceCheckedAt)))return res.status(409).json({error:'Znovu ověřte aktuální podklady.'});
    if(!kind&&record.contractVersion===2&&(!hex(b.bindingHash)||typeof b.operationId!=='string'||!b.operationId))return res.status(400).json({error:'Chybí původní rezervovaný SMS_SEND a jeho binding.'});
    const phone=String(b.to||'').replace(/[\s()-]/g,'').replace(/^00/,'+'),text=prepareText(b.text);
    if(!/^\+\d{8,15}$/.test(phone)||!text||smsLength(text)>459)return res.status(400).json({error:'Neplatný příjemce nebo SMS.'});
    const links=text.match(/https?:\/\/\S+/g)||[];
    const knownLinks=reuse?Object.values(record.urls):[record.urls[record.lang]];
    if(links.length!==1||!knownLinks.includes(links[0]))return res.status(400).json({error:'SMS musí obsahovat právě připravený odkaz ve správném jazyce.'});
    if(!reuse){
     await holdWallet(record);
     const pass=JSON.parse(await store(['GET',passKey(record.passId)])||'null');
     if(!pass||!record.walletRevision||pass.revision!==record.walletRevision||pass.state!==record.walletState||pass.busyUntil>Date.now()||pass.expiresAt<=Date.now())return res.status(409).json({error:'Karta se změnila nebo není ověřená a platná. Nic nebylo odesláno.'});
    }
    let grant=null;
    if(kind){
     const proof=b.recheck||{},attemptBase=reuse?prefix+'arrival:'+digest(context.key):originalKey;
     const originalAttempt=JSON.parse(await store(['GET',attemptBase+':attempt'])||'null'),originalReceipt=reuse?JSON.parse(await store(['GET',attemptBase+':receipt'])||'null'):rootReceipt,origin=originalReceipt||originalAttempt;
     if(!origin||!origin.operationId||!origin.bindingHash||proof.originalOperationId!==origin.operationId||proof.bindingHash!==origin.bindingHash||!hex(proof.bindingHash)||!hex(proof.evidenceHash)||!fresh(proof.checkedAt)||typeof proof.operationId!=='string'||!proof.operationId||origin.messageHash!==digest(text)||origin.recipientHash!==digest(phone))return res.status(409).json({error:'Chybí čerstvý odpovídající původní guard/reconcile doklad.'});
     if(kind==='retry'){
      if(proof.kind!=='local_sms_retry'||proof.noConfirmedSend!==true||await store(['GET',prefix+'owner:'+digest(context.key)]))return res.status(409).json({error:'Automatický opravný pokus není povolen.'});
      if(originalReceipt?.result?.ok)return res.status(409).json({error:'Původní SMS již byla přijata.'});
      if(!originalReceipt&&Date.now()-originalAttempt.at<120000)return res.status(409).json({error:'Původní serverový pokus ještě nemusí být ukončen.'});
      const entries=(await store(['HVALS',registry.EVENTS])||[]).map(x=>JSON.parse(x));
      if(entries.some(x=>x.stay===context.stay&&x.stage===context.stage&&['accepted','reported_success'].includes(x.status)))return res.status(409).json({error:'Sdílená historie potvrzuje odeslání. Druhý automatický pokus je zakázaný.'});
     }else if(proof.kind!=='owner_sms'||!fresh(proof.checkedAt)||!Number.isFinite(Date.parse(proof.expiresAt))||Date.parse(proof.expiresAt)<=Date.now())return res.status(409).json({error:'Konkrétní pokyn vlastníka není platný.'});
     const authHash=kind==='owner'?authorizationHash:digest([proof.originalOperationId,proof.bindingHash,'retry1']);
     grant={kind,originalKey:context.key,key:context.key+(kind==='retry'?':retry1':':owner:'+authHash),authorizationHash:authHash};
    }
    const meta={at:Date.now(),operationId:kind?b.recheck.operationId:b.operationId,bindingHash:kind?b.recheck.bindingHash:b.bindingHash,messageHash:digest(text),recipientHash:digest(phone)};
    if(await store(['SET',attemptKey,JSON.stringify(meta),'NX'])!=='OK')return res.status(409).json({status:'pending',error:'Pokus již běží.'});
    if(kind==='owner')await store(['SET',prefix+'owner:'+digest(context.key),authorizationHash]);
    const sender=reuse?sendArrivalWithExistingLink:kind?authorizedSmsHandler:smsHandler;
    const sent=await invoke(sender,{...req,headers,body:{to:phone,text,context:record.context,mode:kind==='owner'?'owner':'automatic'}},grant);
    const historyRecord=reuse?{...record.history,state:'none',door:'',phone}:{...record.history,phone};
    receipt={...meta,http:sent.code,result:sent.body,history:historyRecord,historySaved:false};await store(['SET',receiptKey,JSON.stringify(receipt),'EX',lifetime]);
   }
   if(!receipt){const started=await store(['GET',attemptKey]);return res.status(200).json(!started&&!kind?prepared(record):{ok:false,status:started?'unknown':'prepared',id:record.id});}
   if(b.action!=='status'&&receipt.result?.ok&&!receipt.historySaved){
    const saved=await invoke(historyHandler,{...req,headers,body:receipt.history});
    if(saved.code===200&&saved.body?.ok){receipt.historySaved=true;await store(['SET',receiptKey,JSON.stringify(receipt),'EX',lifetime]);}
   }
   return res.status(200).json({ok:receipt.result?.ok===true,status:receipt.result?.ok?'accepted':'unconfirmed',providerHttp:receipt.http,result:receipt.result,historySaved:receipt.historySaved,operationId:receipt.operationId});
  }catch(error){return res.status(error.status===409?409:503).json({ok:false,error:error.status===409?'Původní operace ještě běží. Vyčkejte na její výsledek.':'Postup se nepodařilo dokončit. Ověřte původní status; nic neopakujte naslepo.'});}
  finally{for(const {key,claim} of locks.reverse())try{await store(['EVAL',"if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) end return 0",1,key,claim]);}catch{}}
 };
}
const managerActions = new Set(['prepare','send','retry','owner-send','status','reconcile','reconcile-prepare','cancel','cancellation-status','history','probe','wallet-refresh','wallet-status','payment-update','payment-status','link-audit','link-bind','link-delivered','owner-link-readback','owner-plain-sms','owner-plain-sms-status','fireplace-sms','fireplace-sms-status']);

export function createEndpoint({
 dispatch = createManagerDispatchHandler(),
 cancellation = createCancellationHandler(),
 historyRead = createManagerHistoryHandler(),
 ownerLinks = createOwnerLinksHandler(),
 reader = createPrevioReader(),
 linkStore = redis,
 walletUpdate = wallet,
 walletRead = getWalletObject,
 walletSettings = walletConfig,
 plainOwnerSms,
 delivery = smsDelivery,
 env=process.env,
 clock=Date.now
}={}){
 async function storeEffectiveArrival(reservation,requested,stay){
  const approved=stay.ownerArrival;
  if(requested&&approved?.humanMessageId===requested.human_message_id&&approved?.sourceCaptureSha256===requested.actual_capture_sha256){
   return recordOwnerArrival(reservation,requested,linkStore);
  }
 }
 const plain=plainOwnerSms||createOwnerPlainSms({store:linkStore,reader,prepareText,smsLength,
  contextFromMessage:registry.contextFromMessage,contextOf:registry.contextOf,env,
  send:(req,body)=>invoke(sendOwnerPlain,{...req,body})});
 return async function handler(req,res) {
 if(req.method !== 'POST' || !Object.hasOwn(req.body || {}, 'signature')){
  if(env.VERCEL_ENV==='production'&&['prepare','send','retry','owner-send','reconcile-prepare','wallet-refresh','wallet-status','payment-update','payment-status','owner-plain-sms','owner-plain-sms-status','fireplace-sms','fireplace-sms-status'].includes(req.body?.action))
   return res.status(401).json({ok:false,reason:'signed_manager_required'});
  return dispatch(req,res);
 }
 res.setHeader('Cache-Control','no-store');
 const manager = authenticateManager(req,env.HILLSIDE_MANAGER_DISPATCH_PUBLIC_KEY);
 if(!manager) return res.status(401).json({ok:false,reason:'manager_authentication_required'});
 const action = manager.body.action;
 if(!managerActions.has(action)) return res.status(400).json({ok:false,reason:'unsupported_manager_operation'});
 if(['owner-plain-sms','owner-plain-sms-status','fireplace-sms','fireplace-sms-status'].includes(action)) return plain(manager,res);
 if(action === 'probe') return res.status(200).json({ok:true,status:'ready',deployment:env.VERCEL_GIT_COMMIT_SHA||null});
 if(action==='payment-update'||action==='payment-status'){
  const {reservation,guestPayment,ownerArrivalRequest}=manager.body;
  try{
   if(action==='payment-update'&&ownerArrivalRequest)
    return res.status(200).json({...await applyOwnerArrivalInstruction(ownerArrivalRequest,{reader,linkStore,clock}),deployment:env.VERCEL_GIT_COMMIT_SHA||null});
   let publication=null;
   if(action==='payment-update'){
    if(manager.body.ownerArrival){
     const stay=await reader.detail(reservation,{paymentObservation:guestPayment,ownerArrival:manager.body.ownerArrival});
     await storeEffectiveArrival(reservation,manager.body.ownerArrival,stay);
     await moveScheduledWalletRelease(linkStore,reservation,Date.parse(stay.releaseAt));
     if(manager.body.ownerArrival.release_mode){
      const key=stayKey(createHash('sha256').update(stay.alf).digest('hex'));
      const card=JSON.parse(await linkStore(['GET',key])||'null');
      if(stay.accessConfirmed&&card?.state==='ready'&&card.pinPublishedAt)
       publication={ok:true,state:'ready',pinPresent:true,releaseAt:new Date(card.releaseAt).toISOString(),
        pinPublishedAt:new Date(card.pinPublishedAt).toISOString()};
     }
    }
    await recordGuestPayment(reservation,guestPayment,linkStore);
    for(const evidence of manager.body.deliveredLinks||[]){
     await registerDeliveredLink(linkStore,{...evidence,reservation}).catch(()=>false);
    }
   }
   const releaseSms=reservation?summarizePinNotice(await readPinNotice(linkStore,pinNoticeContext(reservation,''))):null;
   const payment=reservation?await savedGuestPayment(reservation,linkStore):null;
   return res.status(200).json({ok:true,deployment:env.VERCEL_GIT_COMMIT_SHA||null,
     guest_payment_settled:payment?.settled??null,guest_due_minor:payment?.dueMinor??null,
     currency_id:payment?.currencyId??null,payment_source:payment?'previo.accountDetail':null,...(releaseSms?{pinReleaseSms:releaseSms}:{}),...(publication?{publication}:{})});
  }catch{return res.status(503).json({ok:false,reason:'payment_projection_unavailable'});}
 }
 if(action==='wallet-refresh'||action==='wallet-status'){
  try{
   const {reservation}=manager.body;
   const stay=await reader.ownerLinkDetail(reservation);
   const hash=createHash('sha256').update(stay.alf).digest('hex');
   let record=JSON.parse(await linkStore(['GET',stayKey(hash)])||'null');
   if(!record)return res.status(404).json({ok:false,reason:'existing_wallet_missing'});
   if(action==='wallet-refresh'){
    const update=await invoke(walletUpdate,{...manager,body:{action:'from-reservation',reservation}});
    if(update.code!==200)return res.status(update.code).json({ok:false,reason:'wallet_update_unconfirmed'});
    record=JSON.parse(await linkStore(['GET',stayKey(hash)])||'null');
   }
   const config=walletSettings(),object=await walletRead(config.issuerId+'.'+record.passId,config);
   const queued=await scheduledWalletRelease(linkStore,reservation);
   const timestamp=ms=>Number.isFinite(ms)?new Date(ms).toISOString():null;
   const pinPresent=object?.textModulesData?.some(field=>field.id==='door')||
    /^\d{4}$/.test(object?.header?.defaultValue?.value||'');
   return res.status(object?200:404).json({ok:Boolean(object),state:record.state,pinPresent:Boolean(pinPresent),
    startsAt:object?.validTimeInterval?.start?.date??null,releaseAt:timestamp(record.releaseAt),
    scheduledReleaseAt:queued==null?null:timestamp(Number(queued)),verifiedAt:timestamp(record.verifiedAt),
    pinPublishedAt:timestamp(record.pinPublishedAt),
    objectFingerprint:object?createHash('sha256').update(object.id).digest('hex'):null,
    pinReleaseSms:summarizePinNotice(await readPinNotice(linkStore,pinNoticeContext(reservation,stay.alf))),
    deployment:env.VERCEL_GIT_COMMIT_SHA||null});
  }catch{return res.status(503).json({ok:false,reason:'wallet_readback_unconfirmed'});}
 }
 if(action==='link-delivered'){
  try{
   const recorded=await registerDeliveredLink(linkStore,manager.body);
   return res.status(recorded?200:409).json({ok:recorded});
  }catch{return res.status(503).json({ok:false,reason:'delivery_evidence_unavailable'});}
 }
 if(action === 'history') return historyRead({...manager,method:'GET',query:manager.body.reservation},res);
 if(action === 'status' && manager.body.readDelivery === true){
  const original=await invoke(dispatch,manager);
  const sent=original.body?.result?.results?.find(item=>item.ok && item.sms_id);
  const readback=await delivery(sent,env);
  return res.status(original.code).json({...original.body,...readback});
 }
 if(action === 'owner-link-readback'){
  if(!manager.body.reservation)return res.status(400).json({ok:false,reason:'exact_reservation_required'});
  return ownerLinks({...manager,method:'GET'},res,{exact:manager.body.reservation,query:{}});
 }
 if(action === 'cancellation-status') return cancellation({...manager,method:'GET'},res,manager.body.reservation);
 if(action === 'cancel') return cancellation(manager,res);
 if(action==='link-audit'||action==='link-bind'){
  try{
   if(action==='link-bind'&&env.VERCEL_ENV!=='production')return res.status(403).json({ok:false,reason:'production_required'});
   const out=await checkedOriginal({store:linkStore,reader,id:manager.body.id,reservation:manager.body.reservation,allowCancelled:action==='link-audit'});
   if(action==='link-bind')await bindGuestReference(linkStore,out.record.shortId,guestReference(manager.body.reservation,out.stay));
   return res.status(200).json({ok:true,status:'verified',sourceBinding:true,operation:action,storedAlfred:'same_stay_room'});
  }catch(error){return res.status(error.status===404?404:409).json({ok:false,reason:'original_link_identity_not_confirmed'});}
 }
 if(action === 'prepare'){
  const b=manager.body;
  try{
   const stay=await reader.detail(b.reservation||{},{paymentObservation:b.guestPayment,ownerArrival:b.ownerArrival});
   if(!stay.alf || !stay.guestAlf || stay.apt!==String(b.apt) ||
      Date.parse(stay.startsAt)!==Date.parse(b.startsAt) || Date.parse(stay.expiresAt)!==Date.parse(b.expiresAt) ||
      // P8: only PIN preparation needs settled guest debt, check-in and matching verified access.
      (b.state==='done' && (b.guestPayment?.settled!==true || stay.checkinComplete!==true ||
                           stay.accessConfirmed!==true || stay.accessCode!==b.door)))throw Error('Current stay differs');
   await storeEffectiveArrival(b.reservation,b.ownerArrival,stay);
   if(b.guestPayment)await recordGuestPayment(b.reservation,b.guestPayment,linkStore);
   manager.body.releaseAt=stay.releaseAt;
   manager.body.alf=stay.alf;
   manager.body.guestName=stay.guestName;
   manager.body.guestReference=guestReference(b.reservation,stay);
  }catch{
   return res.status(409).json({ok:false,reason:'current_reservation_not_confirmed'});
  }
 }
 return dispatch(manager,res);
 };
}
export default createEndpoint();
