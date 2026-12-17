// tests/support/fakes/simplewebauthn-server.mjs
// @simplewebauthn/server をテスト用に丸ごと差し替えるフェイク(stripe.mjsと同じ、
// loader.mjsのspecifier丸ごと置換方式)。本物の署名検証・CBOR/ASN.1デコードは
// 一切行わない。
//
// generateRegistrationOptions()/generateAuthenticationOptions()は、呼び出し引数を
// そのまま記録しつつ、毎回ユニークな(しかし固定フォーマットの)challengeを返す。
// verifyRegistrationResponse()/verifyAuthenticationResponse()は既定で成功レスポンスを
// 返すが、__setRegistrationVerifyResult()/__setAuthenticationVerifyResult()で
// テストごとに差し込める(Error を渡すとthrowする)。

let registrationOptionsCalls = [];
let authenticationOptionsCalls = [];
let registrationVerifyCalls = [];
let authenticationVerifyCalls = [];

let registrationVerifyResult = null; // null = 既定の成功レスポンスを使う
let authenticationVerifyResult = null;

let challengeCounter = 0;
function nextChallenge() {
  challengeCounter += 1;
  return `fake-challenge-${challengeCounter}`;
}

export async function generateRegistrationOptions(opts) {
  registrationOptionsCalls.push(opts);
  return {
    challenge: nextChallenge(),
    rp: { name: opts.rpName, id: opts.rpID },
    user: { id: 'ZmFrZS11c2VyLWlk', name: opts.userName, displayName: opts.userDisplayName },
    pubKeyCredParams: [{ alg: -7, type: 'public-key' }],
    excludeCredentials: opts.excludeCredentials || [],
    authenticatorSelection: opts.authenticatorSelection,
    timeout: opts.timeout,
  };
}

export async function verifyRegistrationResponse(opts) {
  registrationVerifyCalls.push(opts);
  if (registrationVerifyResult) {
    if (registrationVerifyResult instanceof Error) throw registrationVerifyResult;
    return registrationVerifyResult;
  }
  return {
    verified: true,
    registrationInfo: {
      credential: {
        id: opts.response?.id || 'fake-credential-id',
        publicKey: Uint8Array.from(Buffer.from('fake-public-key')),
        counter: 0,
        transports: ['internal'],
      },
      credentialDeviceType: 'multiDevice',
      credentialBackedUp: false,
    },
  };
}

export async function generateAuthenticationOptions(opts) {
  authenticationOptionsCalls.push(opts);
  return {
    challenge: nextChallenge(),
    rpId: opts.rpID,
    allowCredentials: opts.allowCredentials,
    userVerification: opts.userVerification,
    timeout: opts.timeout,
  };
}

export async function verifyAuthenticationResponse(opts) {
  authenticationVerifyCalls.push(opts);
  if (authenticationVerifyResult) {
    if (authenticationVerifyResult instanceof Error) throw authenticationVerifyResult;
    return authenticationVerifyResult;
  }
  return {
    verified: true,
    authenticationInfo: {
      newCounter: (opts.credential?.counter ?? 0) + 1,
      credentialDeviceType: 'multiDevice',
      credentialBackedUp: false,
    },
  };
}

export function __setRegistrationVerifyResult(result) {
  registrationVerifyResult = result;
}

export function __setAuthenticationVerifyResult(result) {
  authenticationVerifyResult = result;
}

export function __getCalls() {
  return { registrationOptionsCalls, authenticationOptionsCalls, registrationVerifyCalls, authenticationVerifyCalls };
}

export function __reset() {
  registrationOptionsCalls = [];
  authenticationOptionsCalls = [];
  registrationVerifyCalls = [];
  authenticationVerifyCalls = [];
  registrationVerifyResult = null;
  authenticationVerifyResult = null;
  challengeCounter = 0;
}
