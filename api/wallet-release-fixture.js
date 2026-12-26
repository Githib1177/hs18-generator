import {authenticateManager} from '../lib/hall3000-manager-auth.js';
import {createWalletHandler} from './wallet.js';
import {createGuestLinkHandler} from './guest-link.js';
import {executeFixture} from '../lib/one-off-wallet-fixture.js';
export default async function fixture(req,res){
 res.setHeader('Cache-Control','no-store');
 const manager=authenticateManager(req,process.env.HILLSIDE_MANAGER_DISPATCH_PUBLIC_KEY);
 if(!manager)return res.status(401).end();
 const action=manager.body.action;
 if(!['fixture-start','fixture-command','fixture-status','fixture-cancel'].includes(action))return res.status(400).end();
 try{
  return res.status(200).json(await executeFixture(action,manager,createWalletHandler,createGuestLinkHandler));
 }catch{return res.status(503).json({ok:false,reason:'fixture_operation_unconfirmed'});}
}
