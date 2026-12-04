import assert from 'node:assert/strict';
import test from 'node:test';
import {dashboardOrigin,callbackFor} from './auth.mjs';

test('uses an allowlisted OAuth origin and ignores forwarded hosts',()=>{
 process.env.FACTORY_ORIGINS='https://factory.example.test, preview.example.test';
 const custom='https://factory.example.test';
 assert.equal(dashboardOrigin({headers:{host:'factory.example.test'}}),custom);
 assert.equal(dashboardOrigin({headers:{host:'preview.example.test'}}),'https://preview.example.test');
 assert.equal(callbackFor(custom),custom+'/api/auth/callback');
 assert.equal(dashboardOrigin({headers:{host:'factory.example.test','x-forwarded-host':'evil.example'}}),custom);
 assert.equal(dashboardOrigin({headers:{host:'evil.example','x-forwarded-host':'factory.example.test'}}),null);
});

test('falls back to the Vercel production domain',()=>{
 delete process.env.FACTORY_ORIGINS;
 process.env.VERCEL_PROJECT_PRODUCTION_URL='factory.example.test';
 assert.equal(dashboardOrigin({headers:{host:'factory.example.test'}}),'https://factory.example.test');
 delete process.env.VERCEL_PROJECT_PRODUCTION_URL;
 assert.equal(dashboardOrigin({headers:{host:'factory.example.test'}}),null);
});
