import registry from './registry.cjs';
import {guestReferenceKey,liveDestination} from './live-guest-link.js';
import domains from './guest-domains.cjs';
import {prepareText,sendSmsConnect} from '../api/send-sms.js';
import {smsDelivery} from './sms-delivery.js';

export const pinNoticeStage='PIN_PUBLISHED_SMS';
export const portalReceiptStage='PORTAL_LINK_SENT';
const refFields=['id','resId','voucher','apt','arrival','departure'];
const sameRef=(a,b)=>refFields.every(key=>String(a?.[key])===String(b?.[key]));
export const pinNoticeContext=(reference,alf)=>({
 stay:registry.hash(alf),apt:String(reference.apt),state:'done',stage:pinNoticeStage,
 key:'hs18:registry:v1:claim:'+registry.hash(JSON.stringify([String(reference.resId),String(reference.id),pinNoticeStage]))
});
const statuses=new Set(['delivered','undelivered','expired']);
const texts={
 cs:'Apartman {apt} je pripraveny. PIN je ted videt na strance pobytu:',
 en:'Apartment {apt} is ready. Your PIN is now visible on your stay page:',
 de:'Apartment {apt} ist bereit. Ihre PIN ist jetzt auf der Aufenthaltsseite sichtbar:'
};
const phoneOf=value=>String(value||'').replace(/[\s().-]/g,'').replace(/^00/,'+');
function stayLink(value){
 const url=URL.canParse(value)?new URL(value):null;
 if(!url)return null;
 const match=/^\/s\/([A-Za-z0-9_-]{22})(?:\/(en|de))?$/.exec(url.pathname);
 if(![domains.MESSENGER_ORIGIN,domains.LEGACY_MESSENGER_ORIGIN].includes(url.origin)||
    !match||url.search||url.hash||url.username||url.password||url.href!==value)return null;
 return {value,origin:url.origin,path:url.pathname,id:match[1],lang:match[2]||'cs'};
}
async function boundLink(store,link,reference,alf){
 const binding=JSON.parse(await store(['GET',guestReferenceKey(link.id)])||'null');
 if(!binding||binding.roomAlf!==alf||!sameRef(binding.reservation,reference))return null;
 const stored=JSON.parse(await store(['GET','hs18:guest-link:'+link.id])||'null');
 return stored?.[link.lang]||null;
}
const deliveredEvent=(e,stay,recipientHash)=>e.stay===stay&&
 (e.stage===portalReceiptStage&&e.status==='visible_sent'||
  e.stage!==pinNoticeStage&&e.channel==='sms'&&e.status==='accepted'&&
  e.results?.some(r=>r.ok&&r.sms_id&&r.recipient===recipientHash));
async function releasedLink(store,reference,source,phone,at){
 const stay=registry.hash(source.alf),recipientHash=registry.hash(phone);
 const values=await store(['HVALS',registry.EVENTS]);
 const deliveries=values.map(JSON.parse).filter(e=>e.shortPath&&deliveredEvent(e,stay,recipientHash))
  .sort((a,b)=>(a.finishedAt??a.at)-(b.finishedAt??b.at));
 for(const evidence of deliveries){
  const origin=evidence.shortOrigin||domains.LEGACY_MESSENGER_ORIGIN;
  const link=stayLink(origin+evidence.shortPath);
  if(!link)continue;
  const target=await boundLink(store,link,reference,source.alf);
  if(!target)continue;
  const destination=new URL(liveDestination(target,source,at));
  if(!destination.searchParams.has('door'))return null;
  return link;
 }
 return null;
}
export async function registerDeliveredLink(store,{reservation,url,evidenceId,observedAt}){
 let link;
 try{link=stayLink(String(url||''));}catch{return false;}
 if(!link||!reservation||!/^status:[a-f0-9]{64}$/.test(evidenceId||'')||!Number.isFinite(Date.parse(observedAt)))return false;
 const binding=JSON.parse(await store(['GET',guestReferenceKey(link.id)])||'null');
 if(!binding?.roomAlf||!['voucher','apt','arrival','departure'].every(key=>String(binding.reservation?.[key])===String(reservation[key])))return false;
 if(!await boundLink(store,link,binding.reservation,binding.roomAlf))return false;
 const at=Date.parse(observedAt),id='delivered-link:'+evidenceId;
 const event={id,stay:registry.hash(binding.roomAlf),apt:reservation.apt,stage:portalReceiptStage,channel:'portal',
  status:'visible_sent',at,finishedAt:at,shortPath:link.path,shortOrigin:link.origin};
 await store(['HSETNX',registry.EVENTS,id,JSON.stringify(event)]);
 return true;
}
export async function readPinNotice(store,context){
 const claim=JSON.parse(await store(['GET',context.key])||'null');
 if(!claim)return null;
 const raw=await store(['HGET',registry.EVENTS,claim.id]);
 return raw?JSON.parse(raw):null;
}
export function summarizePinNotice(event){
 if(!event)return null;
 return {status:event.status,acceptedAt:event.status==='accepted'?new Date(event.finishedAt).toISOString():null,
  sms_id:event.results?.find(r=>r.ok)?.sms_id??null,deliveryStatus:event.deliveryStatus??null,
  deliveryTime:event.deliveryTime??null};
}
export function createPinNoticeSender({store=registry.redis,claim=context=>registry.claim(context,store),finish=(context,event,results)=>registry.finish(context,event,results,store),
 send=sendSmsConnect,delivery=smsDelivery}={}){
 async function recordDelivery(event,phone){
  const sent=event.results?.find(r=>r.ok&&r.sms_id&&r.recipient===registry.hash(phone));
  if(!sent||statuses.has(event.deliveryStatus))return 'finished';
  const observed=await delivery({...sent,number:phone});
  if(event.deliveryStatus!==observed.deliveryStatus||event.deliveryTime!==observed.deliveryTime){
   // A concurrent provider read cannot regress a terminal delivery result.
   const script="local old=redis.call('HGET',KEYS[1],ARGV[1]); if old~=ARGV[2] then return 0 end return redis.call('HSET',KEYS[1],ARGV[1],ARGV[3])";
   await store(['EVAL',script,1,registry.EVENTS,event.id,JSON.stringify(event),JSON.stringify({...event,...observed})]);
  }
  return statuses.has(observed.deliveryStatus)?'finished':'delivery_pending';
 }
 return async({reference,source,recipient,at})=>{
  const phone=phoneOf(recipient?.phone);
  const context=pinNoticeContext(reference,source.alf);
  const prior=await readPinNotice(store,context);
  if(prior)return prior.status==='accepted'?recordDelivery(prior,phone):'finished';
  if(!/^\+?\d{8,15}$/.test(phone)||recipient.alf!==source.alf)return 'finished';
  const link=await releasedLink(store,reference,source,phone,at);
  if(!link)return 'link_pending';
  const text=prepareText(texts[link.lang].replace('{apt}',source.apt)+' '+link.value);
  const event=await claim({...context,shortPath:link.path,shortOrigin:link.origin});
  if(!event)return 'finished';
  const sent=await send([phone],text);
  await finish(context,event,sent);
  if(sent.some(r=>r.ok&&r.sms_id))return 'delivery_pending';
  return 'finished';
 };
}

