import {createHash} from 'node:crypto';
import {redis} from './wallet-store.js';

// Generated from the canonical Hillside18 owner decision; no client override.
// Integrity and human-source evidence are recorded in the staged source audit.
export const OWNER_ARRIVAL_DECISIONS = Object.freeze([
 Object.freeze({
   "action": "EARLY_CHECKIN_CONFIRM",
   "reservation_id": "airbnb:HM5S4AR4NA",
  "com_id": "158945137",
  "res_id": "117880131",
   "voucher": "HM5S4AR4NA",
   "apartment": "2",
   "arrival": "2027-01-25",
   "departure": "2027-01-29",
   "confirmed_arrival_local": "15:00",
   "source": "owner_chat",
   "thread_id": "01a16388-d331-7000-b18e-3ab26aced859",
   "human_message_id": "01a1aac4-13ed-7011-a51c-ce94c42f540b",
   "actual_capture_sha256": "59b356025b56f99fa645582834421f182760e0e4436319a0dda33b273a3c5233",
   "valid_from": "2026-11-05T08:12:19+00:00",
   "valid_until": "2027-01-30T00:00:00+01:00"
 })
]);

// The signed manager uses the same decision list for new approvals.
const decisionKey = stay => 'hs18:owner-arrival:v1:' + createHash('sha256')
 .update(JSON.stringify(['id','resId','voucher','apt','arrival','departure'].map(key=>String(stay[key])))).digest('hex');
export async function savedOwnerArrival(stay,store=redis){
 return JSON.parse(await store(['GET',decisionKey(stay)])||'null');
}
const keepLatest="local old=redis.call('GET',KEYS[1]); if old and cjson.decode(old).valid_from>ARGV[2] then return 0 end; redis.call('SET',KEYS[1],ARGV[1],'EX',ARGV[3]); return 1";
export async function recordOwnerArrival(stay,decision,store=redis){
 const item={...decision,valid_from:new Date(decision.valid_from).toISOString()};
 return store(['EVAL',keepLatest,1,decisionKey(stay),JSON.stringify(item),item.valid_from,180*86400]);
}
