import test from 'node:test';
import assert from 'node:assert/strict';
import { greatCircleDistanceMeters, DEPOSIT_DUPLICATE_METERS } from '../lib/mining-navigation.js';

test('close mining deposit distance uses the body radius',()=>{
  const earthLike=greatCircleDistanceMeters(0,0,0,0.008,6371000);
  assert.ok(earthLike>880&&earthLike<900);
});

test('300-meter threshold can distinguish nearby and separate coordinates',()=>{
  const radius=1234567;
  const close=greatCircleDistanceMeters(0,0,299/radius*180/Math.PI,0,radius);
  const far=greatCircleDistanceMeters(0,0,301/radius*180/Math.PI,0,radius);
  assert.ok(close<DEPOSIT_DUPLICATE_METERS);
  assert.ok(far>DEPOSIT_DUPLICATE_METERS);
});

test('invalid radius cannot produce a false duplicate distance',()=>{
  assert.equal(greatCircleDistanceMeters(0,0,0,1,null),null);
});
