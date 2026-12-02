import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {JSDOM} from 'jsdom';

const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
const historyScript = html.match(/<script>([\s\S]*?)<\/script>/)[1];
const walletScript = await readFile(new URL('../public/wallet.js', import.meta.url), 'utf8');
const reservationsScript = await readFile(new URL('../public/reservations.js', import.meta.url), 'utf8');
const item = {id:'123', resId:'456', voucher:'SYNTH01', guestName:'Test Guest', apt:'1',
  arrival:'2027-01-15', departure:'2027-01-20', status:'Potvrzeno'};
const historyItem = {ts: 1700000000000, guestName:'Earlier message', apt:'1', state:'paid'};
const response = (data, status=200) => ({ok:status===200, status, json:async()=>data});
const tick = () => new Promise(resolve=>setImmediate(resolve));

function browser(t, {signedIn=false, deferFirstHistory=false}={}) {
  const dom = new JSDOM(html, {url:'https://hs18-generator.vercel.app/', runScripts:'outside-only'});
  t.after(()=>dom.window.close());
  const w = dom.window, q = id=>w.document.getElementById(id), calls = [];
  let releaseFirstHistory;
  w.fetch = async (url, options={}) => {
    const method = options.method || 'GET';
    calls.push({url, method});
    assert.equal(options.credentials,'same-origin');
    if(url==='/api/wallet-auth'){
      if(method==='GET')return response({ok:signedIn});
      assert.equal(method,'POST');
      if(JSON.parse(options.body).password!=='fixture')return response({ok:false,error:'Nesprávné heslo'},401);
      signedIn=true;
      return response({ok:true});
    }
    assert.equal(method,'GET','Sign-in never sends a message or writes history');
    if(url==='/api/history'){
      if(deferFirstHistory){
        deferFirstHistory=false;
        return new Promise(resolve=>{releaseFirstHistory=()=>resolve(response({ok:false,error:'Old 401'},401));});
      }
      return signedIn ? response({ok:true,items:[historyItem]}) : response({ok:false,error:'Neplatný přístupový klíč historie'},401);
    }
    assert.ok(url.startsWith('/api/reservations?q='),'No dispatch, SMS or Wallet creation call');
    return signedIn ? response({ok:true,items:[item]}) : response({ok:false},401);
  };
  w.eval(historyScript);
  w.eval(walletScript);
  w.eval(reservationsScript);
  return {q, calls, expire(){signedIn=false;}, releaseFirstHistory(){releaseFirstHistory();},
    async search(){
      q('reservationSearch').value='SYNTH01';
      q('reservationSearch').dispatchEvent(new w.Event('input'));
      await new Promise(resolve=>w.setTimeout(resolve,375));
    },
    async login(password){q('walletPassword').value=password;q('walletLoginButton').click();await tick();}};
}

test('one existing sign-in restores history and repeats the pending Previo search without writing', async t=>{
  const s = browser(t);
  await tick();
  for(const id of ['historyLogin','reservationSearchLogin']){
    assert.equal(s.q(id).hidden,false);
    assert.equal(s.q(id).textContent,'Přihlásit');
    assert.equal(s.q(id).getAttribute('href'),'#walletLogin');
  }
  assert.doesNotMatch(s.q('historyStatus').textContent,/klíč/);
  await s.search();
  assert.equal(s.calls.filter(c=>c.url.startsWith('/api/reservations?')).length,0);
  await s.login('wrong');
  assert.equal(s.q('historyLogin').hidden,false);
  await s.login('fixture');
  assert.match(s.q('historyTable').textContent,/Earlier message/);
  assert.match(s.q('reservationSuggestions').textContent,/Test Guest/);
  assert.equal(s.q('historyLogin').hidden,true);
  assert.equal(s.q('reservationSearchLogin').hidden,true);
  assert.equal(s.calls.filter(c=>c.url.startsWith('/api/reservations?')).length,1);
  assert.equal(s.calls.filter(c=>c.url==='/api/history').length,2);
});

test('a saved session is reused and an expired session exposes both sign-in links',async t=>{
  const s = browser(t,{signedIn:true});
  await tick();
  assert.match(s.q('historyTable').textContent,/Earlier message/);
  assert.equal(s.q('walletLogin').hidden,true);
  assert.equal(s.q('historyLogin').hidden,true);
  assert.equal(s.q('reservationSearchLogin').hidden,true);
  s.expire();
  await s.search();
  assert.equal(s.q('walletLogin').hidden,false);
  assert.equal(s.q('historyLogin').hidden,false);
  assert.equal(s.q('reservationSearchLogin').hidden,false);
  assert.doesNotMatch(s.q('historyTable').textContent,/Earlier message/);
  await s.login('fixture');
  assert.match(s.q('historyTable').textContent,/Earlier message/);
  assert.match(s.q('reservationSuggestions').textContent,/Test Guest/);
});

test('a pre-login history response cannot hide freshly loaded history after login',async t=>{
  const s = browser(t,{deferFirstHistory:true});
  await tick();
  await s.login('fixture');
  s.releaseFirstHistory();
  await tick();
  assert.equal(s.q('historyLogin').hidden,true);
  assert.match(s.q('historyTable').textContent,/Earlier message/);
});
