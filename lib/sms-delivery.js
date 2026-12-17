import {XMLParser} from 'fast-xml-parser';

const endpoint = 'https://api.smsbrana.cz/smsconnect/';
const parser = new XMLParser({parseTagValue:false, processEntities:false,
  isArray:(_tag, path) => path === 'result.inbox.delivery_report.item'});
const statuses = {'0':'unknown','1':'delivered','2':'stored','3':'undelivered','5':'expired'};

export async function smsDelivery(sent, env=process.env, transport=fetch) {
  const {SMS_LOGIN:login,SMS_PASSWORD:password,VERCEL_ENV:environment}=env;
  const smsId=String(sent?.sms_id ?? '');
  if (!sent?.ok || !/^\d+$/.test(smsId) || !login || !password ||
      (environment && environment!=='production')) return {deliveryStatus:'unconfirmed'};

  try {
    // SMS Connect inbox is read-only when the optional delete parameter is omitted.
    const query=new URLSearchParams({action:'inbox',login,password});
    const response=await transport(endpoint+'?'+query,{signal:AbortSignal.timeout(15000),redirect:'error'});
    if (!response.ok) return {deliveryStatus:'unavailable'};
    const data=parser.parse(await response.text())?.result;
    if (!data || (data.err!=null && data.err!=='0')) return {deliveryStatus:'unavailable'};
    const records=data.inbox?.delivery_report?.item ?? [];
    const reports=records.filter(item=>item.idsms===smsId &&
      String(item.number ?? '').replace(/[^\d]/g,'')===String(sent.number ?? '').replace(/[^\d]/g,''));
    reports.sort((a,b)=>String(b.time).localeCompare(String(a.time)));
    const report=reports[0];
    return report ? {deliveryStatus:statuses[report.status] ?? 'unknown',
      deliveryTime:/^\d{8}T\d{6}$/.test(report.time ?? '') ? report.time : null} :
      {deliveryStatus:'unconfirmed'};
  } catch {
    return {deliveryStatus:'unavailable'};
  }
}
