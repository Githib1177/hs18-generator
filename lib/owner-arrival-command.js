import {createHash} from 'node:crypto';
import {localArrivalParts} from './previo-reservations.js';
import {recordOwnerArrival,savedOwnerArrival} from './owner-arrival-decisions.js';
import {queueWalletRelease} from './wallet-release.js';
import {stayKey} from './wallet-store.js';

export async function applyOwnerArrivalInstruction(order,{reader,linkStore,clock=Date.now}){
  const issued=new Date(order.receivedAt),now=clock();
  const clockValue=/^(?:[01]\d|2[0-3]):[0-5]\d$/;
  if(!['1','2','3'].includes(order.apt)||!Number.isFinite(issued.getTime())||issued.getTime()>now||
     !(order.arrivalLocal==='immediate'||clockValue.test(order.arrivalLocal)))
   return {ok:false,status:'invalid_instruction'};
  const {day,clock:localClock}=localArrivalParts(issued);
  const target=await reader.ownerArrivalCandidate(order.apt,day);
  if(target.status!=='found')return {ok:true,status:target.status};
  const {reservation}=target;
  const prior=await savedOwnerArrival(reservation,linkStore);
  const immediate=order.arrivalLocal==='immediate';
  const decision={action:'EARLY_CHECKIN_CONFIRM',reservation_id:'previo:'+reservation.voucher,com_id:reservation.id,
   res_id:reservation.resId,voucher:reservation.voucher,apartment:reservation.apt,arrival:reservation.arrival,
   departure:reservation.departure,confirmed_arrival_local:immediate?localClock.slice(0,5):order.arrivalLocal,
   ...(prior?.confirmed_arrival_local?{previous_arrival_local:prior.confirmed_arrival_local}:{}),
   release_mode:immediate?'immediate':'scheduled',source:'owner_chat',thread_id:order.threadId,
   human_message_id:order.humanMessageId,actual_capture_sha256:order.captureSha256,valid_from:issued.toISOString(),
   valid_until:new Date(reservation.departure+'T23:59:59Z').toISOString()};
  const stay=await reader.detail(reservation,{ownerArrival:decision});
  if(stay.ownerArrival?.humanMessageId!==decision.human_message_id||
     stay.ownerArrival?.sourceCaptureSha256!==decision.actual_capture_sha256)
   return {ok:true,status:'superseded'};
  const stored=await recordOwnerArrival(reservation,decision,linkStore);
  if(stored===0)return {ok:true,status:'superseded'};
  const hasWallet=!!await linkStore(['GET',stayKey(createHash('sha256').update(stay.alf).digest('hex'))]);
  if(hasWallet)await queueWalletRelease(linkStore,reservation,Date.parse(stay.releaseAt));
  return {ok:true,status:'approved',reservation,decision,walletAvailable:hasWallet,
   startsAt:stay.startsAt,releaseAt:stay.releaseAt,checkinComplete:stay.checkinComplete,
   paymentComplete:stay.paymentComplete,cardsVerified:stay.cardsVerified};
 }
