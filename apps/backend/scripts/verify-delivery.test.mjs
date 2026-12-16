import {test} from "node:test";
import assert from "node:assert/strict";
import {bundle,verify} from "./verify-delivery.mjs";
const files={"index.html":"<html></html>","server.mjs":"export {}","test.mjs":"import 'node:test'","README.md":"Start"};
const raw=JSON.stringify({files});
test("reject unexpected paths and incomplete output",()=>{
  assert.throws(()=>bundle(JSON.stringify({files:{...files,"../x":"x"}})));
  assert.throws(()=>bundle("{}"));
});
test("deny network, mounts, privileged identity and image pull",()=>{
  const result=verify(raw,(command,args,options)=>{
    assert.equal(command,"docker");
    for(const flag of ["--network=none","--read-only","--pull=never","--user=65534:65534","--cap-drop=ALL"])assert.ok(args.includes(flag));
    assert.deepEqual(JSON.parse(options.input),{...files});
    assert.ok(!args.includes("-v"));
    return {status:0};
  });
  assert.equal(result.status,"tests_passed");
  assert.notEqual(result.sha256,bundle(JSON.stringify({files:{...files,"server.mjs":"changed"}})).sha256);
});
test("runner outage, failing tests and empty tests fail closed",()=>{
  for(const status of [125,2,3]) assert.notEqual(verify(raw,()=>({status})).status,"tests_passed");
});
