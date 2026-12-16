// Only trusted runner code runs on the host. Source is passed via stdin, never a shell argument.
import {readFileSync,statSync} from "node:fs";
import {createHash,randomUUID} from "node:crypto";
import {spawnSync} from "node:child_process";
import {pathToFileURL} from "node:url";

const keys=["index.html","server.mjs","test.mjs","README.md"];
export function bundle(raw) {
  if (Buffer.byteLength(raw)>1_000_000) throw Error("oversized_artifact");
  const files=JSON.parse(raw)?.files;
  if (!files || Object.keys(files).length!==4 || keys.some(k=>typeof files[k]!=="string"||!files[k].trim()))
    throw Error("invalid_file_set");
  const input=JSON.stringify(Object.fromEntries(keys.map(k=>[k,files[k]])));
  return {input,sha256:createHash("sha256").update(input).digest("hex")};
}

const runner = `
  const fs=require("node:fs"),cp=require("node:child_process");
  const files=JSON.parse(fs.readFileSync(0,"utf8"));
  for(const key of ["index.html","server.mjs","test.mjs","README.md"])fs.writeFileSync(key,files[key],{flag:"wx"});
  for(const args of [["--check","server.mjs"],["--check","test.mjs"],["--test","test.mjs"]]){
    const r=cp.spawnSync(process.execPath,args,{timeout:8000,maxBuffer:128*1024,killSignal:"SIGKILL",encoding:"utf8"});
    if(r.error || r.status!==0)process.exit(2);
    if(args[0]==="--test"&&!/^# pass [1-9]/m.test(r.stdout))process.exit(3);
  }
`;

export function verify(raw, execute=spawnSync) {
  const {input,sha256}=bundle(raw);
  const name="agent-check-"+randomUUID();
  const result=execute("docker",["run","--name",name,"--rm","--pull=never","-i","--network=none",
    "--read-only","--tmpfs","/work:rw,noexec,nosuid,nodev,size=16m,mode=1777","--workdir=/work",
    "--user=65534:65534","--cap-drop=ALL","--security-opt=no-new-privileges","--pids-limit=48",
    "--memory=256m","--memory-swap=256m","--cpus=1","--log-driver=none",
    "node:22-alpine","node","-e",runner],
    {input,timeout:30000,killSignal:"SIGKILL",maxBuffer:128*1024,encoding:"utf8"});
  if(result.error || result.signal) execute("docker",["rm","-f",name],{timeout:5000,stdio:"ignore"});
  const status=result.error || result.signal ? "runner_error" : result.status===0 ? "tests_passed" :
    result.status===2 ? "tests_failed" : result.status===3 ? "no_passing_tests" : "runner_error";
  return {sha256,status,exitCode:result.status,checkedAt:new Date().toISOString()};
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try {
    const path=process.argv[2];
    const stat=statSync(path);
    if(!stat.isFile()||stat.size>1_000_000)throw Error("invalid_input");
    const result=verify(readFileSync(path,"utf8"));
    console.log(JSON.stringify(result));
    if(result.status!=="tests_passed")process.exitCode=1;
  } catch { console.error("请提供下载的 integration 或 delivery 节点 JSON 文件"); process.exitCode=2; }
}
