import {isAuthenticatedManager} from '../lib/hall3000-manager-auth.js';
import crypto from 'node:crypto';

const COOKIE = 'hillside_wallet_session';
const MAX_AGE = 60 * 60 * 24 * 400;

function secret() {
  return process.env.HILLSIDE_WALLET_SESSION_SECRET || '';
}

function signature(value) {
  return crypto.createHmac('sha256', secret()).update('hillside-wallet-session:'+value).digest('base64url');
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

export function createSessionCookie() {
  const expires = String(Date.now() + MAX_AGE * 1000);
  return `${COOKIE}=${expires}.${signature(expires)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${MAX_AGE}`;
}

export function clearSessionCookie() {
  return `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
}

export function isAuthorized(req, res) {
  // Only the manager endpoint can issue this in-process authorization.
  if (isAuthenticatedManager(req)) return true;
  if (!secret()) return false;
  const cookies = Object.fromEntries(String(req.headers.cookie || '').split(';').map(v => v.trim().split('=')));
  const [value, expires, sig] = String(cookies[COOKIE] || '').match(/^(\d{13})\.([A-Za-z0-9_-]{43})$/) || [];
  if (!value || Number(expires) <= Date.now() || !safeEqual(sig, signature(expires))) return false;
  if (res) {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Set-Cookie', createSessionCookie());
  }
  return true;
}

export function passwordMatches(value) {
  const expected = Buffer.from(String(process.env.APP_PASSWORD || ''));
  const supplied = Buffer.from(String(value || ''));
  return expected.length > 0 && expected.length === supplied.length && crypto.timingSafeEqual(expected, supplied);
}
